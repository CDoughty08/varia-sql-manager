using System.Collections.Concurrent;
using System.Globalization;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Pluggable <see cref="IScriptReferenceProvider"/> wired into <see cref="ScriptLangWorkspaceEngine"/>
/// so Roslyn <see cref="AdhocWorkspace"/> resolves <c>Varia.Ssis.ScriptSdk</c> types and XML documentation
/// comments for Tier B (modern <c>.NET</c> Script Proxy) scripts without coupling <c>ScriptLangHost</c> to
/// <c>Varia.Backend</c> or arbitrary repository binaries.
/// </summary>
public sealed partial class SdkRefsProvider : IScriptReferenceProvider
{
    public const string SdkDirEnvVar = "VARIA_SSIS_SDK_DIR";
    public const string SdkAssemblyFileName = "Varia.Ssis.ScriptSdk.dll";
    public const string SdkXmlDocFileName = "Varia.Ssis.ScriptSdk.xml";
    public const string SdkNupkgFileName = "Varia.Ssis.ScriptSdk.nupkg";

    [GeneratedRegex(@"^net(\d+)\.(\d+)$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex CreateNetTfmRegex();

    private static readonly Regex NetTfmRegex = CreateNetTfmRegex();

    /// <summary>
    /// Active Tier B SDK TFM emitted from <c>backend/Directory.Build.props</c> via
    /// <c>[AssemblyMetadata("VariaScriptSdkTfm", ...)]</c>.
    /// </summary>
    public static string DefaultSdkTargetFramework { get; } = ReadAssemblySdkTfm();

    public static string GetNupkgLibEntry(string? tfm = null) =>
        $"lib/{(string.IsNullOrWhiteSpace(tfm) ? DefaultSdkTargetFramework : tfm.Trim().ToLowerInvariant())}/{SdkAssemblyFileName}";

    public static string GetNupkgXmlEntry(string? tfm = null) =>
        $"lib/{(string.IsNullOrWhiteSpace(tfm) ? DefaultSdkTargetFramework : tfm.Trim().ToLowerInvariant())}/{SdkXmlDocFileName}";

    private const int MaxCachedSdkReferences = 32;

    private readonly record struct FileStamp(long Length, long LastWriteTimeUtcTicks);

    private readonly record struct CachedSdkEntry(
        string PrimaryPath,
        FileStamp PrimaryStamp,
        string? SecondaryPath,
        FileStamp? SecondaryStamp,
        MetadataReference Reference);

    private readonly string? explicitSdkDir;
    private readonly ConcurrentDictionary<string, CachedSdkEntry> cache = new(StringComparer.OrdinalIgnoreCase);

    public SdkRefsProvider(string? explicitSdkDir = null)
    {
        this.explicitSdkDir = string.IsNullOrWhiteSpace(explicitSdkDir) ? null : explicitSdkDir.Trim();
    }

    public string ProviderName => "VariaSsisScriptSdk";

    public int CachedReferenceCount => cache.Count;

    public ScriptReferenceResolution ResolveReferences(
        ScriptReferenceRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        cancellationToken.ThrowIfCancellationRequested();

        if (!string.Equals(request.Tier, "tierB", StringComparison.OrdinalIgnoreCase))
        {
            return new ScriptReferenceResolution([], []);
        }

        var reference = ResolveSdkMetadataReference(request.TargetFramework);
        if (reference is null)
        {
            return new ScriptReferenceResolution([], []);
        }

        return new ScriptReferenceResolution([reference], [SdkAssemblyFileName]);
    }

    private MetadataReference? ResolveSdkMetadataReference(string? requestedTfm)
    {
        PruneStaleCacheEntries();
        var preferredTfm = string.IsNullOrWhiteSpace(requestedTfm) ? DefaultSdkTargetFramework : requestedTfm.Trim().ToLowerInvariant();
        foreach (var (candidateDir, isExplicit) in EnumerateCandidateDirectories())
        {
            if (string.IsNullOrWhiteSpace(candidateDir))
            {
                continue;
            }

            string? safeDir;
            try
            {
                safeDir = ScriptLangPathGuard.ValidateSafeReferenceDirectoryIfExists(candidateDir);
            }
            catch (ScriptLangException) when (!isExplicit)
            {
                // Auto-discovered fallback directories with unsafe links are skipped cleanly;
                // explicit/env-configured SDK directories fail closed.
                continue;
            }

            if (safeDir is null)
            {
                continue;
            }

            // 1. Direct DLL (e.g. dev build output or extracted SDK folder).
            // Validate leaf/ancestor reparse safety BEFORE touching File.Exists so leaf symlinks are never followed.
            var dllPath = Path.Combine(safeDir, SdkAssemblyFileName);
            string? safeDllPath;
            try
            {
                if (!ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(dllPath, out safeDllPath))
                {
                    safeDllPath = null;
                }
            }
            catch (ScriptLangException) when (!isExplicit)
            {
                continue;
            }
            if (safeDllPath is not null)
            {
                var xmlPath = Path.Combine(safeDir, SdkXmlDocFileName);
                string? safeXmlPath = null;
                try
                {
                    if (!ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(xmlPath, out safeXmlPath))
                    {
                        safeXmlPath = null;
                    }
                }
                catch (ScriptLangException) when (!isExplicit)
                {
                    safeXmlPath = null;
                }

                var dllStamp = GetFileStamp(safeDllPath);
                FileStamp? xmlStamp = safeXmlPath is not null ? GetFileStamp(safeXmlPath) : null;
                var cacheKey = "dll:" + safeDllPath;
                if (cache.TryGetValue(cacheKey, out var cached)
                    && cached.PrimaryStamp == dllStamp
                    && string.Equals(cached.SecondaryPath, safeXmlPath, StringComparison.OrdinalIgnoreCase)
                    && cached.SecondaryStamp == xmlStamp)
                {
                    return cached.Reference;
                }

                var loaded = LoadFromLooseDll(safeDllPath, safeXmlPath);
                var afterDllStamp = GetFileStamp(safeDllPath);
                FileStamp? afterXmlStamp = safeXmlPath is not null
                    && ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(safeXmlPath, out _)
                    ? GetFileStamp(safeXmlPath)
                    : null;
                StoreCachedEntry(cacheKey, new CachedSdkEntry(safeDllPath, afterDllStamp, safeXmlPath, afterXmlStamp, loaded));
                return loaded;
            }

            // 2. Bundled offline .nupkg (e.g. resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg).
            var nupkgPath = Path.Combine(safeDir, SdkNupkgFileName);
            string? safeNupkgPath;
            try
            {
                if (!ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(nupkgPath, out safeNupkgPath))
                {
                    safeNupkgPath = null;
                }
            }
            catch (ScriptLangException) when (!isExplicit)
            {
                continue;
            }
            if (safeNupkgPath is not null)
            {
                var nupkgStamp = GetFileStamp(safeNupkgPath);
                var cacheKey = $"nupkg:{safeNupkgPath}:{preferredTfm}";
                if (cache.TryGetValue(cacheKey, out var cached) && cached.PrimaryStamp == nupkgStamp)
                {
                    return cached.Reference;
                }

                var loaded = LoadFromNupkg(safeNupkgPath, preferredTfm);
                var afterStamp = GetFileStamp(safeNupkgPath);
                StoreCachedEntry(cacheKey, new CachedSdkEntry(safeNupkgPath, afterStamp, null, null, loaded));
                return loaded;
            }
        }

        return null;
    }

    private void StoreCachedEntry(string cacheKey, CachedSdkEntry entry)
    {
        if (cache.Count >= MaxCachedSdkReferences && !cache.ContainsKey(cacheKey))
        {
            cache.Clear();
        }
        cache[cacheKey] = entry;
    }

    private void PruneStaleCacheEntries()
    {
        if (cache.IsEmpty)
        {
            return;
        }
        foreach (var (key, entry) in cache)
        {
            try
            {
                if (!ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(entry.PrimaryPath, out _))
                {
                    cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
                    continue;
                }
                var primary = new FileInfo(entry.PrimaryPath);
                if (!primary.Exists
                    || primary.Length != entry.PrimaryStamp.Length
                    || primary.LastWriteTimeUtc.Ticks != entry.PrimaryStamp.LastWriteTimeUtcTicks)
                {
                    cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
                    continue;
                }

                if (entry.SecondaryPath is not null)
                {
                    if (!ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(entry.SecondaryPath, out _))
                    {
                        cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
                        continue;
                    }
                    var secondary = new FileInfo(entry.SecondaryPath);
                    if (!secondary.Exists
                        || entry.SecondaryStamp is null
                        || secondary.Length != entry.SecondaryStamp.Value.Length
                        || secondary.LastWriteTimeUtc.Ticks != entry.SecondaryStamp.Value.LastWriteTimeUtcTicks)
                    {
                        cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
                    }
                }
            }
            catch (ScriptLangException)
            {
                cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
            }
            catch (IOException)
            {
                cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
            }
            catch (UnauthorizedAccessException)
            {
                cache.TryRemove(new KeyValuePair<string, CachedSdkEntry>(key, entry));
            }
        }
    }

    private static FileStamp GetFileStamp(string fullPath)
    {
        var info = new FileInfo(fullPath);
        return new FileStamp(info.Length, info.LastWriteTimeUtc.Ticks);
    }

    private IEnumerable<(string Dir, bool IsExplicit)> EnumerateCandidateDirectories()
    {
        if (!string.IsNullOrWhiteSpace(explicitSdkDir))
        {
            yield return (explicitSdkDir!, true);
        }

        var envDir = Environment.GetEnvironmentVariable(SdkDirEnvVar)?.Trim();
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            yield return (envDir!, true);
        }

        // Packaged layout: resources/backend/Varia.Ssis.ScriptLangHost -> resources/ssis-sdk/
        var baseDir = AppContext.BaseDirectory;
        if (!string.IsNullOrWhiteSpace(baseDir))
        {
            yield return (Path.GetFullPath(Path.Combine(baseDir, "..", "ssis-sdk")), false);
            yield return (Path.GetFullPath(Path.Combine(baseDir, "ssis-sdk")), false);

            // Unpackaged dev/test layout: backend/Varia.Ssis.ScriptLangHost/bin/<cfg>/<tfm>/ -> backend/Varia.Ssis.ScriptSdk/bin/<cfg>/<sdkTfm>/
            var repoRoot = TryFindRepoRoot(baseDir);
            if (!string.IsNullOrWhiteSpace(repoRoot))
            {
                yield return (Path.Combine(repoRoot!, "artifacts", "ssis-sdk"), false);
                yield return (Path.Combine(repoRoot!, "backend", "Varia.Ssis.ScriptSdk", "bin", "Release", DefaultSdkTargetFramework), false);
                yield return (Path.Combine(repoRoot!, "backend", "Varia.Ssis.ScriptSdk", "bin", "Debug", DefaultSdkTargetFramework), false);
            }
        }
    }

    private static string ReadAssemblySdkTfm()
    {
        foreach (var attr in typeof(SdkRefsProvider).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>())
        {
            if (string.Equals(attr.Key, "VariaScriptSdkTfm", StringComparison.Ordinal)
                && !string.IsNullOrWhiteSpace(attr.Value)
                && NetTfmRegex.IsMatch(attr.Value.Trim()))
            {
                return attr.Value.Trim().ToLowerInvariant();
            }
        }
        return "net11.0";
    }

    private static string? TryFindRepoRoot(string startDir)
    {
        var current = new DirectoryInfo(startDir);
        for (var i = 0; i < 8 && current is not null; i++)
        {
            if (File.Exists(Path.Combine(current.FullName, "Varia.SqlManager.slnx")))
            {
                return current.FullName;
            }
            current = current.Parent;
        }
        return null;
    }

    private static MetadataReference LoadFromLooseDll(string dllPath, string? xmlDocPath)
    {
        var dllBytes = ReadFileBounded(dllPath, MaxSdkDllBytes);
        DocumentationProvider? docProvider = null;
        if (!string.IsNullOrWhiteSpace(xmlDocPath) && File.Exists(xmlDocPath))
        {
            var xmlBytes = ReadFileBounded(xmlDocPath, MaxSdkXmlBytes);
            docProvider = new InMemoryXmlDocumentationProvider(Encoding.UTF8.GetString(xmlBytes));
        }
        return MetadataReference.CreateFromImage(dllBytes, documentation: docProvider, filePath: dllPath);
    }

    private static byte[] ReadFileBounded(string filePath, int maxBytes)
    {
        using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        if (stream.Length > maxBytes)
        {
            throw new InvalidDataException($"SDK file '{Path.GetFileName(filePath)}' exceeds maximum allowed size of {maxBytes} bytes.");
        }
        using var ms = new MemoryStream(stream.Length > 0 ? (int)stream.Length : 4096);
        var buffer = new byte[65_536];
        long total = 0;
        while (true)
        {
            var read = stream.Read(buffer, 0, buffer.Length);
            if (read <= 0)
            {
                break;
            }
            total += read;
            if (total > maxBytes)
            {
                throw new InvalidDataException($"SDK file '{Path.GetFileName(filePath)}' exceeded maximum allowed size of {maxBytes} bytes.");
            }
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    private const int MaxSdkDllBytes = 16 * 1024 * 1024;
    private const int MaxSdkXmlBytes = 4 * 1024 * 1024;

    private static MetadataReference LoadFromNupkg(string nupkgPath, string preferredTfm)
    {
        using var zip = ZipFile.OpenRead(nupkgPath);
        var (chosenTfm, dllEntry) = SelectNupkgDllEntry(zip, preferredTfm);
        if (dllEntry is null || chosenTfm is null)
        {
            throw new InvalidDataException($"Bundled SDK package '{nupkgPath}' does not contain 'lib/<tfm>/{SdkAssemblyFileName}'.");
        }

        var dllBytes = ReadEntryBounded(dllEntry, MaxSdkDllBytes, dllEntry.FullName);

        DocumentationProvider? docProvider = null;
        var expectedXmlPath = $"lib/{chosenTfm}/{SdkXmlDocFileName}";
        var xmlEntry = zip.Entries.FirstOrDefault(e =>
            string.Equals(e.FullName.Replace('\\', '/'), expectedXmlPath, StringComparison.OrdinalIgnoreCase));
        if (xmlEntry is not null)
        {
            var xmlBytes = ReadEntryBounded(xmlEntry, MaxSdkXmlBytes, xmlEntry.FullName);
            docProvider = new InMemoryXmlDocumentationProvider(Encoding.UTF8.GetString(xmlBytes));
        }

        return MetadataReference.CreateFromImage(dllBytes, documentation: docProvider, filePath: SdkAssemblyFileName);
    }

    private static (string? Tfm, ZipArchiveEntry? Entry) SelectNupkgDllEntry(ZipArchive zip, string preferredTfm)
    {
        var candidates = new List<(string Tfm, ZipArchiveEntry Entry)>();
        foreach (var entry in zip.Entries)
        {
            var normalized = entry.FullName.Replace('\\', '/');
            if (!normalized.StartsWith("lib/", StringComparison.OrdinalIgnoreCase)) continue;
            var parts = normalized.Split('/');
            if (parts.Length != 3) continue;
            if (!string.Equals(parts[2], SdkAssemblyFileName, StringComparison.OrdinalIgnoreCase)) continue;
            if (string.IsNullOrWhiteSpace(parts[1])) continue;
            candidates.Add((parts[1], entry));
        }

        if (candidates.Count == 0) return (null, null);

        // 1. Prefer the explicit requested TFM when present, then the active MSBuild SDK TFM.
        foreach (var target in new[] { preferredTfm, DefaultSdkTargetFramework })
        {
            if (string.IsNullOrWhiteSpace(target)) continue;
            var exact = candidates.FirstOrDefault(c => string.Equals(c.Tfm, target, StringComparison.OrdinalIgnoreCase));
            if (exact.Entry is not null) return exact;
        }

        // 2. Fall back to the highest numeric net<major>.<minor> TFM present (never lexicographical).
        (string Tfm, ZipArchiveEntry Entry, int Major, int Minor)? best = null;
        foreach (var (tfm, entry) in candidates)
        {
            var match = NetTfmRegex.Match(tfm);
            if (!match.Success) continue;
            if (!int.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var major)) continue;
            if (!int.TryParse(match.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var minor)) continue;
            if (best is null || major > best.Value.Major || (major == best.Value.Major && minor > best.Value.Minor))
            {
                best = (tfm, entry, major, minor);
            }
        }
        if (best is not null) return (best.Value.Tfm, best.Value.Entry);

        // 3. Final fallback if only non-net* (e.g. netstandard) lib folders exist.
        var fallback = candidates.OrderByDescending(c => c.Tfm, StringComparer.OrdinalIgnoreCase).First();
        return fallback;
    }

    private static byte[] ReadEntryBounded(ZipArchiveEntry entry, int maxBytes, string entryLabel)
    {
        if (entry.Length > maxBytes)
        {
            throw new InvalidDataException($"Bundled SDK entry '{entryLabel}' exceeds maximum allowed size of {maxBytes} bytes.");
        }

        using var stream = entry.Open();
        using var ms = new MemoryStream(entry.Length > 0 && entry.Length <= maxBytes ? (int)entry.Length : 4096);
        var buffer = new byte[65_536];
        long total = 0;
        while (true)
        {
            var read = stream.Read(buffer, 0, buffer.Length);
            if (read <= 0) break;
            total += read;
            if (total > maxBytes)
            {
                throw new InvalidDataException($"Bundled SDK entry '{entryLabel}' exceeded maximum allowed decompressed size of {maxBytes} bytes.");
            }
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    private sealed class InMemoryXmlDocumentationProvider : DocumentationProvider
    {
        private readonly Dictionary<string, string> members = new(StringComparer.Ordinal);

        public InMemoryXmlDocumentationProvider(string xmlText)
        {
            try
            {
                using var reader = XmlReader.Create(new StringReader(xmlText), new XmlReaderSettings
                {
                    DtdProcessing = DtdProcessing.Prohibit,
                    XmlResolver = null,
                    MaxCharactersInDocument = 4 * 1024 * 1024,
                });
                var doc = XDocument.Load(reader);
                foreach (var member in doc.Descendants("member"))
                {
                    var name = member.Attribute("name")?.Value;
                    if (!string.IsNullOrWhiteSpace(name))
                    {
                        members[name] = member.ToString(SaveOptions.DisableFormatting);
                    }
                }
            }
            catch
            {
                // Non-fatal: hover falls back to Roslyn signature without XML doc summary.
            }
        }

        protected override string GetDocumentationForSymbol(
            string documentationMemberID,
            CultureInfo preferredCulture,
            CancellationToken cancellationToken = default) =>
            members.TryGetValue(documentationMemberID, out var xml) ? xml : string.Empty;

        public override bool Equals(object? obj) => ReferenceEquals(this, obj);

        public override int GetHashCode() => members.Count;
    }
}
