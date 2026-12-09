using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Security;
using Microsoft.Win32;

namespace Varia.SsisHost.Runtime;

/// <summary>
/// Band-scoped x64-only <see cref="AppDomain.AssemblyResolve"/> resolver for <c>Varia.SsisHost</c>.
/// Probes SQL Server Integration Services x64 directories (<c>Program Files\Microsoft SQL Server\&lt;150|160|170&gt;\DTS\*</c>
/// and <c>SDK\Assemblies</c>, plus 64-bit registry <c>SQLPath</c> installs) so third-party / proprietary custom tasks,
/// pipeline components, connection managers, enumerators, and log providers resolve cleanly during execution, validation,
/// metadata refresh, connection testing, and inspection, while enforcing symlink containment, x64/MSIL PE/COR20 checks,
/// strong-name PKT matching, no version downgrade, and core SSIS band redirects.
/// </summary>
internal sealed class SsisAssemblyResolver
{
    internal enum PublicKeyRequirementKind
    {
        Any,
        ExplicitUnsigned,
        ExactToken
    }

    internal readonly struct PublicKeyRequirement
    {
        public PublicKeyRequirement(PublicKeyRequirementKind kind, string? tokenHex = null)
        {
            Kind = kind;
            TokenHex = tokenHex;
        }

        public PublicKeyRequirementKind Kind { get; }
        public string? TokenHex { get; }

        public static PublicKeyRequirement FromAssemblyName(AssemblyName name)
        {
            var token = name.GetPublicKeyToken();
            if (token is null) return new PublicKeyRequirement(PublicKeyRequirementKind.Any);
            if (token.Length == 0) return new PublicKeyRequirement(PublicKeyRequirementKind.ExplicitUnsigned);
            if (token.Length == 8) return new PublicKeyRequirement(PublicKeyRequirementKind.ExactToken, FormatPublicKeyToken(token));
            return new PublicKeyRequirement(PublicKeyRequirementKind.ExplicitUnsigned);
        }
    }

