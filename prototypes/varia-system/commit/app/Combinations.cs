using System.Collections.Concurrent;

/// <summary>Every fault at every point with every way to set up the step, each on a load of its own.</summary>
static class Combinations
{
    public sealed record Result(Fault Fault, Point Point, Way Way, bool Struck, State First, string? FirstWhy, Verdict Verdict, string What, bool AllEnded, int Attempts, string Story, bool SettledByTarget);

    public static async Task<List<Result>> RunAsync(Server admin, Server sees, Server blind, IEnumerable<(Fault Fault, Point Point, Way Way)> all, string? mistake = null, WorkerSettings? special = null)
    {
        var waiting = new ConcurrentQueue<(Fault, Point, Way)>(all);
        var results = new ConcurrentBag<Result>();
        int lanes = int.Parse(Environment.GetEnvironmentVariable("COMMIT_LANES") ?? Math.Clamp(Environment.ProcessorCount * 2, 4, 16).ToString());
        await Task.WhenAll(Enumerable.Range(0, lanes).Select(_ => Task.Run(async () =>
        {
            await using var coordinator = await CoordinatorHost.StartAsync(mistake);
            while (waiting.TryDequeue(out var next))
            {
                var (fault, point, way) = next;
                var injection = new Injection(fault, point, coordinator);
                var run = new StepRun(coordinator, way.Sees ? sees : blind, way, mistake);
                (Verdict Verdict, string What) judged;
                try
                {
                    await run.RunAsync(injection, special);
                    judged = await Checker.JudgeAsync(coordinator, ITarget.Of(admin), run, way);
                }
                catch (Exception error) { judged = (Verdict.Wrong, $"the run broke: {error.GetType().Name}, {error.Message}"); }
                lock (run.Story) results.Add(new Result(fault, point, way, injection.Struck, run.FirstState, run.FirstWhy, judged.Verdict, judged.What, run.AllEnded, run.Attempts.Count, string.Join(" | ", run.Story), run.FirstSettledByTarget));
            }
        })));
        return [.. results.OrderBy(result => result.Fault).ThenBy(result => result.Point).ThenBy(result => Array.IndexOf(Way.All, result.Way))];
    }

    public static string Count(IEnumerable<Result> some) => string.Join(", ", some.GroupBy(result => result.Verdict).OrderBy(group => group.Key).Select(group => $"{group.Count()} {group.Key}"));

