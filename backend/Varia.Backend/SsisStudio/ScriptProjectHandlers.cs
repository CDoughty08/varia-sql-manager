using System.Text;
using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;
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
internal sealed class InspectPackageScriptsHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.inspect";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsInspectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var package = LoadForBuild(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey, args.AllowUserKeyForLocalHost);
        if (package is null)
            return Task.FromResult<object>(new SsisStudioScriptsInspectResult(Path.GetFileNameWithoutExtension(resolvedPkg), []));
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
                e.Manifest?.SharedLibraries.Select(l => l.Path).ToList() ?? [],
                e.IsLinked,
                e.Binding?.VariableBindings is not null ? new Dictionary<string, string>(e.Binding.VariableBindings, StringComparer.Ordinal) : null,
                e.Binding?.InputColumnBindings is not null ? new Dictionary<string, string>(e.Binding.InputColumnBindings, StringComparer.Ordinal) : null,
                e.Binding?.OutputColumnBindings is not null ? new Dictionary<string, string>(e.Binding.OutputColumnBindings, StringComparer.Ordinal) : null,
                ScriptContractScanner.ComputeBindingHash(e.Binding),
                e.Manifest?.RuntimeDeployment,
                e.Manifest?.ProxyDeliveryMode,
                SsisEnumParsing.TryParseTargetServerVersion(e.Manifest?.TargetServerVersion, out var band) ? band.ToDtprojString() : null))
            .ToList();

        return Task.FromResult<object>(new SsisStudioScriptsInspectResult(package.ObjectName, dtos,
            dtos.Count > 0 ? SsisFileRevisions.HashFile(resolvedPkg) : null, IspacBuilder.ProjectCalls(package)));
    }

    internal static DtsxPackage? LoadForBuild(SsisStudioWorkspaceState state, string root, string path,
        string? sessionId, string? projectKey, bool allowUserKeyForLocalHost)
    {
        // ManagedDTS alone can open UserKey payloads. Inspect only the visible structure of
        // partially encrypted packages, leaving fully encrypted files to the Windows host.
        if (allowUserKeyForLocalHost)
        {
            var doc = SsisXml.LoadFile(root, path);
            if (IspacBuilder.HasDpapiEncryptedPayload(doc))
                return doc.Root?.Name.LocalName == "EncryptedData" ? null : DtsxSerializer.Parse(SsisXml.WriteCanonical(doc));
        }
        return PackageGraphMapper.LoadPackageForEditing(state, root, path, sessionId, projectKey).Package;
    }
}

internal sealed class ExtractScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public string MethodName => "ssisStudio.scripts.extract";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        var stripBinaries = args.StripSourceBinaries ?? true;
        var result = ExternalizedScriptStore.ExtractToExternalFolder(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            targetVersion,
            args.SourcePath,
            stripBinaries,
            beforePackageRewrite: args.WriteUpdatedPackage == true
                ? () => SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval)
                : null);

        if (result.StrippedSourceBinary && (args.WriteUpdatedPackage ?? false))
        {
            SavePackageWithProtection(
                state,
                resolvedPkg,
                package,
                passwordUsed,
                args.SolutionSessionId,
                args.ProjectKey,
                args.CleanGitMode,
                "write updated package after extracting script");
        }

        return new SsisStudioScriptsExtractResult(
            result.SourcePath,
            result.VstaProjectName,
            [.. result.WrittenFiles],
            result.StrippedSourceBinary);
    }

    internal static void SavePackageWithProtection(
        SsisStudioWorkspaceState state,
        string destPkg,
        DtsxPackage package,
        string? passwordUsed,
        string? solutionSessionId,
        string? projectKey,
        bool? cleanGitMode,
        string operation)
    {
        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RequestException(
                SsisErrorCodes.UnsupportedProtectionLevel,
                $"Cannot {operation} for package with ProtectionLevel '{package.ProtectionLevel}' without DPAPI re-encryption.");
        }

        string? effectivePassword = passwordUsed;
        var requiresPassword = SsisProjectInspector.RequiresPassword(package.ProtectionLevel);
        if (requiresPassword)
        {
            if (string.IsNullOrEmpty(effectivePassword)
                && !string.IsNullOrWhiteSpace(solutionSessionId)
                && !string.IsNullOrWhiteSpace(projectKey)
                && state.TryGetProjectPassword(solutionSessionId, projectKey, out var cached))
            {
                effectivePassword = cached;
            }
            if (string.IsNullOrEmpty(effectivePassword))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidPassword,
                    $"Cannot {operation} for password-protected package without an unlocked project session.");
            }
        }

        var saveMode = ResolveSaveMode(package, cleanGitMode);
        var updatedXml = DtsxSerializer.Write(package, saveMode, stripSensitive: !requiresPassword);
        if (requiresPassword)
        {
            updatedXml = state.PasswordCrypto.EncryptPackageXml(updatedXml, effectivePassword!.AsSpan(), package.ProtectionLevel);
        }
        WriteAtomicUtf8(destPkg, updatedXml);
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

    internal static void WriteAtomicUtf8(string path, string content) =>
        SsisAtomicFile.WriteUtf8Atomic(path, content);
}

