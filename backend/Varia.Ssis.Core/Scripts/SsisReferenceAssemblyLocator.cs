using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.Ssis.Core.Scripts;

public sealed record SsisReferenceAssemblyInfo(
    string AssemblyName,
    string FilePath,
    string Version,
    string PublicKeyToken,
    string SourceKind,
    bool MetadataOnly,
    string Sha256);

public sealed record SsisReferenceDiscoveryResult(
    string TargetBand,
    string SourceKind,
    IReadOnlyList<SsisReferenceAssemblyInfo> Resolved,
    IReadOnlyList<string> Missing,
    bool Complete);

public sealed record SsisRefStubManifest(
    int SchemaVersion,
    string TargetBand,
    string GeneratedAtUtc,
    bool MetadataOnly,
    IReadOnlyList<SsisReferenceAssemblyInfo> Assemblies);

public sealed record SsisReferenceDiscoveryOptions(
    string? ConfiguredRefDir = null,
    string? LocalCacheRoot = null,
    bool AllowSyntheticStubs = false,
    bool SearchLocalWindowsSql = true);

/// <summary>
/// Discovers SSIS reference assemblies (<c>15.0</c>/<c>16.0</c>/<c>17.0</c>) from a user-configured ref-stub
/// directory, local Varia ref-stub cache, or local Windows SQL Server / GAC installation, and extracts
/// metadata-only reference stubs into a local cache (never committed to git).
/// </summary>
public static class SsisReferenceAssemblyLocator
{
    public const string MicrosoftSsisPublicKeyToken = "89845dcd8080cc91";

    public static readonly IReadOnlyList<string> CoreReferenceAssemblies =
    [
        "Microsoft.SqlServer.ManagedDTS",
        "Microsoft.SqlServer.ScriptTask",
        "Microsoft.SqlServer.TxScript",
        "Microsoft.SqlServer.DTSPipelineWrap",
        "Microsoft.SqlServer.PipelineHost",
    ];

    public static readonly IReadOnlyList<string> OptionalReferenceAssemblies =
    [
        "Microsoft.SqlServer.DTSRuntimeWrap",
    ];

