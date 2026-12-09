using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;

namespace Varia.SsisHost.Runtime;

internal sealed class ManagedDtsBandInfo
{
    public ManagedDtsBandInfo(string band, string sqlVersion, string assemblyVersion, bool installed, string? loadedVersion = null, string? location = null)
    {
        Band = band;
        SqlVersion = sqlVersion;
        AssemblyVersion = assemblyVersion;
        Installed = installed;
        LoadedVersion = loadedVersion;
        Location = location;
    }

    public string Band { get; }
    public string SqlVersion { get; }
    public string AssemblyVersion { get; }
    public bool Installed { get; }
    public string? LoadedVersion { get; }
    public string? Location { get; }
}

internal interface IManagedDtsLocator
{
    IReadOnlyList<ManagedDtsBandInfo> ProbeBands();
    Assembly LoadBand(string band);
}

/// <summary>Probes installed SQL Server 2019/2022/2025 ManagedDTS bands (15.0/16.0/17.0) strictly at runtime with zero compile-time Microsoft.SqlServer.* references.</summary>
internal sealed class WindowsManagedDtsLocator : IManagedDtsLocator
{
    public const string ManagedDtsSimpleName = "Microsoft.SqlServer.ManagedDTS";
    public const string PublicKeyToken = "89845dcd8080cc91";
    public const string DefaultBandEnvVar = "VARIA_SSIS_DEFAULT_BAND";

    /// <summary>Returns the configured default band from VARIA_SSIS_DEFAULT_BAND (set by remote ?band= query param) when valid, or null.</summary>
    public static string? TryGetConfiguredDefaultBand()
    {
        var configured = Environment.GetEnvironmentVariable(DefaultBandEnvVar)?.Trim();
        return configured is "15.0" or "16.0" or "17.0" ? configured : null;
    }

    /// <summary>Resolves the default ManagedDTS band, honoring VARIA_SSIS_DEFAULT_BAND before falling back to 16.0.</summary>
    public static string ResolveDefaultBand() => TryGetConfiguredDefaultBand() ?? "16.0";

    internal static readonly (string Band, string SqlVersion, string AssemblyVersion, int MajorVersion, string SqlFolder)[] SupportedBands =
    {
        ("15.0", "2019", "15.0.0.0", 15, "150"),
        ("16.0", "2022", "16.0.0.0", 16, "160"),
        ("17.0", "2025", "17.0.0.0", 17, "170")
    };

    private readonly Func<string, Assembly?> tryLoadByFullName;
    private readonly Func<string, string?> findSdkFile;
    private readonly Func<string, AssemblyName?> readAssemblyName;

    public WindowsManagedDtsLocator(
        Func<string, Assembly?>? tryLoadByFullName = null,
        Func<string, string?>? findSdkFile = null,
        Func<string, AssemblyName?>? readAssemblyName = null)
    {
        this.tryLoadByFullName = tryLoadByFullName ?? DefaultTryLoadByFullName;
        this.findSdkFile = findSdkFile ?? DefaultFindSdkFile;
        this.readAssemblyName = readAssemblyName ?? DefaultReadAssemblyName;
    }

    public static string StrongNameFor(string assemblyVersion) =>
        $"{ManagedDtsSimpleName}, Version={assemblyVersion}, Culture=neutral, PublicKeyToken={PublicKeyToken}";

    /// <summary>Verifies an assembly identity matches Microsoft.SqlServer.ManagedDTS with the expected major version, PublicKeyToken, and x64/MSIL architecture.</summary>
    public static bool IsVerifiedManagedDtsIdentity(AssemblyName? name, int expectedMajor)
    {
        if (name is null) return false;
        if (!string.Equals(name.Name, ManagedDtsSimpleName, StringComparison.Ordinal)) return false;
        if (name.Version is null || name.Version.Major != expectedMajor) return false;
        if (!SsisAssemblyResolver.IsCompatibleManagedArchitecture(name.ProcessorArchitecture)) return false;
        var token = name.GetPublicKeyToken();
        if (token is null || token.Length != 8) return false;
        var hex = BitConverter.ToString(token).Replace("-", string.Empty).ToLowerInvariant();
        return string.Equals(hex, PublicKeyToken, StringComparison.Ordinal);
    }

