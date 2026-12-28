using System.Collections.Immutable;
using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using Varia.Proof.Extensions;
using Varia.Proof.Rows;

namespace Varia.Proof.QuickChange;

/// <summary>Milliseconds from the changed text to the first row that shows it, in the order in which they pass.</summary>
/// <param name="CompilerStarts">Until the first line of the compile program. 0 if it stays open, or if it is the plain one, which does not say.</param>
/// <param name="Compiles">Until its process has ended and its answer was read.</param>
/// <param name="ExecutionStarts">Until the first line of the program that runs the graph.</param>
/// <param name="Loads">Until all parts are loaded.</param>
/// <param name="Runs">Until this process has read the first row that shows the change.</param>
/// <param name="Whole">Until the graph has ended. The 2 seconds do not count it.</param>
public sealed record Times(string Change, double CompilerStarts, double Compiles, double ExecutionStarts, double Loads, double Runs, double FirstRow, double Whole);

/// <summary>What an execution said, and its folder.</summary>
/// <param name="Files">The id of the file that it loaded for each part.</param>
/// <param name="Firsts">The first row of each step that writes, and when this process had read it.</param>
public sealed record Ran(string Folder, long Begun, long Loaded, long Ended, IReadOnlyDictionary<string, string> Files, IReadOnlyDictionary<string, (string Row, long At)> Firsts, string Outcome);

/// <summary>A person at work on one graph: changes a text, compiles what it touches, runs the graph.</summary>
public sealed class Session(string folder, Func<CompileRequest, Task<CompileResult>> compile)
{
    private int runs = Directory.Exists(Path.Combine(folder, "runs")) ? Directory.GetDirectories(Path.Combine(folder, "runs")).Length : 0;

    public Builder Builder { get; } = new(folder, compile);
    public ImmutableSortedDictionary<string, string> Texts { get; set; } = LoadOrders.Expressions;
    public Expected Expected { get; } = new();
    public string PartsFolder => Path.Combine(folder, "parts");

