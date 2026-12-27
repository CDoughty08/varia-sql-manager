using System.Diagnostics;
using System.Reflection;
using System.Reflection.Metadata;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Varia.Proof.Extensions;
using Varia.Proof.Shared;

string here = Assembly.GetExecutingAssembly().GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Folder").Value!;
string work = Directory.CreateTempSubdirectory("varia-extensions-").FullName;
string contract = typeof(ISample).Assembly.Location;
int builds = 0;
List<object> cases = [];
try
{
    if (args[0] == "cases") await CasesAsync();
    else if (args[0] == "measure") await MeasureAsync();
    else throw new ArgumentException($"Unknown part {args[0]}.");
}
finally
{
    // Windows does not delete the files of code that is still loaded, so those few stay behind in the temporary folder.
    foreach (string file in Directory.EnumerateFiles(work, "*", SearchOption.AllDirectories))
    {
        try { File.Delete(file); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
    try { Directory.Delete(work, recursive: true); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
}

async Task CasesAsync()
{
    string feed = Path.Combine(work, "feed");
    await PackAsync("words", feed, "1.0.0");
    await PackAsync("words", feed, "2.0.0");
    await PackAsync("trap", feed, "1.0.0");
    // Restored from here, and not into the cache of the user.
    await PackAsync("hidden", feed, "1.0.0", $"-p:RestoreAdditionalProjectSources={feed}", $"-p:RestorePackagesPath={Path.Combine(work, "hidden-unpacked")}");
    string first = await Packages.RestoreAsync(Path.Combine(work, "first"), [("Varia.Proof.Words", "1.0.0")], feed);
    string second = await Packages.RestoreAsync(Path.Combine(work, "second"), [("Varia.Proof.Words", "2.0.0")], feed);

    await CaseAsync("source compiles without a .NET SDK, with the generators of .NET", async () =>
    {
        string runtime = RuntimeOnly();
        Expect(!Directory.Exists(Path.Combine(runtime, "sdk")) && !Directory.Exists(Path.Combine(runtime, "packs")), "the copy of .NET has an SDK");
        CompileResult result = await CompileAsync("Generators", dotnet: Path.Combine(runtime, Path.GetFileName(Compiler.DotNet)));
        Extension extension = Load(Folder(result));
        return Same("""{"Number":42,"Text":"rows"}""", Run(extension, "42 rows"));
    });
    await CaseAsync("two extensions use different versions of one library at the same time", async () =>
    {
        Extension one = Load(Folder(await CompileAsync("FirstWords", first))), two = Load(Folder(await CompileAsync("SecondWords", second)));
        // Each again after the other, so that a library which replaced the other one is seen.
        string said = string.Join("; ", Run(one, "Ada"), Run(two, "Ada"), Run(one, "Bob"), Run(two, "Bob"));
        return Same("Hello Ada (1.0.0.0); Good day, Ada! (2.0.0.0); Hello Bob (1.0.0.0); Good day, Bob! (2.0.0.0)", said);
    });

    string connectorFolder = Folder(await CompileAsync("Connector", first));
    await CaseAsync("an extension casts an object of the extension it builds on, and uses that one's library", async () =>
    {
        CompileResult result = await CompileAsync("Script", second, [connectorFolder]);
        Same("Script uses Varia.Proof.Words 1.0.0.0 of Connector, not 2.0.0.0 of its package.", string.Join("; ", result.Notes));
        Extension connector = Load(connectorFolder), script = Load(Folder(result), connector);
        string said = RunScript(script, connector);
        Expect(connector.Loaded.Count() == 2 && script.Loaded.Count() == 1, "a library is loaded twice");
        return Same("Hello Ada, Hello Ada (1.0.0.0)", said);
    });
    await CaseAsync("the same cast fails if the extension brings a copy of its own", async () =>
    {
        // Shows that the case above would notice one library loaded twice.
        string folder = Folder(await CompileAsync("Script", first, [connectorFolder]));
        foreach (string file in new[] { Path.Combine(connectorFolder, "Connector.dll"), Path.Combine(connectorFolder, "lib", "Varia.Proof.Words.dll") })
        {
            Directory.CreateDirectory(Path.Combine(folder, "lib"));
            File.Copy(file, Path.Combine(folder, "lib", Path.GetFileName(file)));
        }
        await File.WriteAllTextAsync(Path.Combine(folder, Manifest.FileName), JsonSerializer.Serialize(new Manifest("Script", [], ["Varia.Proof.Shared"])));
        try { RunScript(Load(folder), Load(connectorFolder)); }
        catch (InvalidCastException error) { return Expect(error.Message.Contains("Samples.Connector"), error.Message); }
        throw new CaseFailed("the cast worked");
    });
    await CaseAsync("an extension that lacks the one it builds on is refused", async () =>
    {
        string folder = Folder(await CompileAsync("Script", first, [connectorFolder]));
        try { Load(folder); }
        catch (InvalidOperationException error) { return Same("Script needs Connector, which was not given.", error.Message); }
        throw new CaseFailed("it was loaded");
    });
    await CaseAsync("an extension builds on one that builds on another", async () =>
    {
        string scriptFolder = Folder(await CompileAsync("Script", first, [connectorFolder]));
        CompileResult incomplete = await CompileAsync("Top", buildsOn: [scriptFolder]);
        Same("Script builds on Connector, so Top must name Connector too.", string.Join("; ", incomplete.Errors));
        string topFolder = Folder(await CompileAsync("Top", buildsOn: [scriptFolder, connectorFolder]));
        Extension connector = Load(connectorFolder), script = Load(scriptFolder, connector);
        return Same("Top: Hello Ada, Hello Ada (1.0.0.0)", Run(Load(topFolder, script), "Ada"));
    });
    await CaseAsync("a library that two lower extensions bring in different versions cannot be used", async () =>
    {
        string other = Folder(await CompileAsync("SecondWords", second));
        CompileResult result = await CompileAsync("Script", buildsOn: [connectorFolder, other]);
        Expect(!result.Succeeded && !result.Died, "it was compiled");
        return Same("Script uses Varia.Proof.Words, and Connector and SecondWords each have a copy of their own, whose types do not match. Only one may bring it, and the others must build on that one.", string.Join("; ", result.Errors));
    });
    await TwoCopiesAsync(first);
    string hidden = await Packages.RestoreAsync(Path.Combine(work, "hidden"), [("Varia.Proof.Hidden", "1.0.0")], feed);
    await RightVersionAsync(first, second, hidden);
    await CaseAsync("an extension does not see what else the program has loaded", async () =>
    {
        Extension peek = Load(Folder(await CompileAsync("Peek")));
        // What .NET has is visible, so the second answer does not come from a name that no extension could find.
        Same("visible", Run(peek, typeof(JsonDocument).AssemblyQualifiedName!));
        return Same("hidden", Run(peek, typeof(Extension).AssemblyQualifiedName!));
    });

    await CaseAsync("a native library is loaded from the folder of the extension", async () =>
    {
        string packages = await Packages.RestoreAsync(Path.Combine(work, "sqlite"), [("Microsoft.Data.Sqlite.Core", "11.0.0"), ("SQLitePCLRaw.bundle_e_sqlite3", "3.0.5")]);
        string folder = Folder(await CompileAsync("Database", packages));
        Extension extension = Load(folder);
        string said = Run(extension, "first");
        Expect(extension.NativeFiles is [var file] && file.StartsWith(folder, StringComparison.Ordinal), $"native files: {string.Join(", ", extension.NativeFiles)}");
        // The package and the extension's own import must have reached one library: 3.53.4 is also 3053004.
        string[] parts = said.Split(", ");
        int[] version = [.. parts[2].Split('.').Select(int.Parse)];
        Expect(parts[0] == "2 rows" && parts[1] == "first" && int.Parse(parts[3]) == version[0] * 1_000_000 + version[1] * 1000 + version[2], said);
        return $"{said}, {Path.GetRelativePath(folder, extension.NativeFiles[0])}";
    });
    await CaseAsync("an extension finds the native library of the one that it builds on", async () =>
    {
        // The lower one has not used it yet. Its list shows that the file came from there: Windows also finds a library by
        // its name alone if another case has loaded one.
        const string source = "namespace Samples; public sealed class Upper : Varia.Proof.Shared.ISample { [System.Runtime.InteropServices.DllImport(\"e_sqlite3\")] private static extern int sqlite3_libversion_number(); public string Run(string input) => sqlite3_libversion_number().ToString(); }";
        string packages = await Packages.RestoreAsync(Path.Combine(work, "sqlite-lower"), [("SQLitePCLRaw.bundle_e_sqlite3", "3.0.5")]);
        Extension lower = Load(Folder(await CompileTextAsync("Lower", "", packages: packages)));
        string folder = Folder(await CompileTextAsync("Upper", source, buildsOn: [lower.Folder]));
        string said = Run(Load(folder, lower), "");
        Expect(lower.NativeFiles is [var file] && file.StartsWith(lower.Folder, StringComparison.Ordinal), $"native files: {string.Join(", ", lower.NativeFiles)}");
        return Same("3053004", said);
    });
    await CaseAsync("a package with a library for each system gives the right one", async () =>
    {
        string packages = await Packages.RestoreAsync(Path.Combine(work, "sqlclient"), [("Microsoft.Data.SqlClient", "7.1.2")]);
        Extension extension = Load(Folder(await CompileAsync("SqlServer", packages)));
        string said = Run(extension, "Server=tcp:127.0.0.1,1;User ID=nobody;Password=none;Connect Timeout=2;Encrypt=False");
        Expect(said.StartsWith("SqlException"), said);
        string from = Path.GetRelativePath(extension.Folder, extension.Loaded.Single(assembly => assembly.GetName().Name == "Microsoft.Data.SqlClient").Location).Replace('\\', '/');
        return Same(OperatingSystem.IsWindows() ? "runtimes/win/lib/Microsoft.Data.SqlClient.dll" : "runtimes/unix/lib/Microsoft.Data.SqlClient.dll", from);
    });

    await CaseAsync("the build script, analyzer and generator of a package do not run", async () =>
    {
        string marks = Directory.CreateDirectory(Path.Combine(work, "marks")).FullName, control = Directory.CreateDirectory(Path.Combine(work, "marks-control")).FullName;
        // The compile program inherits this, so all three could write their file.
        Environment.SetEnvironmentVariable("VARIA_PROOF_TRAP", marks);
        try
        {
            string restored = Path.Combine(work, "trap");
            string packages = await Packages.RestoreAsync(restored, [("Varia.Proof.Trap", "1.0.0")], feed);
            string unpacked = Path.Combine(restored, "unpacked", "varia.proof.trap", "1.0.0");
            Expect(File.Exists(Path.Combine(unpacked, "build", "Varia.Proof.Trap.targets")) && File.Exists(Path.Combine(unpacked, "analyzers", "dotnet", "cs", "Varia.Proof.Trap.dll")), "the package has no build script or no analyzer");
            Same("the library of the package", Run(Load(Folder(await CompileAsync("Trapped", packages))), ""));
            Same("", Marks(marks));
            // The same package in an ordinary build, which shows that all three do run there. A compiler that was already
            // running would not know the variable.
            Environment.SetEnvironmentVariable("VARIA_PROOF_TRAP", control);
            await DotNetAsync("build", Path.Combine(restored, "Packages.csproj"), "--no-restore", "-p:UseSharedCompilation=false");
            return $"an ordinary build ran: {Same("analyzer, build-script, generator", Marks(control))}";
        }
        finally { Environment.SetEnvironmentVariable("VARIA_PROOF_TRAP", null); }
    });

    await CaseAsync("source that crashes the compiler ends only its process", async () =>
    {
        string deep = $"class Deep {{ int x = {new string('(', 200_000)}1{new string(')', 200_000)}; }}";
        CompileResult result = await CompileTextAsync("Deep", deep);
        Expect(!result.Succeeded && result.Died && result.Errors is [var error] && error.Contains("Stack overflow"), string.Join("; ", result.Errors));
        Expect(IsGone(result.ProcessId), "the process is still there");
        // And the next compile works.
        Folder(await CompileAsync("Peek"));
        return result.Errors[0].Split('\n')[0].Trim();
    });
    await CaseAsync("a compile that takes too long is ended", async () =>
    {
        string wide = $"class Wide {{ int M(int a) => a{string.Concat(Enumerable.Repeat("+a", 200_000))}; }}";
        CompileResult result = await CompileTextAsync("Wide", wide, TimeSpan.FromSeconds(3));
        Expect(result.Died && IsGone(result.ProcessId), "it was not ended");
        return Same("The compiler was ended because it took longer than 3 seconds.", result.Errors.Single());
    });
    await CaseAsync("a mistake in the source is told with its place", async () =>
    {
        CompileResult result = await CompileTextAsync("Wrong", "class Wrong\n{\n    int x = \"text\";\n}");
        Expect(!result.Succeeded && !result.Died && result.Errors is [var error] && error.Contains("Wrong.cs(3,13): error CS0029"), string.Join("; ", result.Errors));
        return null;
    });

    await CaseAsync("the symbols name the source file and its hash, as a debugger needs", async () =>
    {
        string folder = Folder(await CompileAsync("Peek")), source = Path.GetFullPath(Path.Combine(here, "samples", "Peek.cs"));
        using MetadataReaderProvider symbols = MetadataReaderProvider.FromPortablePdbStream(File.OpenRead(Path.Combine(folder, "Peek.pdb")));
        MetadataReader reader = symbols.GetMetadataReader();
        Document document = reader.Documents.Select(reader.GetDocument).Single(document => reader.GetString(document.Name) == source);
        Expect(reader.GetBlobBytes(document.Hash).SequenceEqual(SHA256.HashData(File.ReadAllBytes(source))), "the hash is not that of the file");
        return null;
    });

    await CaseAsync("a changed extension is loaded beside the old one, which can be removed", async () =>
    {
        string source = await File.ReadAllTextAsync(Path.Combine(here, "samples", "Changing.cs"));
        string before = Folder(await CompileTextAsync("Changing", source)), after = Folder(await CompileTextAsync("Changing", source.Replace("before", "after")));
        (string said, WeakReference old) = Replace(before, after);
        Expect(Goes(old), "the old one stays in memory");
        Expect(CanDelete(before), "its files are still in use");
        return Same("before, call 1; after, call 1; before, call 2; after, call 2", said);
    });
    await CaseAsync("an object alone does not keep its extension usable", async () =>
    {
        // The same as an explicit unload. It is why the caller has to keep the Extension.
        (ISample sample, WeakReference extension) = KeepOnlyObject(Folder(await CompileAsync("FirstWords", first)));
        Expect(Goes(extension), "the Extension is still there");
        try { sample.Run("Ada"); }
        catch (FileLoadException error) { return Expect(error.Message.Contains("Varia.Proof.Words"), error.Message); }
        throw new CaseFailed("it found its library");
    });
    await CaseAsync("an extension keeps the one it builds on until both can be removed", async () =>
    {
        string folder = Folder(await CompileAsync("Script", first, [connectorFolder]));
        (string said, WeakReference connector) = RunWithoutConnector(connectorFolder, folder);
        Expect(Goes(connector), "the lower one stays in memory");
        return Same("Hello Ada, Hello Ada (1.0.0.0)", said);
    });

    await File.WriteAllTextAsync(Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") ?? throw new InvalidOperationException("run.mjs starts this program."), JsonSerializer.Serialize(cases));
}

// Two extensions that bring the same copy of a library, as two connectors with one package do. Each still loads its own.
async Task TwoCopiesAsync(string first)
{
    const string left = "using Varia.Proof.Words; public static class Left { public static Card Open() => new(\"a card\"); public static string Say() => Open().Text; }";
    const string right = "using Varia.Proof.Words; public static class Right { public static string Read(Card card) => card.Text; public static string Say() => Read(new(\"another\")); }";
    static string Both(string says) => $"namespace Samples; public sealed class Both : Varia.Proof.Shared.ISample {{ public string Run(string input) => {says}; }}";
    string leftFolder = Folder(await CompileTextAsync("Left", left, packages: first)), rightFolder = Folder(await CompileTextAsync("Right", right, packages: first));

    await CaseAsync("a library that two lower extensions bring cannot be used, although the copies are the same", async () =>
    {
        CompileResult result = await CompileTextAsync("Both", Both("Right.Read(Left.Open())"), buildsOn: [leftFolder, rightFolder]);
        Expect(!result.Succeeded && !result.Died, "it was compiled");
        return Same("Both uses Varia.Proof.Words, and Left and Right each have a copy of their own, whose types do not match. Only one may bring it, and the others must build on that one.", string.Join("; ", result.Errors));
    });
    await CaseAsync("two lower extensions can bring the same library if the upper one does not use it", async () =>
    {
        string folder = Folder(await CompileTextAsync("Both", Both("$\"{Left.Say()}, {Right.Say()}\""), buildsOn: [leftFolder, rightFolder]));
        return Same("a card, another", Run(Load(folder, Load(leftFolder), Load(rightFolder)), ""));
    });
    await CaseAsync("a library in one extension that all others build on is the same for all of them", async () =>
    {
        string common = Folder(await CompileTextAsync("Common", "", packages: first));
        string one = Folder(await CompileTextAsync("Left", left, buildsOn: [common])), two = Folder(await CompileTextAsync("Right", right, buildsOn: [common]));
        string folder = Folder(await CompileTextAsync("Both", Both("Right.Read(Left.Open())"), buildsOn: [one, two, common]));
        Extension shared = Load(common);
        return Same("a card", Run(Load(folder, Load(one, shared), Load(two, shared)), ""));
    });
    await CaseAsync("a library cannot be used if the program shares it and a lower extension brings a copy", async () =>
    {
        string words = Path.Combine(leftFolder, "lib", "Varia.Proof.Words.dll");
        CompileResult result = await CompileTextAsync("Both", Both("Left.Open().Text"), buildsOn: [leftFolder], shared: [contract, words]);
        Expect(!result.Succeeded && !result.Died, "it was compiled");
        return Same("Both uses Varia.Proof.Words, and the program and Left each have a copy of their own, whose types do not match. Only one may bring it, and the others must build on that one.", string.Join("; ", result.Errors));
    });
    await CaseAsync("an extension is refused if it would get two loaded copies of one that it builds on", async () =>
    {
        string connector = Folder(await CompileAsync("Connector", first)), script = Folder(await CompileAsync("Script", first, [connector])), top = Folder(await CompileAsync("Top", buildsOn: [script, connector]));
        try { Load(top, Load(script, Load(connector)), Load(connector)); }
        catch (InvalidOperationException error) { return Same("Top was given Connector twice, and the types of the two do not match.", error.Message); }
        throw new CaseFailed("it was loaded");
    });
}

// The code must run with the version that it was compiled against, or the author is told. The package "hidden" needs the
// first version of the library only when it runs, so the compiler does not get that library with it.
async Task RightVersionAsync(string first, string second, string hidden)
{
    static string Upper(string says) => $"using Varia.Proof.Words; namespace Samples; public sealed class Upper : Varia.Proof.Shared.ISample {{ public string Run(string input) => {says}; }}";
    string keeper = Folder(await CompileTextAsync("Keeper", "public static class Keeper { public static string Say() => Varia.Proof.Hidden.Inside.Say(\"Ada\"); }", packages: hidden));
    string giver = Folder(await CompileTextAsync("Giver", "using Varia.Proof.Words; public static class Giver { public static Card Open() => new(\"a card\"); public static string Say() => Greeting.For(\"Eve\"); }", packages: first));
    string later = Folder(await CompileTextAsync("Later", "using Varia.Proof.Words; public static class Later { public static string Say() => Greeting.For(\"Bob\", \"!\"); }", packages: second));

    await CaseAsync("a library that a lower extension has only for running does not replace the one of the upper one", async () =>
    {
        CompileResult result = await CompileTextAsync("Upper", Upper("Keeper.Say() + \"; \" + Greeting.For(input, \"!\")"), packages: second, buildsOn: [keeper]);
        string folder = Folder(result);
        Same("", string.Join("; ", result.Notes));
        return Same("Hello Ada; Good day, Bob!", Run(Load(folder, Load(keeper)), "Bob"));
    });
    await CaseAsync("a library can be used if one lower extension gives it and another has it only for running", async () =>
    {
        string folder = Folder(await CompileTextAsync("Upper", Upper("Keeper.Say() + \"; \" + Giver.Open().Text"), buildsOn: [keeper, giver]));
        return Same("Hello Ada; a card", Run(Load(folder, Load(keeper), Load(giver)), ""));
    });
    await CaseAsync("the author is told if a lower extension replaces a library that a package needs only for running", async () =>
    {
        CompileResult result = await CompileTextAsync("Upper", "", packages: hidden, buildsOn: [later]);
        Folder(result);
        return Same("Upper uses Varia.Proof.Words 2.0.0.0 of Later, not 1.0.0.0 of its package.", string.Join("; ", result.Notes));
    });
    await CaseAsync("an extension builds on two with different versions of a library that it does not use", async () =>
    {
        // In both orders, because the compiler gets only the version of the first one.
        string source = Upper("Giver.Say() + \"; \" + Later.Say()").Replace("using Varia.Proof.Words;", "");
        string one = Folder(await CompileTextAsync("Upper", source, buildsOn: [giver, later])), other = Folder(await CompileTextAsync("Upper", source, buildsOn: [later, giver]));
        Same("Hello Eve; Good day, Bob!", Run(Load(one, Load(giver), Load(later)), ""));
        return Same("Hello Eve; Good day, Bob!", Run(Load(other, Load(later), Load(giver)), ""));
    });
    await CaseAsync("the order in which lower extensions are given to the loader changes nothing", async () =>
    {
        string folder = Folder(await CompileTextAsync("Upper", Upper("Varia.Proof.Hidden.Inside.Say(input)").Replace("using Varia.Proof.Words;", ""), packages: hidden, buildsOn: [giver, later]));
        return Same("Hello Ada", Run(Load(folder, Load(later), Load(giver)), "Ada"));
    });
    await CaseAsync("a library that the program shares only with others does not replace the one of the extension", async () =>
    {
        Extension with = Load(Folder(await CompileAsync("SecondWords", second)));
        Run(with, "Ada");
        Assembly words = with.Loaded.Single(assembly => assembly.GetName().Name == "Varia.Proof.Words");
        Extension extension = Extension.Load(Folder(await CompileAsync("FirstWords", first)), shared: [typeof(ISample).Assembly, words]);
        return Same("Hello Ada (1.0.0.0)", Run(extension, "Ada"));
    });
    await CaseAsync("an extension cannot name two copies of one that it builds on", async () =>
    {
        string again = Folder(await CompileTextAsync("Giver", "public static class Giver { }"));
        CompileResult result = await CompileTextAsync("Upper", "", buildsOn: [giver, again]);
        Expect(!result.Succeeded && !result.Died, "it was compiled");
        return Same("Upper names Giver twice, and can build on only one of them.", string.Join("; ", result.Errors));
    });
}

async Task MeasureAsync()
{
    Console.WriteLine($"{RuntimeInformation.OSDescription}, {RuntimeInformation.ProcessArchitecture}, {Environment.ProcessorCount} processors, .NET {Environment.Version}");
    string packages = await Packages.RestoreAsync(Path.Combine(work, "sqlite"), [("Microsoft.Data.Sqlite.Core", "11.0.0"), ("SQLitePCLRaw.bundle_e_sqlite3", "3.0.5")]);
    foreach ((string sample, string? with) in new[] { ("Changing", null), ("Generators", null), ("Database", packages) })
    {
        const int rounds = 9;
        List<double> compile = [], load = [];
        List<long> peak = [];
        List<string> folders = [];
        for (int round = 0; round < rounds; round++)
        {
            CompileResult result = await CompileAsync(sample, with);
            folders.Add(Folder(result));
            compile.Add(result.Time.TotalMilliseconds);
            peak.Add(result.PeakBytes / 1024 / 1024);
        }
        // Without the first call, the memory of what all of them share, such as the JSON code of .NET, would count too.
        Run(Load(folders[0]), "1 row");
        GC.Collect();
        using Process self = Process.GetCurrentProcess();
        long managed = GC.GetTotalMemory(forceFullCollection: true), whole = self.WorkingSet64;
        List<Extension> kept = [];
        // Many, because .NET gives memory back meanwhile, which hides what a few of them need.
        foreach (string folder in Enumerable.Repeat(folders.Skip(1), 10).SelectMany(folder => folder))
        {
            long begin = Stopwatch.GetTimestamp();
            Extension extension = Load(folder);
            Run(extension, "1 row");
            load.Add(Stopwatch.GetElapsedTime(begin).TotalMilliseconds);
            kept.Add(extension);
        }
        managed = (GC.GetTotalMemory(forceFullCollection: true) - managed) / kept.Count;
        self.Refresh();
        whole = (self.WorkingSet64 - whole) / kept.Count;
        Console.WriteLine($"{sample}: compile {Middle(compile):0} ms, at most {compile.Max():0} ms, first {compile[0]:0} ms, {(peak.Max() == 0 ? "peak memory unknown" : $"{Middle(peak)} MB, at most {peak.Max()} MB")}. "
            + $"Load and first call {Middle(load):0.0} ms, at most {load.Max():0.0} ms, {whole / 1024} KB for each of {kept.Count}, of which {managed / 1024} KB are managed objects.");
        GC.KeepAlive(kept);
    }
}

static T Middle<T>(List<T> values) => values.Order().ElementAt(values.Count / 2);

// --- Compiling and running the samples ---

Task<CompileResult> CompileAsync(string sample, string? packages = null, string[]? buildsOn = null, string? dotnet = null) =>
    Compiler.CompileAsync(new CompileRequest { Name = sample, Sources = [Path.Combine(here, "samples", $"{sample}.cs")], Output = NewFolder(sample), Packages = packages, BuildsOn = buildsOn ?? [], Shared = [contract] }, dotnet: dotnet);

async Task<CompileResult> CompileTextAsync(string name, string source, TimeSpan? limit = null, string? packages = null, string[]? buildsOn = null, string[]? shared = null)
{
    string file = Path.Combine(Directory.CreateDirectory(NewFolder($"{name}-source")).FullName, $"{name}.cs");
    await File.WriteAllTextAsync(file, source);
    return await Compiler.CompileAsync(new CompileRequest { Name = name, Sources = [file], Output = NewFolder(name), Packages = packages, BuildsOn = buildsOn ?? [], Shared = shared ?? [contract] }, limit);
}

string NewFolder(string name) => Path.Combine(work, "compiled", $"{++builds}-{name}");

// The folder that the last compile was asked to fill.
string Folder(CompileResult result)
{
    Expect(result.Succeeded, string.Join("; ", result.Errors));
    return Directory.EnumerateDirectories(Path.Combine(work, "compiled"), $"{builds}-*").Single();
}

static Extension Load(string folder, params Extension[] buildsOn) => Extension.Load(folder, buildsOn, [typeof(ISample).Assembly]);

static ISample New(Extension extension) => (ISample)Activator.CreateInstance(extension.Assembly.GetType($"Samples.{extension.Name}", throwOnError: true)!)!;

static string Run(Extension extension, string input) => New(extension).Run(input);

static string RunScript(Extension script, Extension connector) => ScriptWith(script, connector).Run("Ada");

static ISample ScriptWith(Extension script, Extension connector)
{
    ISample sample = New(script);
    object given = connector.Assembly.GetType("Samples.Connector")!.GetMethod("Open")!.Invoke(null, null)!;
    sample.GetType().GetProperty("Given")!.SetValue(sample, given);
    return sample;
}

// Not inlined, so that no local variable of the caller keeps the extension that has to go.
[MethodImpl(MethodImplOptions.NoInlining)]
static (string, WeakReference) Replace(string before, string after)
{
    Extension old = Load(before);
    ISample one = New(old);
    string said = one.Run("");
    ISample two = New(Load(after));
    said = string.Join("; ", said, two.Run(""), one.Run(""), two.Run(""));
    return (said, new WeakReference(old.Assembly));
}

[MethodImpl(MethodImplOptions.NoInlining)]
static (string, WeakReference) RunWithoutConnector(string connectorFolder, string scriptFolder)
{
    (Extension script, ISample sample, WeakReference connector) = KeepOnlyScript(connectorFolder, scriptFolder);
    Expect(!Goes(connector), "the lower one was removed too early");
    // Only now it needs the library of the lower one, for which nothing asked before.
    string said = sample.Run("Ada");
    GC.KeepAlive(script);
    return (said, connector);
}

[MethodImpl(MethodImplOptions.NoInlining)]
static (Extension, ISample, WeakReference) KeepOnlyScript(string connectorFolder, string scriptFolder)
{
    Extension connector = Load(connectorFolder), script = Load(scriptFolder, connector);
    return (script, ScriptWith(script, connector), new WeakReference(connector.Assembly));
}

[MethodImpl(MethodImplOptions.NoInlining)]
static (ISample, WeakReference) KeepOnlyObject(string folder)
{
    Extension extension = Load(folder);
    return (New(extension), new WeakReference(extension));
}

/// <summary>Collecting takes a few rounds, because what the first one frees may still hold the rest.</summary>
static bool Goes(WeakReference one)
{
    for (int round = 0; one.IsAlive && round < 20; round++) { GC.Collect(); GC.WaitForPendingFinalizers(); }
    return !one.IsAlive;
}

/// <summary>Windows refuses to delete a file that is in use, and .NET lets go of it a little after the assembly is gone.</summary>
static bool CanDelete(string folder)
{
    for (int round = 0; round < 20; round++)
    {
        try { Directory.Delete(folder, recursive: true); return true; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { GC.Collect(); GC.WaitForPendingFinalizers(); }
    }
    return false;
}

// --- Programs ---

/// <summary>A copy of the .NET that runs this, with the runtime only.</summary>
string RuntimeOnly()
{
    string from = Path.GetDirectoryName(Compiler.DotNet)!, to = Path.Combine(work, "runtime-only");
    string runtime = Path.GetRelativePath(from, RuntimeEnvironment.GetRuntimeDirectory());
    foreach (string part in new[] { Path.Combine("host", "fxr", Path.GetFileName(Path.TrimEndingDirectorySeparator(runtime))), runtime })
    {
        Directory.CreateDirectory(Path.Combine(to, part));
        foreach (string file in Directory.EnumerateFiles(Path.Combine(from, part))) File.Copy(file, Path.Combine(to, part, Path.GetFileName(file)));
    }
    string program = Path.Combine(to, Path.GetFileName(Compiler.DotNet));
    File.Copy(Compiler.DotNet, program);
    return to;
}

Task PackAsync(string project, string feed, string version, params string[] more) => DotNetAsync(["pack", Path.Combine(here, project), "-o", feed, $"-p:Version={version}", .. more]);

static async Task DotNetAsync(params string[] arguments)
{
    using var process = Process.Start(new ProcessStartInfo("dotnet", [.. arguments, "--verbosity", "quiet"]) { RedirectStandardOutput = true })!;
    string output = await process.StandardOutput.ReadToEndAsync();
    await process.WaitForExitAsync();
    if (process.ExitCode != 0) throw new InvalidOperationException($"dotnet {string.Join(' ', arguments)} failed: {output}");
}

static bool IsGone(int id)
{
    try { using Process process = Process.GetProcessById(id); return process.HasExited; }
    catch (ArgumentException) { return true; }
}

static string Marks(string folder) => string.Join(", ", Directory.EnumerateFiles(folder).Select(Path.GetFileName).Order(StringComparer.Ordinal));

// --- Cases ---

async Task CaseAsync(string name, Func<Task<string?>> run)
{
    bool passed = false;
    string? detail;
    try { detail = await run(); passed = true; }
    catch (Exception error) { detail = error is CaseFailed ? error.Message : error.ToString(); }
    Console.WriteLine($"{(passed ? "passed" : "FAILED")}: {name}{(detail is null ? "" : $": {detail}")}");
    cases.Add(new { name, passed, detail });
}

static string? Expect(bool right, string otherwise) => right ? null : throw new CaseFailed(otherwise);

static string Same(string expected, string found) => found == expected ? found : throw new CaseFailed($"expected \"{expected}\", found \"{found}\"");

internal sealed class CaseFailed(string message) : Exception(message);
