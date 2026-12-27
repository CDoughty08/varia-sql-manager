using System.Diagnostics;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Emit;
using Microsoft.CodeAnalysis.Text;
using Varia.Proof.Extensions;

// Compiles one extension and ends: Varia.Proof.Compile <request.json> <answer.json>
// A mistake in the source is an answer. If this process dies, there is no answer, and only this process is gone.
var request = JsonSerializer.Deserialize<CompileRequest>(File.ReadAllText(args[0]))!;
List<string> errors = [], notes = [];
Compile();
File.WriteAllText(args[1], JsonSerializer.Serialize(new CompileAnswer(errors.Count == 0, [.. errors], [.. notes], Process.GetCurrentProcess().PeakWorkingSet64)));

void Compile()
{
    string output = Path.GetFullPath(request.Output);
    if (Directory.Exists(output) && Directory.EnumerateFileSystemEntries(output).Any()) { errors.Add($"The folder {output} is not empty."); return; }
    string own = Path.Combine(AppContext.BaseDirectory, "dotnet");

    // Who gives which library, by its name. The first one wins, in this order: .NET, what is shared, the extensions below
    // this one, its own packages. The loader looks in the same order, so the code runs with what it was compiled against.
    // An extension below looks in its own order, though, and may have another copy. "givers" has all who give one to others.
    // What an extension has only for running is not in its folder "ref". It stays its own, for the loader too.
    var references = new Dictionary<string, (string Path, string Giver)>(StringComparer.OrdinalIgnoreCase);
    List<(string Library, string Giver)> givers = [];
    foreach (string file in Directory.EnumerateFiles(Path.Combine(own, "ref"), "*.dll")) references.Add(Name(file), (file, ".NET"));
    foreach (string file in request.Shared)
    {
        references.TryAdd(Name(file), (file, "the program"));
        givers.Add((Name(file), "the program"));
    }

    string[] below = [.. request.BuildsOn.Select(folder => Manifest.Read(folder).Name)];
    foreach (string twice in below.GroupBy(name => name).Where(group => group.Count() > 1).Select(group => group.Key)) errors.Add($"{request.Name} names {twice} twice, and can build on only one of them.");
    foreach (string folder in request.BuildsOn)
    {
        Manifest manifest = Manifest.Read(folder);
        foreach (string missing in manifest.BuildsOn.Except(below)) errors.Add($"{manifest.Name} builds on {missing}, so {request.Name} must name {missing} too.");
        givers.AddRange(manifest.Shared.Select(library => (library, "the program")));
        string libraries = Path.Combine(folder, "ref");
        string[] files = [Path.Combine(folder, $"{manifest.Name}.dll"), .. Directory.Exists(libraries) ? Directory.EnumerateFiles(libraries, "*.dll") : []];
        foreach (string file in files)
        {
            givers.Add((Name(file), manifest.Name));
            references.TryAdd(Name(file), (file, manifest.Name));
        }
    }

    PackageFiles packages = PackageFiles.Read(request.Packages);
    foreach (string file in packages.References)
    {
        if (references.TryAdd(Name(file), (file, "a package")))
        {
            givers.Add((Name(file), request.Name));
            continue;
        }
        if (references[Name(file)].Giver == "a package") errors.Add($"Two packages bring {Name(file)}.");
        else TellReplaced(file);
    }
    // What a package has only for running can be replaced too, without a word from the compiler.
    HashSet<string> told = [.. packages.References.Select(Name)];
    foreach ((string file, _) in packages.Files.Where(file => IsLibrary(file.Place) && !IsOwn(file.Source)))
        if (told.Add(Name(file))) TellReplaced(file);
    if (errors.Count > 0) return;

    void TellReplaced(string file)
    {
        (string taken, string giver) = references[Name(file)];
        Version wanted = VersionOf(file), given = VersionOf(taken);
        if (giver == ".NET" && wanted > given) errors.Add($"A package brings {Name(file)} {wanted}, but .NET has {given}, and all extensions use the one of .NET.");
        else if (wanted != given) notes.Add($"{request.Name} uses {Name(file)} {given} of {giver}, not {wanted} of its package.");
    }

    var parse = new CSharpParseOptions(LanguageVersion.Latest);
    // From the bytes, not from a string: a debugger compares their hash with the file before it stops in it.
    SyntaxTree[] trees = [.. request.Sources.Select(file => CSharpSyntaxTree.ParseText(SourceOf(file), parse, Path.GetFullPath(file)))];
    var options = new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, deterministic: true, allowUnsafe: true, nullableContextOptions: NullableContextOptions.Enable,
        optimizationLevel: request.Debug ? OptimizationLevel.Debug : OptimizationLevel.Release);
    Compilation compilation = CSharpCompilation.Create(request.Name, trees, references.Values.Select(reference => MetadataReference.CreateFromFile(reference.Path)), options);

    // Only what lies beside this program can run while it compiles. Nothing is looked for in a package.
    CSharpGeneratorDriver.Create(DotNetGenerators(Path.Combine(own, "generators")), parseOptions: parse)
        .RunGeneratorsAndUpdateCompilation(compilation, out compilation, out var fromGenerators);
    // A generator that fails is only a warning to the compiler (CS8784, CS8785), but code would be missing.
    Report(fromGenerators.Where(message => message.Severity == DiagnosticSeverity.Error || message.Id is "CS8784" or "CS8785"));
    if (errors.Count > 0) return;

    using MemoryStream assembly = new(), symbols = new();
    EmitResult result = compilation.Emit(assembly, symbols, options: new EmitOptions(debugInformationFormat: DebugInformationFormat.PortablePdb));
    if (!result.Success) { Report(result.Diagnostics.Where(message => message.Severity == DiagnosticSeverity.Error)); return; }

    // Even equal copies are loaded once for each giver, and .NET takes their types for different ones. The compiler got only
    // the first copy and does not know that. Without the library in its own code, the extension cannot pass such an object
    // on by its type.
    foreach (string library in LibrariesOf(assembly))
    {
        string[] copies = [.. givers.Where(given => given.Library.Equals(library, StringComparison.OrdinalIgnoreCase)).Select(given => given.Giver).Distinct()];
        if (copies.Length > 1) errors.Add($"{request.Name} uses {library}, and {string.Join(" and ", copies)} each have a copy of their own, whose types do not match. Only one may bring it, and the others must build on that one.");
    }
    if (errors.Count > 0) return;

    Directory.CreateDirectory(output);
    File.WriteAllBytes(Path.Combine(output, $"{request.Name}.dll"), assembly.ToArray());
    File.WriteAllBytes(Path.Combine(output, $"{request.Name}.pdb"), symbols.ToArray());
    foreach (string file in packages.References.Where(IsOwn)) Copy(file, $"ref/{Path.GetFileName(file)}");
    foreach ((string source, string place) in packages.Files.Where(file => IsNative(file.Place) || IsOwn(file.Source))) Copy(source, place);
    // Last, because it says that the rest is there.
    File.WriteAllText(Path.Combine(output, Manifest.FileName), JsonSerializer.Serialize(new Manifest(request.Name, below, [.. request.Shared.Select(Name)])));

    void Copy(string source, string place)
    {
        string target = Path.Combine(output, place);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        File.Copy(source, target);
    }

    // A library that nothing refers to, but that a package needs when it runs, has no giver and is the extension's own.
    bool IsOwn(string file)
    {
        string name = Name(file);
        if (name.EndsWith(".resources", StringComparison.OrdinalIgnoreCase)) name = name[..^".resources".Length];
        return !references.TryGetValue(name, out var reference) || reference.Giver == "a package";
    }
}

