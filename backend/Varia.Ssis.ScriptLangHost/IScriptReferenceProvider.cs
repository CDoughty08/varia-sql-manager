using System.Collections.Concurrent;
using Microsoft.CodeAnalysis;

namespace Varia.Ssis.ScriptLangHost;

public sealed record ScriptReferenceRequest(
    string Tier,
    string TargetFramework,
    string? TargetServerVersion,
    IReadOnlyList<string> AllowlistedReferencePaths);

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
/// - Loads only core .NET BCL assemblies from <c>TRUSTED_PLATFORM_ASSEMBLIES</c> (never Roslyn, SQL, Entra, or BigQuery DLLs).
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

    private readonly ConcurrentDictionary<string, MetadataReference> referenceCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly Lazy<IReadOnlyList<(string FileName, MetadataReference Reference)>> cachedBcl;

    public DefaultScriptReferenceProvider()
    {
        cachedBcl = new Lazy<IReadOnlyList<(string, MetadataReference)>>(LoadBclReferences);
    }

    public string ProviderName => "DefaultAllowlisted";

    public static IReadOnlySet<string> AllowedExternalAssemblyNames => AllowlistedExternalAssemblies;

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

        var references = new List<MetadataReference>();
        var names = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var (fileName, reference) in cachedBcl.Value)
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
            var fullPath = ScriptLangPathGuard.ValidateAllowlistedReferencePath(rawPath, AllowlistedExternalAssemblies);
            var fileName = Path.GetFileName(fullPath);
            if (!seen.Add(fileName))
            {
                continue;
            }
            var reference = referenceCache.GetOrAdd(fullPath, static p => MetadataReference.CreateFromFile(p));
            references.Add(reference);
            names.Add(fileName);
        }

        return new ScriptReferenceResolution(references, names);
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
