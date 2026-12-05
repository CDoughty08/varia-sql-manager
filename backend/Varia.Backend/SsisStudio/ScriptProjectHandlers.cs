using System.Text;
using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Pure staging, extraction, inspection, and binary-injection handlers for SSIS Script Tasks and
/// Data Flow Script Components on the dedicated <c>ssisStudio</c> lane.
/// <para>
/// SECURITY INVARIANT: <c>Varia.Backend</c> NEVER spawns <c>dotnet restore</c>/<c>dotnet build</c>,
/// never invokes MSBuild, never loads untrusted user assemblies, and never hosts Roslyn.
/// Electron Main's <c>ScriptBuildRunner</c> executes builds directly from the staged folder.
/// </para>
/// </summary>
internal sealed class InspectPackageScriptsHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.inspect";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsInspectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var package = DtsxSerializer.LoadFile(canonicalRoot, resolvedPkg);
        var entries = ExternalizedScriptStore.InspectPackageScripts(canonicalRoot, resolvedPkg, package);

        var dtos = entries
            .Take(SsisStudioLimits.MaxScriptsPerProject)
            .Select(e => new SsisStudioPackageScriptDto(
                e.Kind == SsisScriptKind.ScriptComponent ? "scriptComponent" : "scriptTask",
                e.TargetId,
                e.DisplayName,
                e.VstaProjectName,
                e.Language,
                e.SourcePath,
                e.Externalized,
                e.HasBinary,
                e.DataFlowRefId,
                [.. e.ReadOnlyVariables],
                [.. e.ReadWriteVariables],
                e.Manifest?.Tier ?? "tierA",
                e.Manifest?.SharedLibraries.Select(l => l.Path).ToList() ?? []))
            .ToList();

        return Task.FromResult<object>(new SsisStudioScriptsInspectResult(package.ObjectName, dtos));
    }
}

internal sealed class ExtractScriptHandler : ISsisStudioHandler
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public string MethodName => "ssisStudio.scripts.extract";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsExtractArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.SourcePath is not null)
        {
            SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        }

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var package = DtsxSerializer.LoadFile(canonicalRoot, resolvedPkg);

        var stripBinaries = args.StripSourceBinaries ?? true;
        var result = ExternalizedScriptStore.ExtractToExternalFolder(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            targetVersion,
            args.SourcePath,
            stripBinaries);

        if (result.StrippedSourceBinary && (args.WriteUpdatedPackage ?? false))
        {
            RequireUnencryptedPackageForWrite(package, "write updated package after extracting script");
            var saveMode = ResolveSaveMode(package, args.CleanGitMode);
            var updatedXml = DtsxSerializer.Write(package, saveMode);
            WriteAtomicUtf8(resolvedPkg, updatedXml);
        }

        return Task.FromResult<object>(new SsisStudioScriptsExtractResult(
            result.SourcePath,
            result.VstaProjectName,
            [.. result.WrittenFiles],
            result.StrippedSourceBinary));
    }

    internal static void RequireUnencryptedPackageForWrite(DtsxPackage package, string operation)
    {
        if (package.ProtectionLevel != SsisProtectionLevel.DontSaveSensitive)
        {
            throw new RequestException(
                SsisErrorCodes.UnsupportedProtectionLevel,
                $"Cannot {operation} for package with ProtectionLevel '{package.ProtectionLevel}' without re-encryption support. Switch to DontSaveSensitive or save through an encrypted project build.");
        }
    }

    internal static DtsxSaveMode ResolveSaveMode(DtsxPackage package, bool? cleanGitMode)
    {
        if (cleanGitMode.HasValue)
        {
            return cleanGitMode.Value ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
        }
        // Preserve existing <DTS:DesignTimeProperties> in Mixed-Team packages unless Clean Git Mode is explicitly requested.
        return package.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit;
    }

    internal static void WriteAtomicUtf8(string path, string content)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temp, content, Utf8NoBom);
            File.Move(temp, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temp))
            {
                try { File.Delete(temp); } catch (IOException) { }
            }
        }
    }
}