    public static string Program(string project, string name) => Path.GetFullPath(string.Format(typeof(Session).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Programs").Value!, project, name));

    /// <summary>One new process for one compile, with the compiler as machine code.</summary>
    public static Task<CompileResult> Fresh(CompileRequest request) => Compiler.CompileAsync(request, program: Program("compile", "Varia.Proof.QuickCompile"));

    /// <summary>The same with the program as S0-08 has it.</summary>
    public static Task<CompileResult> Plain(CompileRequest request) => Compiler.CompileAsync(request);

    public async Task<(Times Times, Build Build, Ran Ran)> ChangeAsync(Change change, string compilerTimes)
    {
        long changed = Stopwatch.GetTimestamp();
        Texts = Texts.SetItem(change.Expression, change.Text);
        Build build = await Builder.BuildAsync(LoadOrders.Parts(Texts));
        long compiled = Stopwatch.GetTimestamp();
        if (build.Errors.Count > 0) throw new InvalidOperationException(string.Join(Environment.NewLine, build.Errors));
        Ran ran = await RunAsync(build);
        change.Same(Expected);
        string said = Path.Combine(compilerTimes, $"{build.Compiled.FirstOrDefault().ProcessId}.txt");
        long compiler = changed;
        if (File.Exists(said))
        {
            compiler = long.Parse(File.ReadAllText(said));
            File.Delete(said);
            // So the process that compiled was started after the change, and not kept from before.
            if (compiler <= changed || compiler >= compiled) throw new InvalidOperationException("The compile program did not start between the change and its answer.");
        }
        long first = ran.Firsts[change.Step].At;
        return (new(change.Expression, Between(changed, compiler), Between(compiler, compiled), Between(compiled, ran.Begun), Between(ran.Begun, ran.Loaded), Between(ran.Loaded, first), Between(changed, first), Between(changed, ran.Ended)), build, ran);
    }

    public async Task<Ran> RunAsync(Build build)
    {
        string run = Path.Combine(folder, "runs", (++runs).ToString());
        Directory.CreateDirectory(run);
        string parts = Path.Combine(run, "parts.json");
        File.WriteAllText(parts, JsonSerializer.Serialize(build.Folders));
        using var process = Process.Start(new ProcessStartInfo(Compiler.DotNet, [Program("run", "Varia.Proof.QuickRun"), parts, run]) { RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true })!;
        Task<string> error = process.StandardError.ReadToEndAsync();
        long begun = 0, loaded = 0, ended = 0;
        string outcome = "nothing";
        Dictionary<string, string> files = [];
        Dictionary<string, (string, long)> firsts = [];
        while (await process.StandardOutput.ReadLineAsync() is { } line)
        {
            long now = Stopwatch.GetTimestamp();
            string[] said = line.Split('\t');
            switch (said[0])
            {
                case "begun": begun = long.Parse(said[1]); break;
                case "part": files.Add(said[1], said[2]); break;
                case "loaded": loaded = long.Parse(said[1]); break;
                case "first": firsts.Add(said[1], (said[2], now)); break;
                case "ended": (outcome, ended) = ($"{said[1]} {said[2]}".Trim(), now); break;
            }
        }
        await process.WaitForExitAsync();
        if (outcome != "Succeeded") throw new InvalidOperationException($"The execution ended with {outcome}. {await error}");
        return new(run, begun, loaded, ended, files, firsts, outcome);
    }

    /// <summary>Everything that is wrong with an execution: old code, or any row that is not as expected.</summary>
    public string? WrongWith(Ran ran, Build build)
    {
        foreach ((string part, string path) in build.Folders)
            if (ran.Files.GetValueOrDefault(part) != IdOf(path, part)) return $"{part} ran from another file than the build named";
        Output output = Expected.Output();
        foreach (string step in new[] { "load", "rejects", "save" })
            if (!ran.Firsts.TryGetValue(step, out var first) || first.Row != output.First(step)) return $"the first row of {step} is \"{first.Row}\" and should be \"{output.First(step)}\"";
        return output.DifferenceTo(ran.Folder);
    }

    /// <summary>The id that the compiler writes into each file. It is worked out from the content.</summary>
    public static string IdOf(string path, string part)
    {
        using var file = new System.Reflection.PortableExecutable.PEReader(File.OpenRead(Path.Combine(path, $"{part}.dll")));
        var reader = System.Reflection.Metadata.PEReaderExtensions.GetMetadataReader(file);
        return reader.GetGuid(reader.GetModuleDefinition().Mvid).ToString();
    }

    private static double Between(long from, long to) => Math.Round(Stopwatch.GetElapsedTime(from, to).TotalMilliseconds, 1);
}

/// <summary>A compile process that stays open. The design does not want it, because source that crashes the compiler would end it.</summary>
public sealed class OpenCompiler : IDisposable
{
    private readonly Process process = Process.Start(new ProcessStartInfo(Compiler.DotNet, [Session.Program("compile", "Varia.Proof.QuickCompile"), "stay"]) { RedirectStandardInput = true, RedirectStandardOutput = true, CreateNoWindow = true })!;
    private readonly SemaphoreSlim one = new(1);

    public async Task<CompileResult> CompileAsync(CompileRequest request)
    {
        await one.WaitAsync();
        string folder = Directory.CreateTempSubdirectory("varia-quick-open-").FullName;
        try
        {
            string question = Path.Combine(folder, "request.json"), answer = Path.Combine(folder, "answer.json");
            File.WriteAllText(question, JsonSerializer.Serialize(request));
            long begin = Stopwatch.GetTimestamp();
            await process.StandardInput.WriteLineAsync($"{question}\t{answer}");
            await process.StandardInput.FlushAsync();
            if (await process.StandardOutput.ReadLineAsync() != "done") throw new InvalidOperationException("The open compiler gave no answer.");
            CompileAnswer given = JsonSerializer.Deserialize<CompileAnswer>(File.ReadAllText(answer))!;
            return new(given.Succeeded, given.Errors, given.Notes, false, process.Id, Stopwatch.GetElapsedTime(begin), given.PeakBytes);
        }
        finally
        {
            Directory.Delete(folder, recursive: true);
            one.Release();
        }
    }

    public void Dispose()
    {
        process.StandardInput.Close();
        process.WaitForExit();
        process.Dispose();
    }
}
