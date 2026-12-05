using System.Collections.Concurrent;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Pluggable <see cref="IScriptReferenceProvider"/> wired into <see cref="ScriptLangWorkspaceEngine"/>
/// so Roslyn <see cref="AdhocWorkspace"/> resolves <c>Varia.Ssis.ScriptSdk</c> types and XML documentation
/// comments for Tier B (<c>.NET 8+</c> Script Proxy) scripts without coupling <c>ScriptLangHost</c> to
/// <c>Varia.Backend</c> or arbitrary repository binaries.
/// </summary>
public sealed class SdkRefsProvider : IScriptReferenceProvider
{
    public const string SdkDirEnvVar = "VARIA_SSIS_SDK_DIR";
    public const string SdkAssemblyFileName = "Varia.Ssis.ScriptSdk.dll";
    public const string SdkXmlDocFileName = "Varia.Ssis.ScriptSdk.xml";
    public const string SdkNupkgFileName = "Varia.Ssis.ScriptSdk.nupkg";
    public const string SdkNupkgLibEntry = "lib/net8.0/Varia.Ssis.ScriptSdk.dll";
    public const string SdkNupkgXmlEntry = "lib/net8.0/Varia.Ssis.ScriptSdk.xml";

    private readonly string? explicitSdkDir;
    private readonly ConcurrentDictionary<string, MetadataReference> cache = new(StringComparer.OrdinalIgnoreCase);

    public SdkRefsProvider(string? explicitSdkDir = null)
    {
        this.explicitSdkDir = string.IsNullOrWhiteSpace(explicitSdkDir) ? null : explicitSdkDir.Trim();
    }

    public string ProviderName => "VariaSsisScriptSdk";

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

        var reference = ResolveSdkMetadataReference();
        if (reference is null)
        {
            return new ScriptReferenceResolution([], []);
        }

        return new ScriptReferenceResolution([reference], [SdkAssemblyFileName]);
    }

    private MetadataReference? ResolveSdkMetadataReference()
    {
        foreach (var candidateDir in EnumerateCandidateDirectories())
        {
            if (string.IsNullOrWhiteSpace(candidateDir) || !Directory.Exists(candidateDir))
            {
                continue;
            }

            // 1. Direct DLL (e.g. dev build output or extracted SDK folder).
            var dllPath = Path.Combine(candidateDir, SdkAssemblyFileName);
            if (File.Exists(dllPath))
            {
                var xmlPath = Path.Combine(candidateDir, SdkXmlDocFileName);
                var cacheKey = "dll:" + Path.GetFullPath(dllPath);
                return cache.GetOrAdd(cacheKey, _ => LoadFromLooseDll(dllPath, File.Exists(xmlPath) ? xmlPath : null));
            }

            // 2. Bundled offline .nupkg (e.g. resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg).
            var nupkgPath = Path.Combine(candidateDir, SdkNupkgFileName);
            if (File.Exists(nupkgPath))
            {
                var cacheKey = "nupkg:" + Path.GetFullPath(nupkgPath);
                return cache.GetOrAdd(cacheKey, _ => LoadFromNupkg(nupkgPath));
            }
        }

        return null;
    }

    private IEnumerable<string> EnumerateCandidateDirectories()
    {
        if (!string.IsNullOrWhiteSpace(explicitSdkDir))
        {
            yield return explicitSdkDir!;
        }

        var envDir = Environment.GetEnvironmentVariable(SdkDirEnvVar)?.Trim();
        if (!string.IsNullOrWhiteSpace(envDir))
        {
            yield return envDir!;
        }

        // Packaged layout: resources/backend/Varia.Ssis.ScriptLangHost -> resources/ssis-sdk/
        var baseDir = AppContext.BaseDirectory;
        if (!string.IsNullOrWhiteSpace(baseDir))
        {
            yield return Path.GetFullPath(Path.Combine(baseDir, "..", "ssis-sdk"));
            yield return Path.GetFullPath(Path.Combine(baseDir, "ssis-sdk"));

            // Unpackaged dev/test layout: backend/Varia.Ssis.ScriptLangHost/bin/<cfg>/net11.0/ -> backend/Varia.Ssis.ScriptSdk/bin/<cfg>/net8.0/
            var repoRoot = TryFindRepoRoot(baseDir);
            if (!string.IsNullOrWhiteSpace(repoRoot))
            {
                yield return Path.Combine(repoRoot!, "artifacts", "ssis-sdk");
                yield return Path.Combine(repoRoot!, "backend", "Varia.Ssis.ScriptSdk", "bin", "Release", "net8.0");
                yield return Path.Combine(repoRoot!, "backend", "Varia.Ssis.ScriptSdk", "bin", "Debug", "net8.0");
            }
        }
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
        DocumentationProvider? docProvider = null;
        if (!string.IsNullOrWhiteSpace(xmlDocPath) && File.Exists(xmlDocPath))
        {
            docProvider = XmlDocumentationProvider.CreateFromFile(xmlDocPath);
        }
        return MetadataReference.CreateFromFile(dllPath, documentation: docProvider);
    }

    private const int MaxSdkDllBytes = 16 * 1024 * 1024;
    private const int MaxSdkXmlBytes = 4 * 1024 * 1024;

    private static MetadataReference LoadFromNupkg(string nupkgPath)
    {
        using var zip = ZipFile.OpenRead(nupkgPath);
        var dllEntry = zip.GetEntry(SdkNupkgLibEntry)
            ?? throw new InvalidDataException($"Bundled SDK package '{nupkgPath}' does not contain '{SdkNupkgLibEntry}'.");

        var dllBytes = ReadEntryBounded(dllEntry, MaxSdkDllBytes, SdkNupkgLibEntry);

        DocumentationProvider? docProvider = null;
        var xmlEntry = zip.GetEntry(SdkNupkgXmlEntry);
        if (xmlEntry is not null)
        {
            var xmlBytes = ReadEntryBounded(xmlEntry, MaxSdkXmlBytes, SdkNupkgXmlEntry);
            docProvider = new InMemoryXmlDocumentationProvider(Encoding.UTF8.GetString(xmlBytes));
        }

        return MetadataReference.CreateFromImage(dllBytes, documentation: docProvider, filePath: SdkAssemblyFileName);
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
