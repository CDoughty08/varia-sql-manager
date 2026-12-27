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
    }

    public static int Files(string[] paths)
    {
        if (Merger.Merge(File.ReadAllBytes(paths[0]), File.ReadAllBytes(paths[1]), File.ReadAllBytes(paths[2]), out var questions) is { } merged) { Console.OpenStandardOutput().Write(merged); return 0; }
        foreach (var question in questions) Console.Error.WriteLine(question);
        return 1;
    }
}