internal sealed class StageTierAScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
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
        if (args.VstaProjectNameOverride is not null) SsisStudioLimits.RequireBounded(args.VstaProjectNameOverride, "vstaProjectNameOverride", 128);
        if (args.TargetServerVersionOverride is not null) SsisStudioLimits.RequireBounded(args.TargetServerVersionOverride, "targetServerVersionOverride", 64);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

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
        SsisTargetServerVersion? targetVersionOverride = null;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersionOverride))
        {
            if (!SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersionOverride, out var parsedOverride))
            {
                throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersionOverride.");
            }
            targetVersionOverride = parsedOverride;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        DtsxPackage? package = null;
        string? resolvedPkg = null;
        if (!string.IsNullOrWhiteSpace(args.PackagePath))
        {
            resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            package = InspectPackageScriptsHandler.LoadForBuild(state, canonicalRoot, resolvedPkg,
                args.SolutionSessionId, args.ProjectKey, args.AllowUserKeyForLocalHost)
                ?? throw new RequestException("INVALID_PARAMS", "Cannot stage a script in a fully encrypted package.");
        }

        var refOptions = new SsisReferenceDiscoveryOptions(
            ConfiguredRefDir: args.ConfiguredRefDir,
            LocalCacheRoot: args.LocalRefCacheRoot,
            AllowSyntheticStubs: false,
            SearchLocalWindowsSql: true,
            AllowInstalledFallback: args.AllowInstalledFallback);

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
            PreCachedILRepackExePath: args.PreCachedILRepackExePath,
            VstaProjectNameOverride: args.VstaProjectNameOverride,
            TargetServerVersionOverride: targetVersionOverride));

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

internal sealed class FinalizeTierAScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.finalizeTierA";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var canonicalStagingRoot = SsisPathGuard.CanonicalizeRoot(args.StagingRoot);
        var containedOutputDir = SsisPathGuard.ResolveContainedPath(canonicalStagingRoot, args.OutputDir);
        var inspection = TierAProjectStager.InspectBuildOutput(containedOutputDir, args.VstaProjectName);

        var injected = false;
        string? writtenPackagePath = null;
        if (!string.IsNullOrWhiteSpace(args.PackagePath) && !string.IsNullOrWhiteSpace(args.TargetId))
        {
            var resolvedSourcePkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            var destPkg = !string.IsNullOrWhiteSpace(args.OutputPackagePath)
                ? SsisPathGuard.ResolveContainedPath(canonicalRoot, args.OutputPackagePath)
                : resolvedSourcePkg;
            using var fileLock = await state.AcquireFileLocksAsync([resolvedSourcePkg, destPkg], token).ConfigureAwait(false);

            var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedSourcePkg, args.SolutionSessionId, args.ProjectKey);
            var (_, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, args.SourcePath);
            ExternalizedScriptStore.InjectCompiledScript(package, args.TargetId, sources, inspection.AssemblyBytes, inspection.AssemblyName);
            if (string.Equals(destPkg, resolvedSourcePkg, OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
                    ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
                SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedSourcePkg, package, args.ConfirmedPasswordRemoval);
            else if (File.Exists(destPkg))
            {
                // A separate build output replaces its own connection managers, not the source's.
                var (destination, _) = PackageGraphMapper.LoadPackageForEditing(
                    state, canonicalRoot, destPkg, args.SolutionSessionId, args.ProjectKey);
                var relativePath = Path.GetRelativePath(canonicalRoot, destPkg).Replace('\\', '/');
                SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(
                    SsisConnectionSecretHelper.PasswordsOnDisk(relativePath, destination.ConnectionManagers), args.ConfirmedPasswordRemoval);
            }

            var destDir = Path.GetDirectoryName(destPkg);
            if (!string.IsNullOrEmpty(destDir))
            {
                var safeDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, destDir);
                Directory.CreateDirectory(safeDir);
            }
            ExtractScriptHandler.SavePackageWithProtection(
                state,
                destPkg,
                package,
                passwordUsed,
                args.SolutionSessionId,
                args.ProjectKey,
                args.CleanGitMode,
                "inject compiled script binary");
            injected = true;
            writtenPackagePath = destPkg;
        }

        return new SsisStudioScriptsFinalizeTierAResult(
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
            writtenPackagePath);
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
            SearchLocalWindowsSql: true,
            AllowInstalledFallback: args.AllowInstalledFallback);

        SsisReferenceDiscoveryResult result;
        if ((args.ExtractToCache ?? false) && !string.IsNullOrWhiteSpace(args.LocalRefCacheRoot))
        {
            result = SsisReferenceAssemblyLocator.ExtractMetadataRefStubs(targetVersion, args.LocalRefCacheRoot, options);
        }
        else
        {
            result = SsisReferenceAssemblyLocator.Discover(targetVersion, options);
        }

        return Task.FromResult<object>(ToResult(result));
    }

    // Main passes these paths directly to the isolated language host. Editor views expose only file names.
    internal static SsisStudioScriptsDiscoverRefsResult ToResult(SsisReferenceDiscoveryResult result) =>
        new(
            result.TargetBand,
            result.SourceKind,
            result.Complete,
            result.Resolved.Select(r => new SsisStudioRefAssemblyDto(
                r.AssemblyName,
                r.FilePath,
                r.Version,
                r.PublicKeyToken,
                r.SourceKind,
                r.MetadataOnly)).ToList(),
            [.. result.Missing]);
}

