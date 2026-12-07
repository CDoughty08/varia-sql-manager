using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Offline, zero-COM SSIS Portability Analyzer handler (<c>ssisStudio.portability.analyze</c>).
/// Safe in Restricted (Untrusted) Mode: never loads assemblies, executes COM, or makes network calls,
/// strips all sensitive values immediately after parsing, and preserves solution search cache via
/// <c>SsisStudioDispatcher.ReadOnlySearchSafeMethods</c>.
/// </summary>
internal sealed class AnalyzePortabilityHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.portability.analyze";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPortabilityAnalyzeArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.ProjectPath is not null)
            SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var validatedTargetCaps = args.TargetCapabilities is not null
            ? ValidateAndMapCapabilities(args.TargetCapabilities)
            : null;
        var validatedSharedRoots = ValidateSharedFileRoots(args.SharedFileRoots);

        string? cachedPassword = null;
        if (!string.IsNullOrWhiteSpace(args.SolutionSessionId) && !string.IsNullOrWhiteSpace(args.ProjectKey))
        {
            if (state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw))
            {
                cachedPassword = pw;
            }
        }

        var pkgDoc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
        var pkgXml = SsisXml.WriteCanonical(pkgDoc);
        var isRootEncrypted = pkgDoc.Root is not null
            && pkgDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);

        if (isRootEncrypted || SsisProjectInspector.HasEncryptedXml(pkgDoc))
        {
            if (IspacBuilder.LooksPasswordEncrypted(pkgXml))
            {
                if (string.IsNullOrEmpty(cachedPassword))
                {
                    if (isRootEncrypted)
                    {
                        throw new SsisCoreException(
                            SsisErrorCodes.InvalidPassword,
                            "Password-protected package must be unlocked before analyzing portability.");
                    }
                }
                else
                {
                    pkgXml = state.PasswordCrypto.DecryptPackageXml(pkgXml, cachedPassword.AsSpan());
                }
            }
            else if (isRootEncrypted)
            {
                // Whole-file DPAPI UserKey encryption: return a structured PORT001 blocker report cleanly.
                var syntheticPkg = new DtsxPackage
                {
                    ObjectName = Path.GetFileNameWithoutExtension(resolvedPkg),
                    ProtectionLevel = SsisProtectionLevel.EncryptAllWithUserKey,
                };
                var dpapiReport = SsisPortabilityAnalyzer.Analyze(syntheticPkg);
                SsisTargetPortabilityVerdict? dpapiVerdict = validatedTargetCaps is not null
                    ? SsisPortabilityAnalyzer.EvaluateForTarget(dpapiReport, validatedTargetCaps)
                    : null;
                return Task.FromResult<object>(ToDto(dpapiReport, dpapiVerdict));
            }
        }

        var package = DtsxSerializer.Parse(pkgXml);
        package.StripSensitive();

        string? projectDir = null;
        SsisProtectionLevel? projectProtectionLevel = null;
        List<ConnectionManagerDocument>? projectConnections = null;

        if (!string.IsNullOrWhiteSpace(args.ProjectPath))
        {
            var resolvedProj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
            if (!resolvedProj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
                throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

            projectDir = Path.GetDirectoryName(resolvedProj);
            if (!string.IsNullOrEmpty(projectDir) && File.Exists(resolvedProj))
            {
                var canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);
                try
                {
                    var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedProj);
                    var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);
                    var fallbackName = Path.GetFileNameWithoutExtension(resolvedProj);
                    if (SsisProjectInspector.HasEncryptedXml(dtprojDoc)
                        && !string.IsNullOrEmpty(cachedPassword)
                        && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
                    {
                        dtprojXml = provider.DecryptDtprojXml(dtprojXml, cachedPassword.AsSpan());
                    }

                    var projInfo = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
                    projectProtectionLevel = projInfo.ProtectionLevel;
                    projectConnections = [];
                    foreach (var cmEntry in projInfo.ConnectionManagers.Take(SsisStudioLimits.MaxConnectionsPerProject))
                    {
                        try
                        {
                            var normalizedRel = SsisPathGuard.NormalizeRelativeSsisPath(cmEntry.RelativePath);
                            var cmFull = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, normalizedRel);
                            if (!File.Exists(cmFull)) continue;
                            var cmXmlDoc = SsisXml.LoadFile(canonicalProjectDir, cmFull);
                            var cmXml = SsisXml.WriteCanonical(cmXmlDoc);
                            if (SsisProjectInspector.HasEncryptedXml(cmXmlDoc)
                                && !string.IsNullOrEmpty(cachedPassword)
                                && state.PasswordCrypto is SsisPasswordCryptoProvider cmProvider)
                            {
                                cmXml = cmProvider.DecryptConnectionManagerXml(cmXml, cachedPassword.AsSpan());
                            }
                            var cmDoc = ConnectionManagerSerializer.Parse(cmXml);
                            cmDoc.StripSensitive();
                            projectConnections.Add(cmDoc);
                        }
                        catch (SsisCoreException)
                        {
                            // Skip locked/unreadable connection manager files cleanly during portability scan.
                        }
                    }
                }
                catch (SsisCoreException)
                {
                    // Continue with package-only analysis if project metadata is unreadable.
                }
            }
        }

        IReadOnlyList<InstalledPluginInfo>? installedPlugins = null;
        try
        {
            installedPlugins = new PluginBundleStore().ListInstalledPlugins(canonicalRoot);
        }
        catch (SsisCoreException)
        {
            // Keep static portability analysis resilient even if the global plugin store is unreadable.
        }

        var ctx = new SsisPortabilityContext(
            SolutionRoot: canonicalRoot,
            PackagePath: resolvedPkg,
            ProjectDirectory: projectDir,
            ProjectProtectionLevel: projectProtectionLevel,
            ProjectConnectionManagers: projectConnections,
            InstalledPlugins: installedPlugins,
            SharedFileRoots: validatedSharedRoots);

        var report = SsisPortabilityAnalyzer.Analyze(package, ctx);
        SsisTargetPortabilityVerdict? verdict = validatedTargetCaps is not null
            ? SsisPortabilityAnalyzer.EvaluateForTarget(report, validatedTargetCaps)
            : null;

        return Task.FromResult<object>(ToDto(report, verdict));
    }

    private const int MaxCapabilityListItems = 256;
    private const int MaxCapabilityItemChars = 512;

    private static List<string>? ValidateSharedFileRoots(List<string>? roots)
    {
        if (roots is null || roots.Count == 0) return null;
        if (roots.Count > MaxCapabilityListItems)
            throw new RequestException("INVALID_PARAMS", $"sharedFileRoots exceeds maximum of {MaxCapabilityListItems} items.");
        var result = new List<string>(roots.Count);
        foreach (var item in roots)
        {
            if (string.IsNullOrWhiteSpace(item) || item.Length > MaxCapabilityItemChars)
                throw new RequestException("INVALID_PARAMS", "sharedFileRoots contains empty or oversized item.");
            result.Add(item.Trim());
        }
        return result;
    }

    private static SsisExecutionTargetCapabilities ValidateAndMapCapabilities(SsisStudioTargetCapabilitiesDto dto)
    {
        SsisStudioLimits.RequireBounded(dto.TargetId, "targetCapabilities.targetId", SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(dto.Kind, "targetCapabilities.kind", 64);
        if (!dto.Kind.Equals("localCrossPlatform", StringComparison.OrdinalIgnoreCase)
            && !dto.Kind.Equals("localWindows", StringComparison.OrdinalIgnoreCase)
            && !dto.Kind.Equals("remoteWindows", StringComparison.OrdinalIgnoreCase)
            && !dto.Kind.Equals("hybridSplit", StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException("INVALID_PARAMS", $"Unsupported targetCapabilities.kind '{dto.Kind}'.");
        }

        SsisStudioLimits.RequireBounded(dto.Os, "targetCapabilities.os", 32);
        if (!dto.Os.Equals("win32", StringComparison.OrdinalIgnoreCase)
            && !dto.Os.Equals("linux", StringComparison.OrdinalIgnoreCase)
            && !dto.Os.Equals("darwin", StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException("INVALID_PARAMS", $"Unsupported targetCapabilities.os '{dto.Os}'.");
        }

        SsisStudioLimits.RequireBounded(dto.Arch, "targetCapabilities.arch", 32);
        if (dto.SsisBand is not null)
        {
            SsisStudioLimits.RequireBounded(dto.SsisBand, "targetCapabilities.ssisBand", 64);
        }

        static List<string>? ValidateBoundedList(List<string>? items, string fieldName)
        {
            if (items is null) return null;
            if (items.Count > MaxCapabilityListItems)
            {
                throw new RequestException("INVALID_PARAMS", $"{fieldName} exceeds maximum of {MaxCapabilityListItems} items.");
            }
            var result = new List<string>(items.Count);
            foreach (var item in items)
            {
                if (item is null || item.Length > MaxCapabilityItemChars)
                {
                    throw new RequestException("INVALID_PARAMS", $"{fieldName} contains null or oversized item.");
                }
                result.Add(item);
            }
            return result;
        }

        return new SsisExecutionTargetCapabilities(
            TargetId: dto.TargetId,
            Kind: dto.Kind,
            Os: dto.Os,
            Arch: dto.Arch,
            SsisBand: dto.SsisBand,
            Supports32BitRuntime: dto.Supports32BitRuntime,
            InstalledProviders: ValidateBoundedList(dto.InstalledProviders, "targetCapabilities.installedProviders"),
            InstalledExtensions: ValidateBoundedList(dto.InstalledExtensions, "targetCapabilities.installedExtensions"),
            InstalledTools: ValidateBoundedList(dto.InstalledTools, "targetCapabilities.installedTools"),
            SupportsWindowsAuth: dto.SupportsWindowsAuth,
            SupportsMsdtc: dto.SupportsMsdtc,
            SupportsUnixOdbc: dto.SupportsUnixOdbc,
            RemoteWinFormsModes: ValidateBoundedList(dto.RemoteWinFormsModes, "targetCapabilities.remoteWinFormsModes"),
            LatencyMs: dto.LatencyMs);
    }

    private static SsisStudioPortabilityFindingDto ToFindingDto(SsisPortabilityFinding f) => new(
        Id: f.Id,
        RuleCode: f.RuleCode,
        Tier: f.Tier.ToToken(),
        Category: f.Category,
        Surface: f.Surface,
        NodeName: f.NodeName,
        Title: f.Title,
        Message: f.Message,
        NodeId: f.NodeId,
        DataFlowTaskId: f.DataFlowTaskId,
        ProviderOrComponent: f.ProviderOrComponent,
        Remediation: f.Remediation is null ? null : new SsisStudioPortabilityRemediationDto(
            Kind: f.Remediation.Kind,
            Label: f.Remediation.Label,
            TargetId: f.Remediation.TargetId,
            NodeId: f.Remediation.NodeId,
            ScriptSourcePath: f.Remediation.ScriptSourcePath,
            ParameterName: f.Remediation.ParameterName));

    private static SsisStudioPortabilityAnalyzeResult ToDto(
        SsisPortabilityReport report,
        SsisTargetPortabilityVerdict? verdict) => new(
        PackageName: report.PackageName,
        ProtectionLevel: report.ProtectionLevel.ToString(),
        OverallTier: report.OverallTier.ToToken(),
        Summary: new SsisStudioPortabilitySummaryDto(
            OverallTier: report.Summary.OverallTier.ToToken(),
            NativeCount: report.Summary.NativeCount,
            TranslatedCount: report.Summary.TranslatedCount,
            WindowsRequiredCount: report.Summary.WindowsRequiredCount,
            MissingDependencyCount: report.Summary.MissingDependencyCount,
            HybridEligible: report.Summary.HybridEligible,
            HybridBlockedReasons: [.. report.Summary.HybridBlockedReasons],
            HybridLeafNodeIds: report.Summary.HybridLeafNodeIds is not null ? [.. report.Summary.HybridLeafNodeIds] : null),
        Findings: report.Findings.Select(ToFindingDto).ToList(),
        NodeTiers: report.NodeTiers.ToDictionary(kv => kv.Key, kv => kv.Value.ToToken(), StringComparer.OrdinalIgnoreCase),
        Truncated: report.Truncated,
        ElapsedMs: report.ElapsedMs,
        TargetVerdict: verdict is null ? null : new SsisStudioTargetVerdictDto(
            TargetId: verdict.TargetId,
            TargetKind: verdict.TargetKind,
            CanExecute: verdict.CanExecute,
            EffectiveTier: verdict.EffectiveTier.ToToken(),
            Summary: verdict.Summary,
            Blockers: verdict.Blockers.Select(ToFindingDto).ToList(),
            Warnings: verdict.Warnings.Select(ToFindingDto).ToList(),
            InfoNotes: verdict.InfoNotes.Select(ToFindingDto).ToList(),
            RecommendedActions: verdict.RecommendedActions.Select(r => new SsisStudioPortabilityRemediationDto(
                Kind: r.Kind,
                Label: r.Label,
                TargetId: r.TargetId,
                NodeId: r.NodeId,
                ScriptSourcePath: r.ScriptSourcePath,
                ParameterName: r.ParameterName)).ToList()));
}

/// <summary>
/// Persists a user-confirmed Tier A → Tier B script migration (<c>varia.script.json</c> + updated <c>.cs</c> files).
/// Mutates workspace files, so intentionally excluded from <c>ReadOnlySearchSafeMethods</c>.
/// </summary>
internal sealed class ApplyTierBMigrationHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.portability.applyTierBMigration";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioApplyTierBMigrationArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SourcePath, "sourcePath", SsisStudioLimits.MaxPathChars);
        if (args.TargetFramework is not null)
            SsisStudioLimits.RequireBounded(args.TargetFramework, "targetFramework", 64);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var scriptDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.SourcePath);
        var manifestLockPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
        using var fileLock = await state.AcquireFileLockAsync(manifestLockPath, token).ConfigureAwait(false);

        var result = ScriptTierManifestUpdater.ApplyTierBMigration(
            solutionRoot: canonicalRoot,
            sourcePath: args.SourcePath,
            updatedSourceFiles: args.UpdatedSourceFiles,
            targetFrameworkOverride: args.TargetFramework);

        return new SsisStudioApplyTierBMigrationResult(
            SourcePath: result.SourcePath,
            PreviousTier: result.PreviousTier,
            NewTier: result.NewTier,
            TargetFramework: result.TargetFramework,
            UpdatedFiles: [.. result.UpdatedFiles]);
    }
}
