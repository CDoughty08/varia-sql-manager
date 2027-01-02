using System.Reflection;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Scripts;

public sealed record TierBSharedLibraryInfo(
    string SourceRelativePath,
    string AssemblyName,
    string TargetFramework,
    string StagedProjectPath,
    int SourceFileCount);

public sealed record TierBStagingRequest(
    string SolutionRoot,
    string StagingRoot,
    string SourcePath,
    SsisTargetServerVersion TargetServerVersion,
    string BundledSdkDir,
    string? PackagePath = null,
    DtsxPackage? Package = null,
    string? TargetId = null,
    SsisReferenceDiscoveryOptions? ReferenceOptions = null,
    IReadOnlyList<string>? NuGetPackageSources = null,
    string? TargetFramework = null,
    string? ProxyDeliveryMode = null,
    int BatchSize = 10_000,
    RuntimeDeploymentMode? RuntimeDeployment = null,
    string? VstaProjectNameOverride = null,
    SsisTargetServerVersion? TargetServerVersionOverride = null,
    VariaScriptBinding? ScriptBinding = null,
    bool BundleWorker = false);

public sealed record TierBStagingResult(
    string StagingDir,
    string WorkerProjectFilePath,
    string ShimProjectFilePath,
    string NuGetConfigPath,
    string WorkerOutputDir,
    string ShimOutputDir,
    string VstaProjectName,
    string WorkerTargetFramework,
    string DeliveryMode,
    int BatchSize,
    string TargetBand,
    string ReferenceSourceKind,
    IReadOnlyList<string> MissingReferences,
    IReadOnlyList<TierBSharedLibraryInfo> SharedLibraries,
    IReadOnlyList<string> Warnings,
    RuntimeDeploymentMode RuntimeDeployment = RuntimeDeploymentMode.FrameworkDependent);

public sealed record TierBBuildInspectionResult(
    string WorkerAssemblyPath,
    string WorkerAssemblyName,
    byte[] WorkerAssemblyBytes,
    string WorkerSha256Hex,
    int CompanionFileCount,
    string? ShimAssemblyPath,
    byte[]? ShimAssemblyBytes,
    IReadOnlyList<SsisScriptBuildWarning> Warnings);

/// <summary>
/// Pure-.NET Tier B (modern <c>.NET</c> Script Proxy) ephemeral project stager and post-build inspector.
/// Stages:
/// <list type="number">
/// <item>A clean MSBuild-hardened worker <c>.csproj</c> (defaulting to <see cref="DefaultWorkerTargetFramework"/>
/// from <c>backend/Directory.Build.props</c>) referencing the bundled offline <c>Varia.Ssis.ScriptSdk.nupkg</c>
/// feed and validated solution-local shared C# class libraries.</item>
/// <item>A thin <c>net472</c> SSIS glue project (<c>ScriptMain.g.cs</c> / <c>ComponentProxy.g.cs</c>)
/// bridging <c>Dts</c> / <c>PipelineBuffer</c> to bundled <c>Varia.Ssis.ScriptProxyShim.dll</c> with
/// 10,000-row batching and <c>$Project::ProxyPath</c> / SHA-256 verified cache delivery.</item>
/// </list>
/// Never spawns <c>dotnet</c>/MSBuild or loads untrusted binaries into <c>Varia.Backend</c>.
/// </summary>
public static class TierBProjectStager
{
    public const string SdkPackageId = "Varia.Ssis.ScriptSdk";
    public const string SdkPackageVersion = "1.0.0";
    public const string SdkPackageFileName = "Varia.Ssis.ScriptSdk.nupkg";
    public const string ProxyShimFileName = "Varia.Ssis.ScriptProxyShim.dll";
    public const string SelfContainedRuntimeIdentifier = "win-x64";
    public const int DefaultBatchSize = 10_000;

    /// <summary>
    /// Active Tier B worker TFM emitted from <c>backend/Directory.Build.props</c> via
    /// <c>[AssemblyMetadata("VariaScriptSdkTfm", ...)]</c>.
    /// </summary>
    public static string DefaultWorkerTargetFramework { get; } = ReadAssemblySdkTfm();