internal sealed class StageTierBScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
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
        if (args.VstaProjectNameOverride is not null) SsisStudioLimits.RequireBounded(args.VstaProjectNameOverride, "vstaProjectNameOverride", 128);
        if (args.TargetServerVersionOverride is not null) SsisStudioLimits.RequireBounded(args.TargetServerVersionOverride, "targetServerVersionOverride", 64);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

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
        SsisTargetServerVersion? targetVersionOverride = null;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersionOverride))
        {
            if (!SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersionOverride, out var parsedOverride))
            {
                throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersionOverride.");
            }
            targetVersionOverride = parsedOverride;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        DtsxPackage? package = null;
        string? resolvedPkg = null;
        if (!string.IsNullOrWhiteSpace(args.PackagePath))
        {
            resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            package = InspectPackageScriptsHandler.LoadForBuild(state, canonicalRoot, resolvedPkg,
                args.SolutionSessionId, args.ProjectKey, args.AllowUserKeyForLocalHost)
                ?? throw new RequestException("INVALID_PARAMS", "Cannot stage a script in a fully encrypted package.");
        }

        var refOptions = new SsisReferenceDiscoveryOptions(
            ConfiguredRefDir: args.ConfiguredRefDir,
            LocalCacheRoot: args.LocalRefCacheRoot,
            AllowSyntheticStubs: false,
            SearchLocalWindowsSql: true,
            AllowInstalledFallback: args.AllowInstalledFallback);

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
            RuntimeDeployment: requestedRuntimeDeployment,
            VstaProjectNameOverride: args.VstaProjectNameOverride,
            TargetServerVersionOverride: targetVersionOverride,
            BundleWorker: args.BundleWorker));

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

internal static class ScriptContractDtoMapper
{
    public static SsisStudioScriptContractDto ToContractDto(SsisScriptContract contract) => new(
        Inputs: contract.Inputs.Select(s => new SsisStudioScriptContractSlotDto(s.Name, s.ClrType, s.Required, s.Description, s.DefaultValue)).ToList(),
        Outputs: contract.Outputs.Select(s => new SsisStudioScriptContractSlotDto(s.Name, s.ClrType, s.Required, s.Description, s.DefaultValue)).ToList(),
        InputColumns: contract.InputColumns.Select(c => new SsisStudioScriptContractColumnSlotDto(c.Name, c.ClrType, c.Required, c.ReadWrite, c.Description)).ToList(),
        OutputColumns: contract.OutputColumns.Select(c => new SsisStudioScriptContractColumnSlotDto(c.Name, c.ClrType, c.Required, c.ReadWrite, c.Description)).ToList());

    public static SsisStudioScriptContractDiagnosticDto ToDiagnosticDto(ScriptContractDiagnostic d) => new(
        d.Code, d.Severity, d.SlotName, d.Message, d.SourceFile, d.Line);

