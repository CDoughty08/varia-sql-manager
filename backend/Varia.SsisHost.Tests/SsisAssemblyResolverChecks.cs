using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

internal static class SsisAssemblyResolverChecks
{
    public static void Run(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-resolver-checks-" + Guid.NewGuid().ToString("N"));
        var bandRoot = Path.Combine(tempRoot, "170");
        var outsideRoot = Path.Combine(tempRoot, "outside");
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "PipelineComponents"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "PipelineComponents", "VendorSub"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "Tasks"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "Connections"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "ForEachEnumerators"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "LogProviders"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "Binn", "Smo"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "DTS", "Extensions", "CustomExt", "Nested"));
        Directory.CreateDirectory(Path.Combine(bandRoot, "SDK", "Assemblies"));
        Directory.CreateDirectory(outsideRoot);

        try
        {
            var pipeDll = Path.Combine(bandRoot, "DTS", "PipelineComponents", "Proprietary.Pipeline.dll");
            var subPipeDll = Path.Combine(bandRoot, "DTS", "PipelineComponents", "VendorSub", "Proprietary.Helper.dll");
            var taskDll = Path.Combine(bandRoot, "DTS", "Tasks", "Proprietary.Task.dll");
            var connDll = Path.Combine(bandRoot, "DTS", "Connections", "Proprietary.Conn.dll");
            var x86Dll = Path.Combine(bandRoot, "DTS", "Tasks", "LegacyX86.Task.dll");
            var armDll = Path.Combine(bandRoot, "DTS", "Tasks", "LegacyArm.Task.dll");
            var escapedDll = Path.Combine(bandRoot, "DTS", "Tasks", "SymlinkEscape.Task.dll");
            var outsideDll = Path.Combine(outsideRoot, "SymlinkEscape.Task.dll");
            var sdkCoreDll = Path.Combine(bandRoot, "SDK", "Assemblies", "Microsoft.SqlServer.DTSPipelineWrap.dll");

            File.WriteAllBytes(pipeDll, Array.Empty<byte>());
            File.WriteAllBytes(subPipeDll, Array.Empty<byte>());
            File.WriteAllBytes(taskDll, Array.Empty<byte>());
            File.WriteAllBytes(connDll, Array.Empty<byte>());
            File.WriteAllBytes(x86Dll, Array.Empty<byte>());
            File.WriteAllBytes(armDll, Array.Empty<byte>());
            File.WriteAllBytes(escapedDll, Array.Empty<byte>());
            File.WriteAllBytes(outsideDll, Array.Empty<byte>());
            File.WriteAllBytes(sdkCoreDll, Array.Empty<byte>());

            var pktA = new byte[] { 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88 };
            var pktB = new byte[] { 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00, 0x11 };
            var msPkt = new byte[] { 0x89, 0x84, 0x5d, 0xcd, 0x80, 0x80, 0xcc, 0x91 };

            var metadata = new Dictionary<string, AssemblyName>(StringComparer.OrdinalIgnoreCase)
            {
                [pipeDll] = MakeName("Proprietary.Pipeline", new Version(1, 0, 0, 0), ProcessorArchitecture.MSIL, pktA),
                [subPipeDll] = MakeName("Proprietary.Helper", new Version(2, 1, 0, 0), ProcessorArchitecture.Amd64, pktA),
                [taskDll] = MakeName("Proprietary.Task", new Version(1, 0, 0, 0), ProcessorArchitecture.Amd64, pktA),
                [connDll] = MakeName("Proprietary.Conn", new Version(3, 0, 0, 0), ProcessorArchitecture.MSIL, null),
                [x86Dll] = MakeName("LegacyX86.Task", new Version(1, 0, 0, 0), ProcessorArchitecture.X86, pktA),
                [armDll] = MakeName("LegacyArm.Task", new Version(1, 0, 0, 0), ProcessorArchitecture.Arm, pktA),
                [outsideDll] = MakeName("SymlinkEscape.Task", new Version(1, 0, 0, 0), ProcessorArchitecture.Amd64, pktA),
                [sdkCoreDll] = MakeName("Microsoft.SqlServer.DTSPipelineWrap", new Version(17, 0, 0, 0), ProcessorArchitecture.MSIL, msPkt)
            };

            var loadedPaths = new List<string>();
            var gacRequests = new List<string>();
            var gacReturnsNull = false;
            var sentinelAssembly = typeof(SsisAssemblyResolverChecks).Assembly;

            var resolver = new SsisAssemblyResolver(
                resolveBandRoot: folder => folder == "170" ? bandRoot : null,
                readAssemblyName: path => metadata.TryGetValue(path, out var n) ? n : null,
                loadFromPath: path => { loadedPaths.Add(path); return sentinelAssembly; },
                loadByStrongName: strong => { gacRequests.Add(strong); return gacReturnsNull ? null : sentinelAssembly; },
                getLoadedAssemblies: () => Array.Empty<Assembly>(),
                canonicalizePath: path =>
                    string.Equals(path, escapedDll, StringComparison.OrdinalIgnoreCase)
                        ? outsideDll
                        : Path.GetFullPath(path));

            resolver.ActivateBand("17.0", registerAppDomainHook: false);

            var dirs = resolver.GetActiveProbeDirectories();
            check(
                dirs.Any(d => d.EndsWith(@"DTS\PipelineComponents", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\PipelineComponents\VendorSub", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\Tasks", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\Connections", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\ForEachEnumerators", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\LogProviders", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\Binn\Smo", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"DTS\Extensions\CustomExt\Nested", StringComparison.OrdinalIgnoreCase))
                && dirs.Any(d => d.EndsWith(@"SDK\Assemblies", StringComparison.OrdinalIgnoreCase)),
                "SsisAssemblyResolver discovers all x64 DTS subfolders, 1-level vendor subdirs, Binn\\Smo, Extensions, and SDK\\Assemblies");

            // 1. Proprietary pipeline component, nested helper, task, and connection manager resolve cleanly.
            var rPipe = resolver.Resolve("Proprietary.Pipeline, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            var rSub = resolver.Resolve("Proprietary.Helper, Version=2.1.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            var rTask = resolver.Resolve("Proprietary.Task, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            var rConn = resolver.Resolve("Proprietary.Conn, Version=3.0.0.0, Culture=neutral, PublicKeyToken=null");
            check(
                rPipe == sentinelAssembly && rSub == sentinelAssembly && rTask == sentinelAssembly && rConn == sentinelAssembly
                && loadedPaths.SequenceEqual(new[] { pipeDll, subPipeDll, taskDll, connDll }),
                "SsisAssemblyResolver loads x64/MSIL proprietary assemblies from PipelineComponents, subdirs, Tasks, and Connections");

            // 2. Strong-name PublicKeyToken mismatch, explicit unsigned mismatch, and strong-name version downgrade are rejected.
            loadedPaths.Clear();
            var rWrongPkt = resolver.Resolve("Proprietary.Pipeline, Version=1.0.0.0, Culture=neutral, PublicKeyToken=" + BitConverter.ToString(pktB).Replace("-", "").ToLowerInvariant());
            var rUnsignedVsSigned = resolver.Resolve("Proprietary.Pipeline, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null");
            var rDowngrade = resolver.Resolve("Proprietary.Pipeline, Version=2.0.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            check(rWrongPkt is null && rUnsignedVsSigned is null && rDowngrade is null && loadedPaths.Count == 0,
                "SsisAssemblyResolver rejects mismatched PKT, PublicKeyToken=null against signed DLL, and strong-name version downgrades");

            // 3. x86 and Arm/non-x64 assemblies are strictly rejected (explicit x64/MSIL allowlist).
            var rX86 = resolver.Resolve("LegacyX86.Task, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            var rArm = resolver.Resolve("LegacyArm.Task, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            check(
                rX86 is null && rArm is null && loadedPaths.Count == 0
                && SsisAssemblyResolver.IsCompatibleManagedArchitecture(ProcessorArchitecture.Amd64)
                && SsisAssemblyResolver.IsCompatibleManagedArchitecture(ProcessorArchitecture.MSIL)
                && !SsisAssemblyResolver.IsCompatibleManagedArchitecture(ProcessorArchitecture.X86)
                && !SsisAssemblyResolver.IsCompatibleManagedArchitecture(ProcessorArchitecture.Arm)
                && !SsisAssemblyResolver.IsCompatibleManagedArchitecture(ProcessorArchitecture.IA64)
                && !SsisAssemblyResolver.IsCompatibleManagedArchitecture(ProcessorArchitecture.None),
                "SsisAssemblyResolver enforces strict Amd64/MSIL allowlist and rejects X86, Arm, IA64, and None");

            // 4. PE COFF + CLR COR20 header verifier deterministically validates x64 and AnyCPU IL-only images and rejects x86/ARM64/corrupt binaries.
            check(
                SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(BuildMinimalPe(machine: 0x8664, includeClr: false, corFlags: 0)))
                && SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(BuildMinimalPe(machine: 0x014C, includeClr: true, corFlags: 0x00000001)))
                && !SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(BuildMinimalPe(machine: 0x014C, includeClr: true, corFlags: 0x00000003)))
                && !SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(BuildMinimalPe(machine: 0x014C, includeClr: false, corFlags: 0)))
                && !SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(BuildMinimalPe(machine: 0xAA64, includeClr: false, corFlags: 0)))
                && !SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(BuildMinimalPe(machine: 0x01C4, includeClr: false, corFlags: 0)))
                && !SsisAssemblyResolver.IsValidX64OrAnyCpuManagedImage(new MemoryStream(new byte[] { 0x00, 0x01, 0x02 })),
                "SsisAssemblyResolver PE/COR20 verifier accepts AMD64 and pure-IL AnyCPU, and rejects x86 32BITREQUIRED, native x86, ARM64, ARM, and corrupt files");

            // 5. Symlink / reparse escape outside the band root is strictly blocked.
            var rEscaped = resolver.Resolve("SymlinkEscape.Task, Version=1.0.0.0, Culture=neutral, PublicKeyToken=1122334455667788");
            check(rEscaped is null && loadedPaths.Count == 0,
                "SsisAssemblyResolver blocks DLL resolving outside canonical SQL Server band root");

            // 6. Path traversal and satellite .resources names are rejected cleanly without probing.
            check(
                !SsisAssemblyResolver.IsSafeAssemblySimpleName(@"..\evil")
                && !SsisAssemblyResolver.IsSafeAssemblySimpleName("foo/bar")
                && !SsisAssemblyResolver.IsSafeAssemblySimpleName("C:evil")
                && resolver.Resolve("Proprietary.Task.resources, Version=1.0.0.0, Culture=en-US") is null,
                "SsisAssemblyResolver rejects traversal names and skips optional .resources satellites");

            // 7. Core Microsoft SSIS band redirect (15.0 -> active band 17.0) works via GAC and via contained SDK fallback,
            //    and is strictly suppressed inside BeginSuppressCoreRedirects() so ProbeBands() never reports uninstalled bands.
            var rRedirect = resolver.Resolve("Microsoft.SqlServer.ManagedDTS, Version=15.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91");
            check(
                rRedirect == sentinelAssembly
                && gacRequests.Count == 1
                && gacRequests[0].IndexOf("Version=17.0.0.0", StringComparison.Ordinal) >= 0,
                "SsisAssemblyResolver redirects legacy core Microsoft SSIS assembly versions (15.0) to active band (17.0)");

            gacRequests.Clear();
            loadedPaths.Clear();
            gacReturnsNull = true;
            var rSdkRedirect = resolver.Resolve("Microsoft.SqlServer.DTSPipelineWrap, Version=15.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91");
            check(
                rSdkRedirect == sentinelAssembly
                && gacRequests.Count == 1
                && loadedPaths.SequenceEqual(new[] { sdkCoreDll }),
                "SsisAssemblyResolver core band redirect falls back strictly to contained SDK\\Assemblies using resolver delegates");

            gacReturnsNull = false;
            gacRequests.Clear();
            loadedPaths.Clear();
            Assembly? rSuppressed;
            using (resolver.BeginSuppressCoreRedirects())
            {
                rSuppressed = resolver.Resolve("Microsoft.SqlServer.DTSPipelineWrap, Version=15.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91");
            }
            check(
                rSuppressed is null && gacRequests.Count == 0 && loadedPaths.Count == 0,
                "SsisAssemblyResolver.BeginSuppressCoreRedirects prevents cross-band redirects during ProbeBands/LoadBand");

            // 8. RuntimeAssemblyLoader.LoadBand does not clobber SsisAssemblyResolver.Shared when loading an uninstalled band fails.
            var previousBand = SsisAssemblyResolver.Shared.ActiveBand;
            SsisAssemblyResolver.Shared.ActivateBand("17.0", registerAppDomainHook: false);
            var failingLocator = new WindowsManagedDtsLocator(
                tryLoadByFullName: _ => null,
                findSdkFile: _ => null);
            var failingLoader = new RuntimeAssemblyLoader(failingLocator);
            var loadThrew = false;
            try { failingLoader.LoadBand("15.0"); }
            catch (FileNotFoundException) { loadThrew = true; }
            check(
                loadThrew && string.Equals(SsisAssemblyResolver.Shared.ActiveBand, "17.0", StringComparison.Ordinal),
                "RuntimeAssemblyLoader.LoadBand preserves active SsisAssemblyResolver band when target band load fails");
            if (!string.IsNullOrEmpty(previousBand))
                SsisAssemblyResolver.Shared.ActivateBand(previousBand!, registerAppDomainHook: false);

            // 9. Global MaxTotalProbeDirs cap prevents unbounded directory fanout under DTS\Extensions.
            var fanoutRoot = Path.Combine(tempRoot, "fanout");
            for (var i = 0; i < 10; i++)
            {
                for (var j = 0; j < 35; j++)
                    Directory.CreateDirectory(Path.Combine(fanoutRoot, "DTS", "Extensions", $"E{i:D2}", $"S{j:D2}"));
            }
            var fanoutResolver = new SsisAssemblyResolver(
                resolveBandRoot: _ => fanoutRoot,
                canonicalizePath: Path.GetFullPath);
            fanoutResolver.ActivateBand("17.0", registerAppDomainHook: false);
            check(
                fanoutResolver.GetActiveProbeDirectories().Count <= SsisAssemblyResolver.MaxTotalProbeDirs,
                $"SsisAssemblyResolver caps total probe directories at {SsisAssemblyResolver.MaxTotalProbeDirs} (got {fanoutResolver.GetActiveProbeDirectories().Count})");

            // 10. Live Windows x64 band 17.0 probe (runs when SQL Server 2025 is installed on the test machine).
            var pf64 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var sql170Dts = string.IsNullOrEmpty(pf64) ? null : Path.Combine(pf64, "Microsoft SQL Server", "170", "DTS");
            if (!string.IsNullOrEmpty(sql170Dts) && Directory.Exists(sql170Dts))
            {
                var liveResolver = new SsisAssemblyResolver();
                liveResolver.ActivateBand("17.0", registerAppDomainHook: false);
                var liveDirs = liveResolver.GetActiveProbeDirectories();
                var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
                check(
                    liveDirs.Any(d => d.EndsWith(@"170\DTS\Binn", StringComparison.OrdinalIgnoreCase))
                    && (string.IsNullOrEmpty(pf86) || liveDirs.All(d => !d.StartsWith(pf86, StringComparison.OrdinalIgnoreCase))),
                    $"Live SQL Server 2025 (170) probe finds x64 DTS directories ({liveDirs.Count} dirs) with zero Program Files (x86) paths");

                // Verify live ProbeBands() with SsisAssemblyResolver active on 17.0 does NOT falsely report 15.0/16.0 as installed.
                SsisAssemblyResolver.Shared.ActivateBand("17.0", registerAppDomainHook: true);
                var liveLocator = new WindowsManagedDtsLocator();
                var bands = liveLocator.ProbeBands();
                var b17 = bands.FirstOrDefault(b => b.Band == "17.0");
                var b15 = bands.FirstOrDefault(b => b.Band == "15.0");
                var b16 = bands.FirstOrDefault(b => b.Band == "16.0");
                check(
                    b17 is { Installed: true }
                    && (b15 is null || !b15.Installed || (b15.LoadedVersion?.StartsWith("15.", StringComparison.Ordinal) ?? false))
                    && (b16 is null || !b16.Installed || (b16.LoadedVersion?.StartsWith("16.", StringComparison.Ordinal) ?? false)),
                    "Live WindowsManagedDtsLocator.ProbeBands() never reports redirected 17.0 ManagedDTS as installed for 15.0 or 16.0");
            }
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static byte[] BuildMinimalPe(ushort machine, bool includeClr, uint corFlags)
    {
        var buf = new byte[1024];
        using var ms = new MemoryStream(buf);
        using var w = new BinaryWriter(ms);

        // DOS header
        w.Write((ushort)0x5A4D); // MZ
        ms.Position = 0x3C;
        const int peOffset = 0x80;
        w.Write(peOffset);

        // PE\0\0 + COFF header (24 bytes)
        ms.Position = peOffset;
        w.Write(0x00004550u);
        w.Write(machine);
        w.Write((ushort)1); // NumberOfSections
        w.Write(0u); // TimeDateStamp
        w.Write(0u); // PointerToSymbolTable
        w.Write(0u); // NumberOfSymbols
        const ushort optSize = 224; // PE32 optional header size
        w.Write(optSize);
        w.Write((ushort)0x2002); // Characteristics

        // Optional header (224 bytes at peOffset + 24)
        var optStart = peOffset + 24;
        ms.Position = optStart;
        w.Write((ushort)(machine == 0x8664 ? 0x020B : 0x010B));
        if (includeClr)
        {
            ms.Position = optStart + 208; // DataDirectory[14] in PE32
            w.Write(0x2000u); // CLR RVA
            w.Write(0x48u);   // CLR Size (72)
        }

        // Section table (1 section, 40 bytes at optStart + optSize)
        var secStart = optStart + optSize;
        ms.Position = secStart + 8;
        w.Write(0x200u);  // VirtualSize
        w.Write(0x2000u); // VirtualAddress
        w.Write(0x200u);  // SizeOfRawData
        w.Write(0x200u);  // PointerToRawData

        // CLR COR20 header at file offset 0x200
        if (includeClr)
        {
            ms.Position = 0x200;
            w.Write(0x48u); // cb
            w.Write((ushort)2);
            w.Write((ushort)5);
            w.Write(0u); // MetaData RVA
            w.Write(0u); // MetaData Size
            w.Write(corFlags); // Flags at +16
        }

        return buf;
    }

    private static AssemblyName MakeName(string name, Version version, ProcessorArchitecture arch, byte[]? pkt)
    {
        var asm = new AssemblyName(name)
        {
            Version = version,
            ProcessorArchitecture = arch
        };
        if (pkt is not null)
            asm.SetPublicKeyToken(pkt);
        return asm;
    }
}