    private static string ReadAssemblySdkTfm()
    {
        foreach (var attr in typeof(TierBProjectStager).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>())
        {
            if (string.Equals(attr.Key, "VariaScriptSdkTfm", StringComparison.Ordinal)
                && SsisScriptManifestSerializer.TryParseModernDotNetMajor(attr.Value, out _))
            {
                return attr.Value!.Trim().ToLowerInvariant();
            }
        }
        return "net11.0";
    }

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static TierBStagingResult Stage(TierBStagingRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        var canonicalSolutionRoot = SsisPathGuard.CanonicalizeRoot(request.SolutionRoot);
        Directory.CreateDirectory(request.StagingRoot);
        var canonicalStagingRoot = SsisPathGuard.CanonicalizeRoot(request.StagingRoot);
        var canonicalSdkDir = SsisPathGuard.CanonicalizeRoot(request.BundledSdkDir);

        var sdkNupkgPath = SsisPathGuard.ResolveContainedPath(canonicalSdkDir, SdkPackageFileName);
        var shimDllPath = SsisPathGuard.ResolveContainedPath(canonicalSdkDir, ProxyShimFileName);
        if (!File.Exists(sdkNupkgPath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Bundled Tier B SDK package '{SdkPackageFileName}' was not found in '{canonicalSdkDir}'.");
        }
        if (!File.Exists(shimDllPath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Bundled Tier B proxy shim '{ProxyShimFileName}' was not found in '{canonicalSdkDir}'.");
        }

        var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalSolutionRoot, request.SourcePath);

        var effectiveBinding = request.ScriptBinding;
        if (effectiveBinding is null && request.Package is not null && !string.IsNullOrWhiteSpace(request.PackagePath) && !string.IsNullOrWhiteSpace(request.TargetId))
        {
            effectiveBinding = ExternalizedScriptStore.TryLoadScriptBinding(canonicalSolutionRoot, request.PackagePath, request.Package, request.TargetId);
        }

        string? packageVstaName = null;
        if (request.Package is not null && !string.IsNullOrWhiteSpace(request.TargetId))
        {
            var (locatedTask, locatedComp, _) = ExternalizedScriptStore.LocateScriptTarget(request.Package, request.TargetId);
            if (locatedComp is not null)
            {
                packageVstaName = ScriptComponentCodec.Read(locatedComp).VstaProjectName;
            }
            else if (locatedTask is not null)
            {
                packageVstaName = ScriptTaskProjectCodec.Read(locatedTask).ProjectName;
            }
        }

        var effectiveVstaProjectName = !string.IsNullOrWhiteSpace(request.VstaProjectNameOverride)
            ? request.VstaProjectNameOverride!.Trim()
            : !string.IsNullOrWhiteSpace(packageVstaName)
                ? packageVstaName!
                : !string.IsNullOrWhiteSpace(effectiveBinding?.ProjectName)
                    ? effectiveBinding!.ProjectName
                    : manifest.VstaProjectName;
        SsisScriptManifestSerializer.ValidateVstaProjectName(effectiveVstaProjectName);

        var effectiveTargetVersion = request.TargetServerVersionOverride ?? request.TargetServerVersion;
        var isLinked = manifest.IsShared
            || effectiveBinding?.IsLinked == true
            || VariaLayoutSerializer.IsSharedScriptPath(request.SourcePath);

        var workerTfm = ResolveWorkerTfm(request.TargetFramework ?? manifest.TargetFramework);
        var deliveryMode = ResolveDeliveryMode(request.ProxyDeliveryMode ?? manifest.ProxyDeliveryMode);
        var runtimeDeployment = request.RuntimeDeployment ?? SsisScriptManifestSerializer.ParseRuntimeDeploymentMode(manifest.RuntimeDeployment);
        var isSelfContained = runtimeDeployment == RuntimeDeploymentMode.SelfContained;
        var proxyPathParam = string.IsNullOrWhiteSpace(manifest.ProxyPathParameter) ? "$Project::ProxyPath" : manifest.ProxyPathParameter!.Trim();
        var batchSize = Math.Clamp(manifest.BatchSize ?? request.BatchSize, 1, 100_000);

        var refs = SsisReferenceAssemblyLocator.Discover(effectiveTargetVersion, request.ReferenceOptions);
        var warnings = new List<string>();
        if (!refs.Complete)
        {
            warnings.Add($"Missing SSIS {refs.TargetBand} reference assemblies for thin net472 shim glue: {string.Join(", ", refs.Missing)}. Worker {workerTfm} assembly can still compile independently.");
        }

        var safeName = WrapperGenerator.SanitizeIdentifier(effectiveVstaProjectName!, "Script");
        var stageId = $"{safeName}-tierb-{Guid.NewGuid():N}";
        var stagingDir = SsisPathGuard.ResolveContainedPath(canonicalStagingRoot, stageId);
        Directory.CreateDirectory(stagingDir);

        // Materialize versioned <id>.<version>.nupkg into a local NuGet feed so offline `dotnet restore`
        // resolves Varia.Ssis.ScriptSdk without requiring versioned filenames in resources/ssis-sdk/.
        var sdkFeedDir = SsisPathGuard.ResolveContainedPath(stagingDir, "sdk-feed");
        Directory.CreateDirectory(sdkFeedDir);
        var versionedNupkgPath = SsisPathGuard.ResolveContainedPath(sdkFeedDir, $"{SdkPackageId}.{SdkPackageVersion}.nupkg");
        File.Copy(sdkNupkgPath, versionedNupkgPath, overwrite: true);

        // Build explicit NuGet.config pointing first to the staged versioned offline SDK feed.
        var nugetSources = new List<string> { sdkFeedDir, canonicalSdkDir };
        if (request.NuGetPackageSources is { Count: > 0 })
        {
            foreach (var extra in request.NuGetPackageSources)
            {
                var validated = TierAProjectStager.ValidateNuGetSource(extra);
                if (!string.IsNullOrEmpty(validated) && !nugetSources.Contains(validated, StringComparer.OrdinalIgnoreCase))
                {
                    nugetSources.Add(validated);
                }
            }
        }
        var nugetConfigPath = SsisPathGuard.ResolveContainedPath(stagingDir, "NuGet.config");
        WriteUtf8(nugetConfigPath, GenerateNuGetConfig(nugetSources));

        // 1. Stage Tier B modern .NET worker sources & generated ProxyEntryPoint.g.cs.
        var workerDir = SsisPathGuard.ResolveContainedPath(stagingDir, "worker");
        Directory.CreateDirectory(workerDir);
        var workerSrcDir = SsisPathGuard.ResolveContainedPath(workerDir, "src");
        Directory.CreateDirectory(workerSrcDir);

        var portableSources = new List<SsisScriptSourceItem>();
        var workerCompilePaths = new List<string>();
        foreach (var source in sources)
        {
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(source.RelativePath);
            // Skip stray *.g.cs files from linked shared folders; always regenerate per-package wrappers in staging.
            if (isLinked && rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            // Skip legacy Tier A net472 VSTA wrappers when staging the modern .NET worker.
            if (ExternalizedScriptStore.IsLegacySsdtWrapperFile(rel)
                || rel.Equals("BufferWrapper.g.cs", StringComparison.OrdinalIgnoreCase)
                || rel.Equals("ComponentWrapper.g.cs", StringComparison.OrdinalIgnoreCase)
                || rel.Equals("DtsVariables.g.cs", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            var dest = SsisPathGuard.ResolveContainedPath(workerSrcDir, rel);
            var parent = Path.GetDirectoryName(dest);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
            WriteUtf8(dest, source.Content);
            workerCompilePaths.Add("src/" + rel);
            portableSources.Add(source);
        }

        // For linked shared scripts (or declared binding contracts), emit ephemeral ContractAdapter.g.cs with [VariaGeneratedEntryPoint].
        var scannedContract = ScriptContractScanner.Scan(manifest, portableSources);
        var shouldEmitContractAdapter = isLinked || (scannedContract.HasDeclaredContract && scannedContract.HasDeclaringType);
        if (shouldEmitContractAdapter && scannedContract.HasDeclaringType)
        {
            if (!scannedContract.DefinesContractAttributes)
            {
                var attrsFile = WrapperGenerator.GenerateContractAttributes();
                WriteUtf8(SsisPathGuard.ResolveContainedPath(workerSrcDir, attrsFile.RelativePath), attrsFile.Content);
                workerCompilePaths.Add("src/" + attrsFile.RelativePath);
            }
            var adapterFile = WrapperGenerator.GenerateTierBContractAdapter(scannedContract, effectiveVstaProjectName!, manifest.Kind, effectiveBinding);
            WriteUtf8(SsisPathGuard.ResolveContainedPath(workerSrcDir, adapterFile.RelativePath), adapterFile.Content);
            workerCompilePaths.Add("src/" + adapterFile.RelativePath);
        }

        var entryPointFile = GenerateWorkerEntryPoint(manifest, safeName);
        WriteUtf8(SsisPathGuard.ResolveContainedPath(workerSrcDir, entryPointFile.RelativePath), entryPointFile.Content);
        workerCompilePaths.Add("src/" + entryPointFile.RelativePath);

        // Stage validated solution-local shared C# class libraries strictly inside canonicalSolutionRoot.
        var stagedSharedLibs = new List<TierBSharedLibraryInfo>();
        var sharedRootDir = SsisPathGuard.ResolveContainedPath(stagingDir, "shared");
        for (var i = 0; i < manifest.SharedLibraries.Count; i++)
        {
            var staged = StageSharedLibrary(canonicalSolutionRoot, sharedRootDir, manifest.SharedLibraries[i], i, workerTfm, warnings);
            stagedSharedLibs.Add(staged);
        }

        var workerOutputDir = SsisPathGuard.ResolveContainedPath(stagingDir, "out-worker");
        var workerBuildOutputDir = isSelfContained
            ? SsisPathGuard.ResolveContainedPath(stagingDir, "out-worker-build")
            : workerOutputDir;
        var workerAssemblyName = safeName + ".Worker";
        var workerProjectPath = SsisPathGuard.ResolveContainedPath(workerDir, workerAssemblyName + ".csproj");
        var workerCsproj = GenerateWorkerCsproj(
            workerAssemblyName,
            workerTfm,
            manifest,
            workerCompilePaths.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(p => p, StringComparer.Ordinal).ToList(),
            stagedSharedLibs,
            workerBuildOutputDir,
            workerOutputDir,
            runtimeDeployment);
        WriteUtf8(workerProjectPath, workerCsproj);

        // 2. Stage thin net472 SSIS shim glue (ScriptMain.g.cs or ComponentProxy.g.cs) + AssemblyResolve bootstrapper
        //    so Varia.Ssis.ScriptProxyShim.dll is embedded inside the compiled shim assembly (zero GAC installs).
        var shimDir = SsisPathGuard.ResolveContainedPath(stagingDir, "shim");
        Directory.CreateDirectory(shimDir);
        var shimSrcDir = SsisPathGuard.ResolveContainedPath(shimDir, "src");
        Directory.CreateDirectory(shimSrcDir);

        var effectiveShimManifest = BuildEffectiveShimManifest(manifest, effectiveVstaProjectName!, scannedContract, effectiveBinding);
        var workerEntryFileName = workerAssemblyName + (isSelfContained ? ".exe" : ".dll");
        var glueFile = manifest.Kind == "scriptComponent"
            ? GenerateComponentProxyGlue(effectiveShimManifest, safeName, workerEntryFileName, deliveryMode, proxyPathParam, batchSize, runtimeDeployment)
            : GenerateScriptTaskGlue(effectiveShimManifest, safeName, workerEntryFileName, deliveryMode, proxyPathParam, runtimeDeployment);
        WriteUtf8(SsisPathGuard.ResolveContainedPath(shimSrcDir, glueFile.RelativePath), glueFile.Content);

        var bootstrapperFile = TierAProjectStager.GenerateAssemblyResolveBootstrapper(safeName);
        WriteUtf8(SsisPathGuard.ResolveContainedPath(shimSrcDir, bootstrapperFile.RelativePath), bootstrapperFile.Content);

        var shimOutputDir = SsisPathGuard.ResolveContainedPath(stagingDir, "out-shim");
        var shimProjectPath = SsisPathGuard.ResolveContainedPath(shimDir, safeName + ".csproj");
        var shimCsproj = GenerateShimGlueCsproj(
            safeName,
            ["src/" + glueFile.RelativePath, "src/" + bootstrapperFile.RelativePath],
            shimDllPath,
            refs.Resolved,
            Path.GetRelativePath(shimDir, Path.Combine(workerOutputDir, workerEntryFileName)),
            shimOutputDir,
            bundleWorker: request.BundleWorker && !isSelfContained);
        WriteUtf8(shimProjectPath, shimCsproj);

        return new TierBStagingResult(
            stagingDir,
            workerProjectPath,
            shimProjectPath,
            nugetConfigPath,
            workerOutputDir,
            shimOutputDir,
            effectiveVstaProjectName!,
            workerTfm,
            deliveryMode,
            batchSize,
            refs.TargetBand,
            refs.SourceKind,
            refs.Missing,
            stagedSharedLibs,
            warnings,
            runtimeDeployment);
    }

    /// <summary>
    /// Inspects a completed Tier B build output purely via <see cref="PEReader"/> + SHA-256 (zero untrusted <c>Assembly.Load</c>).
    /// </summary>
    public static TierBBuildInspectionResult InspectBuildOutput(
        string workerOutputDir,
        string vstaProjectName,
        string? shimOutputDir = null,
        RuntimeDeploymentMode runtimeDeployment = RuntimeDeploymentMode.FrameworkDependent)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(workerOutputDir);
        ArgumentException.ThrowIfNullOrWhiteSpace(vstaProjectName);

        var safeName = WrapperGenerator.SanitizeIdentifier(vstaProjectName, "Script");
        var canonicalWorkerOut = SsisPathGuard.CanonicalizeRoot(workerOutputDir);
        var workerAsmName = safeName + ".Worker";
        var isSelfContained = runtimeDeployment == RuntimeDeploymentMode.SelfContained;
        var workerEntryFileName = workerAsmName + (isSelfContained ? ".exe" : ".dll");
        var workerEntryPath = SsisPathGuard.ResolveContainedPath(canonicalWorkerOut, workerEntryFileName);
        if (!File.Exists(workerEntryPath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Expected compiled Tier B worker {(isSelfContained ? "executable" : "assembly")} '{workerEntryFileName}' was not produced.");
        }

        var maxBytes = isSelfContained ? SsisScriptLimits.MaxSelfContainedBinaryBytes : SsisScriptLimits.MaxBinaryBytes;
        var info = new FileInfo(workerEntryPath);
        if (info.Length > maxBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Compiled Tier B worker {(isSelfContained ? "executable" : "assembly")} exceeds maximum size of {maxBytes} bytes.");
        }

        var workerBytes = File.ReadAllBytes(workerEntryPath);
        if (isSelfContained)
        {
            VerifyExecutablePeHeader(workerBytes, workerEntryFileName);
        }
        else
        {
            VerifyManagedPeHeader(workerBytes, workerEntryFileName);
        }
        var sha256Hex = Convert.ToHexString(SHA256.HashData(workerBytes)).ToLowerInvariant();
        var companionCount = Directory.EnumerateFiles(canonicalWorkerOut, "*", SearchOption.TopDirectoryOnly).Count() - 1;

        string? shimPath = null;
        byte[]? shimBytes = null;
        if (!string.IsNullOrWhiteSpace(shimOutputDir) && Directory.Exists(shimOutputDir))
        {
            var canonicalShimOut = SsisPathGuard.CanonicalizeRoot(shimOutputDir);
            var candidateShim = SsisPathGuard.ResolveContainedPath(canonicalShimOut, safeName + ".dll");
            if (File.Exists(candidateShim))
            {
                var shimInfo = new FileInfo(candidateShim);
                if (shimInfo.Length > SsisScriptLimits.MaxBinaryBytes)
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "The compiled SSIS proxy exceeds the 32 MiB script assembly limit.");
                shimBytes = File.ReadAllBytes(candidateShim);
                VerifyManagedPeHeader(shimBytes, safeName + ".dll");
                shimPath = candidateShim;
            }
        }

        return new TierBBuildInspectionResult(
            workerEntryPath,
            workerAsmName,
            workerBytes,
            sha256Hex,
            Math.Max(0, companionCount),
            shimPath,
            shimBytes,
            []);
    }

    /// <summary>Generates the thin <c>net472</c> <c>ScriptMain.g.cs</c> glue bridging <c>Dts</c> to <c>Varia.Ssis.ScriptProxyShim</c>.</summary>
    public static GeneratedScriptFile GenerateScriptTaskGlue(
        SsisScriptManifest manifest,
        string safeNamespace,
        string workerAssemblyFileName,
        string deliveryMode,
        string proxyPathParameter,
        RuntimeDeploymentMode runtimeDeployment = RuntimeDeploymentMode.FrameworkDependent)
    {
        var ns = WrapperGenerator.SanitizeNamespace(safeNamespace);
        var escapedParam = EscapeCSharpString(proxyPathParameter);
        var escapedWorker = EscapeCSharpString(workerAssemblyFileName);
        var escapedTaskName = EscapeCSharpString(manifest.VstaProjectName ?? safeNamespace);
        var useProxyPath = deliveryMode == "proxyPath";
        var isSelfContained = runtimeDeployment == RuntimeDeploymentMode.SelfContained
            || workerAssemblyFileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);

        var roLiteral = manifest.ReadOnlyVariables.Count == 0
            ? "Array.Empty<string>()"
            : "new string[] { " + string.Join(", ", manifest.ReadOnlyVariables.Select(v => "\"" + EscapeCSharpString(v) + "\"")) + " }";

        var code = $$"""
            // <auto-generated by Varia SSIS Studio — Tier B thin net472 Script Task proxy glue />
            #nullable disable
            using System;
            using System.Collections.Generic;
            using System.Globalization;
            using System.Text;
            using Microsoft.SqlServer.Dts.Runtime;
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;
            using Varia.Ssis.ScriptProxyShim;

            namespace {{ns}}
            {
                [SSISScriptTaskEntryPointAttribute]
                public partial class ScriptMain : VSTARTScriptObjectModelBase
                {
                    private const string WorkerAssemblyFileName = "{{escapedWorker}}";
                    private const string ProxyPathParameterName = "{{escapedParam}}";
                    private const bool PreferProxyPathDelivery = {{(useProxyPath ? "true" : "false")}};
                    private const bool SelfContainedWorker = {{(isSelfContained ? "true" : "false")}};
                    private static readonly string[] DeclaredReadOnlyVariables = {{roLiteral}};

                    public void Main()
                    {
                        var proxyDir = ResolveProxyDirectory();
                        var delivery = ProxyDeliveryResolver.ResolveFromProxyPath(proxyDir, WorkerAssemblyFileName, VariaWorkerDigest.Sha256);
                        var waitForDebugger = string.Equals(
                            Environment.GetEnvironmentVariable("VARIA_SSIS_WAIT_FOR_DEBUGGER"),
                            "1",
                            StringComparison.Ordinal);

                        using (var host = ProxyProcessHost.StartAndConnect(new ProxyStartOptions
                        {
                            WorkerAssemblyPath = delivery.WorkerAssemblyPath,
                            WorkingDirectory = delivery.WorkerDirectory,
                            IsSelfContained = SelfContainedWorker,
                            ConnectTimeoutMs = 15000,
                            WaitForDebugger = waitForDebugger,
                        }))
                        {
                            ProxyBatchCodec.WriteFrame(host.PipeStream, ShimMessageKind.Hello, Array.Empty<byte>());
                            if (!ProxyBatchCodec.TryReadFrame(host.PipeStream, out var ackKind, out _, out _) || ackKind != ShimMessageKind.HelloAck)
                            {
                                throw new InvalidOperationException("Tier B script proxy handshake failed.");
                            }

                            var variables = CaptureVariables();
                            var connections = CaptureConnections();
                            var taskPayload = ProxyJsonCodec.EncodeTaskExecuteRequest("{{escapedTaskName}}", variables, DeclaredReadOnlyVariables, connections);
                            ProxyBatchCodec.WriteFrame(host.PipeStream, ShimMessageKind.ExecuteTask, taskPayload);
                            if (!ProxyBatchCodec.TryReadFrame(host.PipeStream, out var resKind, out _, out var resPayload))
                            {
                                throw new InvalidOperationException("Tier B script proxy closed pipe before returning task result.");
                            }
                            if (resKind == ShimMessageKind.Error)
                            {
                                throw new InvalidOperationException("Tier B script task error: " + Encoding.UTF8.GetString(resPayload));
                            }

                            var taskResult = ProxyJsonCodec.DecodeTaskResult(resPayload);
                            ApplyModifiedVariables(taskResult.ModifiedVariables);
                            ReplayEvents(taskResult.Events);

                            ProxyBatchCodec.WriteFrame(host.PipeStream, ShimMessageKind.Shutdown, Array.Empty<byte>());

                            if (Dts != null)
                            {
                                Dts.TaskResult = taskResult.Result == 0 ? (int)DTSExecResult.Success : (int)DTSExecResult.Failure;
                            }
                        }
                    }

                    private Dictionary<string, object> CaptureVariables()
                    {
                        var map = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                        if (Dts == null || Dts.Variables == null) return map;
                        foreach (Variable v in Dts.Variables)
                        {
                            if (v == null) continue;
                            var key = string.IsNullOrEmpty(v.QualifiedName) ? v.Name : v.QualifiedName;
                            map[key] = v.Value;
                        }
                        return map;
                    }

                    private List<ShimConnectionDescriptor> CaptureConnections()
                    {
                        var list = new List<ShimConnectionDescriptor>();
                        if (Dts == null || Dts.Connections == null) return list;
                        foreach (ConnectionManager cm in Dts.Connections)
                        {
                            if (cm == null) continue;
                            list.Add(new ShimConnectionDescriptor
                            {
                                Name = cm.Name ?? string.Empty,
                                ConnectionString = cm.ConnectionString ?? string.Empty,
                                CreationName = cm.CreationName ?? string.Empty,
                            });
                        }
                        return list;
                    }

                    private void ApplyModifiedVariables(Dictionary<string, object> modified)
                    {
                        if (Dts == null || Dts.Variables == null || modified == null || modified.Count == 0) return;
                        foreach (var kv in modified)
                        {
                            if (!Dts.Variables.Contains(kv.Key)) continue;
                            var target = Dts.Variables[kv.Key];
                            if (target.ReadOnly) continue;
                            target.Value = CoerceVariableValue(target.DataType, kv.Value);
                        }
                    }

                    private static object CoerceVariableValue(TypeCode typeCode, object value)
                    {
                        if (value == null) return value;
                        try
                        {
                            switch (typeCode)
                            {
                                case TypeCode.Boolean:
                                    if (value is string bs)
                                    {
                                        var bt = bs.Trim();
                                        if (bt == "-1" || bt == "1") return true;
                                        if (bt == "0") return false;
                                    }
                                    return Convert.ToBoolean(value, CultureInfo.InvariantCulture);
                                case TypeCode.SByte: return Convert.ToSByte(value, CultureInfo.InvariantCulture);
                                case TypeCode.Byte: return Convert.ToByte(value, CultureInfo.InvariantCulture);
                                case TypeCode.Int16: return Convert.ToInt16(value, CultureInfo.InvariantCulture);
                                case TypeCode.UInt16: return Convert.ToUInt16(value, CultureInfo.InvariantCulture);
                                case TypeCode.Int32: return Convert.ToInt32(value, CultureInfo.InvariantCulture);
                                case TypeCode.UInt32: return Convert.ToUInt32(value, CultureInfo.InvariantCulture);
                                case TypeCode.Int64: return Convert.ToInt64(value, CultureInfo.InvariantCulture);
                                case TypeCode.UInt64: return Convert.ToUInt64(value, CultureInfo.InvariantCulture);
                                case TypeCode.Single: return Convert.ToSingle(value, CultureInfo.InvariantCulture);
                                case TypeCode.Double: return Convert.ToDouble(value, CultureInfo.InvariantCulture);
                                case TypeCode.Decimal: return Convert.ToDecimal(value, CultureInfo.InvariantCulture);
                                case TypeCode.DateTime: return Convert.ToDateTime(value, CultureInfo.InvariantCulture);
                                case TypeCode.String: return Convert.ToString(value, CultureInfo.InvariantCulture);
                                default: return value;
                            }
                        }
                        catch
                        {
                            return value;
                        }
                    }

                    private void ReplayEvents(List<ShimEventRecord> events)
                    {
                        if (Dts == null || Dts.Events == null || events == null) return;
                        for (var i = 0; i < events.Count; i++)
                        {
                            var ev = events[i];
                            var fireAgain = true;
                            if (string.Equals(ev.Severity, "error", StringComparison.OrdinalIgnoreCase))
                            {
                                Dts.Events.FireError(ev.Code, ev.SubComponent, ev.Description, string.Empty, 0);
                            }
                            else if (string.Equals(ev.Severity, "warning", StringComparison.OrdinalIgnoreCase))
                            {
                                Dts.Events.FireWarning(ev.Code, ev.SubComponent, ev.Description, string.Empty, 0);
                            }
                            else
                            {
                                Dts.Events.FireInformation(ev.Code, ev.SubComponent, ev.Description, string.Empty, 0, ref fireAgain);
                            }
                        }
                    }

                    private string ResolveProxyDirectory()
                    {
                        var fromParam = TryReadSsisProxyPathParameter();
                        if (!string.IsNullOrWhiteSpace(fromParam))
                        {
                            return fromParam;
                        }
                        var fromEnv = Environment.GetEnvironmentVariable("VARIA_SSIS_PROXY_PATH");
                        if (!string.IsNullOrWhiteSpace(fromEnv))
                        {
                            return fromEnv;
                        }
            #if VARIA_LOCAL_WORKER
                        return ProxyDeliveryResolver.ExtractEmbeddedWorker(typeof(ScriptMain).Assembly,
                            WorkerAssemblyFileName, VariaWorkerDigest.Sha256).WorkerDirectory;
            #else
                        if (PreferProxyPathDelivery)
                        {
                            throw new InvalidOperationException("Configure SSIS parameter '" + ProxyPathParameterName + "' or environment variable VARIA_SSIS_PROXY_PATH.");
                        }
                        return ProxyDeliveryResolver.ResolveCacheRoot();
            #endif
                    }

                    private string TryReadSsisProxyPathParameter()
                    {
                        if (Dts == null) return null;
                        try
                        {
                            if (Dts.Variables != null && Dts.Variables.Contains(ProxyPathParameterName))
                            {
                                return Convert.ToString(Dts.Variables[ProxyPathParameterName].Value, CultureInfo.InvariantCulture);
                            }
                        }
                        catch
                        {
                        }
                        try
                        {
                            if (Dts.VariableDispenser != null && Dts.VariableDispenser.Contains(ProxyPathParameterName))
                            {
                                Variables locked = null;
                                Dts.VariableDispenser.LockOneForRead(ProxyPathParameterName, ref locked);
                                try
                                {
                                    return Convert.ToString(locked[ProxyPathParameterName].Value, CultureInfo.InvariantCulture);
                                }
                                finally
                                {
                                    if (locked != null) locked.Unlock();
                                }
                            }
                        }
                        catch
                        {
                        }
                        return null;
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n";

        return new GeneratedScriptFile("ScriptMain.g.cs", code);
    }

    /// <summary>Generates the thin <c>net472</c> <c>ComponentProxy.g.cs</c> glue bridging <c>PipelineBuffer</c> to <c>Varia.Ssis.ScriptProxyShim</c> at 10,000 rows/batch.</summary>
    public static GeneratedScriptFile GenerateComponentProxyGlue(
        SsisScriptManifest manifest,
        string safeNamespace,
        string workerAssemblyFileName,
        string deliveryMode,
        string proxyPathParameter,
        int batchSize,
        RuntimeDeploymentMode runtimeDeployment = RuntimeDeploymentMode.FrameworkDependent)
    {
        var ns = WrapperGenerator.SanitizeNamespace(safeNamespace);
        var escapedParam = EscapeCSharpString(proxyPathParameter);
        var escapedWorker = EscapeCSharpString(workerAssemblyFileName);
        var useProxyPath = deliveryMode == "proxyPath";
        var isSelfContained = runtimeDeployment == RuntimeDeploymentMode.SelfContained
            || workerAssemblyFileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);

        var roLiteral = manifest.ReadOnlyVariables.Count == 0
            ? "Array.Empty<string>()"
            : "new string[] { " + string.Join(", ", manifest.ReadOnlyVariables.Select(v => "\"" + EscapeCSharpString(v) + "\"")) + " }";
        var rwLiteral = manifest.ReadWriteVariables.Count == 0
            ? "Array.Empty<string>()"
            : "new string[] { " + string.Join(", ", manifest.ReadWriteVariables.Select(v => "\"" + EscapeCSharpString(v) + "\"")) + " }";

        var code = $$"""
            // <auto-generated by Varia SSIS Studio — Tier B thin net472 Script Component 10k-row batch proxy glue />
            #nullable disable
            using System;
            using System.Collections.Generic;
            using System.Globalization;
            using System.Text;
            using Microsoft.SqlServer.Dts.Pipeline;
            using Microsoft.SqlServer.Dts.Pipeline.Wrapper;
            using Microsoft.SqlServer.Dts.Runtime.Wrapper;
            using Varia.Ssis.ScriptProxyShim;

            namespace {{ns}}
            {
                public sealed class ComponentProxyBridge : IDisposable
                {
                    public const string WorkerAssemblyFileName = "{{escapedWorker}}";
                    public const string ProxyPathParameterName = "{{escapedParam}}";
                    public const int BatchSize = {{batchSize}};
                    public const bool PreferProxyPathDelivery = {{(useProxyPath ? "true" : "false")}};
                    public const bool SelfContainedWorker = {{(isSelfContained ? "true" : "false")}};

                    private ProxyProcessHost _host;
                    private bool _preExecuted;
                    private bool _postExecuted;

                    public void Start(string proxyDirectory, string contextJson = "{}")
                    {
                        var prePayload = Encoding.UTF8.GetBytes(string.IsNullOrWhiteSpace(contextJson) ? "{}" : contextJson);
                        _ = StartWithBytes(proxyDirectory, prePayload);
                    }

                    public ShimComponentAckResponse StartWithBytes(string proxyDirectory, byte[] preExecutePayload)
                    {
                        var delivery = ProxyDeliveryResolver.ResolveFromProxyPath(proxyDirectory, WorkerAssemblyFileName, VariaWorkerDigest.Sha256);
                        var waitForDebugger = string.Equals(
                            Environment.GetEnvironmentVariable("VARIA_SSIS_WAIT_FOR_DEBUGGER"),
                            "1",
                            StringComparison.Ordinal);

                        _host = ProxyProcessHost.StartAndConnect(new ProxyStartOptions
                        {
                            WorkerAssemblyPath = delivery.WorkerAssemblyPath,
                            WorkingDirectory = delivery.WorkerDirectory,
                            IsSelfContained = SelfContainedWorker,
                            ConnectTimeoutMs = 15000,
                            WaitForDebugger = waitForDebugger,
                        });

                        try
                        {
                            ProxyBatchCodec.WriteFrame(_host.PipeStream, ShimMessageKind.Hello, Array.Empty<byte>());
                            if (!ProxyBatchCodec.TryReadFrame(_host.PipeStream, out var kind, out _, out _) || kind != ShimMessageKind.HelloAck)
                            {
                                throw new InvalidOperationException("Tier B component proxy handshake failed.");
                            }

                            var payload = preExecutePayload ?? Encoding.UTF8.GetBytes("{}");
                            ProxyBatchCodec.WriteFrame(_host.PipeStream, ShimMessageKind.ComponentPreExecute, payload);
                            if (!ProxyBatchCodec.TryReadFrame(_host.PipeStream, out var preKind, out _, out var preReply))
                            {
                                throw new InvalidOperationException("Tier B component proxy closed during ComponentPreExecute.");
                            }
                            if (preKind == ShimMessageKind.Error)
                            {
                                throw new InvalidOperationException(Encoding.UTF8.GetString(preReply));
                            }
                            if (preKind != ShimMessageKind.Ack)
                            {
                                throw new InvalidOperationException("Tier B component proxy returned unexpected reply to ComponentPreExecute: " + preKind);
                            }
                            _preExecuted = true;
                            _postExecuted = false;
                            return ProxyJsonCodec.DecodeComponentAck(preReply);
                        }
                        catch
                        {
                            _preExecuted = false;
                            _postExecuted = false;
                            try { _host.Dispose(); } catch { }
                            _host = null;
                            throw;
                        }
                    }

                    public long ProcessPipelineBuffer(ISsisPipelineBufferAdapter input, ISsisPipelineBufferAdapter output)
                    {
                        if (_host == null || !_preExecuted) throw new InvalidOperationException("ComponentProxyBridge.Start() must be called before processing buffers.");
                        return ProxyBatchCodec.PumpBatches(_host.PipeStream, input, output, BatchSize);
                    }

                    public long ProcessSynchronousBuffer(ISsisSynchronousBufferAdapter syncBuffer)
                    {
                        if (_host == null || !_preExecuted) throw new InvalidOperationException("ComponentProxyBridge.Start() must be called before processing buffers.");
                        return ProxyBatchCodec.PumpSynchronousBatches(_host.PipeStream, syncBuffer, BatchSize);
                    }

                    public long PullSourceBuffer(ISsisPipelineBufferAdapter output)
                    {
                        if (_host == null || !_preExecuted) throw new InvalidOperationException("ComponentProxyBridge.Start() must be called before pulling source buffers.");
                        return ProxyBatchCodec.PullSourceBatches(_host.PipeStream, output);
                    }

                    public void PostExecute()
                    {
                        _ = PostExecuteWithAck();
                    }

                    public ShimComponentAckResponse PostExecuteWithAck()
                    {
                        if (_host == null || !_preExecuted || _postExecuted) return new ShimComponentAckResponse();
                        ProxyBatchCodec.WriteFrame(_host.PipeStream, ShimMessageKind.ComponentPostExecute, Array.Empty<byte>());
                        if (!ProxyBatchCodec.TryReadFrame(_host.PipeStream, out var postKind, out _, out var postReply))
                        {
                            throw new InvalidOperationException("Tier B component proxy closed during ComponentPostExecute.");
                        }
                        if (postKind == ShimMessageKind.Error)
                        {
                            throw new InvalidOperationException(Encoding.UTF8.GetString(postReply));
                        }
                        if (postKind != ShimMessageKind.Ack)
                        {
                            throw new InvalidOperationException("Tier B component proxy returned unexpected reply to ComponentPostExecute: " + postKind);
                        }
                        _postExecuted = true;
                        return ProxyJsonCodec.DecodeComponentAck(postReply);
                    }

                    public void Dispose()
                    {
                        if (_host == null) return;
                        try
                        {
                            if (_preExecuted && !_postExecuted)
                            {
                                PostExecute();
                            }
                            ProxyBatchCodec.WriteFrame(_host.PipeStream, ShimMessageKind.Shutdown, Array.Empty<byte>());
                        }
                        catch
                        {
                        }
                        _host.Dispose();
                        _host = null;
                        _preExecuted = false;
                        _postExecuted = false;
                    }
                }

                [SSISScriptComponentEntryPointAttribute]
                public class ScriptMain : ScriptComponent
                {
                    private static readonly string[] DeclaredReadOnlyVariables = {{roLiteral}};
                    private static readonly string[] DeclaredReadWriteVariables = {{rwLiteral}};

                    private ComponentProxyBridge _bridge;
                    private PipelineBuffer _asyncOutputBuffer;
                    private int _asyncOutputId;
                    private readonly Dictionary<int, PipelineBuffer> _asyncOutputBuffers = new Dictionary<int, PipelineBuffer>();
                    private readonly List<int> _asyncOutputOrder = new List<int>();
                    private readonly HashSet<int> _completedInputs = new HashSet<int>();
                    private bool _isAsyncOutput;

                    public override void PreExecute()
                    {
                        base.PreExecute();
                        _completedInputs.Clear();
                        var inputCols = BuildPrimaryInputSchema(out var isAsync);
                        var outputCols = BuildPrimaryOutputSchema(isAsync);
                        _isAsyncOutput = isAsync;

                        var variables = CaptureVariables();
                        var connections = CaptureConnections();
                        var prePayload = ProxyJsonCodec.EncodeComponentPreExecuteRequest(
                            ComponentMetaData != null ? ComponentMetaData.Name : "ScriptComponent",
                            inputCols,
                            outputCols,
                            variables,
                            DeclaredReadOnlyVariables,
                            connections,
                            isAsync,
                            ComponentProxyBridge.BatchSize);

                        _bridge = new ComponentProxyBridge();
                        try
                        {
                            var ack = _bridge.StartWithBytes(ResolveProxyDirectory(), prePayload);
                            ReplayEvents(ack.Events);
                        }
                        catch
                        {
                            try { _bridge.Dispose(); } catch { }
                            _bridge = null;
                            throw;
                        }
                    }

                    public override void PrimeOutput(int Outputs, int[] OutputIDs, PipelineBuffer[] Buffers, OutputNameMap OutputMap)
                    {
                        base.PrimeOutput(Outputs, OutputIDs, Buffers, OutputMap);
                        if (Outputs <= 0 || OutputIDs == null || Buffers == null) return;

                        _asyncOutputBuffers.Clear();
                        _asyncOutputOrder.Clear();
                        var count = Math.Min(Outputs, Math.Min(OutputIDs.Length, Buffers.Length));
                        for (var i = 0; i < count; i++)
                        {
                            if (Buffers[i] == null) continue;
                            _asyncOutputBuffers[OutputIDs[i]] = Buffers[i];
                            _asyncOutputOrder.Add(OutputIDs[i]);
                        }
                        if (_asyncOutputOrder.Count == 0) return;

                        _asyncOutputId = _asyncOutputOrder[0];
                        _asyncOutputBuffer = _asyncOutputBuffers[_asyncOutputId];

                        // Script Source (no inputs): pull rows immediately during PrimeOutput and close any secondary async outputs.
                        if (ComponentMetaData != null && ComponentMetaData.InputCollection.Count == 0 && _bridge != null)
                        {
                            var outSchema = BuildAsyncOutputSchema(_asyncOutputId);
                            var outIndexes = GetColumnIndexes(_asyncOutputId);
                            var adapter = new RealPipelineBufferAdapter(_asyncOutputBuffer, outIndexes, outSchema, OutputMap);
                            _bridge.PullSourceBuffer(adapter);
                            for (var i = 1; i < _asyncOutputOrder.Count; i++)
                            {
                                var secondaryBuf = _asyncOutputBuffers[_asyncOutputOrder[i]];
                                if (secondaryBuf != null && !secondaryBuf.EndOfRowset)
                                {
                                    secondaryBuf.SetEndOfRowset();
                                }
                            }
                        }
                    }

                    public override void ProcessInput(int InputID, string InputName, PipelineBuffer Buffer, OutputNameMap OutputMap)
                    {
                        if (_bridge == null || Buffer == null) return;
                        var indexes = GetColumnIndexes(InputID);
                        var inputSchema = BuildSchemaForInput(InputID);
                        var inAdapter = new RealPipelineBufferAdapter(Buffer, indexes, inputSchema, OutputMap);

                        if (ComponentMetaData != null && ComponentMetaData.OutputCollection.Count == 0)
                        {
                            // Destination component
                            _bridge.ProcessPipelineBuffer(inAdapter, null);
                        }
                        else if ((_isAsyncOutput || !HasSynchronousOutput(InputID)) && _asyncOutputBuffers.Count > 0)
                        {
                            // Asynchronous transform (supports multi-input and secondary async outputs)
                            var expectedInputs = ComponentMetaData != null ? ComponentMetaData.InputCollection.Count : 1;
                            var targetOutId = _asyncOutputId;
                            var targetOutBuf = _asyncOutputBuffer;
                            var outSchema = BuildAsyncOutputSchema(targetOutId);
                            var outIndexes = GetColumnIndexes(targetOutId);
                            var deferEndOfRowset = expectedInputs > 1;
                            var outAdapter = new RealPipelineBufferAdapter(targetOutBuf, outIndexes, outSchema, OutputMap, deferEndOfRowset);
                            _bridge.ProcessPipelineBuffer(inAdapter, outAdapter);
                            if (Buffer.EndOfRowset)
                            {
                                _completedInputs.Add(InputID);
                                if (_completedInputs.Count >= expectedInputs)
                                {
                                    for (var i = 0; i < _asyncOutputOrder.Count; i++)
                                    {
                                        var asyncBuf = _asyncOutputBuffers[_asyncOutputOrder[i]];
                                        if (asyncBuf != null && !asyncBuf.EndOfRowset)
                                        {
                                            asyncBuf.SetEndOfRowset();
                                        }
                                    }
                                }
                            }
                        }
                        else
                        {
                            // Synchronous in-place transform
                            _bridge.ProcessSynchronousBuffer(inAdapter);
                        }
                    }

                    private bool HasSynchronousOutput(int inputId)
                    {
                        if (ComponentMetaData == null) return false;
                        foreach (IDTSOutput100 output in ComponentMetaData.OutputCollection)
                        {
                            if (output.SynchronousInputID == inputId) return true;
                        }
                        return false;
                    }

                    private List<ShimConnectionDescriptor> CaptureConnections()
                    {
                        var list = new List<ShimConnectionDescriptor>();
                        if (ComponentMetaData == null || ComponentMetaData.RuntimeConnectionCollection == null) return list;
                        foreach (IDTSRuntimeConnection100 rc in ComponentMetaData.RuntimeConnectionCollection)
                        {
                            if (rc == null) continue;
                            var connStr = string.Empty;
                            try
                            {
                                var cm = rc.ConnectionManager;
                                if (cm != null)
                                {
                                    connStr = cm.ConnectionString ?? string.Empty;
                                }
                            }
                            catch
                            {
                            }
                            list.Add(new ShimConnectionDescriptor
                            {
                                Name = rc.Name ?? string.Empty,
                                ConnectionString = connStr,
                                // IDTSConnectionManager100 does not expose the package manager's CreationName.
                                CreationName = string.Empty,
                            });
                        }
                        return list;
                    }

                    public override void PostExecute()
                    {
                        try
                        {
                            if (_bridge != null)
                            {
                                var ack = _bridge.PostExecuteWithAck();
                                ReplayEvents(ack.Events);
                                ApplyModifiedVariables(ack.ModifiedVariables);
                            }
                        }
                        finally
                        {
                            if (_bridge != null)
                            {
                                try { _bridge.Dispose(); } catch { }
                                _bridge = null;
                            }
                            base.PostExecute();
                        }
                    }

                    private List<ShimColumnSchema> BuildPrimaryInputSchema(out bool isAsync)
                    {
                        isAsync = false;
                        if (ComponentMetaData == null || ComponentMetaData.InputCollection.Count == 0)
                        {
                            isAsync = true;
                            return new List<ShimColumnSchema>();
                        }
                        var input = ComponentMetaData.InputCollection[0];
                        var hasSyncOut = false;
                        var hasAsyncOut = false;
                        foreach (IDTSOutput100 output in ComponentMetaData.OutputCollection)
                        {
                            if (output.SynchronousInputID == input.ID) hasSyncOut = true;
                            else if (output.SynchronousInputID == 0 && !output.IsErrorOut) hasAsyncOut = true;
                        }
                        isAsync = !hasSyncOut && hasAsyncOut;
                        return BuildSchemaForInput(input.ID);
                    }

                    private List<ShimColumnSchema> BuildPrimaryOutputSchema(bool isAsync)
                    {
                        if (ComponentMetaData == null || ComponentMetaData.OutputCollection.Count == 0)
                        {
                            return new List<ShimColumnSchema>();
                        }
                        if (!isAsync && ComponentMetaData.InputCollection.Count > 0)
                        {
                            return BuildSchemaForInput(ComponentMetaData.InputCollection[0].ID);
                        }
                        foreach (IDTSOutput100 output in ComponentMetaData.OutputCollection)
                        {
                            if (output.SynchronousInputID == 0 && !output.IsErrorOut)
                            {
                                return BuildAsyncOutputSchema(output.ID);
                            }
                        }
                        return new List<ShimColumnSchema>();
                    }

                    private List<ShimColumnSchema> BuildSchemaForInput(int inputId)
                    {
                        var list = new List<ShimColumnSchema>();
                        if (ComponentMetaData == null) return list;
                        IDTSInput100 input = null;
                        foreach (IDTSInput100 candidate in ComponentMetaData.InputCollection)
                        {
                            if (candidate.ID == inputId) { input = candidate; break; }
                        }
                        if (input == null) return list;

                        var idx = 0;
                        foreach (IDTSInputColumn100 col in input.InputColumnCollection)
                        {
                            var colName = string.IsNullOrWhiteSpace(col.Name) ? ("InputCol" + idx) : col.Name;
                            list.Add(new ShimColumnSchema(
                                idx++,
                                colName,
                                col.LineageID,
                                (ShimDataType)(int)col.DataType,
                                col.Length,
                                col.Precision,
                                col.Scale,
                                col.CodePage,
                                isReadOnly: col.UsageType == DTSUsageType.UT_READONLY));
                        }
                        foreach (IDTSOutput100 output in ComponentMetaData.OutputCollection)
                        {
                            if (output.SynchronousInputID != input.ID) continue;
                            foreach (IDTSOutputColumn100 outCol in output.OutputColumnCollection)
                            {
                                var colName = string.IsNullOrWhiteSpace(outCol.Name) ? ("OutputCol" + idx) : outCol.Name;
                                list.Add(new ShimColumnSchema(
                                    idx++,
                                    colName,
                                    outCol.LineageID,
                                    (ShimDataType)(int)outCol.DataType,
                                    outCol.Length,
                                    outCol.Precision,
                                    outCol.Scale,
                                    outCol.CodePage,
                                    isReadOnly: false));
                            }
                        }
                        return list;
                    }

                    private List<ShimColumnSchema> BuildAsyncOutputSchema(int outputId)
                    {
                        var list = new List<ShimColumnSchema>();
                        if (ComponentMetaData == null) return list;
                        IDTSOutput100 output = null;
                        foreach (IDTSOutput100 candidate in ComponentMetaData.OutputCollection)
                        {
                            if (candidate.ID == outputId) { output = candidate; break; }
                        }
                        if (output == null) return list;
                        var idx = 0;
                        foreach (IDTSOutputColumn100 outCol in output.OutputColumnCollection)
                        {
                            var colName = string.IsNullOrWhiteSpace(outCol.Name) ? ("OutputCol" + idx) : outCol.Name;
                            list.Add(new ShimColumnSchema(
                                idx++,
                                colName,
                                outCol.LineageID,
                                (ShimDataType)(int)outCol.DataType,
                                outCol.Length,
                                outCol.Precision,
                                outCol.Scale,
                                outCol.CodePage,
                                isReadOnly: false));
                        }
                        return list;
                    }

                    private Dictionary<string, object> CaptureVariables()
                    {
                        var map = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                        foreach (var raw in DeclaredReadOnlyVariables)
                        {
                            TryReadVariable(raw, map);
                        }
                        foreach (var raw in DeclaredReadWriteVariables)
                        {
                            TryReadVariable(raw, map);
                        }
                        return map;
                    }

                    private void TryReadVariable(string name, Dictionary<string, object> target)
                    {
                        if (string.IsNullOrWhiteSpace(name)) return;
                        try
                        {
                            if (ReadOnlyVariables != null && ReadOnlyVariables.Contains(name))
                            {
                                target[name] = ReadOnlyVariables[name].Value;
                                return;
                            }
                        }
                        catch
                        {
                        }
                        try
                        {
                            if (ReadWriteVariables != null && ReadWriteVariables.Contains(name))
                            {
                                target[name] = ReadWriteVariables[name].Value;
                                return;
                            }
                        }
                        catch
                        {
                        }
                        try
                        {
                            if (VariableDispenser != null)
                            {
                                IDTSVariables100 vars = null;
                                VariableDispenser.LockOneForRead(name, ref vars);
                                try
                                {
                                    target[name] = vars[name].Value;
                                }
                                finally
                                {
                                    if (vars != null) vars.Unlock();
                                }
                            }
                        }
                        catch
                        {
                        }
                    }

                    private static bool VariableNameMatches(string declared, string candidate)
                    {
                        if (string.Equals(declared, candidate, StringComparison.OrdinalIgnoreCase))
                        {
                            return true;
                        }
                        if (declared.StartsWith("User::", StringComparison.OrdinalIgnoreCase) && candidate.IndexOf("::", StringComparison.Ordinal) < 0)
                        {
                            return string.Equals(declared.Substring(6), candidate, StringComparison.OrdinalIgnoreCase);
                        }
                        if (candidate.StartsWith("User::", StringComparison.OrdinalIgnoreCase) && declared.IndexOf("::", StringComparison.Ordinal) < 0)
                        {
                            return string.Equals(declared, candidate.Substring(6), StringComparison.OrdinalIgnoreCase);
                        }
                        return false;
                    }

                    private static bool IsDeclaredReadWrite(string key)
                    {
                        if (string.IsNullOrWhiteSpace(key) || DeclaredReadWriteVariables.Length == 0)
                        {
                            return false;
                        }
                        for (var i = 0; i < DeclaredReadOnlyVariables.Length; i++)
                        {
                            if (VariableNameMatches(DeclaredReadOnlyVariables[i], key))
                            {
                                return false;
                            }
                        }
                        for (var i = 0; i < DeclaredReadWriteVariables.Length; i++)
                        {
                            if (VariableNameMatches(DeclaredReadWriteVariables[i], key))
                            {
                                return true;
                            }
                        }
                        return false;
                    }

                    private static object CoerceComVariableValue(int varEnumDataType, object value)
                    {
                        if (value == null) return value;
                        try
                        {
                            switch (varEnumDataType)
                            {
                                case 11: // VT_BOOL
                                    if (value is string bcs)
                                    {
                                        var bct = bcs.Trim();
                                        if (bct == "-1" || bct == "1") return true;
                                        if (bct == "0") return false;
                                    }
                                    return Convert.ToBoolean(value, CultureInfo.InvariantCulture);
                                case 16: return Convert.ToSByte(value, CultureInfo.InvariantCulture); // VT_I1
                                case 17: return Convert.ToByte(value, CultureInfo.InvariantCulture); // VT_UI1
                                case 2: return Convert.ToInt16(value, CultureInfo.InvariantCulture); // VT_I2
                                case 18: return Convert.ToUInt16(value, CultureInfo.InvariantCulture); // VT_UI2
                                case 3: // VT_I4
                                case 22: return Convert.ToInt32(value, CultureInfo.InvariantCulture); // VT_INT
                                case 19: // VT_UI4
                                case 23: return Convert.ToUInt32(value, CultureInfo.InvariantCulture); // VT_UINT
                                case 20: return Convert.ToInt64(value, CultureInfo.InvariantCulture); // VT_I8
                                case 21: return Convert.ToUInt64(value, CultureInfo.InvariantCulture); // VT_UI8
                                case 4: return Convert.ToSingle(value, CultureInfo.InvariantCulture); // VT_R4
                                case 5: return Convert.ToDouble(value, CultureInfo.InvariantCulture); // VT_R8
                                case 6: // VT_CY
                                case 14: return Convert.ToDecimal(value, CultureInfo.InvariantCulture); // VT_DECIMAL
                                case 7: return Convert.ToDateTime(value, CultureInfo.InvariantCulture); // VT_DATE
                                case 8: return Convert.ToString(value, CultureInfo.InvariantCulture); // VT_BSTR
                                default: return value;
                            }
                        }
                        catch
                        {
                            return value;
                        }
                    }

                    private void ApplyModifiedVariables(Dictionary<string, object> modified)
                    {
                        if (modified == null || modified.Count == 0 || DeclaredReadWriteVariables.Length == 0) return;
                        foreach (var kv in modified)
                        {
                            if (!IsDeclaredReadWrite(kv.Key)) continue;
                            try
                            {
                                if (ReadWriteVariables != null && ReadWriteVariables.Contains(kv.Key))
                                {
                                    var target = ReadWriteVariables[kv.Key];
                                    if (!target.ReadOnly)
                                    {
                                        target.Value = CoerceComVariableValue(target.DataType, kv.Value);
                                    }
                                    continue;
                                }
                            }
                            catch
                            {
                            }
                            try
                            {
                                if (VariableDispenser != null)
                                {
                                    IDTSVariables100 vars = null;
                                    VariableDispenser.LockOneForWrite(kv.Key, ref vars);
                                    try
                                    {
                                        var target = vars[kv.Key];
                                        if (!target.ReadOnly)
                                        {
                                            target.Value = CoerceComVariableValue(target.DataType, kv.Value);
                                        }
                                    }
                                    finally
                                    {
                                        if (vars != null) vars.Unlock();
                                    }
                                }
                            }
                            catch
                            {
                            }
                        }
                    }

                    private void ReplayEvents(List<ShimEventRecord> events)
                    {
                        if (ComponentMetaData == null || events == null) return;
                        for (var i = 0; i < events.Count; i++)
                        {
                            var ev = events[i];
                            var fireAgain = true;
                            var cancel = false;
                            if (string.Equals(ev.Severity, "error", StringComparison.OrdinalIgnoreCase))
                            {
                                ComponentMetaData.FireError(ev.Code, ev.SubComponent, ev.Description, string.Empty, 0, out cancel);
                            }
                            else if (string.Equals(ev.Severity, "warning", StringComparison.OrdinalIgnoreCase))
                            {
                                ComponentMetaData.FireWarning(ev.Code, ev.SubComponent, ev.Description, string.Empty, 0);
                            }
                            else
                            {
                                ComponentMetaData.FireInformation(ev.Code, ev.SubComponent, ev.Description, string.Empty, 0, ref fireAgain);
                            }
                        }
                    }

                    private string ResolveProxyDirectory()
                    {
                        var fromParam = TryReadSsisProxyPathParameter();
                        if (!string.IsNullOrWhiteSpace(fromParam))
                        {
                            return fromParam;
                        }
                        var fromEnv = Environment.GetEnvironmentVariable("VARIA_SSIS_PROXY_PATH");
                        if (!string.IsNullOrWhiteSpace(fromEnv))
                        {
                            return fromEnv;
                        }
            #if VARIA_LOCAL_WORKER
                        return ProxyDeliveryResolver.ExtractEmbeddedWorker(typeof(ScriptMain).Assembly,
                            ComponentProxyBridge.WorkerAssemblyFileName, VariaWorkerDigest.Sha256).WorkerDirectory;
            #else
                        if (ComponentProxyBridge.PreferProxyPathDelivery)
                        {
                            throw new InvalidOperationException("Configure SSIS parameter '" + ComponentProxyBridge.ProxyPathParameterName + "' or environment variable VARIA_SSIS_PROXY_PATH.");
                        }
                        return ProxyDeliveryResolver.ResolveCacheRoot();
            #endif
                    }

                    private string TryReadSsisProxyPathParameter()
                    {
                        var name = ComponentProxyBridge.ProxyPathParameterName;
                        try
                        {
                            if (ReadOnlyVariables != null && ReadOnlyVariables.Contains(name))
                            {
                                return Convert.ToString(ReadOnlyVariables[name].Value, CultureInfo.InvariantCulture);
                            }
                        }
                        catch
                        {
                        }
                        try
                        {
                            if (VariableDispenser != null)
                            {
                                IDTSVariables100 vars = null;
                                VariableDispenser.LockOneForRead(name, ref vars);
                                try
                                {
                                    return Convert.ToString(vars[name].Value, CultureInfo.InvariantCulture);
                                }
                                finally
                                {
                                    if (vars != null) vars.Unlock();
                                }
                            }
                        }
                        catch
                        {
                        }
                        return null;
                    }

                    private sealed class RealPipelineBufferAdapter : ISsisSynchronousBufferAdapter
                    {
                        private readonly PipelineBuffer _buffer;
                        private readonly int[] _columnIndexes;
                        private readonly IReadOnlyList<ShimColumnSchema> _schema;
                        private readonly bool _deferEndOfRowset;

                        public RealPipelineBufferAdapter(
                            PipelineBuffer buffer,
                            int[] columnIndexes,
                            IReadOnlyList<ShimColumnSchema> schema,
                            OutputNameMap outputMap,
                            bool deferEndOfRowset = false)
                        {
                            _buffer = buffer;
                            _columnIndexes = columnIndexes;
                            _schema = schema;
                            _deferEndOfRowset = deferEndOfRowset;
                            _ = outputMap;
                        }

                        public IReadOnlyList<ShimColumnSchema> Schema => _schema;
                        public bool EndOfRowset => _buffer.EndOfRowset;
                        public int CurrentRow
                        {
                            get => _buffer.CurrentRow;
                            set => _buffer.CurrentRow = value;
                        }

                        public bool NextRow() => _buffer.NextRow();
                        public bool IsNull(int columnIndex) => _buffer.IsNull(_columnIndexes[columnIndex]);

                        public object GetValue(int columnIndex)
                        {
                            var bufCol = _columnIndexes[columnIndex];
                            var col = _schema[columnIndex];
                            switch (col.DataType)
                            {
                                case ShimDataType.DT_BOOL: return _buffer.GetBoolean(bufCol);
                                case ShimDataType.DT_I1: return _buffer.GetSByte(bufCol);
                                case ShimDataType.DT_UI1: return _buffer.GetByte(bufCol);
                                case ShimDataType.DT_I2: return _buffer.GetInt16(bufCol);
                                case ShimDataType.DT_UI2: return _buffer.GetUInt16(bufCol);
                                case ShimDataType.DT_I4: return _buffer.GetInt32(bufCol);
                                case ShimDataType.DT_UI4: return _buffer.GetUInt32(bufCol);
                                case ShimDataType.DT_I8: return _buffer.GetInt64(bufCol);
                                case ShimDataType.DT_UI8: return _buffer.GetUInt64(bufCol);
                                case ShimDataType.DT_R4: return _buffer.GetSingle(bufCol);
                                case ShimDataType.DT_R8: return _buffer.GetDouble(bufCol);
                                case ShimDataType.DT_CY:
                                case ShimDataType.DT_DECIMAL:
                                case ShimDataType.DT_NUMERIC: return _buffer.GetDecimal(bufCol);
                                case ShimDataType.DT_GUID: return _buffer.GetGuid(bufCol);
                                case ShimDataType.DT_DBDATE: return _buffer.GetDate(bufCol);
                                case ShimDataType.DT_DATE:
                                case ShimDataType.DT_FILETIME:
                                case ShimDataType.DT_DBTIMESTAMP:
                                case ShimDataType.DT_DBTIMESTAMP2: return _buffer.GetDateTime(bufCol);
                                case ShimDataType.DT_DBTIME:
                                case ShimDataType.DT_DBTIME2: return _buffer.GetTime(bufCol);
                                case ShimDataType.DT_DBTIMESTAMPOFFSET: return _buffer.GetDateTimeOffset(bufCol);
                                case ShimDataType.DT_STR:
                                case ShimDataType.DT_WSTR:
                                case ShimDataType.DT_BSTR: return _buffer.GetString(bufCol);
                                case ShimDataType.DT_BYTES: return _buffer.GetBytes(bufCol);
                                case ShimDataType.DT_IMAGE:
                                case ShimDataType.DT_TEXT:
                                case ShimDataType.DT_NTEXT:
                                    var rawLen = _buffer.GetBlobLength(bufCol);
                                    if (rawLen > (uint)ProxyBatchCodec.MaxFramePayloadBytes)
                                    {
                                        throw new System.IO.InvalidDataException("BLOB column length (" + rawLen.ToString(CultureInfo.InvariantCulture) + " bytes) exceeds maximum proxy frame size.");
                                    }
                                    return rawLen > 0 ? _buffer.GetBlobData(bufCol, 0, (int)rawLen) : Array.Empty<byte>();
                                default: return _buffer[bufCol];
                            }
                        }

                        public void SetValue(int columnIndex, object value)
                        {
                            if (value == null || value is DBNull)
                            {
                                SetNull(columnIndex);
                                return;
                            }
                            var bufCol = _columnIndexes[columnIndex];
                            var col = _schema[columnIndex];
                            switch (col.DataType)
                            {
                                case ShimDataType.DT_BOOL: _buffer.SetBoolean(bufCol, Convert.ToBoolean(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_I1: _buffer.SetSByte(bufCol, Convert.ToSByte(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_UI1: _buffer.SetByte(bufCol, Convert.ToByte(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_I2: _buffer.SetInt16(bufCol, Convert.ToInt16(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_UI2: _buffer.SetUInt16(bufCol, Convert.ToUInt16(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_I4: _buffer.SetInt32(bufCol, Convert.ToInt32(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_UI4: _buffer.SetUInt32(bufCol, Convert.ToUInt32(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_I8: _buffer.SetInt64(bufCol, Convert.ToInt64(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_UI8: _buffer.SetUInt64(bufCol, Convert.ToUInt64(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_R4: _buffer.SetSingle(bufCol, Convert.ToSingle(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_R8: _buffer.SetDouble(bufCol, Convert.ToDouble(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_CY:
                                case ShimDataType.DT_DECIMAL:
                                case ShimDataType.DT_NUMERIC: _buffer.SetDecimal(bufCol, Convert.ToDecimal(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_GUID: _buffer.SetGuid(bufCol, value is Guid g ? g : Guid.Parse(value.ToString())); break;
                                case ShimDataType.DT_DBDATE: _buffer.SetDate(bufCol, Convert.ToDateTime(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_DATE:
                                case ShimDataType.DT_FILETIME:
                                case ShimDataType.DT_DBTIMESTAMP:
                                case ShimDataType.DT_DBTIMESTAMP2: _buffer.SetDateTime(bufCol, Convert.ToDateTime(value, CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_DBTIME:
                                case ShimDataType.DT_DBTIME2: _buffer.SetTime(bufCol, value is TimeSpan ts ? ts : TimeSpan.Parse(value.ToString(), CultureInfo.InvariantCulture)); break;
                                case ShimDataType.DT_DBTIMESTAMPOFFSET: _buffer.SetDateTimeOffset(bufCol, value is DateTimeOffset dto ? dto : new DateTimeOffset(Convert.ToDateTime(value, CultureInfo.InvariantCulture))); break;
                                case ShimDataType.DT_STR:
                                case ShimDataType.DT_WSTR:
                                case ShimDataType.DT_BSTR: _buffer.SetString(bufCol, Convert.ToString(value, CultureInfo.InvariantCulture) ?? string.Empty); break;
                                case ShimDataType.DT_BYTES: _buffer.SetBytes(bufCol, (byte[])value); break;
                                case ShimDataType.DT_IMAGE:
                                case ShimDataType.DT_TEXT:
                                case ShimDataType.DT_NTEXT:
                                    _buffer.ResetBlobData(bufCol);
                                    var bytes = value is byte[] raw ? raw : Encoding.Unicode.GetBytes(value.ToString() ?? string.Empty);
                                    if (bytes.Length > 0) _buffer.AddBlobData(bufCol, bytes);
                                    break;
                                default: _buffer[bufCol] = value; break;
                            }
                        }

                        public void SetNull(int columnIndex) => _buffer.SetNull(_columnIndexes[columnIndex]);
                        public void DirectRow(int outputId) => _buffer.DirectRow(outputId);
                        public void DirectRowToError(int errorCode, int errorColumn, int errorOutputId) =>
                            _buffer.DirectErrorRow(errorOutputId, errorCode, errorColumn);
                        public void AddRow() => _buffer.AddRow();
                        public void SetEndOfRowset()
                        {
                            if (!_deferEndOfRowset)
                            {
                                _buffer.SetEndOfRowset();
                            }
                        }
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n";

        return new GeneratedScriptFile("ComponentProxy.g.cs", code);
    }

    private static GeneratedScriptFile GenerateWorkerEntryPoint(SsisScriptManifest manifest, string safeNamespace)
    {
        var ns = WrapperGenerator.SanitizeNamespace(safeNamespace);
        var isComponent = manifest.Kind == "scriptComponent";

        var dispatchBody = isComponent
            ? """
                        var transform = FindSingleImplementation<VariaTransformComponent<SsisRow>>();
                        if (transform is not null)
                        {
                            return await ProxyWorkerHost.RunTransformAsync(transform, args);
                        }
                        var source = FindSingleImplementation<VariaSourceComponent<SsisRow>>();
                        if (source is not null)
                        {
                            return await ProxyWorkerHost.RunSourceAsync(source, args);
                        }
                        var destination = FindSingleImplementation<VariaDestinationComponent<SsisRow>>();
                        if (destination is not null)
                        {
                            return await ProxyWorkerHost.RunDestinationAsync(destination, args);
                        }
                        throw new InvalidOperationException("No VariaTransformComponent<SsisRow>, VariaSourceComponent<SsisRow>, or VariaDestinationComponent<SsisRow> implementation was found.");
            """
            : """
                        var task = FindSingleImplementation<VariaScriptTask>()
                            ?? throw new InvalidOperationException("No VariaScriptTask implementation was found in this Tier B script assembly.");
                        return await ProxyWorkerHost.RunTaskAsync(task, args);
            """;

        var code = $$"""
            // <auto-generated by Varia SSIS Studio — Tier B .NET Worker Entry Point />
            using System;
            using System.Linq;
            using System.Reflection;
            using System.Threading.Tasks;
            using Varia.Ssis.ScriptSdk;

            namespace {{ns}}
            {
                internal static class VariaTierBProgram
                {
                    public static async Task<int> Main(string[] args)
                    {
            {{dispatchBody}}
                    }

                    private static TBase? FindSingleImplementation<TBase>() where TBase : class
                    {
                        var asm = typeof(VariaTierBProgram).Assembly;
                        var candidates = asm.GetTypes()
                            .Where(t => !t.IsAbstract && typeof(TBase).IsAssignableFrom(t) && t.GetConstructor(Type.EmptyTypes) is not null)
                            .OrderBy(t => t.FullName, StringComparer.Ordinal)
                            .ToList();
                        if (candidates.Count == 0)
                        {
                            return null;
                        }
                        var generated = candidates.FirstOrDefault(HasGeneratedEntryPointAttribute);
                        var match = generated ?? candidates[0];
                        return (TBase?)Activator.CreateInstance(match);
                    }

                    private static bool HasGeneratedEntryPointAttribute(Type type) =>
                        type.GetCustomAttributes(inherit: false)
                            .Any(attr => attr.GetType().Name is "VariaGeneratedEntryPointAttribute" or "VariaGeneratedEntryPoint");
                }
            }
            """.Replace("\r\n", "\n") + "\n";

        return new GeneratedScriptFile("ProxyEntryPoint.g.cs", code);
    }

    private static SsisScriptManifest BuildEffectiveShimManifest(
        SsisScriptManifest source,
        string effectiveVstaProjectName,
        ScannedScriptContract scanned,
        VariaScriptBinding? binding)
    {
        var copy = new SsisScriptManifest
        {
            SchemaVersion = source.SchemaVersion,
            Kind = source.Kind,
            IsShared = false,
            VstaProjectName = effectiveVstaProjectName,
            Language = source.Language,
            TargetServerVersion = source.TargetServerVersion,
            Tier = source.Tier,
            TargetFramework = source.TargetFramework,
            ProxyDeliveryMode = source.ProxyDeliveryMode,
            ProxyPathParameter = source.ProxyPathParameter,
            RuntimeDeployment = source.RuntimeDeployment,
            BatchSize = source.BatchSize,
            EntryPoint = source.EntryPoint,
        };
        var ro = new HashSet<string>(source.ReadOnlyVariables, StringComparer.OrdinalIgnoreCase);
        var rw = new HashSet<string>(source.ReadWriteVariables, StringComparer.OrdinalIgnoreCase);
        if (binding?.VariableBindings is not null)
        {
            var outputSlots = new HashSet<string>(scanned.Contract.Outputs.Select(o => o.Name), StringComparer.OrdinalIgnoreCase);
            foreach (var (slot, concrete) in binding.VariableBindings)
            {
                if (string.IsNullOrWhiteSpace(concrete)) continue;
                if (outputSlots.Contains(slot))
                {
                    rw.Add(concrete.Trim());
                    ro.Remove(concrete.Trim());
                }
                else if (!rw.Contains(concrete.Trim()))
                {
                    ro.Add(concrete.Trim());
                }
            }
        }
        copy.ReadOnlyVariables.AddRange(ro.OrderBy(v => v, StringComparer.Ordinal));
        copy.ReadWriteVariables.AddRange(rw.OrderBy(v => v, StringComparer.Ordinal));
        return copy;
    }

    private static TierBSharedLibraryInfo StageSharedLibrary(
        string canonicalSolutionRoot,
        string sharedRootDir,
        ScriptSharedLibraryRef libRef,
        int index,
        string workerTfm,
        List<string> warnings)
    {
        var normalizedRel = SsisPathGuard.NormalizeRelativeSsisPath(libRef.Path);
        var resolvedTarget = SsisPathGuard.ResolveContainedPath(canonicalSolutionRoot, normalizedRel);

        string csprojPath;
        string libDir;
        if (File.Exists(resolvedTarget) && resolvedTarget.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase))
        {
            csprojPath = resolvedTarget;
            libDir = Path.GetDirectoryName(csprojPath)
                ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Could not resolve shared library directory.");
        }
        else if (Directory.Exists(resolvedTarget))
        {
            libDir = resolvedTarget;
            var csprojs = Directory.GetFiles(libDir, "*.csproj", SearchOption.TopDirectoryOnly)
                .OrderBy(p => p, StringComparer.Ordinal)
                .ToArray();
            if (csprojs.Length != 1)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library folder '{normalizedRel}' must contain exactly one .csproj file.");
            }
            csprojPath = SsisPathGuard.ResolveContainedPath(canonicalSolutionRoot, csprojs[0]);
        }
        else
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Shared library '{normalizedRel}' was not found inside the solution root.");
        }

        var canonicalLibDir = SsisPathGuard.ResolveContainedPath(canonicalSolutionRoot, libDir);
        var projDoc = SsisXml.LoadFile(canonicalSolutionRoot, csprojPath);
        var root = projDoc.Root
            ?? throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library '{normalizedRel}' has an empty .csproj.");

        var declaredTfms = new List<string>();
        foreach (var el in root.Descendants())
        {
            if (el.Name.LocalName is "TargetFramework" or "TargetFrameworks")
            {
                foreach (var part in el.Value.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    if (!declaredTfms.Contains(part, StringComparer.OrdinalIgnoreCase)) declaredTfms.Add(part);
                }
            }
        }
        var selectedTfm = SelectTierBSharedTfm(declaredTfms, libRef.TargetFramework, workerTfm, normalizedRel);

        var fallbackAsmName = Path.GetFileNameWithoutExtension(csprojPath);
        var assemblyName = root.Descendants().FirstOrDefault(e => e.Name.LocalName == "AssemblyName")?.Value?.Trim();
        if (string.IsNullOrWhiteSpace(assemblyName) || assemblyName.IndexOfAny(['$', '@', '%']) >= 0)
        {
            assemblyName = fallbackAsmName;
        }
        var safeAsmName = WrapperGenerator.SanitizeIdentifier(assemblyName, $"SharedLib{index}");

        var strippedKinds = new List<string>();
        if (root.Descendants().Any(e => e.Name.LocalName == "Target")) strippedKinds.Add("<Target>");
        if (root.Descendants().Any(e => e.Name.LocalName == "Import")) strippedKinds.Add("<Import>");
        if (root.Descendants().Any(e => e.Name.LocalName == "ProjectReference")) strippedKinds.Add("<ProjectReference>");
        if (strippedKinds.Count > 0)
        {
            warnings.Add($"Shared library '{normalizedRel}' contained {string.Join(", ", strippedKinds)} elements that were stripped by Tier B MSBuild hardening.");
        }

        var pkgRefs = new List<ScriptNuGetPackageRef>();
        foreach (var el in root.Descendants().Where(e => e.Name.LocalName == "PackageReference"))
        {
            var id = el.Attribute("Include")?.Value?.Trim();
            var version = el.Attribute("Version")?.Value?.Trim()
                ?? el.Elements().FirstOrDefault(c => c.Name.LocalName == "Version")?.Value?.Trim();
            if (!string.IsNullOrWhiteSpace(id) && !string.IsNullOrWhiteSpace(version))
            {
                if (pkgRefs.Count >= SsisScriptLimits.MaxPackageReferences)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Shared library exceeds maximum PackageReference count.");
                }
                if (id.Length > 128 || version.Length > 64
                    || id.Any(ch => !char.IsLetterOrDigit(ch) && ch is not ('.' or '_' or '-'))
                    || version.Any(ch => !char.IsLetterOrDigit(ch) && ch is not ('.' or '-' or '+')))
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library PackageReference '{id}' has an invalid id or version.");
                }
                pkgRefs.Add(new ScriptNuGetPackageRef(id, version));
            }
        }

        Directory.CreateDirectory(sharedRootDir);
        var stagedLibDir = SsisPathGuard.ResolveContainedPath(sharedRootDir, $"lib{index}_{safeAsmName}");
        Directory.CreateDirectory(stagedLibDir);
        var stagedLibSrcDir = SsisPathGuard.ResolveContainedPath(stagedLibDir, "src");
        Directory.CreateDirectory(stagedLibSrcDir);

        var compileItems = new List<string>();
        long totalChars = 0;
        foreach (var csFile in EnumerateContainedCsFiles(canonicalSolutionRoot, canonicalLibDir, depth: 0)
            .OrderBy(f => f, StringComparer.Ordinal))
        {
            if (compileItems.Count >= SsisScriptLimits.MaxSourceItems)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library '{normalizedRel}' exceeds maximum source file limit.");
            }
            var relInLib = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalLibDir, csFile));
            var content = ExternalizedScriptStore.ReadBoundedUtf8Text(csFile, SsisScriptLimits.MaxSourceFileChars, $"Shared library file '{relInLib}'").Replace("\r\n", "\n");
            totalChars += content.Length;
            if (totalChars > SsisScriptLimits.MaxTotalSourceChars)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library '{normalizedRel}' exceeds total source size limit.");
            }
            var destFile = SsisPathGuard.ResolveContainedPath(stagedLibSrcDir, relInLib);
            var parent = Path.GetDirectoryName(destFile);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
            WriteUtf8(destFile, content);
            compileItems.Add("src/" + relInLib);
        }

        var stagedCsprojPath = SsisPathGuard.ResolveContainedPath(stagedLibDir, safeAsmName + ".csproj");
        var libCsprojXml = GenerateHardenedLibCsproj(safeAsmName, selectedTfm, compileItems, pkgRefs);
        WriteUtf8(stagedCsprojPath, libCsprojXml);

        return new TierBSharedLibraryInfo(normalizedRel, safeAsmName, selectedTfm, stagedCsprojPath, compileItems.Count);
    }

    private static string SelectTierBSharedTfm(IReadOnlyList<string> declared, string? preferred, string workerTfm, string libPath)
    {
        var hasWorkerMajor = SsisScriptManifestSerializer.TryParseModernDotNetMajor(workerTfm, out var workerMajor);
        if (!string.IsNullOrWhiteSpace(preferred))
        {
            if (!SsisScriptManifestSerializer.IsAllowedTierBSharedTfm(preferred))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Shared library '{libPath}' target framework '{preferred}' is unsupported for Tier B.");
            }
            if (hasWorkerMajor
                && SsisScriptManifestSerializer.TryParseModernDotNetMajor(preferred, out var prefMajor)
                && prefMajor > workerMajor)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Shared library '{libPath}' target framework '{preferred}' exceeds Tier B worker target framework '{workerTfm}'.");
            }
            if (declared.Count == 0 || declared.Any(d => d.Equals(preferred, StringComparison.OrdinalIgnoreCase)))
            {
                return preferred.ToLowerInvariant();
            }
            throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Shared library '{libPath}' does not declare requested target framework '{preferred}'.");
        }

        if (declared.Any(d => d.Equals(workerTfm, StringComparison.OrdinalIgnoreCase)))
        {
            return workerTfm.ToLowerInvariant();
        }

        if (hasWorkerMajor)
        {
            string? bestModern = null;
            var bestMajor = -1;
            foreach (var item in declared)
            {
                if (SsisScriptManifestSerializer.TryParseModernDotNetMajor(item, out var major)
                    && major <= workerMajor
                    && major > bestMajor)
                {
                    bestMajor = major;
                    bestModern = item.Trim().ToLowerInvariant();
                }
            }
            if (bestModern is not null)
            {
                return bestModern;
            }
        }

        foreach (var candidate in new[] { "netstandard2.1", "netstandard2.0" })
        {
            if (declared.Any(d => d.Equals(candidate, StringComparison.OrdinalIgnoreCase)))
            {
                return candidate;
            }
        }

        throw new SsisCoreException(
            SsisErrorCodes.ScriptUnsupportedTfm,
            $"Shared library '{libPath}' targets [{string.Join(", ", declared)}] which is incompatible with Tier B ({workerTfm}).");
    }

    // The shim pins the worker bytes, including any shared libraries bundled in a single-file
    // publish. Keep random staging paths and the surrounding Git checkout out of those bytes.
    private static XElement[] WorkerBuildProperties() =>
    [
        new XElement("Deterministic", "true"),
        new XElement("EnableSourceControlManagerQueries", "false"),
        new XElement("EnableSourceLink", "false"),
        new XElement("PathMap", "$(MSBuildProjectDirectory.Replace(',', ',,').Replace('=', '=='))=/_/$(AssemblyName)")
    ];

    private static string GenerateWorkerCsproj(
        string assemblyName,
        string workerTfm,
        SsisScriptManifest manifest,
        IReadOnlyList<string> compileItems,
        IReadOnlyList<TierBSharedLibraryInfo> sharedLibs,
        string buildOutputDir,
        string publishOutputDir,
        RuntimeDeploymentMode runtimeDeployment)
    {
        var propGroup = new XElement(
            "PropertyGroup",
            new XElement("OutputType", "Exe"),
            new XElement("TargetFramework", workerTfm),
            new XElement("AssemblyName", assemblyName),
            new XElement("LangVersion", "latest"),
            new XElement("ImplicitUsings", "enable"),
            new XElement("Nullable", "enable"),
            WorkerBuildProperties(),
            new XElement("EnableDefaultCompileItems", "false"),
            new XElement("EnableDefaultEmbeddedResourceItems", "false"),
            new XElement("ImportDirectoryBuildProps", "false"),
            new XElement("ImportDirectoryBuildTargets", "false"),
            new XElement("ImportDirectoryPackagesProps", "false"),
            new XElement("ManagePackageVersionsCentrally", "false"),
            new XElement("RunAnalyzers", "false"),
            new XElement("RunAnalyzersDuringBuild", "false"),
            new XElement("UseSharedCompilation", "false"),
            new XElement("AppendTargetFrameworkToOutputPath", "false"),
            new XElement("OutputPath", buildOutputDir + Path.DirectorySeparatorChar));

        if (runtimeDeployment == RuntimeDeploymentMode.SelfContained)
        {
            propGroup.Add(
                new XElement("RuntimeIdentifier", SelfContainedRuntimeIdentifier),
                new XElement("SelfContained", "true"),
                new XElement("PublishSingleFile", "true"),
                new XElement("IncludeNativeLibrariesForSelfExtract", "true"),
                new XElement("PublishDir", publishOutputDir + Path.DirectorySeparatorChar));
        }

        var root = new XElement("Project", new XAttribute("Sdk", "Microsoft.NET.Sdk"), propGroup);

        var compileGroup = new XElement("ItemGroup");
        foreach (var item in compileItems)
        {
            compileGroup.Add(new XElement("Compile", new XAttribute("Include", item.Replace('/', '\\'))));
        }
        root.Add(compileGroup);

        var pkgGroup = new XElement(
            "ItemGroup",
            new XElement("PackageReference", new XAttribute("Include", SdkPackageId), new XAttribute("Version", SdkPackageVersion)));
        foreach (var pkg in manifest.Packages)
        {
            if (pkg.Id.Equals(SdkPackageId, StringComparison.OrdinalIgnoreCase)) continue;
            pkgGroup.Add(new XElement("PackageReference", new XAttribute("Include", pkg.Id), new XAttribute("Version", pkg.Version)));
        }
        root.Add(pkgGroup);

        if (sharedLibs.Count > 0)
        {
            var projGroup = new XElement("ItemGroup");
            foreach (var lib in sharedLibs)
            {
                projGroup.Add(new XElement("ProjectReference", new XAttribute("Include", lib.StagedProjectPath)));
            }
            root.Add(projGroup);
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    private static string GenerateShimGlueCsproj(
        string assemblyName,
        IReadOnlyList<string> compileRelativePaths,
        string shimDllPath,
        IReadOnlyList<SsisReferenceAssemblyInfo> ssisRefs,
        string workerEntryRelativePath,
        string outputDir,
        bool bundleWorker)
    {
        var propGroup = new XElement(
            "PropertyGroup",
            new XElement("TargetFramework", "net472"),
            new XElement("AssemblyName", assemblyName),
            new XElement("LangVersion", "12.0"),
            new XElement("Nullable", "enable"),
            new XElement("Deterministic", "true"),
            new XElement("CopyLocalLockFileAssemblies", "true"),
            new XElement("EnableDefaultCompileItems", "false"),
            new XElement("EnableDefaultEmbeddedResourceItems", "false"),
            new XElement("ImportDirectoryBuildProps", "false"),
            new XElement("ImportDirectoryBuildTargets", "false"),
            new XElement("ImportDirectoryPackagesProps", "false"),
            new XElement("ManagePackageVersionsCentrally", "false"),
            new XElement("RunAnalyzers", "false"),
            new XElement("RunAnalyzersDuringBuild", "false"),
            new XElement("UseSharedCompilation", "false"),
            new XElement("AppendTargetFrameworkToOutputPath", "false"),
            new XElement("OutputPath", outputDir + Path.DirectorySeparatorChar));

        var root = new XElement("Project", new XAttribute("Sdk", "Microsoft.NET.Sdk"), propGroup);
        var compileGroup = new XElement("ItemGroup");
        foreach (var path in compileRelativePaths)
        {
            compileGroup.Add(new XElement("Compile", new XAttribute("Include", path.Replace('/', '\\'))));
        }
        root.Add(compileGroup);
        root.Add(new XElement(
            "ItemGroup",
            new XElement("PackageReference", new XAttribute("Include", "Microsoft.NETFramework.ReferenceAssemblies.net472"), new XAttribute("Version", "1.0.3"), new XAttribute("PrivateAssets", "all"))));

        var refGroup = new XElement(
            "ItemGroup",
            new XElement(
                "Reference",
                new XAttribute("Include", "Varia.Ssis.ScriptProxyShim"),
                new XElement("HintPath", shimDllPath),
                new XElement("Private", "true")));
        foreach (var ssisRef in ssisRefs)
        {
            refGroup.Add(new XElement(
                "Reference",
                new XAttribute("Include", ssisRef.AssemblyName),
                new XElement("HintPath", ssisRef.FilePath),
                new XElement("Private", "false"),
                new XElement("SpecificVersion", "false")));
        }
        root.Add(refGroup);

        // Local Windows and Hybrid Split keep framework-dependent worker files in the proxy, never as
        // VSTA assemblies. Publish and the larger self-contained EXE use their configured path.
        if (bundleWorker)
        {
            propGroup.Add(new XElement("DefineConstants", "$(DefineConstants);VARIA_LOCAL_WORKER"));
            var workerDir = Path.GetDirectoryName(workerEntryRelativePath)!;
            root.Add(new XElement("ItemGroup",
                new XElement("EmbeddedResource",
                    new XAttribute("Include", $"{workerDir}/*.dll;{workerDir}/*.runtimeconfig.json;{workerDir}/*.deps.json"),
                    new XElement("WithCulture", "false"),
                    new XElement("LogicalName", "Varia.Worker.%(Filename)%(Extension)"))));
        }

        // The worker is built (or published as a single EXE) before the shim. Pin that exact
        // output so a same-named, stale Worker in ProxyPath cannot run after a rebuild.
        const string digestFile = "src/VariaWorkerDigest.g.cs";
        root.Add(new XElement(
            "Target",
            new XAttribute("Name", "VariaCaptureWorkerHash"),
            new XAttribute("BeforeTargets", "CoreCompile"),
            new XElement("GetFileHash",
                new XAttribute("Files", workerEntryRelativePath),
                new XAttribute("Algorithm", "SHA256"),
                new XElement("Output", new XAttribute("TaskParameter", "Hash"), new XAttribute("PropertyName", "_VariaWorkerSha256"))),
            new XElement("Error",
                new XAttribute("Condition", "'$(_VariaWorkerSha256)' == ''"),
                new XAttribute("Text", "Cannot build the Tier B proxy without the worker SHA-256.")),
            new XElement("WriteLinesToFile",
                new XAttribute("File", digestFile),
                new XAttribute("Overwrite", "true"),
                new XAttribute("WriteOnlyWhenDifferent", "true"),
                // Escape the semicolon for the MSBuild Lines item list.
                new XAttribute("Lines", $"namespace {WrapperGenerator.SanitizeNamespace(assemblyName)} {{ internal static class VariaWorkerDigest {{ internal const string Sha256 = \"$(_VariaWorkerSha256)\"%3B }} }}")),
            new XElement("ItemGroup", new XElement("Compile", new XAttribute("Include", digestFile)))));

        // Declare the one private .NET Framework dependency before MSBuild prepares resources.
        root.Add(new XElement("ItemGroup",
            new XElement("EmbeddedResource", new XAttribute("Include", shimDllPath),
                new XElement("WithCulture", "false"),
                new XElement("LogicalName", TierAProjectStager.EmbeddedResourcePrefix + ProxyShimFileName))));

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    private static string GenerateHardenedLibCsproj(
        string assemblyName,
        string targetFramework,
        IReadOnlyList<string> compileItems,
        IReadOnlyList<ScriptNuGetPackageRef> packageReferences)
    {
        var propGroup = new XElement(
            "PropertyGroup",
            new XElement("TargetFramework", targetFramework),
            new XElement("AssemblyName", assemblyName),
            new XElement("LangVersion", "latest"),
            new XElement("Nullable", "enable"),
            WorkerBuildProperties(),
            new XElement("EnableDefaultCompileItems", "false"),
            new XElement("EnableDefaultEmbeddedResourceItems", "false"),
            new XElement("ImportDirectoryBuildProps", "false"),
            new XElement("ImportDirectoryBuildTargets", "false"),
            new XElement("ImportDirectoryPackagesProps", "false"),
            new XElement("ManagePackageVersionsCentrally", "false"),
            new XElement("RunAnalyzers", "false"),
            new XElement("RunAnalyzersDuringBuild", "false"),
            new XElement("UseSharedCompilation", "false"));

        var root = new XElement("Project", new XAttribute("Sdk", "Microsoft.NET.Sdk"), propGroup);
        var compileGroup = new XElement("ItemGroup");
        foreach (var item in compileItems)
        {
            compileGroup.Add(new XElement("Compile", new XAttribute("Include", item.Replace('/', '\\'))));
        }
        root.Add(compileGroup);

        if (packageReferences.Count > 0)
        {
            var pkgGroup = new XElement("ItemGroup");
            foreach (var pkg in packageReferences)
            {
                pkgGroup.Add(new XElement("PackageReference", new XAttribute("Include", pkg.Id), new XAttribute("Version", pkg.Version)));
            }
            root.Add(pkgGroup);
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    private static string GenerateNuGetConfig(IReadOnlyList<string> sources)
    {
        var sourcesEl = new XElement("packageSources", new XElement("clear"));
        for (var i = 0; i < sources.Count; i++)
        {
            sourcesEl.Add(new XElement("add", new XAttribute("key", $"varia-tierb-source-{i + 1}"), new XAttribute("value", sources[i])));
        }
        var config = new XElement(
            "configuration",
            sourcesEl,
            new XElement("fallbackPackageFolders", new XElement("clear")),
            new XElement("disabledPackageSources", new XElement("clear")));
        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(config));
    }

    private static void VerifyManagedPeHeader(byte[] bytes, string label)
    {
        try
        {
            using var ms = new MemoryStream(bytes, writable: false);
            using var pe = new PEReader(ms);
            if (!pe.HasMetadata || pe.PEHeaders.CorHeader is null)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Compiled Tier B output '{label}' is not a valid managed PE assembly.");
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or InvalidOperationException)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Compiled Tier B output '{label}' has an invalid PE header.", ex);
        }
    }

    private static void VerifyExecutablePeHeader(byte[] bytes, string label)
    {
        try
        {
            using var ms = new MemoryStream(bytes, writable: false);
            using var pe = new PEReader(ms);
            if (pe.PEHeaders.PEHeader is null || pe.PEHeaders.IsDll)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Published self-contained Tier B output '{label}' is not a valid PE executable.");
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or InvalidOperationException)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Published self-contained Tier B output '{label}' has an invalid PE header.", ex);
        }
    }

    private static string ResolveWorkerTfm(string? requested)
    {
        if (string.IsNullOrWhiteSpace(requested)) return DefaultWorkerTargetFramework;
        var trimmed = requested.Trim().ToLowerInvariant();
        if (SsisScriptManifestSerializer.TryParseModernDotNetMajor(trimmed, out _)) return trimmed;
        throw new SsisCoreException(
            SsisErrorCodes.ScriptUnsupportedTfm,
            $"Unsupported Tier B target framework '{requested}' (expected modern supported .NET TFM net{SsisScriptManifestSerializer.MinSupportedTierBMajorVersion}.0+, e.g. {DefaultWorkerTargetFramework}).");
    }

    private static string ResolveDeliveryMode(string? requested)
    {
        if (string.IsNullOrWhiteSpace(requested)) return "proxyPath";
        var trimmed = requested.Trim();
        if (trimmed is "proxyPath" or "verifiedCache") return trimmed;
        throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported Tier B proxy delivery mode '{requested}'.");
    }

    private static IEnumerable<string> EnumerateContainedCsFiles(string canonicalRoot, string currentDir, int depth)
    {
        if (depth > ExternalizedScriptStore.MaxDirectoryDepth)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Shared library nesting exceeds maximum depth.");
        }
        foreach (var entry in Directory.EnumerateFileSystemEntries(currentDir))
        {
            var name = Path.GetFileName(entry);
            if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                || name.Equals("obj", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            var resolved = SsisPathGuard.ResolveContainedPath(canonicalRoot, entry);
            var attrs = File.GetAttributes(resolved);
            if ((attrs & FileAttributes.Directory) != 0)
            {
                foreach (var nested in EnumerateContainedCsFiles(canonicalRoot, resolved, depth + 1)) yield return nested;
            }
            else if (resolved.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            {
                yield return resolved;
            }
        }
    }

    private static string EscapeCSharpString(string value) =>
        value
            .Replace("\\", "\\\\", StringComparison.Ordinal)
            .Replace("\"", "\\\"", StringComparison.Ordinal)
            .Replace("\r", "\\r", StringComparison.Ordinal)
            .Replace("\n", "\\n", StringComparison.Ordinal)
            .Replace("\u0085", "\\u0085", StringComparison.Ordinal)
            .Replace("\u2028", "\\u2028", StringComparison.Ordinal)
            .Replace("\u2029", "\\u2029", StringComparison.Ordinal);

    private static void WriteUtf8(string path, string content)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        File.WriteAllText(path, content.Replace("\r\n", "\n"), Utf8NoBom);
    }
}