    public static void CollectAvailableTargets(
        string canonicalRoot,
        string resolvedPkg,
        DtsxPackage package,
        string targetId,
        out bool isComponent,
        out List<string> availableVariables,
        out List<string> availableInputCols,
        out List<string> availableOutputCols,
        SsisStudioWorkspaceState? state = null,
        string? solutionSessionId = null,
        string? projectKey = null)
    {
        availableVariables = [];
        availableInputCols = [];
        availableOutputCols = [];
        var (_, comp, vars) = ExternalizedScriptStore.LocateScriptTarget(package, targetId);
        isComponent = comp is not null;

        foreach (var v in vars)
        {
            var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace.Trim();
            availableVariables.Add($"{ns}::{v.ObjectName}");
        }
        foreach (var p in package.PackageParameters)
        {
            availableVariables.Add($"$Package::{p.ObjectName}");
        }

        // Safely load sibling Project.params parameter names (strictly names only, never values;
        // decrypts when an unlocked session password is available and tolerates missing/locked files).
        var pkgDir = Path.GetDirectoryName(resolvedPkg);
        if (!string.IsNullOrEmpty(pkgDir))
        {
            var candidateParams = Path.Combine(pkgDir, "Project.params");
            if (File.Exists(candidateParams)
                && SsisPathGuard.TryResolveContainedPath(canonicalRoot, candidateParams, out var safeParamsPath, out _))
            {
                try
                {
                    var paramsDoc = SsisXml.LoadFile(canonicalRoot, safeParamsPath);
                    var paramsXml = SsisXml.WriteCanonical(paramsDoc);
                    if (SsisProjectInspector.HasEncryptedXml(paramsDoc)
                        && state is not null
                        && state.PasswordCrypto is SsisPasswordCryptoProvider cryptoProvider
                        && !string.IsNullOrWhiteSpace(solutionSessionId)
                        && !string.IsNullOrWhiteSpace(projectKey)
                        && state.TryGetProjectPassword(solutionSessionId, projectKey, out var cachedPw))
                    {
                        paramsXml = cryptoProvider.DecryptProjectParamsXml(paramsXml, cachedPw.AsSpan());
                    }
                    var projectParams = ProjectParamsSerializer.Parse(paramsXml);
                    foreach (var pp in projectParams.Parameters)
                    {
                        if (!string.IsNullOrWhiteSpace(pp.Name))
                        {
                            availableVariables.Add($"$Project::{pp.Name}");
                        }
                    }
                }
                catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
                {
                    // Encrypted-all or unreadable Project.params: omit project parameter names gracefully.
                }
            }
        }

        if (comp is not null)
        {
            foreach (var inp in comp.Inputs)
            {
                foreach (var col in inp.InputColumns)
                {
                    var label = !string.IsNullOrWhiteSpace(col.Name) ? col.Name : col.CachedName ?? col.LineageId;
                    if (!string.IsNullOrWhiteSpace(label)) availableInputCols.Add(label);
                }
            }
            foreach (var outp in comp.Outputs)
            {
                foreach (var col in outp.OutputColumns)
                {
                    var label = !string.IsNullOrWhiteSpace(col.Name) ? col.Name : col.LineageId;
                    if (!string.IsNullOrWhiteSpace(label)) availableOutputCols.Add(label);
                }
            }
        }
    }

    public static void ValidateBindingDictionary(Dictionary<string, string>? map, string fieldName)
    {
        if (map is null) return;
        if (map.Count > VariaLayoutSerializer.MaxBindingEntriesPerMap)
        {
            throw new RequestException("INVALID_PARAMS", $"'{fieldName}' exceeds maximum of {VariaLayoutSerializer.MaxBindingEntriesPerMap} bindings.");
        }
        foreach (var (k, v) in map)
        {
            SsisStudioLimits.RequireBounded(k, $"{fieldName}.key", VariaLayoutSerializer.MaxBindingNameChars);
            if (v is not null && v.Length > VariaLayoutSerializer.MaxBindingNameChars)
            {
                throw new RequestException("INVALID_PARAMS", $"'{fieldName}' value exceeds maximum length.");
            }
        }
    }
}

