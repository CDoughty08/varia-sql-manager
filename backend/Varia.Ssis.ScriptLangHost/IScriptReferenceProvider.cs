using System.Collections.Concurrent;
using Microsoft.CodeAnalysis;

namespace Varia.Ssis.ScriptLangHost;

public sealed record ScriptReferenceRequest(
    string Tier,
    string TargetFramework,
    string? TargetServerVersion,
    IReadOnlyList<string> AllowlistedReferencePaths,
    bool OptionalReferences = false);

public sealed record ScriptReferenceResolution(
    IReadOnlyList<MetadataReference> References,
    IReadOnlyList<string> ReferenceNames);

/// <summary>
/// Pluggable seam for supplying allowlisted metadata references into <see cref="ScriptLangWorkspaceEngine"/>.
/// PR 4B registers its <c>Varia.Ssis.ScriptSdk</c> reference provider here without coupling
/// <c>Varia.Ssis.ScriptLangHost</c> to <c>Varia.Backend</c> or arbitrary repository binaries.
/// </summary>
public interface IScriptReferenceProvider
{
    string ProviderName { get; }

    ScriptReferenceResolution ResolveReferences(
        ScriptReferenceRequest request,
        CancellationToken cancellationToken = default);
}

/// <summary>
/// Composes the built-in BCL + allowlisted SSIS reference provider with additional extension providers
/// (such as PR 4B's <c>SdkRefsProvider</c>), deduplicating by reference display name.
/// </summary>
public sealed class CompositeScriptReferenceProvider : IScriptReferenceProvider
{
    private readonly IReadOnlyList<IScriptReferenceProvider> providers;

    public CompositeScriptReferenceProvider(params IScriptReferenceProvider[] providers)
        : this((IEnumerable<IScriptReferenceProvider>)providers)
    {
    }

    public CompositeScriptReferenceProvider(IEnumerable<IScriptReferenceProvider> providers)
    {
        ArgumentNullException.ThrowIfNull(providers);
        this.providers = providers.Where(static p => p is not null).ToArray();
    }

    public string ProviderName => "Composite";

    public ScriptReferenceResolution ResolveReferences(
        ScriptReferenceRequest request,
        CancellationToken cancellationToken = default)
    {
        var refs = new List<MetadataReference>();
        var names = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var provider in providers)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var resolved = provider.ResolveReferences(request, cancellationToken);
            for (var i = 0; i < resolved.References.Count; i++)
            {
                var name = i < resolved.ReferenceNames.Count
                    ? resolved.ReferenceNames[i]
                    : resolved.References[i].Display ?? $"ref-{i}";
                if (seen.Add(name))
                {
                    refs.Add(resolved.References[i]);
                    names.Add(name);
                }
            }
        }

        return new ScriptReferenceResolution(refs, names);
    }
}

/// <summary>
/// Default strictly allowlisted metadata reference provider:
/// - Uses .NET Framework 4.7.2 metadata for Tier A and selected platform assemblies for Tier B.
/// - Loads only explicitly allowlisted SSIS reference assembly stub DLLs when supplied via
///   <see cref="ScriptReferenceRequest.AllowlistedReferencePaths"/>.
/// </summary>
public sealed class DefaultScriptReferenceProvider : IScriptReferenceProvider
{
    private static readonly HashSet<string> AllowlistedBclAssemblies = new(StringComparer.OrdinalIgnoreCase)
    {
        "System.Private.CoreLib.dll",
        "System.Runtime.dll",
        "System.Runtime.Extensions.dll",
        "System.Runtime.InteropServices.dll",
        "System.Runtime.Numerics.dll",
        "System.Console.dll",
        "System.Collections.dll",
        "System.Collections.Concurrent.dll",
        "System.Collections.Immutable.dll",
        "System.Collections.NonGeneric.dll",
        "System.Collections.Specialized.dll",
        "System.ComponentModel.dll",
        "System.ComponentModel.Primitives.dll",
        "System.ComponentModel.TypeConverter.dll",
        "System.Data.Common.dll",
        "System.Diagnostics.Debug.dll",
        "System.Diagnostics.Process.dll",
        "System.Globalization.dll",
        "System.IO.dll",
        "System.IO.Compression.dll",
        "System.IO.FileSystem.dll",
        "System.Linq.dll",
        "System.Linq.Expressions.dll",
        "System.Memory.dll",
        "System.Net.Http.dll",
        "System.Net.Primitives.dll",
        "System.ObjectModel.dll",
        "System.Security.Cryptography.dll",
        "System.Text.Encoding.Extensions.dll",
        "System.Text.Json.dll",
        "System.Text.RegularExpressions.dll",
        "System.Threading.dll",
        "System.Threading.Tasks.dll",
        "System.Threading.Thread.dll",
        "System.Xml.Linq.dll",
        "System.Xml.ReaderWriter.dll",
        "System.Xml.XDocument.dll",
        "System.Private.Uri.dll",
        "System.Private.Xml.dll",
        "System.Private.Xml.Linq.dll",
        "netstandard.dll",
        "mscorlib.dll",
    };