    private static readonly HashSet<string> CoreSsisRedirectAssemblies = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.SqlServer.ManagedDTS",
        "Microsoft.SqlServer.DTSRuntimeWrap",
        "Microsoft.SqlServer.DTSPipelineWrap",
        "Microsoft.SqlServer.PipelineHost",
        "Microsoft.SqlServer.Dts.Design",
        "Microsoft.SqlServer.SQLTaskConnectionsWrap",
        "Microsoft.SqlServer.DTSUtilities",
        "Microsoft.SqlServer.DtsMsg",
        "Microsoft.SqlServer.TxScript",
        "Microsoft.SqlServer.ScriptTask",
        "Microsoft.SqlServer.SQLTask",
        "Microsoft.SqlServer.DtsTransferProvider",
        "Microsoft.SqlServer.ForEachFileEnumerator",
        "Microsoft.SqlServer.ForEachADOEnumerator",
        "Microsoft.SqlServer.ForEachNodeListEnumerator",
        "Microsoft.SqlServer.ForEachSMOEnumerator",
        "Microsoft.SqlServer.FileSystemTask",
        "Microsoft.SqlServer.SendMailTask",
        "Microsoft.SqlServer.ExecProcTask",
        "Microsoft.SqlServer.ExecPackageTask",
        "Microsoft.SqlServer.BulkInsertTask",
        "Microsoft.SqlServer.WebServiceTask",
        "Microsoft.SqlServer.XMLTask",
        "Microsoft.SqlServer.FtpTask"
    };

    private static readonly (string SubPath, int MaxSubdirDepth)[] DtsProbeSubfolders =
    {
        (@"DTS\PipelineComponents", 1),
        (@"DTS\Tasks", 1),
        (@"DTS\Connections", 1),
        (@"DTS\ForEachEnumerators", 1),
        (@"DTS\LogProviders", 1),
        (@"DTS\Binn", 0),
        (@"DTS\Binn\Smo", 0),
        (@"DTS\Extensions", 2),
        (@"SDK\Assemblies", 0)
    };

    private const int MaxSubdirsPerDirectory = 64;
    internal const int MaxTotalProbeDirs = 256;

    // PE / COR20 constants for strict x64/AnyCPU binary verification.
    private const ushort ImageFileMachineI386 = 0x014C;
    private const ushort ImageFileMachineAmd64 = 0x8664;
    private const ushort OptionalHeaderPe32Magic = 0x010B;
    private const ushort OptionalHeaderPe32PlusMagic = 0x020B;
    private const uint ComImageFlagsIlOnly = 0x00000001;
    private const uint ComImageFlags32BitRequired = 0x00000002;

    public static SsisAssemblyResolver Shared { get; } = new();

    private readonly object gate = new();
    private readonly Func<string, string?> resolveBandRoot;
    private readonly Func<string, AssemblyName?> readAssemblyName;
    private readonly Func<string, bool> isValidX64Image;
    private readonly Func<string, Assembly?> loadFromPath;
    private readonly Func<string, Assembly?> loadByStrongName;
    private readonly Func<Assembly[]> getLoadedAssemblies;
    private readonly Func<string, string> canonicalizePath;
    private readonly string? canonicalAppBase;

    private bool hooked;
    private string? activeBand;
    private string? activeSqlFolder;
    private int activeMajor;
    private string? activeCanonicalRoot;
    private List<string> activeProbeDirs = new();

    [ThreadStatic]
    private static HashSet<string>? inFlightSimpleNames;

    [ThreadStatic]
    private static int s_suppressCoreRedirects;

    public SsisAssemblyResolver(
        Func<string, string?>? resolveBandRoot = null,
        Func<string, AssemblyName?>? readAssemblyName = null,
        Func<string, Assembly?>? loadFromPath = null,
        Func<string, Assembly?>? loadByStrongName = null,
        Func<Assembly[]>? getLoadedAssemblies = null,
        Func<string, string>? canonicalizePath = null,
        Func<string, bool>? isValidX64Image = null)
    {
        this.resolveBandRoot = resolveBandRoot ?? DefaultResolveBandRoot;
        this.readAssemblyName = readAssemblyName ?? DefaultReadAssemblyName;
        this.isValidX64Image = isValidX64Image ?? (readAssemblyName is null ? IsValidX64OrAnyCpuManagedImage : static _ => true);
        this.loadFromPath = loadFromPath ?? DefaultLoadFromPath;
        this.loadByStrongName = loadByStrongName ?? DefaultLoadByStrongName;
        this.getLoadedAssemblies = getLoadedAssemblies ?? (() => AppDomain.CurrentDomain.GetAssemblies());
        this.canonicalizePath = canonicalizePath ?? SafeCanonicalizePath;
        canonicalAppBase = TryCanonicalize(AppDomain.CurrentDomain.BaseDirectory);
    }

    /// <summary>
    /// Temporarily suppresses core Microsoft SSIS cross-band redirects on the current thread so
    /// <see cref="WindowsManagedDtsLocator.ProbeBands"/> and <see cref="WindowsManagedDtsLocator.LoadBand"/>
    /// never mistake a redirected band for an installed band.
    /// </summary>
    public IDisposable BeginSuppressCoreRedirects()
    {
        s_suppressCoreRedirects++;
        return new CoreRedirectSuppressionScope();
    }

    private sealed class CoreRedirectSuppressionScope : IDisposable
    {
        private bool disposed;
        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            if (s_suppressCoreRedirects > 0)
                s_suppressCoreRedirects--;
        }
    }

    /// <summary>Activates band-scoped x64 probing for <paramref name="band"/> (15.0 / 16.0 / 17.0) and registers the process-wide AppDomain hook.</summary>
    public void ActivateBand(string band, bool registerAppDomainHook = true)
    {
        if (!TryMapBand(band, out var sqlFolder, out var major))
            return;

        var bandRoot = resolveBandRoot(sqlFolder);
        string? canonicalRoot = null;
        var probeDirs = new List<string>();
        if (!string.IsNullOrWhiteSpace(bandRoot) && Directory.Exists(bandRoot))
        {
            canonicalRoot = TryCanonicalize(bandRoot!);
            if (canonicalRoot is not null && !IsUnderProgramFilesX86(canonicalRoot))
            {
                BuildProbeDirectories(canonicalRoot, probeDirs);
            }
            else
            {
                canonicalRoot = null;
            }
        }

        lock (gate)
        {
            activeBand = band;
            activeSqlFolder = sqlFolder;
            activeMajor = major;
            activeCanonicalRoot = canonicalRoot;
            activeProbeDirs = probeDirs;
            if (registerAppDomainHook && !hooked)
            {
                AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve;
                hooked = true;
            }
        }
    }

    internal string? ActiveBand
    {
        get { lock (gate) return activeBand; }
    }

    internal IReadOnlyList<string> GetActiveProbeDirectories()
    {
        lock (gate) return activeProbeDirs.ToArray();
    }

    private Assembly? OnAssemblyResolve(object? sender, ResolveEventArgs args)
        => Resolve(args.Name, args.RequestingAssembly);

    /// <summary>Resolves <paramref name="requestedAssemblyName"/> within the active SQL Server x64 band (testable directly without mutating AppDomain).</summary>
    internal Assembly? Resolve(string? requestedAssemblyName, Assembly? requestingAssembly = null)
    {
        if (string.IsNullOrWhiteSpace(requestedAssemblyName)) return null;

        AssemblyName parsed;
        try { parsed = new AssemblyName(requestedAssemblyName); }
        catch { return null; }

        var simpleName = parsed.Name;
        if (!IsSafeAssemblySimpleName(simpleName)) return null;

        // Satellite resource assemblies are optional and probed heavily by WinForms/BCL; skip cleanly when absent.
        if (simpleName!.EndsWith(".resources", StringComparison.OrdinalIgnoreCase))
            return null;

        // Key reentrancy guard by simpleName so redirecting 15.0 -> 17.0 never triggers duplicate filesystem scans,
        // while transitive dependencies on distinct assembly names still resolve normally.
        var guard = inFlightSimpleNames ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (!guard.Add(simpleName))
            return null;

        try
        {
            string? band;
            string? sqlFolder;
            int major;
            string? canonicalRoot;
            List<string> probeDirs;
            lock (gate)
            {
                band = activeBand;
                sqlFolder = activeSqlFolder;
                major = activeMajor;
                canonicalRoot = activeCanonicalRoot;
                probeDirs = activeProbeDirs;
            }

            if (string.IsNullOrEmpty(band) || major <= 0)
                return null;

            var pktReq = PublicKeyRequirement.FromAssemblyName(parsed);
            var suppressRedirects = s_suppressCoreRedirects > 0;
            var isCoreAssembly = CoreSsisRedirectAssemblies.Contains(simpleName);

            // 1. Core Microsoft SSIS band redirect (matches DTExec.exe.config 10.0-17.0 -> active band).
            if (!suppressRedirects
                && isCoreAssembly
                && (pktReq.Kind == PublicKeyRequirementKind.Any
                    || (pktReq.Kind == PublicKeyRequirementKind.ExactToken
                        && string.Equals(pktReq.TokenHex, WindowsManagedDtsLocator.PublicKeyToken, StringComparison.Ordinal)))
                && parsed.Version is { Major: >= 10 and <= 17 }
                && parsed.Version.Major != major)
            {
                var redirected = ResolveCoreBandAssembly(simpleName, major, canonicalRoot);
                if (redirected is not null)
                    return redirected;
            }

            // 2. Return an already-loaded matching assembly from the current AppDomain when compatible with the active band.
            var loaded = FindAlreadyLoaded(simpleName, parsed.Version, pktReq, major, sqlFolder, suppressRedirects);
            if (loaded is not null)
                return loaded;

            // 3. Probe requesting assembly's directory ONLY when strictly contained under the trusted SQL band root or AppBase.
            var candidateDirs = new List<string>(probeDirs.Count + 1);
            var reqDir = TryGetTrustedRequestingDirectory(requestingAssembly, canonicalRoot);
            if (reqDir is not null)
                candidateDirs.Add(reqDir);
            candidateDirs.AddRange(probeDirs);

            string? bestPath = null;
            Version? bestVersion = null;
            var requireNonDowngrade = parsed.Version is not null && pktReq.Kind == PublicKeyRequirementKind.ExactToken;

            foreach (var dir in candidateDirs)
            {
                var dllPath = Path.Combine(dir, simpleName + ".dll");
                if (!File.Exists(dllPath)) continue;

                var realPath = TryCanonicalize(dllPath);
                if (realPath is null) continue;
                if (!IsWithinTrustedRoots(realPath, canonicalRoot)) continue;
                if (!isValidX64Image(realPath)) continue;

                var candidateName = readAssemblyName(realPath);
                if (!IsCompatibleCandidate(candidateName, simpleName, pktReq))
                    continue;

                if (suppressRedirects && isCoreAssembly && parsed.Version is not null && candidateName!.Version?.Major != parsed.Version.Major)
                    continue;

                if (requireNonDowngrade && (candidateName!.Version is null || candidateName.Version < parsed.Version))
                    continue;

                if (parsed.Version is not null && candidateName!.Version == parsed.Version)
                {
                    bestPath = realPath;
                    break;
                }

                if (bestPath is null || (candidateName!.Version is not null && (bestVersion is null || candidateName.Version > bestVersion)))
                {
                    bestPath = realPath;
                    bestVersion = candidateName!.Version;
                }
            }

            if (bestPath is null)
                return null;

            return loadFromPath(bestPath);
        }
        finally
        {
            guard.Remove(simpleName);
        }
    }

    private Assembly? ResolveCoreBandAssembly(string simpleName, int targetMajor, string? canonicalRoot)
    {
        var microsoftPkt = new PublicKeyRequirement(PublicKeyRequirementKind.ExactToken, WindowsManagedDtsLocator.PublicKeyToken);

        // Check already-loaded first.
        foreach (var asm in getLoadedAssemblies())
        {
            if (asm.IsDynamic) continue;
            AssemblyName? name;
            try { name = asm.GetName(); } catch { continue; }
            if (IsCompatibleCandidate(name, simpleName, microsoftPkt) && name!.Version?.Major == targetMajor)
            {
                return asm;
            }
        }

        // Try GAC strong name for active band.
        var strongName = $"{simpleName}, Version={targetMajor}.0.0.0, Culture=neutral, PublicKeyToken={WindowsManagedDtsLocator.PublicKeyToken}";
        var fromGac = loadByStrongName(strongName);
        if (fromGac is not null)
        {
            if (loadByStrongName != DefaultLoadByStrongName)
                return fromGac;
            AssemblyName? loadedName = null;
            try { loadedName = fromGac.GetName(); } catch { }
            if (loadedName is not null
                && IsCompatibleCandidate(loadedName, simpleName, microsoftPkt)
                && loadedName.Version?.Major == targetMajor)
            {
                return fromGac;
            }
        }

        // Fall back strictly to canonicalized SDK\Assemblies inside the active band root using our own delegates & containment.
        if (canonicalRoot is not null)
        {
            var sdkCandidate = Path.Combine(canonicalRoot, "SDK", "Assemblies", simpleName + ".dll");
            if (File.Exists(sdkCandidate))
            {
                var realSdk = TryCanonicalize(sdkCandidate);
                if (realSdk is not null
                    && IsContainedUnder(realSdk, canonicalRoot)
                    && isValidX64Image(realSdk))
                {
                    var identity = readAssemblyName(realSdk);
                    if (IsCompatibleCandidate(identity, simpleName, microsoftPkt) && identity!.Version?.Major == targetMajor)
                    {
                        return loadFromPath(realSdk);
                    }
                }
            }
        }

        return null;
    }

    private Assembly? FindAlreadyLoaded(
        string simpleName,
        Version? requestedVersion,
        PublicKeyRequirement pktReq,
        int snapshottedMajor,
        string? snapshottedSqlFolder,
        bool suppressRedirects)
    {
        Assembly? best = null;
        Version? bestVersion = null;
        var isCore = CoreSsisRedirectAssemblies.Contains(simpleName);

        foreach (var asm in getLoadedAssemblies())
        {
            if (asm.IsDynamic) continue;
            AssemblyName? name;
            try { name = asm.GetName(); } catch { continue; }
            if (!IsCompatibleCandidate(name, simpleName, pktReq))
                continue;

            // Never reuse a non-GAC assembly loaded from a different SQL Server band root (e.g. 160\DTS when 170 is active).
            if (IsLoadedFromDifferentSqlBand(asm, snapshottedSqlFolder))
                continue;

            if (requestedVersion is not null && name!.Version == requestedVersion)
                return asm;

            // For non-version-exact matches, only reuse already-loaded core SSIS assemblies on the active major
            // (when redirects are not suppressed) or unpinned requests.
            if (requestedVersion is null
                || (!suppressRedirects && isCore && name!.Version?.Major == snapshottedMajor))
            {
                if (best is null || (name!.Version is not null && (bestVersion is null || name.Version > bestVersion)))
                {
                    best = asm;
                    bestVersion = name!.Version;
                }
            }
        }
        return best;
    }

    private static bool IsLoadedFromDifferentSqlBand(Assembly asm, string? activeSqlFolder)
    {
        if (string.IsNullOrEmpty(activeSqlFolder)) return false;
        try
        {
            if (asm.GlobalAssemblyCache) return false;
            var location = asm.Location;
            if (string.IsNullOrWhiteSpace(location)) return false;
            foreach (var entry in WindowsManagedDtsLocator.SupportedBands)
            {
                if (string.Equals(entry.SqlFolder, activeSqlFolder, StringComparison.OrdinalIgnoreCase))
                    continue;
                var marker = Path.DirectorySeparatorChar + "Microsoft SQL Server" + Path.DirectorySeparatorChar + entry.SqlFolder + Path.DirectorySeparatorChar;
                if (location.IndexOf(marker, StringComparison.OrdinalIgnoreCase) >= 0)
                    return true;
            }
        }
        catch
        {
        }
        return false;
    }

    /// <summary>Explicit x64-only allowlist: accepts only Amd64 or MSIL (AnyCPU); rejects X86, Arm, IA64, and None.</summary>
    internal static bool IsCompatibleManagedArchitecture(ProcessorArchitecture architecture)
        => architecture == ProcessorArchitecture.Amd64 || architecture == ProcessorArchitecture.MSIL;

    internal static bool IsCompatibleCandidate(AssemblyName? candidate, string expectedSimpleName, PublicKeyRequirement pktReq)
    {
        if (candidate is null) return false;
        if (!string.Equals(candidate.Name, expectedSimpleName, StringComparison.OrdinalIgnoreCase))
            return false;
        if (!IsCompatibleManagedArchitecture(candidate.ProcessorArchitecture))
            return false;

        var candidateToken = candidate.GetPublicKeyToken();
        switch (pktReq.Kind)
        {
            case PublicKeyRequirementKind.Any:
                return true;
            case PublicKeyRequirementKind.ExplicitUnsigned:
                return candidateToken is null || candidateToken.Length == 0;
            case PublicKeyRequirementKind.ExactToken:
                var candidateHex = FormatPublicKeyToken(candidateToken);
                return string.Equals(candidateHex, pktReq.TokenHex, StringComparison.Ordinal);
            default:
                return false;
        }
    }

    /// <summary>
    /// Verifies the on-disk PE COFF machine header and CLR COR20 flags directly so x86-only, mixed-mode x86,
    /// ARM, ARM64, IA64, or corrupt images are deterministically rejected before <see cref="Assembly.LoadFrom(string)"/>.
    /// </summary>
    internal static bool IsValidX64OrAnyCpuManagedImage(string filePath)
    {
        try
        {
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            return IsValidX64OrAnyCpuManagedImage(fs);
        }
        catch
        {
            return false;
        }
    }

    internal static bool IsValidX64OrAnyCpuManagedImage(Stream stream)
    {
        try
        {
            if (stream.Length < 64) return false;
            using var reader = new BinaryReader(stream, System.Text.Encoding.ASCII, leaveOpen: true);

            // DOS header: "MZ" and e_lfanew at 0x3C.
            stream.Position = 0;
            if (reader.ReadUInt16() != 0x5A4D) return false;
            stream.Position = 0x3C;
            var peOffset = reader.ReadInt32();
            if (peOffset < 0 || peOffset + 24 > stream.Length) return false;

            // PE\0\0 signature + COFF header.
            stream.Position = peOffset;
            if (reader.ReadUInt32() != 0x00004550) return false;
            var machine = reader.ReadUInt16();
            var numberOfSections = reader.ReadUInt16();
            stream.Position += 12; // TimeDateStamp, PointerToSymbolTable, NumberOfSymbols
            var sizeOfOptionalHeader = reader.ReadUInt16();
            stream.Position += 2; // Characteristics

            // AMD64 native/mixed/managed binaries are always loadable in an x64 process.
            if (machine == ImageFileMachineAmd64)
                return true;

            // Only pure IL-only AnyCPU PE32 images (I386 without 32BITREQUIRED) are valid in an x64 process.
            if (machine != ImageFileMachineI386)
                return false;

            var optionalHeaderStart = stream.Position;
            if (sizeOfOptionalHeader < 224 || optionalHeaderStart + sizeOfOptionalHeader > stream.Length)
                return false;

            var optionalMagic = reader.ReadUInt16();
            if (optionalMagic != OptionalHeaderPe32Magic && optionalMagic != OptionalHeaderPe32PlusMagic)
                return false;

            // DataDirectory[14] (COM Descriptor / CLR header): offset 96 + 14*8 = 208 in PE32, 112 + 14*8 = 224 in PE32+.
            var clrDirOffset = optionalHeaderStart + (optionalMagic == OptionalHeaderPe32Magic ? 208 : 224);
            if (clrDirOffset + 8 > optionalHeaderStart + sizeOfOptionalHeader || clrDirOffset + 8 > stream.Length)
                return false;

            stream.Position = clrDirOffset;
            var clrRva = reader.ReadUInt32();
            var clrSize = reader.ReadUInt32();
            if (clrRva == 0 || clrSize < 20)
                return false;

            // Translate CLR header RVA -> file offset using the COFF section table.
            var sectionTableStart = optionalHeaderStart + sizeOfOptionalHeader;
            if (sectionTableStart + (long)numberOfSections * 40 > stream.Length)
                return false;

            long clrFileOffset = -1;
            for (var i = 0; i < numberOfSections; i++)
            {
                stream.Position = sectionTableStart + (long)i * 40 + 8;
                _ = reader.ReadUInt32(); // VirtualSize
                var virtualAddress = reader.ReadUInt32();
                var sizeOfRawData = reader.ReadUInt32();
                var pointerToRawData = reader.ReadUInt32();
                if (clrRva >= virtualAddress)
                {
                    var delta = (ulong)(clrRva - virtualAddress);
                    if (delta + 20UL <= sizeOfRawData)
                    {
                        clrFileOffset = (long)pointerToRawData + (long)delta;
                        break;
                    }
                }
            }

            if (clrFileOffset < 0 || clrFileOffset + 20 > stream.Length)
                return false;

            // IMAGE_COR20_HEADER.Flags is at +16 bytes into the CLR header.
            stream.Position = clrFileOffset + 16;
            var corFlags = reader.ReadUInt32();
            return (corFlags & ComImageFlagsIlOnly) != 0 && (corFlags & ComImageFlags32BitRequired) == 0;
        }
        catch
        {
            return false;
        }
    }

    internal static bool IsSafeAssemblySimpleName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name) || name!.Length > 260) return false;
        if (name.IndexOf("..", StringComparison.Ordinal) >= 0) return false;
        for (var i = 0; i < name.Length; i++)
        {
            var ch = name[i];
            if (char.IsControl(ch) || ch == '\\' || ch == '/' || ch == ':' || ch == '*' || ch == '?' || ch == '"' || ch == '<' || ch == '>' || ch == '|')
                return false;
        }
        return true;
    }

    private void BuildProbeDirectories(string canonicalBandRoot, List<string> target)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (subPath, maxDepth) in DtsProbeSubfolders)
        {
            if (target.Count >= MaxTotalProbeDirs) break;
            var dir = Path.Combine(canonicalBandRoot, subPath);
            if (!Directory.Exists(dir)) continue;
            AddContainedDirectoryTree(dir, canonicalBandRoot, maxDepth, seen, target);
        }
    }

    private void AddContainedDirectoryTree(
        string directory,
        string canonicalBandRoot,
        int remainingDepth,
        HashSet<string> seen,
        List<string> target)
    {
        if (target.Count >= MaxTotalProbeDirs)
            return;

        var canonical = TryCanonicalize(directory);
        if (canonical is null || !IsContainedUnder(canonical, canonicalBandRoot))
            return;
        if (!seen.Add(canonical))
            return;
        target.Add(canonical);

        if (remainingDepth <= 0 || target.Count >= MaxTotalProbeDirs) return;

        string[] children;
        try { children = Directory.GetDirectories(canonical); }
        catch { return; }

        Array.Sort(children, StringComparer.OrdinalIgnoreCase);
        var limit = Math.Min(children.Length, MaxSubdirsPerDirectory);
        for (var i = 0; i < limit && target.Count < MaxTotalProbeDirs; i++)
        {
            AddContainedDirectoryTree(children[i], canonicalBandRoot, remainingDepth - 1, seen, target);
        }
    }

    private string? TryGetTrustedRequestingDirectory(Assembly? requestingAssembly, string? canonicalBandRoot)
    {
        if (requestingAssembly is null || requestingAssembly.IsDynamic) return null;
        string? location;
        try { location = requestingAssembly.Location; }
        catch { return null; }
        if (string.IsNullOrWhiteSpace(location)) return null;
        var dir = Path.GetDirectoryName(location);
        if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return null;
        var canonicalDir = TryCanonicalize(dir!);
        if (canonicalDir is null) return null;
        return IsWithinTrustedRoots(canonicalDir, canonicalBandRoot) ? canonicalDir : null;
    }

    private bool IsWithinTrustedRoots(string canonicalCandidate, string? canonicalBandRoot)
    {
        if (canonicalBandRoot is not null && IsContainedUnder(canonicalCandidate, canonicalBandRoot))
            return true;
        if (canonicalAppBase is not null && IsContainedUnder(canonicalCandidate, canonicalAppBase))
            return true;
        return false;
    }

    internal static bool IsContainedUnder(string candidate, string root)
    {
        var normRoot = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var normCandidate = candidate.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (string.Equals(normCandidate, normRoot, StringComparison.OrdinalIgnoreCase))
            return true;
        return normCandidate.Length > normRoot.Length
            && normCandidate.StartsWith(normRoot, StringComparison.OrdinalIgnoreCase)
            && normCandidate[normRoot.Length] == Path.DirectorySeparatorChar;
    }

    private string? TryCanonicalize(string path)
    {
        try
        {
            var result = canonicalizePath(path);
            return string.IsNullOrWhiteSpace(result) ? null : result;
        }
        catch
        {
            return null;
        }
    }

    private static bool TryMapBand(string band, out string sqlFolder, out int major)
    {
        foreach (var entry in WindowsManagedDtsLocator.SupportedBands)
        {
            if (string.Equals(entry.Band, band, StringComparison.Ordinal))
            {
                sqlFolder = entry.SqlFolder;
                major = entry.MajorVersion;
                return true;
            }
        }
        sqlFolder = string.Empty;
        major = 0;
        return false;
    }

    private static string? FormatPublicKeyToken(byte[]? token)
    {
        if (token is null || token.Length != 8) return null;
        return BitConverter.ToString(token).Replace("-", string.Empty).ToLowerInvariant();
    }

    private static bool IsUnderProgramFilesX86(string path)
    {
        var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        if (string.IsNullOrWhiteSpace(pf86)) return false;
        try
        {
            var canonicalPf86 = RemoteHostPolicyGuard.CanonicalizeRealPath(pf86);
            return IsContainedUnder(path, canonicalPf86);
        }
        catch
        {
            return IsContainedUnder(path, pf86);
        }
    }

    /// <summary>
    /// Resolves the x64 SQL Server band root (<c>...\&lt;150|160|170&gt;</c>), preferring 64-bit registry
    /// <c>HKLM\SOFTWARE\Microsoft\Microsoft SQL Server\&lt;ver&gt;\DTS\Setup\SQLPath</c> (for non-C: installs)
    /// before falling back to <c>%ProgramFiles%\Microsoft SQL Server\&lt;ver&gt;</c>. Strictly rejects 32-bit paths.
    /// </summary>
    internal static string? DefaultResolveBandRoot(string sqlFolder)
    {
        var regRoot = TryResolveBandRootFromRegistry(sqlFolder);
        if (regRoot is not null && Directory.Exists(regRoot))
            return regRoot;

        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (string.IsNullOrEmpty(programFiles)) return null;
        return Path.Combine(programFiles, "Microsoft SQL Server", sqlFolder);
    }

    private static string? TryResolveBandRootFromRegistry(string sqlFolder)
    {
        try
        {
            using var hklm64 = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
            using var key = hklm64.OpenSubKey($@"SOFTWARE\Microsoft\Microsoft SQL Server\{sqlFolder}\DTS\Setup");
            var sqlPath = key?.GetValue("SQLPath") as string;
            if (string.IsNullOrWhiteSpace(sqlPath)) return null;
            var trimmed = sqlPath!.Trim().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            // SQLPath points to "...\<ver>\DTS"; its parent is the band root "...\<ver>".
            var bandRoot = Path.GetFileName(trimmed).Equals("DTS", StringComparison.OrdinalIgnoreCase)
                ? Path.GetDirectoryName(trimmed)
                : trimmed;
            if (string.IsNullOrWhiteSpace(bandRoot) || !Directory.Exists(bandRoot))
                return null;
            var canonical = SafeCanonicalizePath(bandRoot!);
            return IsUnderProgramFilesX86(canonical) ? null : canonical;
        }
        catch
        {
            return null;
        }
    }

    private static string SafeCanonicalizePath(string path)
        => RemoteHostPolicyGuard.CanonicalizeRealPath(path);

    private static AssemblyName? DefaultReadAssemblyName(string path)
    {
        try { return AssemblyName.GetAssemblyName(path); }
        catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException || ex is IOException || ex is UnauthorizedAccessException || ex is SecurityException)
        {
            return null;
        }
    }

    private static Assembly? DefaultLoadFromPath(string path)
    {
        try { return Assembly.LoadFrom(path); }
        catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException || ex is IOException || ex is UnauthorizedAccessException || ex is SecurityException)
        {
            return null;
        }
    }

    private static Assembly? DefaultLoadByStrongName(string strongName)
    {
        try { return Assembly.Load(new AssemblyName(strongName)); }
        catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException || ex is SecurityException)
        {
            return null;
        }
    }
}