internal sealed class IndexSharedScriptsHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.indexShared";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsIndexSharedArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);

        var projects = new List<SharedScriptProjectDescriptor>();
        if (args.Projects is not null)
        {
            if (args.Projects.Count > SharedScriptIndex.MaxProjects)
            {
                throw new RequestException("INVALID_PARAMS", $"At most {SharedScriptIndex.MaxProjects} projects may be indexed.");
            }
            foreach (var p in args.Projects)
            {
                SsisStudioLimits.RequireBounded(p.ProjectId, "projects.projectId", SsisStudioLimits.MaxNameChars);
                SsisStudioLimits.RequireBounded(p.ProjectName, "projects.projectName", SsisStudioLimits.MaxNameChars);
                SsisStudioLimits.RequireBounded(p.ProjectDirectoryPath, "projects.projectDirectoryPath", SsisStudioLimits.MaxPathChars);
                projects.Add(new SharedScriptProjectDescriptor(p.ProjectId, p.ProjectName, p.ProjectDirectoryPath));
            }
        }

        var result = SharedScriptIndex.Build(args.RootPath, projects);
        var dtos = result.SharedScripts.Select(entry => new SsisStudioSharedScriptEntryDto(
            Name: entry.Name,
            SourcePath: entry.SourcePath,
            Kind: entry.Kind,
            Tier: entry.Tier,
            ManifestIsShared: entry.ManifestIsShared,
            PackageCount: entry.PackageCount,
            ProjectCount: entry.ProjectCount,
            UsageSummary: entry.UsageSummary,
            Contract: ScriptContractDtoMapper.ToContractDto(entry.Contract),
            Usages: entry.Usages.Select(u => new SsisStudioSharedScriptUsageDto(
                u.ProjectId,
                u.ProjectName,
                u.PackageName,
                u.PackageRelativePath,
                u.TargetId,
                u.TargetName,
                u.VstaProjectName,
                u.Kind,
                u.IsLinked,
                new Dictionary<string, string>(u.VariableBindings, StringComparer.Ordinal),
                new Dictionary<string, string>(u.InputColumnBindings, StringComparer.Ordinal),
                new Dictionary<string, string>(u.OutputColumnBindings, StringComparer.Ordinal))).ToList())).ToList();

        return Task.FromResult<object>(new SsisStudioScriptsIndexSharedResult(dtos, result.TotalUsages, result.Truncated));
    }
}

internal sealed class ScanScriptContractHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.scanContract";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsScanContractArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        if (args.PackagePath is not null) SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.TargetId is not null) SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, args.SourcePath);
        var scanned = ScriptContractScanner.Scan(manifest, sources);

        VariaScriptBinding? binding = null;
        var availableVariables = new List<string>();
        var availableInputCols = new List<string>();
        var availableOutputCols = new List<string>();
        var diagnostics = new List<ScriptContractDiagnostic>(scanned.Diagnostics);

        if (!string.IsNullOrWhiteSpace(args.PackagePath) && !string.IsNullOrWhiteSpace(args.TargetId))
        {
            var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            var (package, _) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
            binding = ExternalizedScriptStore.TryLoadScriptBinding(canonicalRoot, resolvedPkg, package, args.TargetId);
            ScriptContractDtoMapper.CollectAvailableTargets(
                canonicalRoot,
                resolvedPkg,
                package,
                args.TargetId,
                out var isComponent,
                out availableVariables,
                out availableInputCols,
                out availableOutputCols,
                state,
                args.SolutionSessionId,
                args.ProjectKey);

            diagnostics.AddRange(ScriptContractScanner.ValidateBindings(
                scanned.Contract,
                binding,
                availableVariables.Count > 0 ? availableVariables : null,
                isComponent ? availableInputCols : null,
                isComponent ? availableOutputCols : null));
        }

        var isShared = manifest.IsShared
            || binding?.IsLinked == true
            || VariaLayoutSerializer.IsSharedScriptPath(args.SourcePath);

        return Task.FromResult<object>(new SsisStudioScriptsScanContractResult(
            IsShared: isShared,
            Kind: manifest.Kind,
            Tier: manifest.Tier,
            DeclaringNamespace: scanned.DeclaringNamespace,
            DeclaringClassName: scanned.DeclaringClassName,
            Contract: ScriptContractDtoMapper.ToContractDto(scanned.Contract),
            VariableBindings: binding?.VariableBindings is not null ? new Dictionary<string, string>(binding.VariableBindings, StringComparer.Ordinal) : new Dictionary<string, string>(StringComparer.Ordinal),
            InputColumnBindings: binding?.InputColumnBindings is not null ? new Dictionary<string, string>(binding.InputColumnBindings, StringComparer.Ordinal) : new Dictionary<string, string>(StringComparer.Ordinal),
            OutputColumnBindings: binding?.OutputColumnBindings is not null ? new Dictionary<string, string>(binding.OutputColumnBindings, StringComparer.Ordinal) : new Dictionary<string, string>(StringComparer.Ordinal),
            AvailableVariables: availableVariables.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(v => v, StringComparer.OrdinalIgnoreCase).ToList(),
            AvailableInputColumns: availableInputCols.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToList(),
            AvailableOutputColumns: availableOutputCols.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(c => c, StringComparer.OrdinalIgnoreCase).ToList(),
            Diagnostics: diagnostics.Select(ScriptContractDtoMapper.ToDiagnosticDto).ToList(),
            BindingHash: ScriptContractScanner.ComputeBindingHash(binding)));
    }
}