    private static readonly JsonSerializerOptions ManifestJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = true,
        NewLine = "\n",
    };

    public static SsisReferenceDiscoveryResult Discover(
        SsisTargetServerVersion targetVersion,
        SsisReferenceDiscoveryOptions? options = null)
    {
        var opts = options ?? new SsisReferenceDiscoveryOptions();
        var band = targetVersion.ToAssemblyBand();

        // 1. User-configured SSIS reference assembly / ref-stub directory (cross-platform).
        if (!string.IsNullOrWhiteSpace(opts.ConfiguredRefDir))
        {
            var configuredResult = ProbeDirectory(opts.ConfiguredRefDir, band, "configured", opts.AllowSyntheticStubs);
            if (configuredResult.Resolved.Count > 0)
            {
                return configuredResult;
            }
        }

        // 2. Local Varia extracted ref-stub cache (<cacheRoot>/<band>/).
        if (!string.IsNullOrWhiteSpace(opts.LocalCacheRoot))
        {
            var cacheResult = ProbeDirectory(opts.LocalCacheRoot, band, "cache", opts.AllowSyntheticStubs);
            if (cacheResult.Resolved.Count > 0)
            {
                return cacheResult;
            }
        }

        // 3. Windows local SQL Server GAC / DTS directories.
        if (opts.SearchLocalWindowsSql && OperatingSystem.IsWindows())
        {
            var windowsResult = ProbeWindowsGacAndSql(targetVersion, band);
            if (windowsResult.Resolved.Count > 0)
            {
                return windowsResult;
            }
        }

        return new SsisReferenceDiscoveryResult(
            band,
            "none",
            [],
            [.. CoreReferenceAssemblies],
            Complete: false);
    }

    /// <summary>
    /// Discovers installed SSIS reference assemblies for <paramref name="targetVersion"/> and writes
    /// metadata-only reference stubs (all method IL bodies zeroed, preserving public metadata and assembly identity)
    /// into <paramref name="cacheRoot"/>/<c>{band}</c> along with <c>refs-manifest.json</c>.
    /// Never writes into a git repository.
    /// </summary>
    public static SsisReferenceDiscoveryResult ExtractMetadataRefStubs(
        SsisTargetServerVersion targetVersion,
        string cacheRoot,
        SsisReferenceDiscoveryOptions? sourceOptions = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(cacheRoot);

        var canonicalCache = SsisPathGuard.CanonicalizeRoot(EnsureDirectoryExists(cacheRoot));
        var band = targetVersion.ToAssemblyBand();
        var bandDir = SsisPathGuard.ResolveContainedPath(canonicalCache, band);
        Directory.CreateDirectory(bandDir);

        var discovery = Discover(targetVersion, sourceOptions ?? new SsisReferenceDiscoveryOptions(LocalCacheRoot: null));
        if (discovery.Resolved.Count == 0)
        {
            return discovery;
        }

        var extracted = new List<SsisReferenceAssemblyInfo>(discovery.Resolved.Count);
        foreach (var item in discovery.Resolved)
        {
            var destFile = SsisPathGuard.ResolveContainedPath(bandDir, item.AssemblyName + ".dll");
            var stubBytes = StripMethodBodiesToMetadataOnlyStub(File.ReadAllBytes(item.FilePath));
            WriteAtomicBytes(destFile, stubBytes);

            var sha = Convert.ToHexStringLower(SHA256.HashData(stubBytes));
            extracted.Add(new SsisReferenceAssemblyInfo(
                item.AssemblyName,
                destFile,
                item.Version,
                item.PublicKeyToken,
                "cache",
                MetadataOnly: true,
                sha));
        }

        var manifest = new SsisRefStubManifest(
            SchemaVersion: 1,
            TargetBand: band,
            GeneratedAtUtc: DateTimeOffset.UtcNow.ToString("O"),
            MetadataOnly: true,
            Assemblies: extracted);

        var manifestPath = SsisPathGuard.ResolveContainedPath(bandDir, "refs-manifest.json");
        var manifestJson = JsonSerializer.Serialize(manifest, ManifestJsonOptions).Replace("\r\n", "\n") + "\n";
        WriteAtomicBytes(manifestPath, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetBytes(manifestJson));

        var missing = CoreReferenceAssemblies
            .Where(req => !extracted.Any(e => e.AssemblyName.Equals(req, StringComparison.OrdinalIgnoreCase)))
            .ToList();

        return new SsisReferenceDiscoveryResult(
            band,
            "cache",
            extracted,
            missing,
            Complete: missing.Count == 0);
    }

    /// <summary>
    /// Inspects a DLL using pure BCL <see cref="PEReader"/> without loading it into the CLR,
    /// returning its assembly name, version, public key token, and metadata-only status.
    /// </summary>
    public static bool TryInspectAssemblyPe(
        string filePath,
        out string assemblyName,
        out string version,
        out string publicKeyToken,
        out bool isPureManaged,
        out bool isMetadataOnly)
    {
        assemblyName = string.Empty;
        version = string.Empty;
        publicKeyToken = string.Empty;
        isPureManaged = false;
        isMetadataOnly = false;

        try
        {
            using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            using var peReader = new PEReader(stream);
            if (!peReader.HasMetadata || peReader.PEHeaders.CorHeader is null)
            {
                return false;
            }

            isPureManaged = (peReader.PEHeaders.CorHeader.Flags & CorFlags.ILOnly) != 0;

            var metadata = peReader.GetMetadataReader();
            if (!metadata.IsAssembly)
            {
                return false;
            }

            var asmDef = metadata.GetAssemblyDefinition();
            assemblyName = metadata.GetString(asmDef.Name);
            version = asmDef.Version.ToString();
            publicKeyToken = ComputePublicKeyTokenHex(metadata.GetBlobBytes(asmDef.PublicKey));

            var anyMethodWithBody = false;
            foreach (var methodHandle in metadata.MethodDefinitions)
            {
                var method = metadata.GetMethodDefinition(methodHandle);
                if (method.RelativeVirtualAddress != 0)
                {
                    anyMethodWithBody = true;
                    break;
                }
            }
            isMetadataOnly = !anyMethodWithBody;
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or BadImageFormatException or InvalidOperationException)
        {
            return false;
        }
    }

    /// <summary>
    /// Produces a metadata-only PE copy by zeroing the <c>RVA</c> field of every <c>MethodDef</c> row
    /// in the ECMA-335 <c>#~</c> / <c>#-</c> metadata tables while preserving all type/member signatures
    /// and strong-name assembly identity.
    /// </summary>
    public static byte[] StripMethodBodiesToMetadataOnlyStub(byte[] sourcePeBytes)
    {
        ArgumentNullException.ThrowIfNull(sourcePeBytes);
        var copy = (byte[])sourcePeBytes.Clone();

        using var ms = new MemoryStream(copy, writable: false);
        using var pe = new PEReader(ms);
        if (!pe.HasMetadata)
        {
            return copy;
        }

        // Locate the metadata root and MethodDef table inside the raw PE buffer.
        var corHeader = pe.PEHeaders.CorHeader;
        if (corHeader is null)
        {
            return copy;
        }

        var metadataOffset = pe.PEHeaders.GetContainingSectionIndex(corHeader.MetadataDirectory.RelativeVirtualAddress);
        if (metadataOffset < 0)
        {
            return copy;
        }

        var section = pe.PEHeaders.SectionHeaders[metadataOffset];
        var metaFileStart = section.PointerToRawData + (corHeader.MetadataDirectory.RelativeVirtualAddress - section.VirtualAddress);
        var metaSize = corHeader.MetadataDirectory.Size;
        if (metaFileStart < 0 || metaFileStart + metaSize > copy.Length)
        {
            return copy;
        }

        ZeroMethodDefRvasInMetadata(copy, metaFileStart, metaSize);
        return copy;
    }

    private static void ZeroMethodDefRvasInMetadata(byte[] peBytes, int metaStart, int metaSize)
    {
        // ECMA-335 II.24.2.1 Metadata root signature = 0x424A5342 ("BSJB").
        if (metaSize < 24 || BitConverter.ToUInt32(peBytes, metaStart) != 0x424A5342u)
        {
            return;
        }

        var versionLen = BitConverter.ToInt32(peBytes, metaStart + 12);
        var cursor = metaStart + 16 + versionLen;
        if (cursor + 4 > metaStart + metaSize)
        {
            return;
        }
        cursor += 2; // Flags
        var streamCount = BitConverter.ToUInt16(peBytes, cursor);
        cursor += 2;

        var tableStreamOffset = -1;
        var tableStreamSize = 0;

        for (var i = 0; i < streamCount && cursor + 8 <= metaStart + metaSize; i++)
        {
            var relOffset = BitConverter.ToInt32(peBytes, cursor);
            var size = BitConverter.ToInt32(peBytes, cursor + 4);
            cursor += 8;

            var nameStart = cursor;
            while (cursor < metaStart + metaSize && peBytes[cursor] != 0)
            {
                cursor++;
            }
            var streamName = Encoding.ASCII.GetString(peBytes, nameStart, cursor - nameStart);
            cursor++; // NUL
            while (((cursor - metaStart) & 3) != 0 && cursor < metaStart + metaSize)
            {
                cursor++;
            }

            if (streamName is "#~" or "#-")
            {
                tableStreamOffset = metaStart + relOffset;
                tableStreamSize = size;
                break;
            }
        }

        if (tableStreamOffset < 0 || tableStreamOffset + 24 > peBytes.Length || tableStreamSize < 24)
        {
            return;
        }

        var heapSizes = peBytes[tableStreamOffset + 6];
        var stringIdxSize = (heapSizes & 0x01) != 0 ? 4 : 2;
        var guidIdxSize = (heapSizes & 0x02) != 0 ? 4 : 2;
        var blobIdxSize = (heapSizes & 0x04) != 0 ? 4 : 2;
        var validMask = BitConverter.ToUInt64(peBytes, tableStreamOffset + 8);

        var rowCounts = new int[64];
        var pos = tableStreamOffset + 24;
        for (var t = 0; t < 64; t++)
        {
            if (((validMask >> t) & 1UL) != 0)
            {
                if (pos + 4 > peBytes.Length) return;
                rowCounts[t] = BitConverter.ToInt32(peBytes, pos);
                pos += 4;
            }
        }

        // MethodDef is table index 0x06. Skip tables 0x00..0x05 by computing exact row sizes per ECMA-335 II.22.
        int Idx(int table) => rowCounts[table] > 0xFFFF ? 4 : 2;
        int CodedIdx(int tagBits, params int[] tables)
        {
            var max = 0;
            foreach (var tb in tables)
            {
                if (rowCounts[tb] > max) max = rowCounts[tb];
            }
            return max >= (1 << (16 - tagBits)) ? 4 : 2;
        }

        // 0x00 Module: Generation(2) + Name(str) + Mvid(guid) + EncId(guid) + EncBaseId(guid)
        pos += rowCounts[0x00] * (2 + stringIdxSize + 3 * guidIdxSize);
        // 0x01 TypeRef: ResolutionScope(2b: 0,0x1A,0x23,0x01) + Name(str) + Namespace(str)
        pos += rowCounts[0x01] * (CodedIdx(2, 0x00, 0x1A, 0x23, 0x01) + 2 * stringIdxSize);
        // 0x02 TypeDef: Flags(4) + Name(str) + Namespace(str) + Extends(2b: 0x02,0x01,0x1B) + FieldList(0x04) + MethodList(0x06)
        pos += rowCounts[0x02] * (4 + 2 * stringIdxSize + CodedIdx(2, 0x02, 0x01, 0x1B) + Idx(0x04) + Idx(0x06));
        // 0x03 FieldPtr: Field(0x04)
        pos += rowCounts[0x03] * Idx(0x04);
        // 0x04 Field: Flags(2) + Name(str) + Signature(blob)
        pos += rowCounts[0x04] * (2 + stringIdxSize + blobIdxSize);
        // 0x05 MethodPtr: Method(0x06)
        pos += rowCounts[0x05] * Idx(0x06);

        // 0x06 MethodDef: RVA(4) + ImplFlags(2) + Flags(2) + Name(str) + Signature(blob) + ParamList(0x08)
        var methodDefRowSize = 4 + 2 + 2 + stringIdxSize + blobIdxSize + Idx(0x08);
        var methodCount = rowCounts[0x06];
        for (var m = 0; m < methodCount; m++)
        {
            var rowOffset = pos + m * methodDefRowSize;
            if (rowOffset + 4 > peBytes.Length)
            {
                break;
            }
            // Zero the 4-byte RVA field so no IL body is referenced.
            peBytes[rowOffset] = 0;
            peBytes[rowOffset + 1] = 0;
            peBytes[rowOffset + 2] = 0;
            peBytes[rowOffset + 3] = 0;
        }
    }

    private static SsisReferenceDiscoveryResult ProbeDirectory(
        string rootDir,
        string band,
        string sourceKind,
        bool allowSyntheticStubs)
    {
        if (!Directory.Exists(rootDir))
        {
            return new SsisReferenceDiscoveryResult(band, sourceKind, [], [.. CoreReferenceAssemblies], false);
        }

        string canonical;
        try
        {
            canonical = SsisPathGuard.CanonicalizeRoot(rootDir);
        }
        catch (SsisCoreException)
        {
            return new SsisReferenceDiscoveryResult(band, sourceKind, [], [.. CoreReferenceAssemblies], false);
        }

        var bandSubdir = Path.Combine(canonical, band);
        var searchDirs = Directory.Exists(bandSubdir)
            ? new[] { bandSubdir, canonical }
            : new[] { canonical };

        var resolved = new Dictionary<string, SsisReferenceAssemblyInfo>(StringComparer.OrdinalIgnoreCase);
        var wanted = CoreReferenceAssemblies.Concat(OptionalReferenceAssemblies).ToArray();

        foreach (var dir in searchDirs)
        {
            IEnumerable<string> dlls;
            try
            {
                dlls = Directory.EnumerateFiles(dir, "*.dll", SearchOption.TopDirectoryOnly);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                continue;
            }

            foreach (var dll in dlls)
            {
                var stem = Path.GetFileNameWithoutExtension(dll);
                var match = wanted.FirstOrDefault(w => w.Equals(stem, StringComparison.OrdinalIgnoreCase));
                if (match is null || resolved.ContainsKey(match))
                {
                    continue;
                }

                if (!TryInspectAssemblyPe(dll, out var asmName, out var version, out var pkt, out var isPure, out var isMetadataOnly))
                {
                    continue;
                }
                if (!isPure)
                {
                    continue;
                }
                if (!allowSyntheticStubs && !pkt.Equals(MicrosoftSsisPublicKeyToken, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (!VersionMatchesBand(version, band) && !allowSyntheticStubs)
                {
                    continue;
                }

                var sha = ComputeFileSha256(dll);
                resolved[match] = new SsisReferenceAssemblyInfo(
                    asmName,
                    dll,
                    version,
                    pkt,
                    sourceKind,
                    isMetadataOnly,
                    sha);
            }
        }

        var missing = CoreReferenceAssemblies.Where(req => !resolved.ContainsKey(req)).ToList();
        return new SsisReferenceDiscoveryResult(
            band,
            sourceKind,
            resolved.Values.OrderBy(r => r.AssemblyName, StringComparer.Ordinal).ToList(),
            missing,
            Complete: missing.Count == 0);
    }

    private static SsisReferenceDiscoveryResult ProbeWindowsGacAndSql(SsisTargetServerVersion targetVersion, string band)
    {
        var numericBand = ((int)targetVersion).ToString(System.Globalization.CultureInfo.InvariantCulture); // "150", "160", "170"
        var winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var pf64 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);

        var candidateDirs = new List<string>();
        if (!string.IsNullOrWhiteSpace(winDir))
        {
            var gacRoot = Path.Combine(winDir, "Microsoft.NET", "assembly");
            foreach (var gacSub in new[] { "GAC_MSIL", "GAC_64", "GAC_32" })
            {
                foreach (var asm in CoreReferenceAssemblies.Concat(OptionalReferenceAssemblies))
                {
                    var folder = Path.Combine(gacRoot, gacSub, asm, $"v4.0_{band}.0.0__{MicrosoftSsisPublicKeyToken}");
                    if (Directory.Exists(folder))
                    {
                        candidateDirs.Add(folder);
                    }
                }
            }
        }

        foreach (var pf in new[] { pf64, pf86 }.Where(p => !string.IsNullOrWhiteSpace(p)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            foreach (var sub in new[] { @"DTS\Binn", @"DTS\Tasks", @"DTS\PipelineComponents", @"SDK\Assemblies" })
            {
                var dir = Path.Combine(pf, "Microsoft SQL Server", numericBand, sub);
                if (Directory.Exists(dir))
                {
                    candidateDirs.Add(dir);
                }
            }
        }

        var resolved = new Dictionary<string, SsisReferenceAssemblyInfo>(StringComparer.OrdinalIgnoreCase);
        var wanted = CoreReferenceAssemblies.Concat(OptionalReferenceAssemblies).ToArray();

        foreach (var dir in candidateDirs)
        {
            IEnumerable<string> dlls;
            try
            {
                dlls = Directory.EnumerateFiles(dir, "*.dll", SearchOption.TopDirectoryOnly);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                continue;
            }

            foreach (var dll in dlls)
            {
                var stem = Path.GetFileNameWithoutExtension(dll);
                var match = wanted.FirstOrDefault(w => w.Equals(stem, StringComparison.OrdinalIgnoreCase));
                if (match is null || resolved.ContainsKey(match))
                {
                    continue;
                }

                if (!TryInspectAssemblyPe(dll, out var asmName, out var version, out var pkt, out var isPure, out var isMetadataOnly))
                {
                    continue;
                }
                if (!isPure || !pkt.Equals(MicrosoftSsisPublicKeyToken, StringComparison.OrdinalIgnoreCase) || !VersionMatchesBand(version, band))
                {
                    continue;
                }

                var sha = ComputeFileSha256(dll);
                resolved[match] = new SsisReferenceAssemblyInfo(
                    asmName,
                    dll,
                    version,
                    pkt,
                    "windowsGac",
                    isMetadataOnly,
                    sha);
            }
        }

        var missing = CoreReferenceAssemblies.Where(req => !resolved.ContainsKey(req)).ToList();
        return new SsisReferenceDiscoveryResult(
            band,
            "windowsGac",
            resolved.Values.OrderBy(r => r.AssemblyName, StringComparer.Ordinal).ToList(),
            missing,
            Complete: missing.Count == 0);
    }

    private static bool VersionMatchesBand(string version, string band) =>
        version.StartsWith(band + ".", StringComparison.Ordinal)
        || version.Equals(band, StringComparison.Ordinal);

    private static string ComputePublicKeyTokenHex(byte[] publicKeyOrToken)
    {
        if (publicKeyOrToken.Length == 0)
        {
            return string.Empty;
        }
        if (publicKeyOrToken.Length == 8)
        {
            return Convert.ToHexStringLower(publicKeyOrToken);
        }
        // Standard ECMA-335 strong-name public key token = last 8 bytes of SHA-1(publicKey), reversed.
#pragma warning disable CA5350 // ECMA-335 strong name PublicKeyToken is defined by SHA-1.
        var hash = SHA1.HashData(publicKeyOrToken);
#pragma warning restore CA5350
        var token = new byte[8];
        for (var i = 0; i < 8; i++)
        {
            token[i] = hash[hash.Length - 1 - i];
        }
        return Convert.ToHexStringLower(token);
    }

    private static string ComputeFileSha256(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Convert.ToHexStringLower(SHA256.HashData(stream));
    }

    private static string EnsureDirectoryExists(string path)
    {
        Directory.CreateDirectory(path);
        return path;
    }

    private static void WriteAtomicBytes(string path, byte[] bytes)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, bytes);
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
