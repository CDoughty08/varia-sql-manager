using System.Text.Json;
using Varia.Proofs.GraphFiles.Tests;

// reader, edits or random is one command of proof.json each. random takes the number of rows. small <number>, timing and read <file>... are for a person.
var cases = new Cases();
switch (args.FirstOrDefault())
{
    case "reader": ReaderTests.Run(cases); break;
    case "edits": EditTests.Run(cases); break;
    case "random": RandomTests.Run(cases, args.Length > 1 ? int.Parse(args[1]) : 10); break;
    case "small": cases.Run("small graphs", () => SmallGraphs.Run(int.Parse(args[1]))); break;
    case "timing": Timing.Run(); return 0;
    case "read": return ReaderTests.ReadFiles(args[1..]);
    default: Console.Error.WriteLine("Say what to run: reader, edits, random, small <number>, timing or read <files>"); return 2;
}
return cases.Write();

sealed class CheckFailed(string message) : Exception(message);

sealed class Cases
{
    readonly List<(string Name, bool Passed, string? Detail)> all = [];

    public void Run(string name, Action check)
    {
        try { check(); all.Add((name, true, null)); }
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

    /// <summary>Compares every byte, and names the first line that differs.</summary>
    public static void Same(byte[] expected, byte[] actual, string what)
    {
        if (expected.AsSpan().SequenceEqual(actual)) return;
        string[] left = System.Text.Encoding.UTF8.GetString(expected).Split('\n'), right = System.Text.Encoding.UTF8.GetString(actual).Split('\n');
        var line = 0;
        while (line < left.Length && line < right.Length && left[line] == right[line]) line++;
        string Show(string[] lines) => string.Join("\n", lines.Skip(Math.Max(0, line - 2)).Take(9).Select(text => "      |" + text.Replace("\r", "\\r")));
        throw new CheckFailed($"{what}: line {line + 1} is not as written down\n    expected\n{Show(left)}\n    but it is\n{Show(right)}");
    }

    public static T Throws<T>(Action action, string what) where T : Exception
    {
        try { action(); } catch (T error) { return error; }
        throw new CheckFailed($"{what} was not refused");
    }
}

static class Sample
{
    static readonly string Folder = Find();

    public static string Read(string name) => File.ReadAllText(Path.Combine(Folder, name)).ReplaceLineEndings("\n");

    public static string[] All => Directory.GetFiles(Folder, "*.graph").Select(path => Path.GetFileName(path)).Order(StringComparer.Ordinal).ToArray();

    static string Find()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder != null; folder = folder.Parent)
            if (Directory.Exists(Path.Combine(folder.FullName, "samples"))) return Path.Combine(folder.FullName, "samples");
        throw new DirectoryNotFoundException("samples");
    }
}