internal sealed class UpdateScriptBindingsHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.updateBindings";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsUpdateBindingsArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.SourcePath is not null) SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);
        ScriptContractDtoMapper.ValidateBindingDictionary(args.VariableBindings, "variableBindings");
        ScriptContractDtoMapper.ValidateBindingDictionary(args.InputColumnBindings, "inputColumnBindings");
        ScriptContractDtoMapper.ValidateBindingDictionary(args.OutputColumnBindings, "outputColumnBindings");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, _) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        var updated = ExternalizedScriptStore.UpdateScriptBindings(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            args.VariableBindings,
            args.InputColumnBindings,
            args.OutputColumnBindings,
            args.IsLinked,
            args.SourcePath);

        var diagnostics = new List<SsisStudioScriptContractDiagnosticDto>();
        try
        {
            var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, updated.SourcePath);
            var scanned = ScriptContractScanner.Scan(manifest, sources);
            ScriptContractDtoMapper.CollectAvailableTargets(
                canonicalRoot,
                resolvedPkg,
                package,
                args.TargetId,
                out var isComponent,
                out var availableVariables,
                out var availableInputCols,
                out var availableOutputCols,
                state,
                args.SolutionSessionId,
                args.ProjectKey);
            var validation = ScriptContractScanner.ValidateBindings(
                scanned.Contract,
                updated,
                availableVariables.Count > 0 ? availableVariables : null,
                isComponent ? availableInputCols : null,
                isComponent ? availableOutputCols : null);
            diagnostics.AddRange(scanned.Diagnostics.Concat(validation).Select(ScriptContractDtoMapper.ToDiagnosticDto));
        }
        catch (SsisCoreException)
        {
            // Keep updated binding even if external folder is not yet populated.
        }

        return new SsisStudioScriptsUpdateBindingsResult(
            TargetId: updated.TargetId,
            SourcePath: updated.SourcePath,
            IsLinked: updated.IsLinked == true,
            VariableBindings: updated.VariableBindings is not null ? new Dictionary<string, string>(updated.VariableBindings, StringComparer.Ordinal) : new Dictionary<string, string>(StringComparer.Ordinal),
            InputColumnBindings: updated.InputColumnBindings is not null ? new Dictionary<string, string>(updated.InputColumnBindings, StringComparer.Ordinal) : new Dictionary<string, string>(StringComparer.Ordinal),
            OutputColumnBindings: updated.OutputColumnBindings is not null ? new Dictionary<string, string>(updated.OutputColumnBindings, StringComparer.Ordinal) : new Dictionary<string, string>(StringComparer.Ordinal),
            BindingHash: ScriptContractScanner.ComputeBindingHash(updated),
            Diagnostics: diagnostics);
    }
}

internal sealed class DetachScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.detach";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsDetachArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        if (args.WriteUpdatedPackage == true)
            SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var result = ExternalizedScriptStore.DetachToLocalCopy(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            targetVersion);

        if (args.WriteUpdatedPackage ?? false)
        {
            ExtractScriptHandler.SavePackageWithProtection(
                state,
                resolvedPkg,
                package,
                passwordUsed,
                args.SolutionSessionId,
                args.ProjectKey,
                args.CleanGitMode,
                "write updated package after detaching shared script");
        }

        return new SsisStudioScriptsDetachResult(
            result.NewSourcePath,
            result.PreviousSourcePath,
            result.NewVstaProjectName,
            [.. result.CopiedFiles]);
    }
}

