using System.Diagnostics;

namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>For a person: how long a merge takes, and a merge of three files on the disk.</summary>
static class Timing
{
    public static void Run()
    {
        var all = TwelveCases.All.Select(one => (Yours: Sample.With(Sample.Nightly, one.Yours), Theirs: Sample.With(Sample.Nightly, one.Theirs))).ToArray();
        var times = new List<double>();
        for (var round = 0; round < 220; round++)
        {
            var (yours, theirs) = all[round % all.Length];
            var start = Stopwatch.GetTimestamp();
            Merger.Merge(Sample.Nightly, yours, theirs);
            // The first rounds are slower, until .NET has compiled everything.
            if (round >= 20) times.Add(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
        }
        times.Sort();
        Console.WriteLine($"60 steps, {times.Count} merges: middle {times[times.Count / 2]:0.0} ms, longest {times[^1]:0.0} ms");
        // A chain of small steps, in which one side renames a step and the other one adds a setting at the end.
        foreach (var count in new[] { 300, 1000, 2000 })
        {
            var origin = "graph g id=g1 {\n" + string.Concat(Enumerable.Range(1, count).Select(i => $"  step s{i} tool=t id=i{i} {{\n{(i > 1 ? $"    after s{i - 1} on=success\n" : "")}    query \"SELECT {i}\"\n  }}\n")) + "}\n";
            string yours = Sample.With(origin, ("step s1 tool", "step first tool"), ("after s1 on", "after first on")), theirs = Sample.With(origin, ($"SELECT {count}\"\n", $"SELECT {count}\"\n    time-limit \"1h\"\n"));
            var start = Stopwatch.GetTimestamp();
            var isFile = Merger.Merge(origin, yours, theirs).Text != null;
            Console.WriteLine($"{count} steps: {Stopwatch.GetElapsedTime(start).TotalSeconds:0.0} s, {(isFile ? "a file" : "questions")}");
        }
    }

    public static int Files(string[] paths)
    {
        if (Merger.Merge(File.ReadAllBytes(paths[0]), File.ReadAllBytes(paths[1]), File.ReadAllBytes(paths[2]), out var questions) is { } merged) { Console.OpenStandardOutput().Write(merged); return 0; }
        foreach (var question in questions) Console.Error.WriteLine(question);
        return 1;
    }
}