    private static readonly HashSet<string> AllowlistedExternalAssemblies = new(StringComparer.OrdinalIgnoreCase)
    {
        "Microsoft.SqlServer.ManagedDTS.dll",
        "Microsoft.SqlServer.ScriptTask.dll",
        "Microsoft.SqlServer.TxScript.dll",
        "Microsoft.SqlServer.DTSPipelineWrap.dll",
        "Microsoft.SqlServer.PipelineHost.dll",
        "Microsoft.SqlServer.DTSRuntimeWrap.dll",
        "Varia.Ssis.ScriptSdk.dll",
    };

    private const int MaxExternalReferenceBytes = 32 * 1024 * 1024;
    private const int MaxCachedExternalReferences = 64;

    private readonly record struct CachedReferenceEntry(
        long Length,
        long LastWriteTimeUtcTicks,
        MetadataReference Reference);

    private readonly ConcurrentDictionary<string, CachedReferenceEntry> referenceCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly Lazy<IReadOnlyList<(string FileName, MetadataReference Reference)>> cachedBcl;
    private static readonly Lazy<IReadOnlyList<(string FileName, MetadataReference Reference)>> FrameworkReferences = new(LoadFrameworkReferences);

    public DefaultScriptReferenceProvider()
    {
        cachedBcl = new Lazy<IReadOnlyList<(string, MetadataReference)>>(LoadBclReferences);
    }

    public string ProviderName => "DefaultAllowlisted";

    public static IReadOnlySet<string> AllowedExternalAssemblyNames => AllowlistedExternalAssemblies;

    public int CachedExternalReferenceCount => referenceCache.Count;

