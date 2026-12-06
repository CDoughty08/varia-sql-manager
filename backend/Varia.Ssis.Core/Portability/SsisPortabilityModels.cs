using Varia.Ssis.Core.Plugins;

namespace Varia.Ssis.Core.Portability;

/// <summary>
/// 4-tier portability classification for SSIS packages, executables, connections, scripts, and Data Flow components.
/// </summary>
public enum SsisPortabilityTier
{
    NativeCrossPlatform = 0,
    TranslatedCrossPlatform = 1,
    WindowsRequired = 2,
    MissingDependency = 3,
}

public static class SsisPortabilityTierTokens
{
    public const string NativeCrossPlatform = "nativeCrossPlatform";
    public const string TranslatedCrossPlatform = "translatedCrossPlatform";
    public const string WindowsRequired = "windowsRequired";
    public const string MissingDependency = "missingDependency";

    public static string ToToken(this SsisPortabilityTier tier) => tier switch
    {
        SsisPortabilityTier.NativeCrossPlatform => NativeCrossPlatform,
        SsisPortabilityTier.TranslatedCrossPlatform => TranslatedCrossPlatform,
        SsisPortabilityTier.WindowsRequired => WindowsRequired,
        SsisPortabilityTier.MissingDependency => MissingDependency,
        _ => WindowsRequired,
    };

    public static SsisPortabilityTier Combine(SsisPortabilityTier left, SsisPortabilityTier right) =>
        (SsisPortabilityTier)Math.Max((int)left, (int)right);
}

public sealed record SsisPortabilityRemediation(
    string Kind,
    string Label,
    string? TargetId = null,
    string? NodeId = null,
    string? ScriptSourcePath = null,
    string? ParameterName = null);

public sealed record IlPortabilityFinding(
    string Kind,
    string Severity,
    string Symbol,
    string Message);

public sealed record IlPortabilityScanResult(
    string AssemblyName,
    bool IsPureIl,
    bool IsCrossPlatformCompatible,
    bool HasDynamicReflectionWarnings,
    IReadOnlyList<IlPortabilityFinding> Findings,
    IReadOnlyList<string> ReferencedDtsTypes,
    long ScannedBytes,
    string? Error = null);

public sealed record SsisPortabilityFinding(
    string Id,
    string RuleCode,
    SsisPortabilityTier Tier,
    string Category,
    string Surface,
    string NodeName,
    string Title,
    string Message,
    string? NodeId = null,
    string? DataFlowTaskId = null,
    string? ProviderOrComponent = null,
    SsisPortabilityRemediation? Remediation = null);

public sealed record SsisPortabilitySummary(
    SsisPortabilityTier OverallTier,
    int NativeCount,
    int TranslatedCount,
    int WindowsRequiredCount,
    int MissingDependencyCount,
    bool HybridEligible,
    IReadOnlyList<string> HybridBlockedReasons,
    IReadOnlyList<string>? HybridLeafNodeIds = null,
    IReadOnlyList<string>? HybridRemoteOnlyConnectionIds = null);

public sealed record SsisPortabilityReport(
    string PackageName,
    SsisProtectionLevel ProtectionLevel,
    SsisPortabilityTier OverallTier,
    SsisPortabilitySummary Summary,
    IReadOnlyList<SsisPortabilityFinding> Findings,
    IReadOnlyDictionary<string, SsisPortabilityTier> NodeTiers,
    bool Truncated,
    long ElapsedMs);

public sealed record SsisExecutionTargetCapabilities(
    string TargetId,
    string Kind,
    string Os,
    string Arch,
    string? SsisBand = null,
    bool Supports32BitRuntime = false,
    IReadOnlyList<string>? InstalledProviders = null,
    IReadOnlyList<string>? InstalledExtensions = null,
    IReadOnlyList<string>? InstalledTools = null,
    bool SupportsWindowsAuth = false,
    bool SupportsMsdtc = false,
    bool SupportsUnixOdbc = false,
    IReadOnlyList<string>? RemoteWinFormsModes = null,
    int? LatencyMs = null);

public sealed record SsisTargetPortabilityVerdict(
    string TargetId,
    string TargetKind,
    bool CanExecute,
    SsisPortabilityTier EffectiveTier,
    string Summary,
    IReadOnlyList<SsisPortabilityFinding> Blockers,
    IReadOnlyList<SsisPortabilityFinding> Warnings,
    IReadOnlyList<SsisPortabilityFinding> InfoNotes,
    IReadOnlyList<SsisPortabilityRemediation> RecommendedActions);

public sealed record SsisHybridEligibilityResult(
    bool Eligible,
    IReadOnlyList<string> WindowsRequiredLeafNodeIds,
    IReadOnlyList<string> BlockedReasons,
    IReadOnlyList<SsisPortabilityFinding> GuardrailFindings);

public sealed record SsisPortabilityContext(
    string? SolutionRoot = null,
    string? PackagePath = null,
    string? ProjectDirectory = null,
    SsisProtectionLevel? ProjectProtectionLevel = null,
    IReadOnlyList<ConnectionManagerDocument>? ProjectConnectionManagers = null,
    IReadOnlyDictionary<string, byte[]>? CustomAssemblyBytes = null,
    IReadOnlyList<string>? RequiredExternalTools = null,
    IReadOnlyList<InstalledPluginInfo>? InstalledPlugins = null,
    IReadOnlyDictionary<string, ExternalToolProbeResult>? ProbedExternalTools = null,
    IReadOnlyList<string>? SharedFileRoots = null);