internal sealed class InspectScriptTargetHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.inspectTarget";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsInspectTargetArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var (package, _) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        var info = ExternalizedScriptStore.InspectTarget(canonicalRoot, resolvedPkg, package, args.TargetId);
        return Task.FromResult<object>(new SsisStudioScriptsInspectTargetResult(
            Kind: info.Kind == SsisScriptKind.ScriptComponent ? "scriptComponent" : "scriptTask",
            TargetId: info.TargetId,
            DisplayName: info.DisplayName,
            VstaProjectName: info.VstaProjectName,
            Language: info.Language,
            EntryPoint: info.EntryPoint,
            SourcePath: info.SourcePath,
            Externalized: info.Externalized,
            HasBinary: info.HasBinary,
            IsLinked: info.IsLinked,
            Tier: info.Tier,
            TargetFramework: info.TargetFramework,
            ProxyDeliveryMode: info.ProxyDeliveryMode,
            RuntimeDeployment: info.RuntimeDeployment,
            BatchSize: info.BatchSize,
            ReadOnlyVariables: [.. info.ReadOnlyVariables],
            ReadWriteVariables: [.. info.ReadWriteVariables],
            Packages: info.Packages.Select(p => new SsisStudioScriptPackageRefDto(p.Id, p.Version)).ToList(),
            SharedLibraries: info.SharedLibraries.Select(l => new SsisStudioScriptSharedLibraryRefDto(l.Path, l.TargetFramework)).ToList(),
            Initialized: info.Initialized,
            DataFlowRefId: info.DataFlowRefId,
            Role: info.Role));
    }
}

internal sealed class EnsureExternalizedScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.ensureExternalized";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsEnsureExternalizedArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.Tier is not null) SsisStudioLimits.RequireBounded(args.Tier, "tier", 32);
        if (args.Role is not null) SsisStudioLimits.RequireBounded(args.Role, "role", 32);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        if (!string.IsNullOrWhiteSpace(args.TargetServerVersion)
            && !SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out targetVersion))
        {
            throw new RequestException("INVALID_PARAMS", "Unsupported targetServerVersion.");
        }

        List<ScriptNuGetPackageRef>? initialPackages = null;
        if (args.InitialPackages is not null)
        {
            if (args.InitialPackages.Count > SsisScriptLimits.MaxPackageReferences)
            {
                throw new RequestException("INVALID_PARAMS", $"initialPackages exceeds maximum of {SsisScriptLimits.MaxPackageReferences}.");
            }
            initialPackages = new List<ScriptNuGetPackageRef>(args.InitialPackages.Count);
            foreach (var p in args.InitialPackages)
            {
                SsisStudioLimits.RequireBounded(p.Id, "initialPackages.id", 128);
                SsisStudioLimits.RequireBounded(p.Version, "initialPackages.version", 64);
                initialPackages.Add(new ScriptNuGetPackageRef(p.Id, p.Version));
            }
        }

        List<ScriptSharedLibraryRef>? initialSharedLibraries = null;
        if (args.InitialSharedLibraries is not null)
        {
            if (args.InitialSharedLibraries.Count > SsisScriptLimits.MaxSharedLibraries)
            {
                throw new RequestException("INVALID_PARAMS", $"initialSharedLibraries exceeds maximum of {SsisScriptLimits.MaxSharedLibraries}.");
            }
            initialSharedLibraries = new List<ScriptSharedLibraryRef>(args.InitialSharedLibraries.Count);
            foreach (var l in args.InitialSharedLibraries)
            {
                SsisStudioLimits.RequireBounded(l.Path, "initialSharedLibraries.path", SsisStudioLimits.MaxPathChars);
                if (l.TargetFramework is not null) SsisStudioLimits.RequireBounded(l.TargetFramework, "initialSharedLibraries.targetFramework", 64);
                initialSharedLibraries.Add(new ScriptSharedLibraryRef(l.Path, l.TargetFramework));
            }
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        var result = ExternalizedScriptStore.EnsureExternalized(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            targetVersion,
            args.Tier,
            args.Role,
            initialPackages,
            initialSharedLibraries,
            args.StripSourceBinaries ?? true,
            beforePackageRewrite: () => SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval));

        if (result.PackageModified)
        {
            ExtractScriptHandler.SavePackageWithProtection(
                state,
                resolvedPkg,
                package,
                passwordUsed,
                args.SolutionSessionId,
                args.ProjectKey,
                args.CleanGitMode,
                "write updated package after ensuring externalized script");
        }

        return new SsisStudioScriptsEnsureExternalizedResult(
            SourcePath: result.SourcePath,
            VstaProjectName: result.VstaProjectName,
            Created: result.Created,
            Extracted: result.Extracted,
            WrittenFiles: [.. result.WrittenFiles],
            StrippedSourceBinary: result.StrippedSourceBinary,
            Tier: result.Tier,
            Kind: result.Kind == SsisScriptKind.ScriptComponent ? "scriptComponent" : "scriptTask",
            IsLinked: result.IsLinked);
    }
}