internal sealed class StageTierAScriptHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.stageTierA";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsStageTierAArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.StagingRoot, "stagingRoot", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        if (args.PackagePath is not null) SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.TargetId is not null) SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.ConfiguredRefDir is not null) SsisStudioLimits.RequireBounded(args.ConfiguredRefDir, "configuredRefDir", SsisStudioLimits.MaxPathChars);
        if (args.LocalRefCacheRoot is not null) SsisStudioLimits.RequireBounded(args.LocalRefCacheRoot, "localRefCacheRoot", SsisStudioLimits.MaxPathChars);
        if (args.PreCachedILRepackExePath is not null) SsisStudioLimits.RequireBounded(args.PreCachedILRepackExePath, "preCachedILRepackExePath", SsisStudioLimits.MaxPathChars);

        if (args.NuGetPackageSources is { Count: > 16 })
        {
            throw new RequestException("INVALID_PARAMS", "At most 16 NuGet package sources may be specified.");
        }
        if (args.NuGetPackageSources is not null)
        {
            foreach (var src in args.NuGetPackageSources)
            {
                SsisStudioLimits.RequireBounded(src, "nuGetPackageSources", SsisStudioLimits.MaxPathChars);
            }
        }

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        DtsxPackage? package = null;
        string? resolvedPkg = null;
        if (!string.IsNullOrWhiteSpace(args.PackagePath))
        {
            resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            package = DtsxSerializer.LoadFile(canonicalRoot, resolvedPkg);
        }

        var refOptions = new SsisReferenceDiscoveryOptions(
            ConfiguredRefDir: args.ConfiguredRefDir,
            LocalCacheRoot: args.LocalRefCacheRoot,
            AllowSyntheticStubs: false,
            SearchLocalWindowsSql: true);

        var staged = TierAProjectStager.Stage(new TierAStagingRequest(
            SolutionRoot: canonicalRoot,
            StagingRoot: args.StagingRoot,
            SourcePath: args.SourcePath,
            TargetServerVersion: targetVersion,
            PackagePath: resolvedPkg,
            Package: package,
            TargetId: args.TargetId,
            ReferenceOptions: refOptions,
            NuGetPackageSources: args.NuGetPackageSources,
            PreCachedILRepackExePath: args.PreCachedILRepackExePath));

        return Task.FromResult<object>(new SsisStudioScriptsStageTierAResult(
            staged.StagingDir,
            staged.ProjectFilePath,
            staged.NuGetConfigPath,
            staged.OutputDir,
            staged.VstaProjectName,
            staged.TargetBand,
            staged.ReferenceSourceKind,
            [.. staged.MissingReferences],
            staged.SharedLibraries.Select(l => new SsisStudioSharedLibraryStagedDto(
                l.SourceRelativePath,
                l.AssemblyName,
                l.TargetFramework,
                l.SourceFileCount)).ToList(),
            staged.UsesILRepack,
            [.. staged.Warnings]));
    }
}

internal sealed class FinalizeTierAScriptHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.finalizeTierA";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsFinalizeTierAArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.StagingRoot, "stagingRoot", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.OutputDir, "outputDir", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.VstaProjectName, "vstaProjectName", 128);
        SsisScriptManifestSerializer.ValidateVstaProjectName(args.VstaProjectName);
        if (args.PackagePath is not null) SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.OutputPackagePath is not null) SsisStudioLimits.RequireBounded(args.OutputPackagePath, "outputPackagePath", SsisStudioLimits.MaxPathChars);
        if (args.TargetId is not null) SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var canonicalStagingRoot = SsisPathGuard.CanonicalizeRoot(args.StagingRoot);
        var containedOutputDir = SsisPathGuard.ResolveContainedPath(canonicalStagingRoot, args.OutputDir);
        var inspection = TierAProjectStager.InspectBuildOutput(containedOutputDir, args.VstaProjectName);

        var injected = false;
        string? writtenPackagePath = null;
        if (!string.IsNullOrWhiteSpace(args.PackagePath) && !string.IsNullOrWhiteSpace(args.TargetId))
        {
            var resolvedSourcePkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            var package = DtsxSerializer.LoadFile(canonicalRoot, resolvedSourcePkg);
            ExtractScriptHandler.RequireUnencryptedPackageForWrite(package, "inject compiled script binary");
            var (_, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, args.SourcePath);
            ExternalizedScriptStore.InjectCompiledScript(package, args.TargetId, sources, inspection.AssemblyBytes, inspection.AssemblyName);

            var destPkg = !string.IsNullOrWhiteSpace(args.OutputPackagePath)
                ? SsisPathGuard.ResolveContainedPath(canonicalRoot, args.OutputPackagePath)
                : resolvedSourcePkg;
            var destDir = Path.GetDirectoryName(destPkg);
            if (!string.IsNullOrEmpty(destDir))
            {
                var safeDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, destDir);
                Directory.CreateDirectory(safeDir);
            }
            var saveMode = ExtractScriptHandler.ResolveSaveMode(package, args.CleanGitMode);
            ExtractScriptHandler.WriteAtomicUtf8(destPkg, DtsxSerializer.Write(package, saveMode));
            injected = true;
            writtenPackagePath = destPkg;
        }

        return Task.FromResult<object>(new SsisStudioScriptsFinalizeTierAResult(
            inspection.AssemblyName,
            inspection.AssemblyBytes.Length,
            [.. inspection.EmbeddedDependencies],
            inspection.Warnings.Select(w => new SsisStudioScriptBuildWarningDto(
                w.Code,
                w.Kind,
                w.AssemblyName,
                w.RelativePath,
                w.Message)).ToList(),
            injected,
            writtenPackagePath));
    }
}

