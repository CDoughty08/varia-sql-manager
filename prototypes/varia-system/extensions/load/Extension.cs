using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Loader;

namespace Varia.Proof.Extensions;

/// <summary>
/// A loaded extension. It sees .NET, what the program shares, the extensions it builds on, and its own libraries, in this
/// order. Everything else that the program has loaded stays hidden from it.
/// Keep this object as long as code of the extension may run. Dropping it is the same as an unload: .NET soon stops finding
/// libraries for the extension, and an object of it that is still used fails as soon as it needs one that it had not used
/// before. The memory is free once no object, type or running code of the extension is left either. There is no Unload to
/// call, because it would only do the same earlier.
/// </summary>
public sealed class Extension
{
    private readonly Context context;

    private Extension(string folder, Manifest manifest, IReadOnlyList<Extension> buildsOn, IReadOnlyList<Assembly> shared, bool canUnload)
    {
        Folder = folder;
        Name = manifest.Name;
        BuildsOn = buildsOn;
        // Only what it was compiled with, and in the same order. Whatever else the caller gives could replace a library of its own.
        Extension[] below = [.. buildsOn.SelectMany(WithBelow)];
        context = new Context(Name, folder, [.. manifest.BuildsOn.Select(name => below.First(extension => extension.Name == name))],
            [.. shared.Where(assembly => manifest.Shared.Contains(assembly.GetName().Name))], canUnload);
        Assembly = context.LoadFromAssemblyPath(Path.Combine(folder, $"{Name}.dll"));
    }

    public string Name { get; }
    public string Folder { get; }
    public Assembly Assembly { get; }
    public IReadOnlyList<Extension> BuildsOn { get; }
    /// <summary>The native files that were loaded from the folder of the extension so far.</summary>
    public IReadOnlyList<string> NativeFiles => context.NativeFiles;
    /// <summary>The assemblies that were loaded from the folder of the extension so far.</summary>
    public IEnumerable<Assembly> Loaded => context.Assemblies;

    /// <param name="folder">What the compile program made. A changed extension goes into a new folder and is loaded beside the old one.</param>
    /// <param name="buildsOn">The loaded extensions that this one builds on.</param>
    /// <param name="shared">The loaded assemblies of <see cref="CompileRequest.Shared"/>.</param>
    /// <param name="canUnload">False if the process ends with the extension anyway.</param>
    public static Extension Load(string folder, IReadOnlyList<Extension>? buildsOn = null, IReadOnlyList<Assembly>? shared = null, bool canUnload = true)
    {
        folder = Path.GetFullPath(folder);
        Manifest manifest = Manifest.Read(folder);
        buildsOn ??= [];
        shared ??= [];
        string[] missing = [.. manifest.BuildsOn.Except(buildsOn.SelectMany(WithBelow).Select(extension => extension.Name)), .. manifest.Shared.Except(shared.Select(assembly => assembly.GetName().Name!))];
        if (missing.Length > 0) throw new InvalidOperationException($"{manifest.Name} needs {string.Join(" and ", missing)}, which was not given.");
        // One that was changed and loaded again, while another one here still builds on the old one.
        if (buildsOn.SelectMany(WithBelow).Distinct().GroupBy(extension => extension.Name).FirstOrDefault(group => group.Count() > 1) is { } twice)
            throw new InvalidOperationException($"{manifest.Name} was given {twice.Key} twice, and the types of the two do not match.");
        return new(folder, manifest, buildsOn, shared, canUnload);
    }

    private static IEnumerable<Extension> WithBelow(Extension extension) => extension.BuildsOn.SelectMany(WithBelow).Prepend(extension);

    /// <summary>The names that packages use for this system, the most exact one first, such as linux-x64, linux and unix.</summary>
    private static readonly string[] Systems = SystemNames();

    private static readonly HashSet<string> OfDotNet = [.. Directory.EnumerateFiles(RuntimeEnvironment.GetRuntimeDirectory(), "*.dll").Select(file => Path.GetFileNameWithoutExtension(file))];