internal sealed class UpdateScriptConfigHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.updateConfig";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsUpdateConfigArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.Language is not null) SsisStudioLimits.RequireBounded(args.Language, "language", 32);
        if (args.EntryPoint is not null) SsisStudioLimits.RequireBounded(args.EntryPoint, "entryPoint", 128);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        ValidateBoundedStringList(args.ReadOnlyVariables, "readOnlyVariables", SsisScriptLimits.MaxVariables, 256);
        ValidateBoundedStringList(args.ReadWriteVariables, "readWriteVariables", SsisScriptLimits.MaxVariables, 256);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var result = ExternalizedScriptStore.UpdateConfig(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            args.Language,
            args.EntryPoint,
            args.ReadOnlyVariables,
            args.ReadWriteVariables);

        ExtractScriptHandler.SavePackageWithProtection(
            state,
            resolvedPkg,
            package,
            passwordUsed,
            args.SolutionSessionId,
            args.ProjectKey,
            args.CleanGitMode,
            "write updated package after updating script configuration");

        return new SsisStudioScriptsUpdateConfigResult(
            TargetId: result.TargetId,
            VstaProjectName: result.VstaProjectName,
            Language: result.Language,
            EntryPoint: result.EntryPoint,
            ReadOnlyVariables: [.. result.ReadOnlyVariables],
            ReadWriteVariables: [.. result.ReadWriteVariables],
            SyncedManifest: result.SyncedManifest,
            SyncedWrappers: result.SyncedWrappers);
    }

    private static void ValidateBoundedStringList(List<string>? values, string fieldName, int maxItems, int maxChars)
    {
        if (values is null) return;
        if (values.Count > maxItems)
        {
            throw new RequestException("INVALID_PARAMS", $"'{fieldName}' exceeds maximum of {maxItems} items.");
        }
        foreach (var v in values)
        {
            SsisStudioLimits.RequireBounded(v, fieldName, maxChars);
        }
    }
}

internal sealed class SyncScriptWrappersHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.syncWrappers";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsSyncWrappersArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, _) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        var result = ExternalizedScriptStore.SyncWrappers(canonicalRoot, resolvedPkg, package, args.TargetId);

        return new SsisStudioScriptsSyncWrappersResult(
            SourcePath: result.SourcePath,
            WrittenFiles: [.. result.WrittenFiles]);
    }
}

internal sealed class LinkSharedScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.linkShared";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsLinkSharedArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.SharedSourcePath, "sharedSourcePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        var result = ExternalizedScriptStore.LinkToSharedScript(
            canonicalRoot, resolvedPkg, package, args.TargetId, args.SharedSourcePath,
            beforePackageRewrite: () => SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval));

        if (result.PackageModified)
        {
            ExtractScriptHandler.SavePackageWithProtection(
                state,
                resolvedPkg,
                package,
                passwordUsed,
                args.SolutionSessionId,
                args.ProjectKey,
                args.CleanGitMode,
                "write updated package after linking shared script");
        }

        return new SsisStudioScriptsLinkSharedResult(
            TargetId: result.TargetId,
            VstaProjectName: result.VstaProjectName,
            SourcePath: result.SourcePath,
            Tier: result.Tier,
            IsLinked: result.IsLinked);
    }
}

internal sealed class PromoteToSharedScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.scripts.promoteToShared";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioScriptsPromoteToSharedArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TargetId, "targetId", SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.SharedName, "sharedName", 64);
        if (args.SolutionSessionId is not null) SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null) SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        var result = ExternalizedScriptStore.PromoteToSharedScript(
            canonicalRoot,
            resolvedPkg,
            package,
            args.TargetId,
            args.SharedName,
            args.RemoveLocalFolder ?? false,
            beforePackageRewrite: () => SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval));

        if (result.PackageModified)
        {
            ExtractScriptHandler.SavePackageWithProtection(
                state,
                resolvedPkg,
                package,
                passwordUsed,
                args.SolutionSessionId,
                args.ProjectKey,
                args.CleanGitMode,
                "write updated package after promoting script to shared");
        }

        return new SsisStudioScriptsPromoteToSharedResult(
            TargetId: result.TargetId,
            VstaProjectName: result.VstaProjectName,
            NewSourcePath: result.NewSourcePath,
            PreviousSourcePath: result.PreviousSourcePath,
            CopiedFiles: [.. result.CopiedFiles],
            RemovedLocalFolder: result.RemovedLocalFolder,
            Tier: result.Tier);
    }
}