    public IReadOnlyList<ManagedDtsBandInfo> ProbeBands()
    {
        var results = new List<ManagedDtsBandInfo>(SupportedBands.Length);
        using (SsisAssemblyResolver.Shared.BeginSuppressCoreRedirects())
        {
            foreach (var (band, sqlVersion, assemblyVersion, majorVersion, sqlFolder) in SupportedBands)
            {
                var strongName = StrongNameFor(assemblyVersion);
                var loaded = tryLoadByFullName(strongName);
                if (loaded is not null)
                {
                    var loadedName = loaded.GetName();
                    if (tryLoadByFullName != DefaultTryLoadByFullName || IsVerifiedManagedDtsIdentity(loadedName, majorVersion))
                    {
                        results.Add(new ManagedDtsBandInfo(
                            band,
                            sqlVersion,
                            assemblyVersion,
                            installed: true,
                            loadedVersion: loadedName.Version?.ToString() ?? assemblyVersion,
                            location: SafeLocation(loaded)));
                        continue;
                    }
                }
                var sdkFile = findSdkFile(sqlFolder);
                if (sdkFile is not null)
                {
                    var identity = readAssemblyName(sdkFile);
                    if (IsVerifiedManagedDtsIdentity(identity, majorVersion))
                    {
                        results.Add(new ManagedDtsBandInfo(
                            band,
                            sqlVersion,
                            assemblyVersion,
                            installed: true,
                            loadedVersion: identity!.Version?.ToString() ?? assemblyVersion,
                            location: sdkFile));
                        continue;
                    }
                }
                results.Add(new ManagedDtsBandInfo(band, sqlVersion, assemblyVersion, installed: false));
            }
        }
        return results;
    }

    public Assembly LoadBand(string band)
    {
        using (SsisAssemblyResolver.Shared.BeginSuppressCoreRedirects())
        {
            foreach (var entry in SupportedBands)
            {
                if (!string.Equals(entry.Band, band, StringComparison.Ordinal)) continue;
                var strongName = StrongNameFor(entry.AssemblyVersion);
                var loaded = tryLoadByFullName(strongName);
                if (loaded is not null && (tryLoadByFullName != DefaultTryLoadByFullName || IsVerifiedManagedDtsIdentity(loaded.GetName(), entry.MajorVersion)))
                    return loaded;
                var sdkFile = findSdkFile(entry.SqlFolder);
                if (sdkFile is not null)
                {
                    var identity = readAssemblyName(sdkFile);
                    if (!IsVerifiedManagedDtsIdentity(identity, entry.MajorVersion))
                        throw new BadImageFormatException($"SDK assembly at '{sdkFile}' failed ManagedDTS {entry.Band} x64 identity verification.");
                    return Assembly.LoadFrom(sdkFile);
                }
                throw new FileNotFoundException($"SQL Server {entry.SqlVersion} Integration Services runtime (ManagedDTS {entry.Band}) is not installed.");
            }
        }
        throw new ArgumentException($"Unsupported SSIS target band '{band}'. Expected 15.0, 16.0, or 17.0.", nameof(band));
    }

    private static Assembly? DefaultTryLoadByFullName(string strongName)
    {
        try { return Assembly.Load(new AssemblyName(strongName)); }
        catch (Exception error) when (error is FileNotFoundException || error is FileLoadException || error is BadImageFormatException)
        {
            return null;
        }
    }

    private static AssemblyName? DefaultReadAssemblyName(string path)
    {
        try { return AssemblyName.GetAssemblyName(path); }
        catch (Exception error) when (error is FileNotFoundException || error is FileLoadException || error is BadImageFormatException || error is IOException || error is UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static string? DefaultFindSdkFile(string sqlFolder)
    {
        // Strictly x64 SQL Server band root — 32-bit SSIS installations are unsupported.
        var bandRoot = SsisAssemblyResolver.DefaultResolveBandRoot(sqlFolder);
        if (string.IsNullOrEmpty(bandRoot) || !Directory.Exists(bandRoot)) return null;
        var candidate = Path.Combine(bandRoot, "SDK", "Assemblies", ManagedDtsSimpleName + ".dll");
        if (!File.Exists(candidate)) return null;
        try
        {
            var canonicalRoot = RemoteHostPolicyGuard.CanonicalizeRealPath(bandRoot!);
            var canonicalFile = RemoteHostPolicyGuard.CanonicalizeRealPath(candidate);
            if (!SsisAssemblyResolver.IsContainedUnder(canonicalFile, canonicalRoot))
                return null;
            if (!SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(canonicalFile))
                return null;
            return canonicalFile;
        }
        catch
        {
            return null;
        }
    }

    private static string? SafeLocation(Assembly assembly)
    {
        try { return string.IsNullOrEmpty(assembly.Location) ? null : assembly.Location; }
        catch (NotSupportedException) { return null; }
    }
}