internal sealed class DiscoverScriptRefsHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.discoverRefs";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsDiscoverRefsArgs>(parameters, json);
        if (args.ConfiguredRefDir is not null) SsisStudioLimits.RequireBounded(args.ConfiguredRefDir, "configuredRefDir", SsisStudioLimits.MaxPathChars);
        if (args.LocalRefCacheRoot is not null) SsisStudioLimits.RequireBounded(args.LocalRefCacheRoot, "localRefCacheRoot", SsisStudioLimits.MaxPathChars);

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        var options = new SsisReferenceDiscoveryOptions(
            ConfiguredRefDir: args.ConfiguredRefDir,
            LocalCacheRoot: args.LocalRefCacheRoot,
            AllowSyntheticStubs: false,
            SearchLocalWindowsSql: true);

        SsisReferenceDiscoveryResult result;
        if ((args.ExtractToCache ?? false) && !string.IsNullOrWhiteSpace(args.LocalRefCacheRoot))
        {
            result = SsisReferenceAssemblyLocator.ExtractMetadataRefStubs(targetVersion, args.LocalRefCacheRoot, options);
        }
        else
        {
            result = SsisReferenceAssemblyLocator.Discover(targetVersion, options);
        }

        return Task.FromResult<object>(new SsisStudioScriptsDiscoverRefsResult(
            result.TargetBand,
            result.SourceKind,
            result.Complete,
            result.Resolved.Select(r => new SsisStudioRefAssemblyDto(
                r.AssemblyName,
                r.Version,
                r.PublicKeyToken,
                r.SourceKind,
                r.MetadataOnly)).ToList(),
            [.. result.Missing]));
    }
}

