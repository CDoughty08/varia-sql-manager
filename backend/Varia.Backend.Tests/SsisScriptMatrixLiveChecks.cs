using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.Protocol;
using Varia.Backend.Ssis;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.Tests;

/// <summary>
/// Opt-in live cross-project SSIS script reuse verification matrix (PR 6C, gated by
/// <c>VARIA_TEST_SSIS_MATRIX=1</c> and registered in <see cref="LiveGroups.Excluded"/> so CI live shards
/// are never impacted).
///
/// Generates a temporary multi-project solution (<c>ProjectAlpha.dtproj</c> + <c>ProjectBeta.dtproj</c>)
/// sharing BOTH a solution-local C# class library (<c>SharedUtils.csproj</c>, <c>netstandard2.0</c>) AND
/// Phase 6A Linked Shared Scripts (<c>shared-scripts/SharedMatrixTask/</c> +
/// <c>shared-scripts/SharedMatrixTransform/</c> with declared binding contracts and per-package
/// <c>.varia.json</c> bindings) across all 12 cells:
/// <list type="bullet">
/// <item>Tier A (<c>net472</c>) — Linked Script Task + Linked Data Flow Script Component</item>
/// <item>Tier B (<c>net11.0</c> framework-dependent) — Linked Script Task + Linked Data Flow Script Component</item>
/// <item>Tier B (<c>net11.0</c> self-contained <c>win-x64</c>) — Linked Script Task + Linked Data Flow Script Component</item>
/// </list>
/// Exercises Varia's production code paths (<see cref="SharedScriptIndex"/>, <see cref="ExternalizedScriptStore"/>,
/// <see cref="ScriptContractScanner"/>, <see cref="WrapperGenerator"/>, <see cref="TierAProjectStager"/>,
/// <see cref="TierBProjectStager"/>, <see cref="SsisDeployService"/> / <see cref="IspacBuilder"/>,
/// <c>DTExec</c>, <c>Varia.SsisHost.exe</c>, and live <c>SSISDB</c> deployment &amp; execution), verifies source
/// <c>.dtsx</c> byte-for-byte cleanliness and exact computed outputs across all 12 cells, and cleans up all
/// temporary directories and scratch <c>SSISDB</c> folders in <c>finally</c>.
/// </summary>
internal static class SsisScriptMatrixLiveChecks
{
    public const string EnvVar = "VARIA_TEST_SSIS_MATRIX";
    public const string ExportManifestEnvVar = "VARIA_TEST_SSIS_MATRIX_EXPORT_MANIFEST";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private sealed record MatrixProjectSpec(
        string Name,
        string Tag,
        int Seed,
        string SeedVarName,
        string OutVarName,
        string RowsVarName,
        string RawCodeCol,
        string AmountCol,
        string OutCodeCol,
        string InputFileName,
        (string? Code, int Amount)[] InputRows);

    private sealed record MatrixCellSpec(
        MatrixProjectSpec Project,
        string TierLabel,
        string Tier,
        RuntimeDeploymentMode DeploymentMode,
        string Kind,
        string PackageName,
        string TargetTaskId,
        string TargetRefId,
        string VstaProjectName,
        string VerifyTaskId,
        string VerifyVstaProjectName)
    {
        public string ExpectedTaskOutput =>
            $"{Project.Tag}|TASK|{(Project.Seed * 7) + 13}";

        public string[] ExpectedCsvRows =>
            [.. Project.InputRows.Select(r =>
            {
                var transformed = r.Code is null
                    ? string.Empty
                    : $"{Project.Tag}:{r.Code.Trim().ToUpperInvariant()}#{(r.Amount * 3) + 5}";
                return $"{r.Code ?? string.Empty},{r.Amount.ToString(CultureInfo.InvariantCulture)},{transformed}";
            })];

        public int ExpectedRowCount => Project.InputRows.Length;
    }

    private sealed record CellResult(
        MatrixCellSpec Cell,
        bool DtExecPassed,
        bool SsisHostPassed,
        bool SsisDbPassed,
        string ObservedSummary);

    public static async Task RunAsync(
        Action<bool, string> check,
        SqlService service,
        ConnectionInfo info,
        Func<string, ConnectOptions> live,
        JsonSerializerOptions json)
    {
        _ = live;
        if (!string.Equals(Environment.GetEnvironmentVariable(EnvVar), "1", StringComparison.Ordinal))
        {
            Console.WriteLine($"SSIS cross-project script matrix live checks skipped. Set {EnvVar}=1 on Windows with SQL Server SSISDB & DTExec to run the 12-cell matrix.");
            return;
        }

        if (!OperatingSystem.IsWindows())
        {
            Console.WriteLine("SSIS cross-project script matrix live checks skipped on non-Windows host.");
            return;
        }

        var repoRoot = FindRepoRoot();
        var runId = DateTime.UtcNow.ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture) + "_" + Guid.NewGuid().ToString("N")[..8];
        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-ssis-matrix-{runId}");
        var ssisdbFolder = $"VariaMatrix_{runId}";
        var deployedProjects = new List<string>();
        var folderCreated = false;

        Directory.CreateDirectory(tempRoot);

