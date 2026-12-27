using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Varia.Proof.Extensions;

namespace Varia.Proof.DebugNodes.Test;

public sealed record Outcome(string State, string Result, string[] Log, string[] OutOfRotation, int MostAtOnce, string? Alone, int ProcessId, double Milliseconds);

public static class Program
{
    private static readonly List<object> Results = [];
    private static readonly string Work = Directory.CreateTempSubdirectory("varia-debug-nodes-test-").FullName;
    private static readonly string Texts = Metadata("Texts"), Without = Path.GetFullPath(Metadata("Without")), ClientProgram = typeof(Session).Assembly.Location;
    private static int files;

    public static async Task Main(string[] args)
    {
        if (args is ["measure"]) { await Times.PrintAsync(Without, Session.ProgramPath); return; }
        if (args is ["ctrl-c", var console]) { Terminal.PressCtrlC(int.Parse(console, CultureInfo.InvariantCulture)); return; }
        Session.KillLeftovers = true;
        Terminal.ListenToCtrlC();
        // A wrong run may hang. Then this program ends by itself and the result is red.
        using var tooLong = new Timer(_ => { Console.Error.WriteLine("The cases took longer than ten minutes."); Environment.Exit(1); }, null, TimeSpan.FromMinutes(10), Timeout.InfiniteTimeSpan);
        try { await Cases.AllAsync(); }
        finally { try { Directory.Delete(Work, recursive: true); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { } }
        string text = JsonSerializer.Serialize(Results);
        if (Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") is { } file) await File.WriteAllTextAsync(file, text);
    }

    public static async Task CaseAsync(string name, Func<Task<string?>> run)
    {
        string? wrong;
        long begin = Stopwatch.GetTimestamp();
        try { wrong = await run(); }
        catch (Exception error) { wrong = $"{error.GetType().Name}: {error.Message}"; }
        lock (Results) Results.Add(new { name, passed = wrong is null, detail = wrong });
        Console.WriteLine($"{(wrong is null ? "ok    " : "FAILED")} {name} ({Stopwatch.GetElapsedTime(begin).TotalSeconds:0.0} s){(wrong is null ? "" : $"\n       {wrong}")}");
    }

    public static string NewFile() => Path.Combine(Work, $"outcome-{Interlocked.Increment(ref files)}.json");

    /// <summary>Waits for what the Function's process writes at its very end. It may have no client by then.</summary>
    public static async Task<Outcome> OutcomeAsync(string file, int seconds = 60)
    {
        using var late = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        while (!File.Exists(file))
            try { await Task.Delay(20, late.Token); }
            catch (OperationCanceledException) { throw new TimeoutException($"The Function had not ended after {seconds} seconds."); }
        return JsonSerializer.Deserialize<Outcome>(await File.ReadAllTextAsync(file), JsonSerializerOptions.Web) ?? throw new InvalidOperationException("The outcome is empty.");
    }

    /// <summary>Runs a Function without a client, from the build with or without stop points.</summary>
    public static async Task<Outcome> AloneAsync(bool stops, params string[] arguments)
    {
        string file = NewFile();
        await OutputAsync(stops ? Session.ProgramPath : Without, ["run", .. arguments, "--result", file]);
        return await OutcomeAsync(file);
    }

    /// <summary>What the terminal client prints for a file of commands.</summary>
    public static Task<string> TerminalAsync(string script, params string[] arguments) =>
        OutputAsync(ClientProgram, [.. arguments, "--result", NewFile()], File.ReadAllText(Path.Combine(Texts, "scripts", $"{script}.txt")));

    public static string Expected(string script) => File.ReadAllText(Path.Combine(Texts, "expected", $"{script}.txt"));

    /// <param name="terminal">As in a terminal of its own, so that Ctrl+C there reaches this process and its children, but not this test.</param>
    public static Process Start(string program, IEnumerable<string> arguments, bool terminal = false) => Process.Start(new ProcessStartInfo(Compiler.DotNet, [program, .. arguments])
    {
        RedirectStandardInput = true, RedirectStandardOutput = true, StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
        // On Windows a hidden console of its own, elsewhere a session of its own.
        CreateNoWindow = true, StartDetached = terminal && !OperatingSystem.IsWindows()
    })!;

    public static async Task<string> OutputAsync(string program, IEnumerable<string> arguments, string input = "")
    {
        using Process process = Start(program, arguments);
        await process.StandardInput.WriteAsync(input);
        process.StandardInput.Close();
        string output = await process.StandardOutput.ReadToEndAsync().WaitAsync(TimeSpan.FromMinutes(4));
        await process.WaitForExitAsync();
        return process.ExitCode == 0 ? output.ReplaceLineEndings("\n") : throw new InvalidOperationException($"{Path.GetFileName(program)} ended with {process.ExitCode}: {output}");
    }

    /// <summary>Says at the first line that differs what was expected and what came.</summary>
    public static string? Different(string expected, string actual)
    {
        string[] left = expected.ReplaceLineEndings("\n").TrimEnd().Split('\n'), right = actual.ReplaceLineEndings("\n").TrimEnd().Split('\n');
        for (int line = 0; line < Math.Max(left.Length, right.Length); line++)
            if (left.ElementAtOrDefault(line) != right.ElementAtOrDefault(line))
                return $"Line {line + 1} should be \"{left.ElementAtOrDefault(line)}\" and is \"{right.ElementAtOrDefault(line)}\".";
        return null;
    }

    private static string Metadata(string key) => typeof(Program).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(one => one.Key == key).Value!;
}

public static class Times
{
    private const int Processes = 5;

    /// <summary>Several processes of each build in turn, because the same code can be a little faster or slower in each process.</summary>
    public static async Task PrintAsync(string without, string with)
    {
        var times = new Dictionary<(string Name, string Way), List<double>>();
        for (int i = 0; i < Processes; i++)
            foreach (string program in new[] { without, with })
                foreach (string line in (await Program.OutputAsync(program, ["measure"])).Split('\n', StringSplitOptions.RemoveEmptyEntries))
                {
                    string[] parts = line.Split('|');
                    if (!times.TryGetValue((parts[0], parts[1]), out List<double>? list)) times.Add((parts[0], parts[1]), list = []);
                    list.AddRange(parts[2].Split(' ').Select(one => double.Parse(one, CultureInfo.InvariantCulture)));
                }
        Console.WriteLine($"{RuntimeInformation.OSDescription}, {RuntimeInformation.ProcessArchitecture}, {Environment.ProcessorCount} processors, {RuntimeInformation.FrameworkDescription}");
        Console.WriteLine($"{Processes} processes of each build, 15 rounds in each. Nanoseconds: the middle round, the worst round, and for each stop point that was passed.");
        foreach (((string name, string way), List<double> list) in times)
        {
            list.Sort();
            double middle = list[list.Count / 2], plain = times[(name, "without")] is var rounds ? rounds.Order().ElementAt(rounds.Count / 2) : 0;
            string each = way == "without" ? "" : $"   {(middle - plain) / Passed(name),8:0.00} for each stop point, {(middle / plain - 1) * 100,6:0.0}% more";
            Console.WriteLine(string.Create(CultureInfo.InvariantCulture, $"{name,-15} {way,-27} {middle,12:0.00} {list[^1],12:0.00}{each}"));
        }
    }

    /// <summary>How many stop points one unit passes: a turn of add-up, a row of price-line, and a whole call of the others.</summary>
    private static double Passed(string name) => name switch
    {
        "add-up" => 1,
        "price-line" => PriceLinePassed(),
        // outer, middle and inner: 3 for each call, 2 for each of the 7 parts.
        "count-parts" => 3 * 3 + 7 * 2,
        // All of its nodes, because the package is new.
        "install-package" => 5,
        _ => throw new ArgumentException(name)
    };

    // 5 for each row, 1 for each discount and 1 more for each valid one. The five kinds of rows of the made-up data have 0, 1, 2, 2 and 3 codes, of which 0, 1, 1, 2 and 2 are valid.
    private static double PriceLinePassed() => 5 + (0 + 1 + 2 + 2 + 3) / 5.0 + (0 + 1 + 1 + 2 + 2) / 5.0;
}