    public ScriptReferenceResolution ResolveReferences(
        ScriptReferenceRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.AllowlistedReferencePaths.Count > ScriptLangLimits.MaxAllowlistedReferencePaths)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.LimitExceeded,
                $"Allowlisted reference count exceeds maximum of {ScriptLangLimits.MaxAllowlistedReferencePaths}.");
        }

        PruneStaleExternalReferences();

        var references = new List<MetadataReference>();
        var names = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var platform = request.Tier == "tierA" ? FrameworkReferences.Value : cachedBcl.Value;
        foreach (var (fileName, reference) in platform)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (seen.Add(fileName))
            {
                references.Add(reference);
                names.Add(fileName);
            }
        }

        foreach (var rawPath in request.AllowlistedReferencePaths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                var fullPath = ScriptLangPathGuard.ValidateAllowlistedReferencePath(rawPath, AllowlistedExternalAssemblies);
                var fileName = Path.GetFileName(fullPath);
                if (seen.Contains(fileName))
                {
                    continue;
                }

                references.Add(LoadOrGetCachedExternalReference(fullPath));
                names.Add(fileName);
                seen.Add(fileName);
            }
            catch (ScriptLangException ex) when (ex.Code is ScriptLangErrorCodes.NotFound or ScriptLangErrorCodes.ReferenceForbidden)
            {
                TryEvictPath(rawPath);
                // Installed metadata is optional for editing. Explicit references remain strict.
                if (!request.OptionalReferences)
                {
                    throw;
                }
            }
            catch (Exception ex) when (request.OptionalReferences && ex is IOException or UnauthorizedAccessException)
            {
                // The file can disappear or become unreadable after path validation.
                TryEvictPath(rawPath);
            }
        }

        return new ScriptReferenceResolution(references, names);
    }

    private MetadataReference LoadOrGetCachedExternalReference(string fullPath)
    {
        var info = new FileInfo(fullPath);
        if (!info.Exists)
        {
            referenceCache.TryRemove(fullPath, out _);
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, $"Allowlisted metadata reference '{Path.GetFileName(fullPath)}' was not found.");
        }

        var length = info.Length;
        var mtimeTicks = info.LastWriteTimeUtc.Ticks;

        if (referenceCache.TryGetValue(fullPath, out var cached)
            && cached.Length == length
            && cached.LastWriteTimeUtcTicks == mtimeTicks)
        {
            return cached.Reference;
        }

        var bytes = ReadBoundedFileBytes(fullPath, MaxExternalReferenceBytes);
        var afterInfo = new FileInfo(fullPath);
        var stampedLength = afterInfo.Exists ? afterInfo.Length : bytes.LongLength;
        var stampedMtimeTicks = afterInfo.Exists ? afterInfo.LastWriteTimeUtc.Ticks : mtimeTicks;

        // CreateFromImage avoids holding an open OS file handle on Windows while ensuring immediate reload on mtime/length change.
        var fresh = MetadataReference.CreateFromImage(bytes, filePath: fullPath);
        if (referenceCache.Count >= MaxCachedExternalReferences && !referenceCache.ContainsKey(fullPath))
        {
            referenceCache.Clear();
        }
        referenceCache[fullPath] = new CachedReferenceEntry(stampedLength, stampedMtimeTicks, fresh);
        return fresh;
    }

    private void PruneStaleExternalReferences()
    {
        if (referenceCache.IsEmpty)
        {
            return;
        }
        foreach (var (path, entry) in referenceCache)
        {
            try
            {
                if (!ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(path, out _))
                {
                    referenceCache.TryRemove(new KeyValuePair<string, CachedReferenceEntry>(path, entry));
                    continue;
                }
                var info = new FileInfo(path);
                if (!info.Exists
                    || info.Length != entry.Length
                    || info.LastWriteTimeUtc.Ticks != entry.LastWriteTimeUtcTicks)
                {
                    referenceCache.TryRemove(new KeyValuePair<string, CachedReferenceEntry>(path, entry));
                }
            }
            catch (ScriptLangException)
            {
                referenceCache.TryRemove(new KeyValuePair<string, CachedReferenceEntry>(path, entry));
            }
            catch (IOException)
            {
                referenceCache.TryRemove(new KeyValuePair<string, CachedReferenceEntry>(path, entry));
            }
            catch (UnauthorizedAccessException)
            {
                referenceCache.TryRemove(new KeyValuePair<string, CachedReferenceEntry>(path, entry));
            }
        }
    }

    private void TryEvictPath(string? rawPath)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            return;
        }
        try
        {
            var fullPath = Path.GetFullPath(rawPath);
            referenceCache.TryRemove(fullPath, out _);
        }
        catch (Exception)
        {
            // Ignore malformed paths during cache eviction.
        }
    }

    private static byte[] ReadBoundedFileBytes(string fullPath, int maxBytes)
    {
        using var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        if (stream.Length > maxBytes)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.LimitExceeded,
                $"Metadata reference '{Path.GetFileName(fullPath)}' exceeds maximum allowed size of {maxBytes} bytes.");
        }
        var capacity = stream.Length > 0 ? (int)stream.Length : 4096;
        using var ms = new MemoryStream(capacity);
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
                throw new ScriptLangException(
                    ScriptLangErrorCodes.LimitExceeded,
                    $"Metadata reference '{Path.GetFileName(fullPath)}' exceeds maximum allowed size of {maxBytes} bytes.");
            }
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }

    private static IReadOnlyList<(string FileName, MetadataReference Reference)> LoadFrameworkReferences()
    {
        const string prefix = "TierA.";
        var assembly = typeof(DefaultScriptReferenceProvider).Assembly;
        var references = new List<(string, MetadataReference)>();
        foreach (var resource in assembly.GetManifestResourceNames().Order(StringComparer.Ordinal))
        {
            if (!resource.StartsWith(prefix, StringComparison.Ordinal) || !resource.EndsWith(".dll", StringComparison.Ordinal)) continue;
            var fileName = resource[prefix.Length..];
            using var stream = assembly.GetManifestResourceStream(resource)!;
            references.Add((fileName, MetadataReference.CreateFromStream(stream, filePath: fileName)));
        }
        return references;
    }

    private static IReadOnlyList<(string FileName, MetadataReference Reference)> LoadBclReferences()
    {
        var list = new List<(string FileName, MetadataReference Reference)>();
        var tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string;
        if (!string.IsNullOrWhiteSpace(tpa))
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var path in tpa.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                var fileName = Path.GetFileName(path);
                if (!AllowlistedBclAssemblies.Contains(fileName) || !seen.Add(fileName) || !File.Exists(path))
                {
                    continue;
                }
                list.Add((fileName, MetadataReference.CreateFromFile(path)));
            }
        }
        else
        {
            var coreLib = typeof(object).Assembly.Location;
            if (!string.IsNullOrEmpty(coreLib) && File.Exists(coreLib))
            {
                list.Add((Path.GetFileName(coreLib), MetadataReference.CreateFromFile(coreLib)));
            }
        }

        list.Sort(static (a, b) => StringComparer.OrdinalIgnoreCase.Compare(a.FileName, b.FileName));
        return list;
    }
}
