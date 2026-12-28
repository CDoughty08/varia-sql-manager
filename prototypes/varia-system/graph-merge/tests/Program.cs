using System.Text.Json;
using Varia.Proofs.GraphMerge.Tests;

// cases, checks, pairs, random and keep-going are the commands of proof.json. random and keep-going take the number of graphs and the first seed, and pairs all prints every pair. table, git <number>, timing and files <base> <yours> <theirs> are for a person.
var cases = new Cases();
switch (args.FirstOrDefault())
{
    case "cases": TwelveCases.Run(cases); break;
    case "checks": CheckTests.Run(cases); break;
    case "pairs": PairTests.Run(cases, args.Length > 1); break;
    case "random": RandomTests.Run(cases, args.Length > 1 ? int.Parse(args[1]) : 6000, args.Length > 2 ? int.Parse(args[2]) : 0); RandomTests.OnTheSample(cases, 200); break;
    case "keep-going": RandomTests.Run(cases, args.Length > 1 ? int.Parse(args[1]) : 3000, args.Length > 2 ? int.Parse(args[2]) : 0, true); break;
    case "table": TwelveCases.Table(); return 0;
    case "git": RandomTests.BesideGit(int.Parse(args[1])); return 0;
    case "timing": Timing.Run(); return 0;
    case "files": return Timing.Files(args[1..]);
    default: Console.Error.WriteLine("Say what to run: cases, checks, pairs, random, keep-going, table, git <number>, timing or files <base> <yours> <theirs>"); return 2;
}
return cases.Write();

sealed class CheckFailed(string message) : Exception(message);

sealed class Cases
{
    readonly List<(string Name, bool Passed, string? Detail)> all = [];

    public void Run(string name, Action check)
    {
        try
        {
            // run.mjs refuses this too, but only there would be late.
            if (all.Exists(one => one.Name == name)) throw new CheckFailed("Two cases have this name");
            check();
            all.Add((name, true, null));
        }
        catch (Exception error)
        {
            all.Add((name, false, error is CheckFailed ? error.Message : error.ToString()));
            Console.WriteLine($"FAILED {name}\n{all[^1].Detail}\n");
        }
    }

    public int Write()
    {
        Console.WriteLine($"{all.Count(one => one.Passed)} of {all.Count} cases passed");
        // Only run.mjs asks for the file. It then says itself what failed.
        if (Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") is not { Length: > 0 } path) return all.All(one => one.Passed) ? 0 : 1;
        File.WriteAllText(path, JsonSerializer.Serialize(all.Select(one => new { name = one.Name, passed = one.Passed, detail = one.Detail?.Split('\n')[0] })));
        return 0;
    }
}

static class Check
{
    public static void That(bool condition, string message) { if (!condition) throw new CheckFailed(message); }

    /// <summary>Compares every character, and names the first line that differs.</summary>
    public static void Same(string expected, string actual, string what)
    {
        if (expected == actual) return;
        string[] left = expected.Split('\n'), right = actual.Split('\n');
        var line = 0;
        while (line < left.Length && line < right.Length && left[line] == right[line]) line++;
        string Show(string[] lines) => string.Join("\n", lines.Skip(Math.Max(0, line - 2)).Take(9).Select(text => "      |" + text.Replace("\r", "\\r")));
        throw new CheckFailed($"{what}: line {line + 1} is not as written down\n    expected\n{Show(left)}\n    but it is\n{Show(right)}");
    }
}

static class Sample
{
    /// <summary>The sample graph of 60 steps from S0-05.</summary>
    public static string Nightly { get; } = Read("nightly-close.graph");

    static string Read(string name)
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder != null; folder = folder.Parent)
            if (Path.Combine(folder.FullName, "graph-files", "samples", name) is var path && File.Exists(path)) return File.ReadAllText(path).ReplaceLineEndings("\n");
        throw new FileNotFoundException(name);
    }

    /// <summary>The text with some lines replaced. Each old text must be there exactly once.</summary>
    public static string With(string text, params (string Old, string New)[] edits)
    {
        foreach (var (old, now) in edits)
        {
            var at = text.IndexOf(old, StringComparison.Ordinal);
            if (at < 0 || text.IndexOf(old, at + 1, StringComparison.Ordinal) >= 0) throw new CheckFailed($"The text to replace is not there exactly once: {old}");
            text = text[..at] + now + text[(at + old.Length)..];
        }
        return text;
    }
}