    public static async Task AllAsync(Proof proof)
    {
        var all = from fault in Enum.GetValues<Fault>() from point in Enum.GetValues<Point>() from way in Way.All select (fault, point, way);
        // A server that has just started is slow at first, and then a load can lose contact before its fault strikes. So some run before the count begins.
        await RunAsync(proof.Admin, proof.Sees, proof.Blind, all.Take(48));
        var results = await RunAsync(proof.Admin, proof.Sees, proof.Blind, all);

        void All(string name, Func<Result, bool> good, Func<Result, bool>? among = null)
        {
            var those = results.Where(among ?? (_ => true)).ToList();
            var bad = those.Where(result => !good(result)).ToList();
            foreach (var result in bad.Take(10)) proof.Say($"{result.Fault} at {result.Point}, {result.Way.Name}: {result.First} ({result.FirstWhy}), {result.Verdict}, {result.What}. {result.Story}");
            proof.Case(name, those.Count > 0 && bad.Count == 0, $"{those.Count - bad.Count} of {those.Count}");
        }
        All("every combination ran, and its fault struck", result => result.Struck);
        All("every worker that was not killed came to its own end", result => result.AllEnded);
        All("the first attempt ends in the state that the page says", result => result.First == Injection.Expected(result.Fault, result.Point));
        foreach (var way in Way.All)
        {
            var those = results.Where(result => result.Way == way).ToList();
            All($"nothing is doubled or lost in silence: {way.Name}", result => result.Verdict != Verdict.Wrong, result => result.Way == way);
            proof.Say($"{Count(those)}; first attempt Unknown in {those.Count(result => result.First == State.Unknown)}");
        }
        // A price that is never seen would mean that the test cannot see it.
        int doubled = results.Count(result => result.Verdict == Verdict.DoubledByRunItAgain);
        proof.Case("Run it again on a step that adds rows doubles some, and only there", doubled > 0 && results.All(result => result.Verdict != Verdict.DoubledByRunItAgain || result.Way is { Choice: Choice.RunItAgain, Replace: false }), $"{doubled} doubled, {results.Count(result => result.What.EndsWith("with an alert"))} of them with an alert, because the old worker reported later");
        if (proof.Target is PostgresTarget)
        {
            var unknown = results.Where(result => result.First == State.Unknown && result.Way.Sees).ToList();
            int settled = unknown.Count(result => result.SettledByTarget);
            proof.Case("the database settles every lost reply without a person, if the login may ask", unknown.Count > 0 && settled == unknown.Count, $"{settled} of {unknown.Count}");
            // The rule that fails here, and only that: the second attempt did not wait for the first. ANSWER.md explains it.
            All("a step that replaces its rows is doubled only if its first attempt was Unknown and nobody could see that it still ran", result => result.Verdict == Verdict.Right || result is { First: State.Unknown, Way.Sees: false, What: "doubled: loaded 2 times" }, result => result.Way.Replace);
            // The checker cannot see a closed attempt that had committed if a later one deleted its rows.
            All("a closed attempt left no row, where no later attempt deletes them", result => result.Verdict != Verdict.Wrong, result => result.First == State.Closed && !result.Way.Replace);
            All("nothing is left for a person or doubled, if the login may ask", result => result.Verdict == Verdict.Right, result => result.Way.Sees);
        }
        proof.Say($"{results.Count} combinations: {Count(results)}");
        proof.Say($"first attempt: {string.Join(", ", results.GroupBy(result => result.First).OrderBy(group => group.Key).Select(group => $"{group.Count()} {group.Key}"))}");
        foreach (var group in results.GroupBy(result => result.Fault)) proof.Say($"{group.Key}: {Count(group)}");
    }

    /// <summary>Rules broken on purpose. If the checker finds nothing wrong then, it proves nothing.</summary>
    public static async Task MistakesAsync(Proof proof)
    {
        Way person = Way.All[0], check = Way.All[6];
        async Task Mistake(string mistake, string name, (Fault, Point)[] places, Way way, string expected)
        {
            var results = await RunAsync(proof.Admin, proof.Sees, proof.Blind, Enumerable.Repeat(places, 5).SelectMany(all => all).Select(place => (place.Item1, place.Item2, way)), mistake);
            var caught = results.Where(result => result.Verdict == Verdict.Wrong && result.What.Contains(expected)).ToList();
            proof.Case($"mistake: {name}", caught.Count == results.Count, $"caught in {caught.Count} of {results.Count}, such as: {caught.FirstOrDefault()?.What ?? results[0].What}");
            if (caught.Count < results.Count) foreach (var result in results.Except(caught).Take(5)) proof.Say($"{result.Fault} at {result.Point}: {result.Verdict}, {result.What}. {result.Story}");
        }
        await Mistake("looks too early", "a check that looks before the old transaction is over", [(Fault.MachineStalls, Point.Permitted), (Fault.MachineStalls, Point.CommitOnItsWay), (Fault.WorkerDies, Point.CommitOnItsWay)], check, "doubled");
        await Mistake("permits closed", "a stalled worker gets permission after its attempt was closed", [(Fault.MachineStalls, Point.Loaded), (Fault.CoordinatorLineHeld, Point.Loaded)], person, "doubled");
        await Mistake("calls a lost reply failed", "a lost reply to the commit counts as failed", [(Fault.DatabaseLineCut, Point.CommitDone), (Fault.DatabaseLineDrops, Point.CommitDone)], person, "doubled");
        await Mistake("answers first", "the coordinator answers before it has saved, and dies in between", [(Fault.CoordinatorDies, Point.YesOnItsWay)], person, "without a saved permission");
    }
}