void Report(IEnumerable<Diagnostic> messages) => errors.AddRange(messages.Select(message => message.ToString()));

static SourceText SourceOf(string file)
{
    using FileStream stream = File.OpenRead(file);
    return SourceText.From(stream, Encoding.UTF8, SourceHashAlgorithm.Sha256);
}

// The libraries that the compiled code names, which are fewer than those it was given.
static string[] LibrariesOf(MemoryStream assembly)
{
    assembly.Position = 0;
    using var file = new PEReader(assembly, PEStreamOptions.LeaveOpen);
    MetadataReader reader = file.GetMetadataReader();
    return [.. reader.AssemblyReferences.Select(handle => reader.GetString(reader.GetAssemblyReference(handle).Name))];
}

static bool IsNative(string place) => place.Contains("/native/");

// Not a native file and not a translation.
static bool IsLibrary(string place) => !IsNative(place) && !Name(place).EndsWith(".resources", StringComparison.OrdinalIgnoreCase);

static string Name(string file) => Path.GetFileNameWithoutExtension(file);

static Version VersionOf(string file) => AssemblyName.GetAssemblyName(file).Version!;

static IEnumerable<ISourceGenerator> DotNetGenerators(string folder) =>
    Directory.EnumerateFiles(folder, "*.dll").Order(StringComparer.Ordinal)
        .SelectMany(file => Assembly.LoadFrom(file).GetTypes())
        .Where(type => type.IsDefined(typeof(GeneratorAttribute)) && !type.IsAbstract)
        .Select(type => Activator.CreateInstance(type, nonPublic: true) switch
        {
            IIncrementalGenerator generator => generator.AsSourceGenerator(),
            ISourceGenerator generator => generator,
            _ => throw new InvalidOperationException($"{type} is not a generator.")
        });
