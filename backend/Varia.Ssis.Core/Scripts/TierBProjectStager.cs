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
    RuntimeDeploymentMode? RuntimeDeployment = null);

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
        SsisScriptManifestSerializer.ValidateVstaProjectName(manifest.VstaProjectName);

        var workerTfm = ResolveWorkerTfm(request.TargetFramework ?? manifest.TargetFramework);
        var deliveryMode = ResolveDeliveryMode(request.ProxyDeliveryMode ?? manifest.ProxyDeliveryMode);
        var runtimeDeployment = request.RuntimeDeployment ?? SsisScriptManifestSerializer.ParseRuntimeDeploymentMode(manifest.RuntimeDeployment);
        var isSelfContained = runtimeDeployment == RuntimeDeploymentMode.SelfContained;
        var proxyPathParam = string.IsNullOrWhiteSpace(manifest.ProxyPathParameter) ? "$Project::ProxyPath" : manifest.ProxyPathParameter!.Trim();
        var batchSize = Math.Clamp(manifest.BatchSize ?? request.BatchSize, 1, 100_000);

        var refs = SsisReferenceAssemblyLocator.Discover(request.TargetServerVersion, request.ReferenceOptions);
        var warnings = new List<string>();
        if (!refs.Complete)
        {
            warnings.Add($"Missing SSIS {refs.TargetBand} reference assemblies for thin net472 shim glue: {string.Join(", ", refs.Missing)}. Worker {workerTfm} assembly can still compile independently.");
        }

        var safeName = WrapperGenerator.SanitizeIdentifier(manifest.VstaProjectName, "Script");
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

        var workerCompilePaths = new List<string>();
        foreach (var source in sources)
        {
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(source.RelativePath);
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

        // 2. Stage thin net472 SSIS shim glue (ScriptMain.g.cs or ComponentProxy.g.cs) referencing ScriptProxyShim.dll.
        var shimDir = SsisPathGuard.ResolveContainedPath(stagingDir, "shim");
        Directory.CreateDirectory(shimDir);
        var shimSrcDir = SsisPathGuard.ResolveContainedPath(shimDir, "src");
        Directory.CreateDirectory(shimSrcDir);

        var workerEntryFileName = workerAssemblyName + (isSelfContained ? ".exe" : ".dll");
        var glueFile = manifest.Kind == "scriptComponent"
            ? GenerateComponentProxyGlue(manifest, safeName, workerEntryFileName, deliveryMode, proxyPathParam, batchSize, runtimeDeployment)
            : GenerateScriptTaskGlue(manifest, safeName, workerEntryFileName, deliveryMode, proxyPathParam, runtimeDeployment);
        WriteUtf8(SsisPathGuard.ResolveContainedPath(shimSrcDir, glueFile.RelativePath), glueFile.Content);

        var shimOutputDir = SsisPathGuard.ResolveContainedPath(stagingDir, "out-shim");
        var shimProjectPath = SsisPathGuard.ResolveContainedPath(shimDir, safeName + ".csproj");
        var shimCsproj = GenerateShimGlueCsproj(
            safeName,
            "src/" + glueFile.RelativePath,
            shimDllPath,
            refs.Resolved,
            shimOutputDir);
        WriteUtf8(shimProjectPath, shimCsproj);

        return new TierBStagingResult(
            stagingDir,
            workerProjectPath,
            shimProjectPath,
            nugetConfigPath,
            workerOutputDir,
            shimOutputDir,
            manifest.VstaProjectName,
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
                if (shimInfo.Length <= SsisScriptLimits.MaxBinaryBytes)
                {
                    shimBytes = File.ReadAllBytes(candidateShim);
                    VerifyManagedPeHeader(shimBytes, safeName + ".dll");
                    shimPath = candidateShim;
                }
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
        var useProxyPath = deliveryMode == "proxyPath";
        var isSelfContained = runtimeDeployment == RuntimeDeploymentMode.SelfContained
            || workerAssemblyFileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);

        var code = $$"""
            // <auto-generated by Varia SSIS Studio — Tier B thin net472 Script Task proxy glue />
            #nullable disable
            using System;
            using System.Collections.Generic;
            using System.Text;
            using Varia.Ssis.ScriptProxyShim;

            namespace {{ns}}
            {
                public partial class ScriptMain
                {
                    private const string WorkerAssemblyFileName = "{{escapedWorker}}";
                    private const string ProxyPathParameterName = "{{escapedParam}}";
                    private const bool PreferProxyPathDelivery = {{(useProxyPath ? "true" : "false")}};
                    private const bool SelfContainedWorker = {{(isSelfContained ? "true" : "false")}};

                    public void Main()
                    {
                        var proxyDir = ResolveProxyDirectory();
                        var delivery = ProxyDeliveryResolver.ResolveFromProxyPath(proxyDir, WorkerAssemblyFileName);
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

                            var taskPayload = Encoding.UTF8.GetBytes("{\"taskName\":\"{{EscapeCSharpString(manifest.VstaProjectName)}}\"}");
                            ProxyBatchCodec.WriteFrame(host.PipeStream, ShimMessageKind.ExecuteTask, taskPayload);
                            if (!ProxyBatchCodec.TryReadFrame(host.PipeStream, out var resKind, out _, out var resPayload))
                            {
                                throw new InvalidOperationException("Tier B script proxy closed pipe before returning task result.");
                            }
                            if (resKind == ShimMessageKind.Error)
                            {
                                throw new InvalidOperationException("Tier B script task error: " + Encoding.UTF8.GetString(resPayload));
                            }

                            ProxyBatchCodec.WriteFrame(host.PipeStream, ShimMessageKind.Shutdown, Array.Empty<byte>());
                        }
                    }

                    private static string ResolveProxyDirectory()
                    {
                        var fromEnv = Environment.GetEnvironmentVariable("VARIA_SSIS_PROXY_PATH");
                        if (!string.IsNullOrWhiteSpace(fromEnv))
                        {
                            return fromEnv;
                        }
                        if (PreferProxyPathDelivery)
                        {
                            throw new InvalidOperationException("Configure SSIS parameter '" + ProxyPathParameterName + "' or environment variable VARIA_SSIS_PROXY_PATH.");
                        }
                        return ProxyDeliveryResolver.ResolveCacheRoot();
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

        var code = $$"""
            // <auto-generated by Varia SSIS Studio — Tier B thin net472 Script Component 10k-row batch proxy glue />
            #nullable disable
            using System;
            using System.Text;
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
                        var delivery = ProxyDeliveryResolver.ResolveFromProxyPath(proxyDirectory, WorkerAssemblyFileName);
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

                        ProxyBatchCodec.WriteFrame(_host.PipeStream, ShimMessageKind.Hello, Array.Empty<byte>());
                        if (!ProxyBatchCodec.TryReadFrame(_host.PipeStream, out var kind, out _, out _) || kind != ShimMessageKind.HelloAck)
                        {
                            throw new InvalidOperationException("Tier B component proxy handshake failed.");
                        }

                        var prePayload = Encoding.UTF8.GetBytes(string.IsNullOrWhiteSpace(contextJson) ? "{}" : contextJson);
                        ProxyBatchCodec.WriteFrame(_host.PipeStream, ShimMessageKind.ComponentPreExecute, prePayload);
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
                    }

                    public long ProcessPipelineBuffer(ISsisPipelineBufferAdapter input, ISsisPipelineBufferAdapter output)
                    {
                        if (_host == null || !_preExecuted) throw new InvalidOperationException("ComponentProxyBridge.Start() must be called before processing buffers.");
                        return ProxyBatchCodec.PumpBatches(_host.PipeStream, input, output, BatchSize);
                    }

                    public void PostExecute()
                    {
                        if (_host == null || !_preExecuted || _postExecuted) return;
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
                        var match = asm.GetTypes()
                            .FirstOrDefault(t => !t.IsAbstract && typeof(TBase).IsAssignableFrom(t) && t.GetConstructor(Type.EmptyTypes) is not null);
                        return match is null ? null : (TBase?)Activator.CreateInstance(match);
                    }
                }
            }
            """.Replace("\r\n", "\n") + "\n";

        return new GeneratedScriptFile("ProxyEntryPoint.g.cs", code);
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
            var content = File.ReadAllText(csFile, Encoding.UTF8).Replace("\r\n", "\n");
            if (content.Length > SsisScriptLimits.MaxSourceFileChars)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Shared library file '{relInLib}' exceeds maximum file length.");
            }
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
            new XElement("Deterministic", "true"),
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
        string glueRelativePath,
        string shimDllPath,
        IReadOnlyList<SsisReferenceAssemblyInfo> ssisRefs,
        string outputDir)
    {
        var propGroup = new XElement(
            "PropertyGroup",
            new XElement("TargetFramework", "net472"),
            new XElement("AssemblyName", assemblyName),
            new XElement("LangVersion", "12.0"),
            new XElement("Nullable", "enable"),
            new XElement("Deterministic", "true"),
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
        root.Add(new XElement("ItemGroup", new XElement("Compile", new XAttribute("Include", glueRelativePath.Replace('/', '\\')))));
        root.Add(new XElement(
            "ItemGroup",
            new XElement("PackageReference", new XAttribute("Include", "Microsoft.NETFramework.ReferenceAssemblies.net472"), new XAttribute("Version", "1.0.3"), new XAttribute("PrivateAssets", "all"))));

        var refGroup = new XElement(
            "ItemGroup",
            new XElement("Reference", new XAttribute("Include", "Varia.Ssis.ScriptProxyShim"), new XElement("HintPath", shimDllPath)));
        foreach (var ssisRef in ssisRefs)
        {
            refGroup.Add(new XElement(
                "Reference",
                new XAttribute("Include", ssisRef.AssemblyName),
                new XElement("HintPath", ssisRef.FilePath),
                new XElement("Private", "false")));
        }
        root.Add(refGroup);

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
            new XElement("Deterministic", "true"),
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
        value.Replace("\\", "\\\\").Replace("\"", "\\\"");

    private static void WriteUtf8(string path, string content)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        File.WriteAllText(path, content.Replace("\r\n", "\n"), Utf8NoBom);
    }
}