        async Task<SqlRun> Sql(string text, string database = "master")
        {
            var sessionId = Guid.NewGuid().ToString();
            try
            {
                var result = (QueryResult)await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                    new QueryArgs(info.Id, sessionId, database, text, Guid.NewGuid().ToString(), 100_000, 300, StopOnError: true), json), json);
                return new(result.Status, result.Error?.Message, [.. result.ResultSets.Select(set => LiveResultChecks.RowsOf(service.Results, set))]);
            }
            finally
            {
                await service.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(sessionId), json), json);
            }
        }

        try
        {
            // 0. Verify live SQL Server, SSISDB, DTExec, and SSIS reference assemblies are available.
            var ssisdbProbe = await Sql("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS int) AS MajorVer, DB_ID(N'SSISDB') AS SsisDbId;");
            check(ssisdbProbe.Status == "completed" && ssisdbProbe.Sets.Count == 1 && ssisdbProbe.Sets[0].Count == 1,
                "live SQL Server probe succeeded for SSIS script matrix");
            var majorVer = int.Parse(ssisdbProbe.Sets[0][0][0] ?? "17", CultureInfo.InvariantCulture);
            var ssisDbId = ssisdbProbe.Sets[0][0][1];
            check(!string.IsNullOrEmpty(ssisDbId), "live SSISDB catalog database exists and is online");

            var targetVersion = majorVer switch
            {
                >= 17 => SsisTargetServerVersion.SqlServer2025,
                16 => SsisTargetServerVersion.SqlServer2022,
                _ => SsisTargetServerVersion.SqlServer2019,
            };
            var targetBand = targetVersion.ToAssemblyBand();

            var dtExecPath = ResolveDtExecPath(majorVer);
            check(!string.IsNullOrEmpty(dtExecPath) && File.Exists(dtExecPath),
                $"DTExec.exe located for SQL Server {majorVer} ({dtExecPath ?? "<missing>"})");

            var refDiscovery = SsisReferenceAssemblyLocator.Discover(targetVersion, new SsisReferenceDiscoveryOptions(SearchLocalWindowsSql: true));
            check(refDiscovery.Complete,
                $"SSIS {targetBand} reference assemblies discovered ({refDiscovery.Resolved.Count} resolved, missing: {string.Join(", ", refDiscovery.Missing)})");

            var sdkDir = EnsureBundledTierBSdk(repoRoot, tempRoot);
            check(File.Exists(Path.Combine(sdkDir, TierBProjectStager.SdkPackageFileName))
                && File.Exists(Path.Combine(sdkDir, TierBProjectStager.ProxyShimFileName)),
                $"Tier B bundled SDK assets available in {sdkDir}");

            var ssisHostExe = EnsureSsisHostExecutable(repoRoot);
            check(File.Exists(ssisHostExe), $"Varia.SsisHost.exe located at {ssisHostExe}");

            // 1. Define 2 projects x 3 tiers x 2 script kinds = 12 cells.
            var alpha = new MatrixProjectSpec(
                Name: "ProjectAlpha",
                Tag: "ALPHA",
                Seed: 17,
                SeedVarName: "User::AlphaSeed",
                OutVarName: "User::AlphaOut",
                RowsVarName: "User::AlphaRows",
                RawCodeCol: "AlphaRawCode",
                AmountCol: "AlphaAmt",
                OutCodeCol: "AlphaOutCode",
                InputFileName: "alpha_input.csv",
                InputRows: [("alpha_one", 10), (null, 20), ("gamma_three", 35)]);

            var beta = new MatrixProjectSpec(
                Name: "ProjectBeta",
                Tag: "BETA",
                Seed: 41,
                SeedVarName: "User::BetaSeed",
                OutVarName: "User::BetaOut",
                RowsVarName: "User::BetaRows",
                RawCodeCol: "BetaRawCode",
                AmountCol: "BetaAmt",
                OutCodeCol: "BetaOutCode",
                InputFileName: "beta_input.csv",
                InputRows: [("beta_one", 12), (null, 25), ("delta_three", 40)]);

            var projects = new[] { alpha, beta };
            var cells = BuildMatrixCells(projects);
            check(cells.Count == 12, $"matrix defines exactly 12 cells (got {cells.Count})");

            // 2. Scaffold temporary multi-project solution inside tempRoot.
            var solutionRoot = Path.Combine(tempRoot, "MatrixSolution");
            var proxyBinDir = Path.Combine(tempRoot, "proxy-bin");
            var inputDir = Path.Combine(tempRoot, "input");
            var hostOutDir = Path.Combine(tempRoot, "out-host");
            var dtExecOutDir = Path.Combine(tempRoot, "out-dtexec");
            var ssisDbOutDir = Path.Combine(tempRoot, "out-ssisdb");
            var stagingRoot = Path.Combine(solutionRoot, ".varia", "build-staging");

            Directory.CreateDirectory(solutionRoot);
            Directory.CreateDirectory(proxyBinDir);
            Directory.CreateDirectory(inputDir);
            Directory.CreateDirectory(hostOutDir);
            Directory.CreateDirectory(dtExecOutDir);
            Directory.CreateDirectory(ssisDbOutDir);
            Directory.CreateDirectory(stagingRoot);

            ScaffoldSharedLibrary(solutionRoot);
            ScaffoldLinkedSharedScripts(solutionRoot);
            WriteInputCsvFiles(inputDir, projects);

            var projectFiles = new Dictionary<string, string>(StringComparer.Ordinal);
            var sourceDtsxPaths = new Dictionary<string, string>(StringComparer.Ordinal);
            var sourceDtsxHashesBefore = new Dictionary<string, string>(StringComparer.Ordinal);

            foreach (var proj in projects)
            {
                var projCells = cells.Where(c => c.Project.Name == proj.Name).ToList();
                var dtprojPath = ScaffoldProject(solutionRoot, proj, projCells, targetVersion, proxyBinDir, inputDir, hostOutDir, sourceDtsxPaths);
                projectFiles[proj.Name] = dtprojPath;
            }

            foreach (var (pkgKey, dtsxPath) in sourceDtsxPaths)
            {
                sourceDtsxHashesBefore[pkgKey] = ComputeFileSha256(dtsxPath);
            }

            // 3. Verify SharedScriptIndex tracks cross-project references accurately and shared-scripts/ has zero *.g.cs!
            var index = SharedScriptIndex.Build(solutionRoot, [
                new SharedScriptProjectDescriptor("alpha", alpha.Name, Path.Combine(solutionRoot, alpha.Name)),
                new SharedScriptProjectDescriptor("beta", beta.Name, Path.Combine(solutionRoot, beta.Name)),
            ]);
            var sharedTaskEntry = index.SharedScripts.FirstOrDefault(s => s.SourcePath == "shared-scripts/SharedMatrixTask");
            var sharedCompEntry = index.SharedScripts.FirstOrDefault(s => s.SourcePath == "shared-scripts/SharedMatrixTransform");
            check(sharedTaskEntry is { PackageCount: 6, ProjectCount: 2, UsageSummary: "Used by 6 packages across 2 projects" },
                $"SharedScriptIndex reports 6 packages across 2 projects for SharedMatrixTask (got '{sharedTaskEntry?.UsageSummary}')");
            check(sharedCompEntry is { PackageCount: 6, ProjectCount: 2, UsageSummary: "Used by 6 packages across 2 projects" },
                $"SharedScriptIndex reports 6 packages across 2 projects for SharedMatrixTransform (got '{sharedCompEntry?.UsageSummary}')");
            check(Directory.GetFiles(Path.Combine(solutionRoot, "shared-scripts"), "*.g.cs", SearchOption.AllDirectories).Length == 0,
                "shared-scripts/ contains zero generated *.g.cs files before staging");

            // 4. Stage & compile all 12 linked scripts + verify helper tasks via TierAProjectStager / TierBProjectStager.
            var compiledRefsByProject = new Dictionary<string, List<SsisStudioCompiledScriptRefDto>>(StringComparer.Ordinal)
            {
                [alpha.Name] = [],
                [beta.Name] = [],
            };
            var nugetSources = new[] { "https://api.nuget.org/v3/index.json" };
            var refOpts = new SsisReferenceDiscoveryOptions(SearchLocalWindowsSql: true);

            foreach (var cell in cells)
            {
                var pkgKey = $"{cell.Project.Name}/{cell.PackageName}";
                var pkgPath = sourceDtsxPaths[pkgKey];
                var pkg = DtsxSerializer.LoadFile(solutionRoot, pkgPath);
                var binding = ExternalizedScriptStore.TryLoadScriptBinding(solutionRoot, pkgPath, pkg, cell.TargetTaskId);
                check(binding is { IsLinked: true }, $"loaded linked .varia.json binding for {pkgKey}");

                var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(solutionRoot, binding!.SourcePath);
                var scanned = ScriptContractScanner.Scan(manifest, sources);
                check(scanned.Diagnostics.Count == 0 && scanned.HasDeclaredContract && scanned.HasDeclaringType,
                    $"ScriptContractScanner validated shared contract cleanly for {pkgKey}");

                var availableVars = new List<string> { "$Project::ProjectTag", "$Project::ProxyPath", "$Project::OutputDir" };
                availableVars.AddRange(pkg.Variables.Select(v => $"{v.Namespace}::{v.ObjectName}"));
                var availableInCols = cell.Kind == "scriptComponent"
                    ? new[] { cell.Project.RawCodeCol, cell.Project.AmountCol }
                    : Array.Empty<string>();
                var availableOutCols = cell.Kind == "scriptComponent"
                    ? new[] { cell.Project.OutCodeCol }
                    : Array.Empty<string>();
                var bindDiags = ScriptContractScanner.ValidateBindings(scanned.Contract, binding, availableVars, availableInCols, availableOutCols);
                check(bindDiags.Count == 0,
                    $"ScriptContractScanner.ValidateBindings passed with 0 diagnostics for {pkgKey}: {string.Join("; ", bindDiags.Select(d => d.Message))}");

                if (cell.Tier == "tierA")
                {
                    var staged = TierAProjectStager.Stage(new TierAStagingRequest(
                        SolutionRoot: solutionRoot,
                        StagingRoot: stagingRoot,
                        SourcePath: binding.SourcePath,
                        TargetServerVersion: targetVersion,
                        PackagePath: pkgPath,
                        Package: pkg,
                        TargetId: cell.TargetTaskId,
                        ReferenceOptions: refOpts,
                        NuGetPackageSources: nugetSources,
                        VstaProjectNameOverride: cell.VstaProjectName,
                        TargetServerVersionOverride: targetVersion,
                        ScriptBinding: binding));
                    check(staged.MissingReferences.Count == 0 && staged.SharedLibraries.Count == 1,
                        $"TierAProjectStager staged {pkgKey} with SharedUtils and complete SSIS {targetBand} refs");

                    RunDotnetBuild(staged.ProjectFilePath, staged.NuGetConfigPath, $"TierA build {pkgKey}");
                    var inspected = TierAProjectStager.InspectBuildOutput(staged.OutputDir, cell.VstaProjectName);
                    check(inspected.AssemblyBytes.Length > 0
                        && inspected.EmbeddedDependencies.Any(d => d.Equals("SharedUtils.dll", StringComparison.OrdinalIgnoreCase))
                        && inspected.Warnings.Count == 0,
                        $"TierA {pkgKey} embedded SharedUtils.dll with 0 native warnings ({inspected.AssemblyBytes.Length} bytes)");

                    compiledRefsByProject[cell.Project.Name].Add(new SsisStudioCompiledScriptRefDto(
                        PackageName: cell.PackageName,
                        TargetId: cell.TargetTaskId,
                        Tier: "tierA",
                        AssemblyPath: inspected.OutputAssemblyPath,
                        AssemblyName: inspected.AssemblyName));
                }
                else
                {
                    var staged = TierBProjectStager.Stage(new TierBStagingRequest(
                        SolutionRoot: solutionRoot,
                        StagingRoot: stagingRoot,
                        SourcePath: binding.SourcePath,
                        TargetServerVersion: targetVersion,
                        BundledSdkDir: sdkDir,
                        PackagePath: pkgPath,
                        Package: pkg,
                        TargetId: cell.TargetTaskId,
                        ReferenceOptions: refOpts,
                        NuGetPackageSources: nugetSources,
                        ProxyDeliveryMode: "proxyPath",
                        RuntimeDeployment: cell.DeploymentMode,
                        VstaProjectNameOverride: cell.VstaProjectName,
                        TargetServerVersionOverride: targetVersion,
                        ScriptBinding: binding));
                    check(staged.MissingReferences.Count == 0 && staged.SharedLibraries.Count == 1,
                        $"TierBProjectStager ({cell.TierLabel}) staged {pkgKey} with SharedUtils");

                    if (cell.DeploymentMode == RuntimeDeploymentMode.SelfContained)
                    {
                        RunDotnetPublishSelfContained(staged.WorkerProjectFilePath, staged.NuGetConfigPath, staged.WorkerOutputDir, $"TierB SC publish {pkgKey}");
                    }
                    else
                    {
                        RunDotnetBuild(staged.WorkerProjectFilePath, staged.NuGetConfigPath, $"TierB FD worker build {pkgKey}");
                    }
                    RunDotnetBuild(staged.ShimProjectFilePath, staged.NuGetConfigPath, $"TierB shim build {pkgKey}");

                    var inspected = TierBProjectStager.InspectBuildOutput(
                        staged.WorkerOutputDir,
                        cell.VstaProjectName,
                        staged.ShimOutputDir,
                        cell.DeploymentMode);
                    check(inspected.ShimAssemblyPath is not null && inspected.ShimAssemblyBytes is { Length: > 0 } && inspected.WorkerAssemblyBytes.Length > 0,
                        $"TierB ({cell.TierLabel}) {pkgKey} produced valid shim ({inspected.ShimAssemblyBytes?.Length ?? 0} B) & worker ({inspected.WorkerAssemblyBytes.Length} B)");

                    if (cell.DeploymentMode == RuntimeDeploymentMode.SelfContained)
                    {
                        check(inspected.WorkerAssemblyPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                            && inspected.WorkerAssemblyBytes.Length <= SsisScriptLimits.MaxSelfContainedBinaryBytes,
                            $"TierB SC {pkgKey} single-file win-x64 .exe is within 128 MiB cap ({inspected.WorkerAssemblyBytes.Length / (1024.0 * 1024.0):F1} MiB)");
                        File.Copy(inspected.WorkerAssemblyPath, Path.Combine(proxyBinDir, Path.GetFileName(inspected.WorkerAssemblyPath)), overwrite: true);
                    }
                    else
                    {
                        CopyWorkerFilesToProxyDir(staged.WorkerOutputDir, proxyBinDir);
                    }

                    compiledRefsByProject[cell.Project.Name].Add(new SsisStudioCompiledScriptRefDto(
                        PackageName: cell.PackageName,
                        TargetId: cell.TargetTaskId,
                        Tier: "tierB",
                        AssemblyPath: inspected.ShimAssemblyPath!,
                        AssemblyName: cell.VstaProjectName,
                        TierBDeliveryMode: "proxyPath"));
                }

                // Stage & compile the per-package verify helper Script Task via TierAProjectStager too.
                var verifyBinding = ExternalizedScriptStore.TryLoadScriptBinding(solutionRoot, pkgPath, pkg, cell.VerifyTaskId);
                check(verifyBinding is not null, $"loaded verify helper script binding for {pkgKey}");
                var verifyStaged = TierAProjectStager.Stage(new TierAStagingRequest(
                    SolutionRoot: solutionRoot,
                    StagingRoot: stagingRoot,
                    SourcePath: verifyBinding!.SourcePath,
                    TargetServerVersion: targetVersion,
                    PackagePath: pkgPath,
                    Package: pkg,
                    TargetId: cell.VerifyTaskId,
                    ReferenceOptions: refOpts,
                    NuGetPackageSources: nugetSources));
                RunDotnetBuild(verifyStaged.ProjectFilePath, verifyStaged.NuGetConfigPath, $"Verify helper build {pkgKey}");
                var verifyInspected = TierAProjectStager.InspectBuildOutput(verifyStaged.OutputDir, cell.VerifyVstaProjectName);
                compiledRefsByProject[cell.Project.Name].Add(new SsisStudioCompiledScriptRefDto(
                    PackageName: cell.PackageName,
                    TargetId: cell.VerifyTaskId,
                    Tier: "tierA",
                    AssemblyPath: verifyInspected.OutputAssemblyPath,
                    AssemblyName: verifyInspected.AssemblyName));
            }

            // 5. Build ProjectAlpha.ispac & ProjectBeta.ispac via Varia's production SsisDeployService (`ssisStudio.buildIspac`).
            var ispacPaths = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var proj in projects)
            {
                var built = (SsisStudioBuildIspacResult)await service.DispatchAsync("ssisStudio.buildIspac", JsonSerializer.SerializeToElement(
                    new SsisStudioBuildIspacArgs(
                        RootPath: solutionRoot,
                        ProjectPath: projectFiles[proj.Name],
                        Trusted: true,
                        Configuration: "Release",
                        CompiledScripts: compiledRefsByProject[proj.Name]), json), json);
                check(built.IspacPath is not null && File.Exists(built.IspacPath) && built.InjectedScriptCount == 12,
                    $"SsisDeployService built {proj.Name}.ispac with all 12 compiled script injections (6 linked + 6 verify helpers, {built.SizeBytes} bytes)");
                ispacPaths[proj.Name] = built.IspacPath!;
            }

            // Assert ALL 12 source .dtsx files remain byte-for-byte identical AND shared-scripts/ stays clean of *.g.cs!
            foreach (var (pkgKey, dtsxPath) in sourceDtsxPaths)
            {
                var afterHash = ComputeFileSha256(dtsxPath);
                var parsedSource = DtsxSerializer.LoadFile(solutionRoot, dtsxPath);
                var inspectedSourceScripts = ExternalizedScriptStore.InspectPackageScripts(solutionRoot, dtsxPath, parsedSource);
                check(afterHash == sourceDtsxHashesBefore[pkgKey]
                    && inspectedSourceScripts.Count == 2
                    && inspectedSourceScripts.All(e => !e.HasBinary),
                    $"source {pkgKey} remained byte-for-byte clean with zero embedded binaries");
            }
            check(Directory.GetFiles(Path.Combine(solutionRoot, "shared-scripts"), "*.g.cs", SearchOption.AllDirectories).Length == 0,
                "shared-scripts/ remained free of generated *.g.cs files after staging & .ispac builds");

            // 6. Optional export for SsisScriptMatrixHostChecks when orchestrated by scripts/ssis-script-matrix-live.mjs.
            var exportManifestPath = Environment.GetEnvironmentVariable(ExportManifestEnvVar);
            if (!string.IsNullOrWhiteSpace(exportManifestPath))
            {
                ExportMatrixForHostTests(exportManifestPath, ispacPaths, proxyBinDir, inputDir, targetBand, cells);
            }

            // 7. Runner 1: DTExec 17.0 local execution across all 12 cells (writes to hostOutDir, wiped before SsisHost).
            var dtExecPassMap = new Dictionary<string, (bool Ok, string Summary)>(StringComparer.Ordinal);
            foreach (var cell in cells)
            {
                var key = $"{cell.Project.Name}/{cell.PackageName}";
                var (exitCode, stdout, stderr) = RunDtExec(dtExecPath!, ispacPaths[cell.Project.Name], cell.PackageName);
                var (verified, summary) = VerifyCellOutputs(cell, hostOutDir, stdout);
                var ok = exitCode == 0 && verified;
                check(ok, $"DTExec {key} ({cell.TierLabel} {cell.Kind}) succeeded with exact output ({summary}); exit={exitCode}; out={TrimForDiagnostic(stdout)}; err={TrimForDiagnostic(stderr)}");
                dtExecPassMap[key] = (ok, summary);
            }

            // Clear hostOutDir before Varia.SsisHost run so zero stale outputs can leak between runners.
            DeleteDirectoryWithRetry(hostOutDir);
            Directory.CreateDirectory(hostOutDir);

            // 8. Runner 2: Varia.SsisHost.exe real Protocol v2 stdio ExecutionHandler across all 12 cells.
            var hostPassMap = new Dictionary<string, (bool Ok, string Summary)>(StringComparer.Ordinal);
            await RunAllCellsOnSsisHostSidecarAsync(ssisHostExe, ispacPaths, targetBand, cells, hostOutDir, check, hostPassMap, json);

            // 9. Runner 3: Live SSISDB deployment via Varia's SsisDeployService (`ssisStudio.deployProject`) & live execution.
            var ssisDbPassMap = new Dictionary<string, (bool Ok, string Summary)>(StringComparer.Ordinal);
            foreach (var proj in projects)
            {
                var createFolder = !folderCreated;
                var deploy = (SsisStudioDeployProjectResult)await service.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
                    new SsisStudioDeployProjectArgs(
                        ConnectionId: info.Id,
                        RootPath: solutionRoot,
                        IspacPath: ispacPaths[proj.Name],
                        FolderName: ssisdbFolder,
                        ProjectName: proj.Name,
                        Trusted: true,
                        CreateFolderIfMissing: createFolder), json), json);
                check(deploy.Ok && deploy.OperationId is > 0,
                    $"SsisDeployService deployed {proj.Name} to live SSISDB folder '{ssisdbFolder}' (op={deploy.OperationId}, err={deploy.ErrorCode}:{deploy.ErrorMessage})");
                if (deploy.Ok)
                {
                    folderCreated = true;
                    deployedProjects.Add(proj.Name);
                }
            }

            foreach (var cell in cells)
            {
                var key = $"{cell.Project.Name}/{cell.PackageName}";
                var (execStatus, execId, eventText) = await ExecuteSsisDbPackageAsync(Sql, ssisdbFolder, cell.Project.Name, cell.PackageName, ssisDbOutDir);
                var (verified, summary) = VerifyCellOutputs(cell, ssisDbOutDir, eventText);
                var ok = execStatus == 7 && verified;
                check(ok, $"SSISDB {key} ({cell.TierLabel} {cell.Kind}) exec_id={execId} status={execStatus} with exact output ({summary}); events={TrimForDiagnostic(eventText)}");
                ssisDbPassMap[key] = (ok, summary);
            }

            // 10. Print formatted 12-cell summary table.
            Console.WriteLine();
            Console.WriteLine($"SSIS Cross-Project Script Reuse Live Matrix Results (SQL Server {majorVer}, Band {targetBand}):");
            Console.WriteLine("| # | Project | Tier | Kind | Package | DTExec | Varia.SsisHost | SSISDB | Output |");
            Console.WriteLine("|---|---|---|---|---|---|---|---|---|");
            var passCount = 0;
            for (var i = 0; i < cells.Count; i++)
            {
                var c = cells[i];
                var key = $"{c.Project.Name}/{c.PackageName}";
                var dt = dtExecPassMap[key];
                var hs = hostPassMap[key];
                var db = ssisDbPassMap[key];
                if (dt.Ok && hs.Ok && db.Ok) passCount++;
                Console.WriteLine($"| {i + 1} | {c.Project.Name} | {c.TierLabel} | {c.Kind} | {c.PackageName} | {(dt.Ok ? "PASS" : "FAIL")} | {(hs.Ok ? "PASS" : "FAIL")} | {(db.Ok ? "PASS" : "FAIL")} | `{db.Summary}` |");
            }
            Console.WriteLine($"Matrix summary: {passCount}/{cells.Count} cells PASSED across DTExec + Varia.SsisHost + live SSISDB.");
            check(passCount == 12, $"all 12/12 matrix cells passed across DTExec, Varia.SsisHost, and live SSISDB (got {passCount}/12)");
        }
        finally
        {
            // Clean up scratch SSISDB projects & folder unconditionally.
            foreach (var projName in deployedProjects)
            {
                try
                {
                    await Sql($"EXEC [catalog].[delete_project] @folder_name = N'{EscapeSqlLiteral(ssisdbFolder)}', @project_name = N'{EscapeSqlLiteral(projName)}';", "SSISDB");
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"Warning: failed to delete scratch SSISDB project {ssisdbFolder}/{projName}: {ex.Message}");
                }
            }
            if (folderCreated)
            {
                try
                {
                    await Sql($"EXEC [catalog].[delete_folder] @folder_name = N'{EscapeSqlLiteral(ssisdbFolder)}';", "SSISDB");
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"Warning: failed to delete scratch SSISDB folder {ssisdbFolder}: {ex.Message}");
                }
            }

            // Assert zero leftover scratch SSISDB folder (never swallow Check failures inside try/catch!).
            SqlRun? verifyClean = null;
            Exception? verifyCleanError = null;
            try
            {
                verifyClean = await Sql($"SELECT COUNT(*) FROM [catalog].[folders] WHERE [name] = N'{EscapeSqlLiteral(ssisdbFolder)}';", "SSISDB");
            }
            catch (Exception ex)
            {
                verifyCleanError = ex;
            }
            if (folderCreated || verifyClean is not null)
            {
                check(verifyCleanError is null
                    && verifyClean is { Status: "completed", Sets.Count: > 0 }
                    && verifyClean.Sets[0][0][0] == "0",
                    $"scratch SSISDB folder '{ssisdbFolder}' cleanly removed with zero leftovers (err={verifyCleanError?.Message ?? verifyClean?.Error ?? "none"})");
            }

            // Clean up temporary workspace unconditionally.
            DeleteDirectoryWithRetry(tempRoot);
            check(!Directory.Exists(tempRoot), $"temporary matrix directory '{tempRoot}' cleanly deleted");
        }
    }

    private static List<MatrixCellSpec> BuildMatrixCells(MatrixProjectSpec[] projects)
    {
        var tiers = new (string Label, string Suffix, string Tier, RuntimeDeploymentMode Mode)[]
        {
            ("Tier A (net472)", "TierA", "tierA", RuntimeDeploymentMode.FrameworkDependent),
            ("Tier B (net11.0 FD)", "TierBFd", "tierB", RuntimeDeploymentMode.FrameworkDependent),
            ("Tier B (net11.0 SC win-x64)", "TierBSc", "tierB", RuntimeDeploymentMode.SelfContained),
        };

        var cells = new List<MatrixCellSpec>(12);
        var idx = 0;
        foreach (var proj in projects)
        {
            var shortProj = proj.Name == "ProjectAlpha" ? "Alpha" : "Beta";
            foreach (var (tierLabel, tierSuffix, tier, mode) in tiers)
            {
                // 1. Linked Script Task cell
                idx++;
                var taskPkg = $"{shortProj}Task{tierSuffix}.dtsx";
                var taskId = $"{{10000000-0000-4000-8000-{idx:D12}}}";
                var verifyTaskId = $"{{20000000-0000-4000-8000-{idx:D12}}}";
                cells.Add(new MatrixCellSpec(
                    Project: proj,
                    TierLabel: tierLabel,
                    Tier: tier,
                    DeploymentMode: mode,
                    Kind: "scriptTask",
                    PackageName: taskPkg,
                    TargetTaskId: taskId,
                    TargetRefId: @"Package\LinkedMatrixTask",
                    VstaProjectName: $"ST_{idx:x32}",
                    VerifyTaskId: verifyTaskId,
                    VerifyVstaProjectName: $"ST_f{idx:x31}"));

                // 2. Linked Data Flow Script Component cell
                idx++;
                var compPkg = $"{shortProj}Comp{tierSuffix}.dtsx";
                var compRefId = @"Package\MatrixDataFlow\LinkedMatrixTransform";
                var verifyCompTaskId = $"{{20000000-0000-4000-8000-{idx:D12}}}";
                cells.Add(new MatrixCellSpec(
                    Project: proj,
                    TierLabel: tierLabel,
                    Tier: tier,
                    DeploymentMode: mode,
                    Kind: "scriptComponent",
                    PackageName: compPkg,
                    TargetTaskId: compRefId,
                    TargetRefId: compRefId,
                    VstaProjectName: $"SC_{idx:x32}",
                    VerifyTaskId: verifyCompTaskId,
                    VerifyVstaProjectName: $"ST_f{idx:x31}"));
            }
        }
        return cells;
    }

    private static void ScaffoldSharedLibrary(string solutionRoot)
    {
        var libDir = Path.Combine(solutionRoot, "libs", "SharedUtils");
        Directory.CreateDirectory(libDir);

        File.WriteAllText(Path.Combine(libDir, "SharedUtils.csproj"), """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFramework>netstandard2.0</TargetFramework>
                <AssemblyName>SharedUtils</AssemblyName>
                <LangVersion>latest</LangVersion>
                <Nullable>enable</Nullable>
              </PropertyGroup>
            </Project>
            """.Replace("\r\n", "\n") + "\n", Utf8NoBom);

        File.WriteAllText(Path.Combine(libDir, "MatrixMath.cs"), """
            using System.Globalization;

            namespace SharedUtils
            {
                public static class MatrixMath
                {
                    public static string FormatTaskResult(string projectTag, int seed)
                    {
                        var tag = (projectTag ?? string.Empty).Trim().ToUpperInvariant();
                        var computed = (seed * 7) + 13;
                        return tag + "|TASK|" + computed.ToString(CultureInfo.InvariantCulture);
                    }

                    public static string TransformCode(string projectTag, string rawCode, int amount)
                    {
                        var tag = (projectTag ?? string.Empty).Trim().ToUpperInvariant();
                        var clean = (rawCode ?? string.Empty).Trim().ToUpperInvariant();
                        var score = (amount * 3) + 5;
                        return tag + ":" + clean + "#" + score.ToString(CultureInfo.InvariantCulture);
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n", Utf8NoBom);
    }

    private static void ScaffoldLinkedSharedScripts(string solutionRoot)
    {
        // 1. Linked Shared Script Task (portable across Tier A net472, Tier B net11.0 FD, Tier B net11.0 SC)
        var taskDir = Path.Combine(solutionRoot, "shared-scripts", "SharedMatrixTask");
        Directory.CreateDirectory(taskDir);

        File.WriteAllText(Path.Combine(taskDir, "SharedMatrixTask.cs"), """
            using SharedUtils;
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.SharedMatrixTask
            {
                public sealed class SharedMatrixTask
                {
                    [SsisInput("ProjectTag", Required = true)]
                    public string ProjectTag { get; set; } = string.Empty;

                    [SsisInput("SeedValue", Required = true)]
                    public int SeedValue { get; set; }

                    [SsisOutput("ComputedOutput", Required = true)]
                    public string ComputedOutput { get; set; } = string.Empty;

                    public bool Execute()
                    {
                        ComputedOutput = MatrixMath.FormatTaskResult(ProjectTag, SeedValue);
                        return true;
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n", Utf8NoBom);

        var taskManifest = new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Language = "CSharp",
            Tier = "tierA",
        };
        taskManifest.SharedLibraries.Add(new ScriptSharedLibraryRef("libs/SharedUtils/SharedUtils.csproj"));
        File.WriteAllText(Path.Combine(taskDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(taskManifest), Utf8NoBom);

        // 2. Linked Shared Data Flow Script Component (portable ContractRow across Tier A & Tier B)
        var compDir = Path.Combine(solutionRoot, "shared-scripts", "SharedMatrixTransform");
        Directory.CreateDirectory(compDir);

        File.WriteAllText(Path.Combine(compDir, "SharedMatrixTransform.cs"), """
            using SharedUtils;
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.SharedMatrixTransform
            {
                public sealed class SharedMatrixTransform
                {
                    [SsisInput("ProjectTag", Required = true)]
                    public string ProjectTag { get; set; } = string.Empty;

                    [SsisOutput("ProcessedRows", Required = true)]
                    public int ProcessedRows { get; set; }

                    [InputColumn("RawCode", Required = true)]
                    public string RawCode { get; set; } = string.Empty;

                    [InputColumn("Amount", Required = true)]
                    public int Amount { get; set; }

                    [OutputColumn("TransformedCode", Required = true)]
                    public string TransformedCode { get; set; } = string.Empty;

                    public void ProcessRow(ContractRow row)
                    {
                        ProcessedRows++;
                        if (row.RawCode_IsNull)
                        {
                            row.TransformedCode_IsNull = true;
                            return;
                        }

                        row.TransformedCode = MatrixMath.TransformCode(ProjectTag, row.RawCode, row.Amount);
                        row.TransformedCode_IsNull = false;
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n", Utf8NoBom);

        var compManifest = new SsisScriptManifest
        {
            Kind = "scriptComponent",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Language = "CSharp",
            Tier = "tierA",
        };
        compManifest.SharedLibraries.Add(new ScriptSharedLibraryRef("libs/SharedUtils/SharedUtils.csproj"));
        File.WriteAllText(Path.Combine(compDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(compManifest), Utf8NoBom);
    }

    private static void WriteInputCsvFiles(string inputDir, MatrixProjectSpec[] projects)
    {
        foreach (var proj in projects)
        {
            var sb = new StringBuilder();
            sb.Append(proj.RawCodeCol).Append(',').Append(proj.AmountCol).Append("\r\n");
            foreach (var (code, amt) in proj.InputRows)
            {
                sb.Append(code ?? string.Empty).Append(',').Append(amt.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            }
            File.WriteAllText(Path.Combine(inputDir, proj.InputFileName), sb.ToString(), Utf8NoBom);
        }
    }

    private static string ScaffoldProject(
        string solutionRoot,
        MatrixProjectSpec proj,
        List<MatrixCellSpec> cells,
        SsisTargetServerVersion targetVersion,
        string proxyBinDir,
        string inputDir,
        string defaultOutputDir,
        Dictionary<string, string> sourceDtsxPaths)
    {
        var projDir = Path.Combine(solutionRoot, proj.Name);
        Directory.CreateDirectory(projDir);

        var project = new SsisProject
        {
            Name = proj.Name,
            ProjectGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            TargetServerVersion = targetVersion,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };

        var projParams = new ProjectParamsDocument();
        projParams.Parameters.Add(new SsisProjectParameter { Name = "ProjectTag", Id = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}", DataType = 18, Value = proj.Tag });
        projParams.Parameters.Add(new SsisProjectParameter { Name = "ProxyPath", Id = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}", DataType = 18, Value = proxyBinDir });
        projParams.Parameters.Add(new SsisProjectParameter { Name = "InputFile", Id = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}", DataType = 18, Value = Path.Combine(inputDir, proj.InputFileName) });
        projParams.Parameters.Add(new SsisProjectParameter { Name = "OutputDir", Id = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}", DataType = 18, Value = defaultOutputDir });
        File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(projParams), Utf8NoBom);

        foreach (var cell in cells)
        {
            var pkg = cell.Kind == "scriptTask"
                ? BuildScriptTaskPackage(cell)
                : BuildScriptComponentPackage(cell, Path.Combine(inputDir, proj.InputFileName), Path.Combine(defaultOutputDir, Path.GetFileNameWithoutExtension(cell.PackageName) + ".csv"));

            var pkgPath = Path.Combine(projDir, cell.PackageName);
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);
            sourceDtsxPaths[$"{proj.Name}/{cell.PackageName}"] = pkgPath;

            // Write local verify helper script folder under scripts/<PkgBase>/VerifyOutput/
            var pkgBase = Path.GetFileNameWithoutExtension(cell.PackageName);
            var verifyRelPath = $"scripts/{pkgBase}/VerifyOutput";
            WriteVerifyHelperScript(solutionRoot, verifyRelPath, cell, targetVersion);

            // Write .varia/<Pkg>.dtsx.varia.json linking the primary script to shared-scripts/ with per-package bindings.
            var sidecar = new VariaLayoutSidecar { PackageName = pkgBase };
            if (cell.Kind == "scriptTask")
            {
                sidecar.Scripts[cell.TargetTaskId] = new VariaScriptBinding(
                    Kind: "scriptTask",
                    TargetId: cell.TargetTaskId,
                    ProjectName: cell.VstaProjectName,
                    SourcePath: "shared-scripts/SharedMatrixTask",
                    Tier: cell.Tier,
                    SyncBinaryToSourceDtsx: false,
                    IsLinked: true,
                    VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["ProjectTag"] = "$Project::ProjectTag",
                        ["SeedValue"] = proj.SeedVarName,
                        ["ComputedOutput"] = proj.OutVarName,
                    });
            }
            else
            {
                sidecar.Scripts[cell.TargetTaskId] = new VariaScriptBinding(
                    Kind: "scriptComponent",
                    TargetId: cell.TargetTaskId,
                    ProjectName: cell.VstaProjectName,
                    SourcePath: "shared-scripts/SharedMatrixTransform",
                    Tier: cell.Tier,
                    SyncBinaryToSourceDtsx: false,
                    IsLinked: true,
                    VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["ProjectTag"] = "$Project::ProjectTag",
                        ["ProcessedRows"] = proj.RowsVarName,
                    },
                    InputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["RawCode"] = proj.RawCodeCol,
                        ["Amount"] = proj.AmountCol,
                    },
                    OutputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
                    {
                        ["TransformedCode"] = proj.OutCodeCol,
                    });
            }

            sidecar.Scripts[cell.VerifyTaskId] = new VariaScriptBinding(
                Kind: "scriptTask",
                TargetId: cell.VerifyTaskId,
                ProjectName: cell.VerifyVstaProjectName,
                SourcePath: verifyRelPath,
                Tier: "tierA",
                SyncBinaryToSourceDtsx: false,
                IsLinked: false);

            VariaLayoutSerializer.SaveFile(solutionRoot, pkgPath, sidecar);

            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = cell.PackageName,
                RelativePath = cell.PackageName,
                DtsId = pkg.DtsId,
                EntryPoint = true,
            });
        }

        var dtprojPath = Path.Combine(projDir, proj.Name + ".dtproj");
        File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), Utf8NoBom);
        return dtprojPath;
    }

    private static DtsxPackage BuildScriptTaskPackage(MatrixCellSpec cell)
    {
        var pkgBase = Path.GetFileNameWithoutExtension(cell.PackageName);
        var proj = cell.Project;
        var pkg = new DtsxPackage
        {
            ObjectName = pkgBase,
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            VersionGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            LocaleId = 1033,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };

        var seedShort = StripNamespace(proj.SeedVarName);
        var outShort = StripNamespace(proj.OutVarName);
        pkg.Variables.Add(new DtsxVariable
        {
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            Namespace = "User",
            ObjectName = seedShort,
            DataType = 3,
            Value = proj.Seed.ToString(CultureInfo.InvariantCulture),
        });
        pkg.Variables.Add(new DtsxVariable
        {
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            Namespace = "User",
            ObjectName = outShort,
            DataType = 8,
            Value = string.Empty,
        });

        var linkedTask = new DtsxExecutable
        {
            ObjectName = "LinkedMatrixTask",
            DtsId = cell.TargetTaskId,
            RefId = @"Package\LinkedMatrixTask",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
        };
        var linkedProj = new ScriptTaskProject { ProjectName = cell.VstaProjectName };
        linkedProj.ReadOnlyVariables.Add("$Project::ProjectTag");
        linkedProj.ReadOnlyVariables.Add(proj.SeedVarName);
        if (cell.Tier == "tierB")
        {
            linkedProj.ReadOnlyVariables.Add("$Project::ProxyPath");
        }
        linkedProj.ReadWriteVariables.Add(proj.OutVarName);
        linkedProj.ProjectItems.Add(new SsisScriptSourceItem("ScriptMain.cs", "// Placeholder replaced at .ispac build time\n"));
        ScriptTaskProjectCodec.Write(linkedTask, linkedProj, includeBinaries: false);
        pkg.Executables.Add(linkedTask);

        var verifyTask = BuildVerifyExecutable(cell, proj.OutVarName);
        pkg.Executables.Add(verifyTask);

        pkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint
        {
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            RefId = @"Package.PrecedenceConstraints[Constraint]",
            ObjectName = "Constraint",
            From = linkedTask.RefId,
            To = verifyTask.RefId,
            Value = 0,
        });

        return pkg;
    }

    private static DtsxPackage BuildScriptComponentPackage(MatrixCellSpec cell, string defaultInputFile, string defaultOutputFile)
    {
        var pkgBase = Path.GetFileNameWithoutExtension(cell.PackageName);
        var proj = cell.Project;
        var pkg = new DtsxPackage
        {
            ObjectName = pkgBase,
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            VersionGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            LocaleId = 1033,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };

        pkg.Variables.Add(new DtsxVariable
        {
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            Namespace = "User",
            ObjectName = StripNamespace(proj.RowsVarName),
            DataType = 3,
            Value = "0",
        });

        // Flat File Connection Managers (InputCsv & OutputCsv) with dynamic $Project:: expressions.
        var inputConnId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var outputConnId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        pkg.ConnectionManagers.Add(BuildFlatFileConnectionManager(
            objectName: "InputCsv",
            dtsId: inputConnId,
            defaultFilePath: defaultInputFile,
            connectionStringExpression: "@[$Project::InputFile]",
            columnNamesInFirstRow: true,
            columns: [(proj.RawCodeCol, 130, 100), (proj.AmountCol, 3, 0)]));
        pkg.ConnectionManagers.Add(BuildFlatFileConnectionManager(
            objectName: "OutputCsv",
            dtsId: outputConnId,
            defaultFilePath: defaultOutputFile,
            connectionStringExpression: $"@[$Project::OutputDir] + \"\\\\{pkgBase}.csv\"",
            columnNamesInFirstRow: false,
            columns: [(proj.RawCodeCol, 130, 100), (proj.AmountCol, 3, 0), (proj.OutCodeCol, 130, 200)]));

        var dft = new DtsxExecutable
        {
            ObjectName = "MatrixDataFlow",
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            RefId = @"Package\MatrixDataFlow",
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DelayValidation = true,
            DataFlow = BuildDataFlowPipeline(cell, inputConnId, outputConnId),
        };
        pkg.Executables.Add(dft);

        var verifyTask = BuildVerifyExecutable(cell, proj.RowsVarName);
        pkg.Executables.Add(verifyTask);

        pkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint
        {
            DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            RefId = @"Package.PrecedenceConstraints[Constraint]",
            ObjectName = "Constraint",
            From = dft.RefId,
            To = verifyTask.RefId,
            Value = 0,
        });

        return pkg;
    }

    private static ConnectionManagerDocument BuildFlatFileConnectionManager(
        string objectName,
        string dtsId,
        string defaultFilePath,
        string connectionStringExpression,
        bool columnNamesInFirstRow,
        (string Name, int DtsDataType, int MaxWidth)[] columns)
    {
        var dts = SsisNamespaces.Dts;
        var flatFileCols = new XElement(dts + "FlatFileColumns");
        for (var i = 0; i < columns.Length; i++)
        {
            var (name, dataType, maxWidth) = columns[i];
            var delimiter = i == columns.Length - 1 ? "_x000D__x000A_" : "_x002C_";
            var colEl = new XElement(
                dts + "FlatFileColumn",
                new XAttribute(dts + "ColumnType", "Delimited"),
                new XAttribute(dts + "ColumnDelimiter", delimiter),
                new XAttribute(dts + "DataType", dataType.ToString(CultureInfo.InvariantCulture)),
                new XAttribute(dts + "TextQualified", "True"),
                new XAttribute(dts + "ObjectName", name),
                new XAttribute(dts + "DTSID", "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}"),
                new XAttribute(dts + "CreationName", string.Empty));
            if (maxWidth > 0)
            {
                colEl.Add(new XAttribute(dts + "MaximumWidth", maxWidth.ToString(CultureInfo.InvariantCulture)));
            }
            flatFileCols.Add(colEl);
        }

        var inner = new XElement(
            dts + "ConnectionManager",
            new XAttribute(dts + "Format", "Delimited"),
            new XAttribute(dts + "LocaleID", "1033"),
            new XAttribute(dts + "HeaderRowDelimiter", "_x000D__x000A_"),
            new XAttribute(dts + "ColumnNamesInFirstDataRow", columnNamesInFirstRow ? "True" : "False"),
            new XAttribute(dts + "RowDelimiter", string.Empty),
            new XAttribute(dts + "TextQualifier", "_x003C_none_x003E_"),
            new XAttribute(dts + "CodePage", "65001"),
            new XAttribute(dts + "ConnectionString", defaultFilePath),
            flatFileCols);

        var conn = new ConnectionManagerDocument
        {
            ObjectName = objectName,
            DtsId = dtsId,
            RefId = $"Package.ConnectionManagers[{objectName}]",
            CreationName = "FLATFILE",
            DelayValidation = true,
            ConnectionString = defaultFilePath,
            RawObjectData = new XElement(dts + "ObjectData", inner),
        };
        conn.PropertyExpressions.Add(new SsisPropertyExpression("ConnectionString", connectionStringExpression));
        return conn;
    }

    private static DtsxDataFlowPipeline BuildDataFlowPipeline(MatrixCellSpec cell, string inputConnId, string outputConnId)
    {
        _ = inputConnId;
        _ = outputConnId;
        var proj = cell.Project;
        var pipeline = new DtsxDataFlowPipeline { Version = "1" };

        var srcRef = @"Package\MatrixDataFlow\Flat File Source";
        var srcOutRef = srcRef + ".Outputs[Flat File Source Output]";
        var srcErrRef = srcRef + ".Outputs[Flat File Source Error Output]";
        var rawColLineage = $"{srcOutRef}.Columns[{proj.RawCodeCol}]";
        var amtColLineage = $"{srcOutRef}.Columns[{proj.AmountCol}]";
        var rawExtRef = $"{srcOutRef}.ExternalColumns[{proj.RawCodeCol}]";
        var amtExtRef = $"{srcOutRef}.ExternalColumns[{proj.AmountCol}]";

        var scRef = cell.TargetRefId;
        var scInRef = scRef + ".Inputs[Input 0]";
        var scOutRef = scRef + ".Outputs[Output 0]";
        var outColLineage = $"{scOutRef}.Columns[{proj.OutCodeCol}]";

        var dstRef = @"Package\MatrixDataFlow\Flat File Destination";
        var dstInRef = dstRef + ".Inputs[Flat File Destination Input]";
        var dstRawExtRef = $"{dstInRef}.ExternalColumns[{proj.RawCodeCol}]";
        var dstAmtExtRef = $"{dstInRef}.ExternalColumns[{proj.AmountCol}]";
        var dstOutExtRef = $"{dstInRef}.ExternalColumns[{proj.OutCodeCol}]";

        // 1. Flat File Source (Format 8 refId-based lineage & externalMetadataColumnId)
        var src = new DtsxPipelineComponent
        {
            RefId = srcRef,
            ComponentClassId = "Microsoft.FlatFileSource",
            Name = "Flat File Source",
            Version = "1",
        };
        src.UnknownAttributes["usesDispositions"] = "true";
        src.UnknownAttributes["localeId"] = "1033";
        src.Properties.Add(new DtsxComponentProperty { Name = "RetainNulls", DataType = "System.Boolean", Value = "true" });
        src.Properties.Add(new DtsxComponentProperty { Name = "FileNameColumnName", DataType = "System.String", Value = string.Empty });
        src.Connections.Add(new DtsxComponentConnection
        {
            RefId = srcRef + ".Connections[FlatFileConnection]",
            Name = "FlatFileConnection",
            ConnectionManagerId = "Package.ConnectionManagers[InputCsv]",
            ConnectionManagerRefId = "Package.ConnectionManagers[InputCsv]",
        });
        var srcOut = new DtsxComponentOutput
        {
            RefId = srcOutRef,
            Name = "Flat File Source Output",
        };
        var rawOutCol = new DtsxPipelineColumn
        {
            RefId = rawColLineage,
            Name = proj.RawCodeCol,
            LineageId = rawColLineage,
            DataType = "wstr",
            Length = 100,
            ExternalMetadataColumnId = rawExtRef,
        };
        rawOutCol.UnknownAttributes["errorOrTruncationOperation"] = "Conversion";
        rawOutCol.UnknownAttributes["errorRowDisposition"] = "FailComponent";
        rawOutCol.UnknownAttributes["truncationRowDisposition"] = "FailComponent";
        rawOutCol.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false"),
            new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "UseBinaryFormat"), "false")));
        srcOut.OutputColumns.Add(rawOutCol);

        var amtOutCol = new DtsxPipelineColumn
        {
            RefId = amtColLineage,
            Name = proj.AmountCol,
            LineageId = amtColLineage,
            DataType = "i4",
            ExternalMetadataColumnId = amtExtRef,
        };
        amtOutCol.UnknownAttributes["errorOrTruncationOperation"] = "Conversion";
        amtOutCol.UnknownAttributes["errorRowDisposition"] = "FailComponent";
        amtOutCol.UnknownAttributes["truncationRowDisposition"] = "FailComponent";
        amtOutCol.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false"),
            new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "UseBinaryFormat"), "false")));
        srcOut.OutputColumns.Add(amtOutCol);

        srcOut.ExternalMetadataColumns.Add(new DtsxPipelineColumn
        {
            RefId = rawExtRef,
            Name = proj.RawCodeCol,
            DataType = "wstr",
            Length = 100,
        });
        srcOut.ExternalMetadataColumns.Add(new DtsxPipelineColumn
        {
            RefId = amtExtRef,
            Name = proj.AmountCol,
            DataType = "i4",
        });
        src.Outputs.Add(srcOut);

        var srcErrOut = new DtsxComponentOutput
        {
            RefId = srcErrRef,
            Name = "Flat File Source Error Output",
            IsErrorOut = true,
        };
        srcErrOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = srcErrRef + ".Columns[Flat File Source Error Output Column]", Name = "Flat File Source Error Output Column", LineageId = srcErrRef + ".Columns[Flat File Source Error Output Column]", DataType = "text", CodePage = 65001 });
        srcErrOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = srcErrRef + ".Columns[ErrorCode]", Name = "ErrorCode", LineageId = srcErrRef + ".Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        srcErrOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = srcErrRef + ".Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = srcErrRef + ".Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });
        src.Outputs.Add(srcErrOut);
        pipeline.Components.Add(src);

        // 2. Linked Script Component (Synchronous Transform)
        var scriptComp = new DtsxPipelineComponent
        {
            RefId = scRef,
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Name = "LinkedMatrixTransform",
            Version = "14",
        };
        var scInput = new DtsxComponentInput
        {
            RefId = scInRef,
            Name = "Input 0",
            HasSideEffects = true,
        };
        scInput.InputColumns.Add(new DtsxPipelineColumn
        {
            RefId = $"{scInRef}.Columns[{proj.RawCodeCol}]",
            Name = proj.RawCodeCol,
            CachedName = proj.RawCodeCol,
            LineageId = rawColLineage,
            UsageType = "readOnly",
            UnknownAttributes = { ["cachedDataType"] = "wstr", ["cachedLength"] = "100" },
        });
        scInput.InputColumns.Add(new DtsxPipelineColumn
        {
            RefId = $"{scInRef}.Columns[{proj.AmountCol}]",
            Name = proj.AmountCol,
            CachedName = proj.AmountCol,
            LineageId = amtColLineage,
            UsageType = "readOnly",
            UnknownAttributes = { ["cachedDataType"] = "i4" },
        });
        scriptComp.Inputs.Add(scInput);

        var scOutput = new DtsxComponentOutput
        {
            RefId = scOutRef,
            Name = "Output 0",
            SynchronousInputId = scInRef,
        };
        scOutput.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = outColLineage,
            Name = proj.OutCodeCol,
            LineageId = outColLineage,
            DataType = "wstr",
            Length = 200,
        });
        scriptComp.Outputs.Add(scOutput);

        var scProj = new ScriptComponentProject { VstaProjectName = cell.VstaProjectName };
        scProj.ReadOnlyVariables.Add("$Project::ProjectTag");
        if (cell.Tier == "tierB")
        {
            scProj.ReadOnlyVariables.Add("$Project::ProxyPath");
        }
        scProj.ReadWriteVariables.Add(proj.RowsVarName);
        scProj.SourceItems.Add(new SsisScriptSourceItem("main.cs", "// Placeholder replaced at .ispac build time\n"));
        ScriptComponentCodec.Write(scriptComp, scProj, includeBinaries: false);
        pipeline.Components.Add(scriptComp);

        // 3. Flat File Destination
        var dst = new DtsxPipelineComponent
        {
            RefId = dstRef,
            ComponentClassId = "Microsoft.FlatFileDestination",
            Name = "Flat File Destination",
            Version = "1",
        };
        dst.UnknownAttributes["localeId"] = "1033";
        dst.Properties.Add(new DtsxComponentProperty { Name = "Overwrite", DataType = "System.Boolean", Value = "true" });
        dst.Properties.Add(new DtsxComponentProperty { Name = "Header", DataType = "System.String", Value = string.Empty });
        dst.Properties.Add(new DtsxComponentProperty { Name = "EscapeQualifier", DataType = "System.Boolean", Value = "false" });
        dst.Connections.Add(new DtsxComponentConnection
        {
            RefId = dstRef + ".Connections[FlatFileConnection]",
            Name = "FlatFileConnection",
            ConnectionManagerId = "Package.ConnectionManagers[OutputCsv]",
            ConnectionManagerRefId = "Package.ConnectionManagers[OutputCsv]",
        });
        var dstIn = new DtsxComponentInput
        {
            RefId = dstInRef,
            Name = "Flat File Destination Input",
            HasSideEffects = true,
        };
        dstIn.InputColumns.Add(new DtsxPipelineColumn
        {
            RefId = $"{dstInRef}.Columns[{proj.RawCodeCol}]",
            CachedName = proj.RawCodeCol,
            LineageId = rawColLineage,
            ExternalMetadataColumnId = dstRawExtRef,
            UnknownAttributes = { ["cachedDataType"] = "wstr", ["cachedLength"] = "100" },
        });
        dstIn.InputColumns.Add(new DtsxPipelineColumn
        {
            RefId = $"{dstInRef}.Columns[{proj.AmountCol}]",
            CachedName = proj.AmountCol,
            LineageId = amtColLineage,
            ExternalMetadataColumnId = dstAmtExtRef,
            UnknownAttributes = { ["cachedDataType"] = "i4" },
        });
        dstIn.InputColumns.Add(new DtsxPipelineColumn
        {
            RefId = $"{dstInRef}.Columns[{proj.OutCodeCol}]",
            CachedName = proj.OutCodeCol,
            LineageId = outColLineage,
            ExternalMetadataColumnId = dstOutExtRef,
            UnknownAttributes = { ["cachedDataType"] = "wstr", ["cachedLength"] = "200" },
        });
        dstIn.ExternalMetadataColumns.Add(new DtsxPipelineColumn
        {
            RefId = dstRawExtRef,
            Name = proj.RawCodeCol,
            DataType = "wstr",
            Length = 100,
        });
        dstIn.ExternalMetadataColumns.Add(new DtsxPipelineColumn
        {
            RefId = dstAmtExtRef,
            Name = proj.AmountCol,
            DataType = "i4",
        });
        dstIn.ExternalMetadataColumns.Add(new DtsxPipelineColumn
        {
            RefId = dstOutExtRef,
            Name = proj.OutCodeCol,
            DataType = "wstr",
            Length = 200,
        });
        dst.Inputs.Add(dstIn);
        pipeline.Components.Add(dst);

        pipeline.Paths.Add(new DtsxPipelinePath
        {
            RefId = @"Package\MatrixDataFlow.Paths[SourceToScript]",
            Name = "SourceToScript",
            StartId = srcOutRef,
            EndId = scInRef,
        });
        pipeline.Paths.Add(new DtsxPipelinePath
        {
            RefId = @"Package\MatrixDataFlow.Paths[ScriptToDest]",
            Name = "ScriptToDest",
            StartId = scOutRef,
            EndId = dstInRef,
        });

        return pipeline;
    }

    private static DtsxExecutable BuildVerifyExecutable(MatrixCellSpec cell, string varToVerify)
    {
        var task = new DtsxExecutable
        {
            ObjectName = "VerifyOutput",
            DtsId = cell.VerifyTaskId,
            RefId = @"Package\VerifyOutput",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
        };
        var proj = new ScriptTaskProject { ProjectName = cell.VerifyVstaProjectName };
        proj.ReadOnlyVariables.Add("$Project::OutputDir");
        proj.ReadOnlyVariables.Add(varToVerify);
        proj.ProjectItems.Add(new SsisScriptSourceItem("ScriptMain.cs", "// Placeholder replaced at .ispac build time\n"));
        ScriptTaskProjectCodec.Write(task, proj, includeBinaries: false);
        return task;
    }

    private static void WriteVerifyHelperScript(string solutionRoot, string relativeDir, MatrixCellSpec cell, SsisTargetServerVersion targetVersion)
    {
        var dir = Path.Combine(solutionRoot, relativeDir.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(dir);
        var pkgBase = Path.GetFileNameWithoutExtension(cell.PackageName);
        var varName = cell.Kind == "scriptTask" ? cell.Project.OutVarName : cell.Project.RowsVarName;
        var outFileName = cell.Kind == "scriptTask" ? $"{pkgBase}.out.txt" : $"{pkgBase}.rows.txt";
        var markerPrefix = cell.Kind == "scriptTask" ? "MATRIX_OUT=" : "MATRIX_ROWS=";

        var code = $$"""
            #nullable disable
            using System;
            using System.Globalization;
            using System.IO;
            using System.Text;
            using Microsoft.SqlServer.Dts.Runtime;
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;

            namespace {{cell.VerifyVstaProjectName}}
            {
                [SSISScriptTaskEntryPointAttribute]
                public partial class ScriptMain : VSTARTScriptObjectModelBase
                {
                    public void Main()
                    {
                        var outDir = Convert.ToString(Dts.Variables["$Project::OutputDir"].Value, CultureInfo.InvariantCulture);
                        var val = Convert.ToString(Dts.Variables["{{varName}}"].Value, CultureInfo.InvariantCulture) ?? string.Empty;
                        Directory.CreateDirectory(outDir);
                        File.WriteAllText(Path.Combine(outDir, "{{outFileName}}"), val, new UTF8Encoding(false));
                        var fireAgain = true;
                        Dts.Events.FireInformation(0, "VariaMatrixVerify", "{{markerPrefix}}" + val, string.Empty, 0, ref fireAgain);
                        Dts.TaskResult = (int)DTSExecResult.Success;
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n";

        File.WriteAllText(Path.Combine(dir, "ScriptMain.cs"), code, Utf8NoBom);
        var manifest = new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = false,
            VstaProjectName = cell.VerifyVstaProjectName,
            TargetServerVersion = targetVersion.ToDtprojString(),
            Language = "CSharp",
            Tier = "tierA",
        };
        manifest.ReadOnlyVariables.Add("$Project::OutputDir");
        manifest.ReadOnlyVariables.Add(varName);
        File.WriteAllText(Path.Combine(dir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest), Utf8NoBom);
    }

    private static (bool Verified, string Summary) VerifyCellOutputs(MatrixCellSpec cell, string outputDir, string eventOrStdoutText)
    {
        var pkgBase = Path.GetFileNameWithoutExtension(cell.PackageName);
        if (cell.Kind == "scriptTask")
        {
            var outFile = Path.Combine(outputDir, $"{pkgBase}.out.txt");
            var expected = cell.ExpectedTaskOutput;
            var fileVal = File.Exists(outFile) ? File.ReadAllText(outFile, Utf8NoBom).Trim() : "<missing>";
            var markerOk = eventOrStdoutText.Contains("MATRIX_OUT=" + expected, StringComparison.Ordinal);
            return (fileVal == expected && markerOk, fileVal);
        }
        else
        {
            var rowsFile = Path.Combine(outputDir, $"{pkgBase}.rows.txt");
            var csvFile = Path.Combine(outputDir, $"{pkgBase}.csv");
            var expectedRows = cell.ExpectedRowCount.ToString(CultureInfo.InvariantCulture);
            var rowsVal = File.Exists(rowsFile) ? File.ReadAllText(rowsFile, Utf8NoBom).Trim() : "<missing>";
            var markerOk = eventOrStdoutText.Contains("MATRIX_ROWS=" + expectedRows, StringComparison.Ordinal);
            var actualLines = File.Exists(csvFile)
                ? File.ReadAllText(csvFile, Utf8NoBom)
                    .Replace("\r\n", "\n")
                    .Split('\n', StringSplitOptions.RemoveEmptyEntries)
                : [];
            var csvMatches = actualLines.SequenceEqual(cell.ExpectedCsvRows, StringComparer.Ordinal);
            var summary = $"rows={rowsVal}; csv=[{string.Join(" | ", actualLines)}]";
            return (rowsVal == expectedRows && markerOk && csvMatches, summary);
        }
    }

    private static async Task RunAllCellsOnSsisHostSidecarAsync(
        string ssisHostExe,
        Dictionary<string, string> ispacPaths,
        string targetBand,
        List<MatrixCellSpec> cells,
        string hostOutDir,
        Action<bool, string> check,
        Dictionary<string, (bool Ok, string Summary)> hostPassMap,
        JsonSerializerOptions json)
    {
        using var proc = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = ssisHostExe,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            },
        };
        check(proc.Start(), "started Varia.SsisHost.exe for Protocol v2 live matrix verification");

        var stderrTask = proc.StandardError.ReadToEndAsync();
        var stdin = proc.StandardInput.BaseStream;
        var stdout = proc.StandardOutput.BaseStream;
        var reader = new FrameReader(stdout, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        try
        {
            uint nextId = 1;

            void SendFrame(FrameKind kind, uint id, uint arg, object? payload)
            {
                var body = payload is null ? Array.Empty<byte>() : JsonBridge.Encode(payload, json);
                var bytes = Frames.Encode(kind, id, arg, body);
                stdin.Write(bytes, 0, bytes.Length);
                stdin.Flush();
            }

            (JsonElement Result, List<string> Logs) CallRpc(string method, object parameters, uint deadlineMs = 120_000)
            {
                var reqId = nextId++;
                SendFrame(FrameKind.Request, reqId, deadlineMs, new Dictionary<string, object?>
                {
                    ["method"] = method,
                    ["params"] = parameters,
                });
                var logs = new List<string>();
                while (true)
                {
                    var frame = reader.Read() ?? throw new InvalidOperationException($"Varia.SsisHost.exe closed stdout while awaiting {method}.");
                    if (frame.Header.Kind == FrameKind.Event && frame.Header.Id == reqId)
                    {
                        var ev = JsonBridge.ParseControl(frame.Body);
                        if (ev.ValueKind == JsonValueKind.Object
                            && ev.TryGetProperty("type", out var typeProp)
                            && typeProp.GetString() == "execution.log"
                            && ev.TryGetProperty("entries", out var entries)
                            && entries.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var entry in entries.EnumerateArray())
                            {
                                if (entry.TryGetProperty("message", out var msg))
                                {
                                    logs.Add(msg.GetString() ?? string.Empty);
                                }
                            }
                        }
                        continue;
                    }
                    if (frame.Header.Kind == FrameKind.Response && frame.Header.Id == reqId)
                    {
                        var resp = JsonBridge.ParseControl(frame.Body);
                        if (resp.TryGetProperty("error", out var err))
                        {
                            throw new InvalidOperationException($"Varia.SsisHost RPC '{method}' failed: {err.GetRawText()}");
                        }
                        return (resp.GetProperty("result"), logs);
                    }
                }
            }

            // HELLO handshake
            SendFrame(FrameKind.Hello, 0, 0, new Dictionary<string, object?>
            {
                ["versions"] = new[] { 2, 2 },
                ["generation"] = 1,
                ["maxFrameBytes"] = ProtocolLimits.ResponseBody,
                ["app"] = "varia-matrix-live",
            });
            var hello = reader.Read();
            check(hello is { Header.Kind: FrameKind.Hello }, "Varia.SsisHost.exe answered Protocol v2 HELLO");

            // Pre-read both .ispac archives in memory; ExecutionRunHandler consumes & zeroes each stageId per run.
            var ispacBytesByProject = new Dictionary<string, (byte[] Bytes, string Sha256)>(StringComparer.Ordinal);
            foreach (var (projName, ispacPath) in ispacPaths)
            {
                var bytes = File.ReadAllBytes(ispacPath);
                var sha256 = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
                ispacBytesByProject[projName] = (bytes, sha256);
            }

            string StageIspac(string projName)
            {
                var (bytes, sha256) = ispacBytesByProject[projName];
                const int chunkSize = 1024 * 1024;
                var chunkCount = Math.Max(1, (bytes.Length + chunkSize - 1) / chunkSize);

                var (beginRes, _) = CallRpc("ssisHost.stage.begin", new Dictionary<string, object?>
                {
                    ["kind"] = "project",
                    ["totalBytes"] = bytes.Length,
                    ["expectedChunks"] = chunkCount,
                    ["targetBand"] = targetBand,
                });
                var stageId = beginRes.GetProperty("stageId").GetString()!;

                for (var i = 0; i < chunkCount; i++)
                {
                    var offset = i * chunkSize;
                    var len = Math.Min(chunkSize, bytes.Length - offset);
                    CallRpc("ssisHost.stage.chunk", new Dictionary<string, object?>
                    {
                        ["stageId"] = stageId,
                        ["index"] = i,
                        ["dataBase64"] = Convert.ToBase64String(bytes, offset, len),
                    });
                }

                CallRpc("ssisHost.stage.commit", new Dictionary<string, object?>
                {
                    ["stageId"] = stageId,
                    ["sha256"] = sha256,
                });
                return stageId;
            }

            // Execute all 12 packages through ExecutionRunHandler (`kind: "project"`).
            foreach (var cell in cells)
            {
                var key = $"{cell.Project.Name}/{cell.PackageName}";
                var stageId = StageIspac(cell.Project.Name);
                var (execRes, logs) = CallRpc("ssisHost.exec.run", new Dictionary<string, object?>
                {
                    ["trusted"] = true,
                    ["runId"] = "matrix-" + Guid.NewGuid().ToString("N")[..12],
                    ["kind"] = "project",
                    ["scope"] = "package",
                    ["stageId"] = stageId,
                    ["packageEntryName"] = cell.PackageName,
                    ["targetBand"] = targetBand,
                });

                var status = execRes.TryGetProperty("status", out var st) ? st.GetString() : null;
                var okProp = execRes.TryGetProperty("ok", out var okEl) && okEl.GetBoolean();
                var msg = execRes.TryGetProperty("message", out var msgEl) ? msgEl.GetString() : null;
                var combinedLogs = string.Join("\n", logs);
                var (verified, summary) = VerifyCellOutputs(cell, hostOutDir, combinedLogs);
                var ok = okProp && status == "succeeded" && verified;
                check(ok, $"Varia.SsisHost {key} ({cell.TierLabel} {cell.Kind}) status={status} output=({summary}) msg={msg} logs={TrimForDiagnostic(combinedLogs)}");
                hostPassMap[key] = (ok, summary);
            }

            stdin.Close();
            var exited = proc.WaitForExit(10_000);
            if (!exited)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                proc.WaitForExit(5_000);
            }
            var exitCode = exited ? proc.ExitCode : -1;
            var stderrCompleted = await Task.WhenAny(stderrTask, Task.Delay(5_000)) == stderrTask;
            var stderrText = stderrCompleted ? await stderrTask : "<stderr read timed out>";
            check(exited && exitCode == 0,
                $"Varia.SsisHost.exe exited cleanly after 12/12 runs (exited={exited}, exit={exitCode}, stderr={TrimForDiagnostic(stderrText)})");
        }
        finally
        {
            try { stdin.Close(); } catch { }
            if (!proc.HasExited)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                try { proc.WaitForExit(5_000); } catch { }
            }
        }
    }

    private static async Task<(int Status, long ExecutionId, string EventText)> ExecuteSsisDbPackageAsync(
        Func<string, string, Task<SqlRun>> sql,
        string folderName,
        string projectName,
        string packageName,
        string outputDir)
    {
        var tsql = $"""
            DECLARE @exec_id bigint;
            EXEC [catalog].[create_execution]
                @package_name = N'{EscapeSqlLiteral(packageName)}',
                @execution_id = @exec_id OUTPUT,
                @folder_name = N'{EscapeSqlLiteral(folderName)}',
                @project_name = N'{EscapeSqlLiteral(projectName)}',
                @use32bitruntime = False,
                @reference_id = NULL;
            DECLARE @sync sql_variant = CAST(1 AS bit);
            EXEC [catalog].[set_execution_parameter_value]
                @execution_id = @exec_id,
                @object_type = 50,
                @parameter_name = N'SYNCHRONIZED',
                @parameter_value = @sync;
            DECLARE @out_dir sql_variant = CAST(N'{EscapeSqlLiteral(outputDir)}' AS nvarchar(4000));
            EXEC [catalog].[set_execution_parameter_value]
                @execution_id = @exec_id,
                @object_type = 20,
                @parameter_name = N'OutputDir',
                @parameter_value = @out_dir;
            EXEC [catalog].[start_execution] @execution_id = @exec_id;
            SELECT @exec_id AS execution_id, [status] FROM [catalog].[executions] WHERE [execution_id] = @exec_id;
            SELECT [message_type], [message] FROM [catalog].[event_messages]
            WHERE [operation_id] = @exec_id AND ([message_type] IN (70, 120, 130) OR [message] LIKE N'%MATRIX_%')
            ORDER BY [event_message_id];
            """;

        var run = await sql(tsql, "SSISDB");
        if (run.Status != "completed" || run.Sets.Count == 0 || run.Sets[0].Count == 0)
        {
            return (-1, -1, run.Error ?? "SSISDB execution query failed");
        }

        var execId = long.Parse(run.Sets[0][0][0] ?? "-1", CultureInfo.InvariantCulture);
        var status = int.Parse(run.Sets[0][0][1] ?? "-1", CultureInfo.InvariantCulture);
        var events = new StringBuilder();
        if (run.Sets.Count > 1)
        {
            foreach (var row in run.Sets[1])
            {
                events.Append('[').Append(row[0]).Append("] ").AppendLine(row[1]);
            }
        }
        return (status, execId, events.ToString());
    }

    private static void ExportMatrixForHostTests(
        string exportManifestPath,
        Dictionary<string, string> ispacPaths,
        string proxyBinDir,
        string inputDir,
        string targetBand,
        List<MatrixCellSpec> cells)
    {
        var exportDir = Path.GetDirectoryName(Path.GetFullPath(exportManifestPath))!;
        Directory.CreateDirectory(exportDir);

        var exportedIspacs = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (projName, srcPath) in ispacPaths)
        {
            var dest = Path.Combine(exportDir, projName + ".ispac");
            File.Copy(srcPath, dest, overwrite: true);
            exportedIspacs[projName] = dest;
        }

        var exportedProxy = Path.Combine(exportDir, "proxy-bin");
        CopyDirectoryContents(proxyBinDir, exportedProxy);
        var exportedInput = Path.Combine(exportDir, "input");
        CopyDirectoryContents(inputDir, exportedInput);

        // Also point the live manifest at the original paths inside Project.params? Wait:
        // Project.params inside the .ispac already points $Project::ProxyPath to proxyBinDir and InputFile to inputDir,
        // which would be deleted in finally! So for host tests we copy the .ispac only when we keep a separate temp
        // or we write a manifest describing the cells and let SsisScriptMatrixHostChecks run against its own copy.
        // Wait: because Project.params embeds absolute paths for ProxyPath/InputFile/OutputDir, we patch Project.params
        // inside the exported .ispac zip to point at exportedProxy / exportedInput / exportedOut!
        var exportedOut = Path.Combine(exportDir, "out-host-tests");
        Directory.CreateDirectory(exportedOut);
        foreach (var (projName, ispacPath) in exportedIspacs)
        {
            RewriteExportedIspacProjectParams(ispacPath, exportedProxy, exportedInput, exportedOut);
        }

        var root = new XElement(
            "MatrixHostManifest",
            new XAttribute("targetBand", targetBand),
            new XAttribute("outputDir", exportedOut),
            new XElement(
                "Ispacs",
                exportedIspacs.Select(kv => new XElement("Ispac", new XAttribute("project", kv.Key), new XAttribute("path", kv.Value)))),
            new XElement(
                "Cells",
                cells.Select(c =>
                {
                    var el = new XElement(
                        "Cell",
                        new XAttribute("projectName", c.Project.Name),
                        new XAttribute("tierLabel", c.TierLabel),
                        new XAttribute("kind", c.Kind),
                        new XAttribute("packageName", c.PackageName));
                    if (c.Kind == "scriptTask")
                    {
                        el.Add(new XAttribute("expectedTaskOutput", c.ExpectedTaskOutput));
                    }
                    else
                    {
                        el.Add(new XAttribute("expectedRowCount", c.ExpectedRowCount.ToString(CultureInfo.InvariantCulture)));
                        foreach (var row in c.ExpectedCsvRows)
                        {
                            el.Add(new XElement("ExpectedCsvRow", row));
                        }
                    }
                    return el;
                })));
        File.WriteAllText(exportManifestPath, new XDocument(root).ToString(), Utf8NoBom);
    }

    private static void RewriteExportedIspacProjectParams(string ispacPath, string proxyDir, string inputDir, string outDir)
    {
        using var zip = System.IO.Compression.ZipFile.Open(ispacPath, System.IO.Compression.ZipArchiveMode.Update);
        var entry = zip.GetEntry("Project.params");
        if (entry is null) return;
        string xml;
        using (var reader = new StreamReader(entry.Open(), Encoding.UTF8))
        {
            xml = reader.ReadToEnd();
        }
        var doc = ProjectParamsSerializer.Parse(xml);
        foreach (var p in doc.Parameters)
        {
            if (p.Name == "ProxyPath") p.Value = proxyDir;
            else if (p.Name == "OutputDir") p.Value = outDir;
            else if (p.Name == "InputFile" && !string.IsNullOrEmpty(p.Value)) p.Value = Path.Combine(inputDir, Path.GetFileName(p.Value));
        }
        entry.Delete();
        var updated = zip.CreateEntry("Project.params", System.IO.Compression.CompressionLevel.Optimal);
        using var writer = new StreamWriter(updated.Open(), Utf8NoBom);
        writer.Write(ProjectParamsSerializer.Write(doc));
    }

    private static (int ExitCode, string Stdout, string Stderr) RunDtExec(string dtExecPath, string ispacPath, string packageName)
    {
        var psi = new ProcessStartInfo
        {
            FileName = dtExecPath,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("/Proj");
        psi.ArgumentList.Add(ispacPath);
        psi.ArgumentList.Add("/Pack");
        psi.ArgumentList.Add(packageName);
        psi.ArgumentList.Add("/Rep");
        psi.ArgumentList.Add("EWIP");
        return RunProcess(psi, TimeSpan.FromMinutes(2), $"DTExec {packageName}");
    }

    private static void RunDotnetBuild(string csprojPath, string nugetConfigPath, string label)
    {
        var psi = new ProcessStartInfo
        {
            FileName = "dotnet",
            WorkingDirectory = Path.GetDirectoryName(csprojPath)!,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("build");
        psi.ArgumentList.Add(csprojPath);
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add("Release");
        psi.ArgumentList.Add("--nologo");
        psi.ArgumentList.Add($"-p:RestoreConfigFile={nugetConfigPath}");
        var (code, stdout, stderr) = RunProcess(psi, TimeSpan.FromMinutes(3), label);
        if (code != 0)
        {
            throw new InvalidOperationException($"{label} failed (exit {code}):\n{stdout}\n{stderr}");
        }
    }

    private static void RunDotnetPublishSelfContained(string csprojPath, string nugetConfigPath, string publishDir, string label)
    {
        var psi = new ProcessStartInfo
        {
            FileName = "dotnet",
            WorkingDirectory = Path.GetDirectoryName(csprojPath)!,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("publish");
        psi.ArgumentList.Add(csprojPath);
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add("Release");
        psi.ArgumentList.Add("-r");
        psi.ArgumentList.Add(TierBProjectStager.SelfContainedRuntimeIdentifier);
        psi.ArgumentList.Add("--self-contained");
        psi.ArgumentList.Add("true");
        psi.ArgumentList.Add("-p:PublishSingleFile=true");
        psi.ArgumentList.Add("-p:IncludeNativeLibrariesForSelfExtract=true");
        psi.ArgumentList.Add("--nologo");
        psi.ArgumentList.Add($"-p:RestoreConfigFile={nugetConfigPath}");
        psi.ArgumentList.Add("-o");
        psi.ArgumentList.Add(publishDir);
        var (code, stdout, stderr) = RunProcess(psi, TimeSpan.FromMinutes(5), label);
        if (code != 0)
        {
            throw new InvalidOperationException($"{label} failed (exit {code}):\n{stdout}\n{stderr}");
        }
    }

    private static (int ExitCode, string Stdout, string Stderr) RunProcess(ProcessStartInfo psi, TimeSpan timeout, string label)
    {
        using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start process for {label}.");
        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();
        if (!proc.WaitForExit((int)timeout.TotalMilliseconds))
        {
            try { proc.Kill(entireProcessTree: true); } catch { }
            throw new TimeoutException($"{label} timed out after {timeout.TotalSeconds:F0} s.");
        }
        return (proc.ExitCode, stdoutTask.GetAwaiter().GetResult(), stderrTask.GetAwaiter().GetResult());
    }

    private static string EnsureBundledTierBSdk(string repoRoot, string tempRoot)
    {
        var envDir = Environment.GetEnvironmentVariable("VARIA_TEST_SSIS_SDK_DIR");
        var candidates = new[]
        {
            envDir,
            Path.Combine(repoRoot, "artifacts", "ssis-sdk"),
            Path.Combine(repoRoot, "resources", "ssis-sdk"),
        };
        foreach (var dir in candidates)
        {
            if (!string.IsNullOrWhiteSpace(dir)
                && File.Exists(Path.Combine(dir, TierBProjectStager.SdkPackageFileName))
                && File.Exists(Path.Combine(dir, TierBProjectStager.ProxyShimFileName)))
            {
                return dir!;
            }
        }

        // Build SDK assets on demand into tempRoot/sdk via scripts/build-ssis-sdk.mjs.
        var outDir = Path.Combine(tempRoot, "sdk");
        var psi = new ProcessStartInfo
        {
            FileName = "node",
            WorkingDirectory = repoRoot,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(Path.Combine(repoRoot, "scripts", "build-ssis-sdk.mjs"));
        psi.ArgumentList.Add("--configuration");
        psi.ArgumentList.Add("Release");
        psi.ArgumentList.Add("--output");
        psi.ArgumentList.Add(outDir);
        var (code, stdout, stderr) = RunProcess(psi, TimeSpan.FromMinutes(3), "build-ssis-sdk.mjs");
        if (code != 0)
        {
            throw new InvalidOperationException($"build-ssis-sdk.mjs failed (exit {code}):\n{stdout}\n{stderr}");
        }
        return outDir;
    }

    private static string EnsureSsisHostExecutable(string repoRoot)
    {
        var envExe = Environment.GetEnvironmentVariable("VARIA_TEST_SSIS_HOST_EXE");
        var candidates = new[]
        {
            envExe,
            Path.Combine(repoRoot, "backend", "Varia.SsisHost", "bin", "Release", "net48", "Varia.SsisHost.exe"),
            Path.Combine(repoRoot, "backend", "Varia.SsisHost", "bin", "Debug", "net48", "Varia.SsisHost.exe"),
        };
        foreach (var path in candidates)
        {
            if (!string.IsNullOrWhiteSpace(path) && File.Exists(path)) return path!;
        }

        var psi = new ProcessStartInfo
        {
            FileName = "dotnet",
            WorkingDirectory = repoRoot,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("build");
        psi.ArgumentList.Add(Path.Combine(repoRoot, "backend", "Varia.SsisHost", "Varia.SsisHost.csproj"));
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add("Release");
        psi.ArgumentList.Add("--nologo");
        var (code, stdout, stderr) = RunProcess(psi, TimeSpan.FromMinutes(3), "build Varia.SsisHost");
        if (code != 0)
        {
            throw new InvalidOperationException($"Building Varia.SsisHost failed (exit {code}):\n{stdout}\n{stderr}");
        }
        return Path.Combine(repoRoot, "backend", "Varia.SsisHost", "bin", "Release", "net48", "Varia.SsisHost.exe");
    }

    private static string? ResolveDtExecPath(int majorVer)
    {
        var orderedBands = majorVer switch
        {
            >= 17 => new[] { "170", "160", "150" },
            16 => new[] { "160", "170", "150" },
            _ => new[] { "150", "160", "170" },
        };
        var progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        foreach (var band in orderedBands)
        {
            var candidate = Path.Combine(progFiles, "Microsoft SQL Server", band, "DTS", "Binn", "DTExec.exe");
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "package.json"))
                && Directory.Exists(Path.Combine(dir.FullName, "backend")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        return Directory.GetCurrentDirectory();
    }

    private static void CopyWorkerFilesToProxyDir(string workerOutputDir, string proxyBinDir)
    {
        foreach (var file in Directory.EnumerateFiles(workerOutputDir, "*", SearchOption.TopDirectoryOnly))
        {
            var name = Path.GetFileName(file);
            if (name.EndsWith(".pdb", StringComparison.OrdinalIgnoreCase)) continue;
            File.Copy(file, Path.Combine(proxyBinDir, name), overwrite: true);
        }
    }

    private static void CopyDirectoryContents(string sourceDir, string targetDir)
    {
        Directory.CreateDirectory(targetDir);
        foreach (var file in Directory.EnumerateFiles(sourceDir, "*", SearchOption.TopDirectoryOnly))
        {
            File.Copy(file, Path.Combine(targetDir, Path.GetFileName(file)), overwrite: true);
        }
    }

    private static string ComputeFileSha256(string path) =>
        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();

    private static string StripNamespace(string qualified)
    {
        var idx = qualified.IndexOf("::", StringComparison.Ordinal);
        return idx >= 0 ? qualified[(idx + 2)..] : qualified;
    }

    private static string EscapeSqlLiteral(string value) => value.Replace("'", "''", StringComparison.Ordinal);

    private static string TrimForDiagnostic(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return string.Empty;
        var flat = text.Replace("\r", " ").Replace("\n", " | ").Trim();
        return flat.Length <= 2500 ? flat : flat[..2500] + "...";
    }

    private static void DeleteDirectoryWithRetry(string path)
    {
        if (!Directory.Exists(path)) return;
        for (var attempt = 0; attempt < 5; attempt++)
        {
            try
            {
                Directory.Delete(path, recursive: true);
                return;
            }
            catch (IOException) when (attempt < 4)
            {
                Thread.Sleep(250);
            }
            catch (UnauthorizedAccessException) when (attempt < 4)
            {
                Thread.Sleep(250);
            }
        }
    }
}