    private static string[] SystemNames()
    {
        string processor = RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant();
        string[] families = OperatingSystem.IsWindows() ? ["win"] : OperatingSystem.IsMacOS() ? ["osx", "unix"]
            : RuntimeInformation.RuntimeIdentifier.Contains("musl") ? ["linux-musl", "linux", "unix"] : ["linux", "unix"];
        return [.. families.SelectMany(family => new[] { $"{family}-{processor}", family })];
    }

    private static string? FirstFile(IEnumerable<string> paths) => paths.FirstOrDefault(File.Exists);

    /// <summary>
    /// Finds what the extension asks for. It must never hold its own <see cref="Extension"/> or an assembly that it loaded:
    /// while .NET removes an extension, it keeps this object until the assemblies are gone, so they would stay for ever.
    /// </summary>
    private sealed class Context(string name, string folder, IReadOnlyList<Extension> below, IReadOnlyList<Assembly> shared, bool canUnload) : AssemblyLoadContext(name, canUnload)
    {
        private readonly List<string> nativeFiles = [];

        public IReadOnlyList<string> NativeFiles { get { lock (nativeFiles) return [.. nativeFiles]; } }

        protected override Assembly? Load(AssemblyName wanted)
        {
            // Null lets .NET look in the program, which finds the libraries of .NET.
            if (OfDotNet.Contains(wanted.Name!)) return null;
            if (shared.FirstOrDefault(assembly => assembly.GetName().Name == wanted.Name) is { } one) return one;
            // .NET asks for a translation where the library itself was loaded, so it is here or missing, which is normal.
            if (!string.IsNullOrEmpty(wanted.CultureName)) return Find(wanted) is { } translation ? LoadFromAssemblyPath(translation) : null;
            foreach (Extension extension in below)
                if (extension.context.Gives(wanted.Name!)) return extension.context.LoadFromAssemblyName(wanted);
            if (Find(wanted) is { } path) return LoadFromAssemblyPath(path);
            // It must not come from the program by accident.
            throw new FileNotFoundException($"{Name} uses {wanted.Name}, which is neither in .NET nor in its folder nor in an extension that it builds on.", wanted.Name);
        }

        /// <summary>
        /// Whether the extensions above get this library from here. The compile program puts into "ref" what the compiler saw.
        /// What a package has only for running stays out of it, so an extension above may bring its own version of that.
        /// </summary>
        private bool Gives(string library) => library == Name || File.Exists(Path.Combine(folder, "ref", $"{library}.dll"));

        /// <summary>The file in this folder for a library, or null if it has none.</summary>
        private string? Find(AssemblyName wanted)
        {
            string file = $"{wanted.Name}.dll";
            if (!string.IsNullOrEmpty(wanted.CultureName)) return FirstFile([Path.Combine(folder, "lib", wanted.CultureName, file)]);
            if (wanted.Name == Name) return Path.Combine(folder, file);
            // Some packages have a library for each system, and beside it one that only says "not supported".
            return FirstFile([.. Systems.Select(system => Path.Combine(folder, "runtimes", system, "lib", file)), Path.Combine(folder, "lib", file)]);
        }

        protected override nint LoadUnmanagedDll(string wanted)
        {
            // Its own first, because that is the one that fits the libraries of its packages.
            foreach (Context context in below.Select(extension => extension.context).Prepend(this))
                if (context.LoadNative(wanted) is var library and not 0) return library;
            // Zero lets .NET look where the system has its own.
            return 0;
        }

        private nint LoadNative(string wanted)
        {
            string[] names = OperatingSystem.IsWindows() ? [wanted, $"{wanted}.dll"] : OperatingSystem.IsMacOS() ? [$"lib{wanted}.dylib", $"{wanted}.dylib", wanted, $"lib{wanted}"] : [$"lib{wanted}.so", $"{wanted}.so", wanted, $"lib{wanted}"];
            string? found = FirstFile(Systems.SelectMany(system => names.Select(file => Path.Combine(folder, "runtimes", system, "native", file))));
            if (found is null) return 0;
            nint library = LoadUnmanagedDllFromPath(found);
            lock (nativeFiles) if (!nativeFiles.Contains(found)) nativeFiles.Add(found);
            return library;
        }
    }
}