internal sealed class StageTierBScriptHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.stageTierB";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsStageTierBArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.StagingRoot, "stagingRoot", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.BundledSdkDir, "bundledSdkDir", SsisStudioLimits.MaxPathChars);
        if (args.PackagePath is not null) SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.TargetId is not null) SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.ConfiguredRefDir is not null) SsisStudioLimits.RequireBounded(args.ConfiguredRefDir, "configuredRefDir", SsisStudioLimits.MaxPathChars);
        if (args.LocalRefCacheRoot is not null) SsisStudioLimits.RequireBounded(args.LocalRefCacheRoot, "localRefCacheRoot", SsisStudioLimits.MaxPathChars);
        if (args.TargetFramework is not null) SsisStudioLimits.RequireBounded(args.TargetFramework, "targetFramework", 32);
        if (args.ProxyDeliveryMode is not null) SsisStudioLimits.RequireBounded(args.ProxyDeliveryMode, "proxyDeliveryMode", 32);
        if (args.RuntimeDeployment is not null) SsisStudioLimits.RequireBounded(args.RuntimeDeployment, "runtimeDeployment", 32);

        if (args.NuGetPackageSources is { Count: > 16 })
        {
            throw new RequestException("INVALID_PARAMS", "At most 16 NuGet package sources may be specified.");
        }
        if (args.NuGetPackageSources is not null)
        {
            foreach (var src in args.NuGetPackageSources)
            {
                SsisStudioLimits.RequireBounded(src, "nuGetPackageSources", SsisStudioLimits.MaxPathChars);
            }
        }

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        DtsxPackage? package = null;
        string? resolvedPkg = null;
        if (!string.IsNullOrWhiteSpace(args.PackagePath))
        {
            resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            package = DtsxSerializer.LoadFile(canonicalRoot, resolvedPkg);
        }

        var refOptions = new SsisReferenceDiscoveryOptions(
            ConfiguredRefDir: args.ConfiguredRefDir,
            LocalCacheRoot: args.LocalRefCacheRoot,
            AllowSyntheticStubs: false,
            SearchLocalWindowsSql: true);

        RuntimeDeploymentMode? requestedRuntimeDeployment = args.RuntimeDeployment is not null
            ? SsisScriptManifestSerializer.ParseRuntimeDeploymentMode(args.RuntimeDeployment)
            : null;

        var staged = TierBProjectStager.Stage(new TierBStagingRequest(
            SolutionRoot: canonicalRoot,
            StagingRoot: args.StagingRoot,
            SourcePath: args.SourcePath,
            TargetServerVersion: targetVersion,
            BundledSdkDir: args.BundledSdkDir,
            PackagePath: resolvedPkg,
            Package: package,
            TargetId: args.TargetId,
            ReferenceOptions: refOptions,
            NuGetPackageSources: args.NuGetPackageSources,
            TargetFramework: args.TargetFramework,
            ProxyDeliveryMode: args.ProxyDeliveryMode,
            BatchSize: args.BatchSize ?? TierBProjectStager.DefaultBatchSize,
            RuntimeDeployment: requestedRuntimeDeployment));

        return Task.FromResult<object>(new SsisStudioScriptsStageTierBResult(
            staged.StagingDir,
            staged.WorkerProjectFilePath,
            staged.ShimProjectFilePath,
            staged.NuGetConfigPath,
            staged.WorkerOutputDir,
            staged.ShimOutputDir,
            staged.VstaProjectName,
            staged.WorkerTargetFramework,
            staged.DeliveryMode,
            staged.BatchSize,
            staged.TargetBand,
            staged.ReferenceSourceKind,
            [.. staged.MissingReferences],
            staged.SharedLibraries.Select(l => new SsisStudioSharedLibraryStagedDto(
                l.SourceRelativePath,
                l.AssemblyName,
                l.TargetFramework,
                l.SourceFileCount)).ToList(),
            [.. staged.Warnings],
            SsisScriptManifestSerializer.FormatRuntimeDeploymentMode(staged.RuntimeDeployment)));
    }
}

internal sealed class FinalizeTierBScriptHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.finalizeTierB";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsFinalizeTierBArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.StagingRoot, "stagingRoot", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.WorkerOutputDir, "workerOutputDir", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.VstaProjectName, "vstaProjectName", 128);
        SsisScriptManifestSerializer.ValidateVstaProjectName(args.VstaProjectName);
        if (args.ShimOutputDir is not null) SsisStudioLimits.RequireBounded(args.ShimOutputDir, "shimOutputDir", SsisStudioLimits.MaxPathChars);
        if (args.RuntimeDeployment is not null) SsisStudioLimits.RequireBounded(args.RuntimeDeployment, "runtimeDeployment", 32);

        var canonicalStagingRoot = SsisPathGuard.CanonicalizeRoot(args.StagingRoot);
        var containedWorkerOut = SsisPathGuard.ResolveContainedPath(canonicalStagingRoot, args.WorkerOutputDir);
        string? containedShimOut = null;
        if (!string.IsNullOrWhiteSpace(args.ShimOutputDir))
        {
            containedShimOut = SsisPathGuard.ResolveContainedPath(canonicalStagingRoot, args.ShimOutputDir);
        }

        var runtimeDeployment = SsisScriptManifestSerializer.ParseRuntimeDeploymentMode(args.RuntimeDeployment);
        var inspection = TierBProjectStager.InspectBuildOutput(containedWorkerOut, args.VstaProjectName, containedShimOut, runtimeDeployment);

        return Task.FromResult<object>(new SsisStudioScriptsFinalizeTierBResult(
            inspection.WorkerAssemblyName,
            inspection.WorkerAssemblyBytes.Length,
            inspection.WorkerSha256Hex,
            inspection.CompanionFileCount,
            inspection.ShimAssemblyBytes is { Length: > 0 },
            inspection.ShimAssemblyBytes?.Length ?? 0,
            inspection.Warnings.Select(w => new SsisStudioScriptBuildWarningDto(
                w.Code,
                w.Kind,
                w.AssemblyName,
                w.RelativePath,
                w.Message)).ToList(),
            SsisScriptManifestSerializer.FormatRuntimeDeploymentMode(runtimeDeployment)));
    }
}
