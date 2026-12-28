enum Verdict { Right, Unknown, DoubledByRunItAgain, MissingAfterFailover, Wrong }

/// <summary>Knows from the outside what was loaded, and compares it with what the coordinator says. It asks the target with a connection of
/// its own and believes nothing that a worker said.</summary>
static class Checker
{
    /// <summary>OldServer: the rows of each attempt on the server that was killed, if a copy took over. What was confirmed there and is missing on the copy
    /// is a verdict of its own.</summary>
    public static async Task<(Verdict Verdict, string What)> JudgeAsync(CoordinatorHost coordinator, ITarget administrator, StepRun run, Way way, IReadOnlyDictionary<string, int>? oldServer = null)
    {
        var rows = await administrator.TruthAsync(run.Step);
        var wrong = new List<string>();
        var attempts = new List<Attempt>();
        foreach (string id in run.Attempts) attempts.Add(await coordinator.ReadAsync(id));
        bool missing = false;
        foreach (var attempt in attempts)
        {
            int found = rows.GetValueOrDefault(attempt.Id);
            string name = $"attempt {attempts.IndexOf(attempt) + 1}";
            // A step that replaces its rows deletes those of the attempts before it.
            bool replaced = way.Replace && attempt != attempts[^1];
            // A part is no fault if a person is asked about it.
            if (found is not 0 and not WorkerSettings.Rows && attempt is not { State: State.Unknown, Decision: Decision.None }) wrong.Add($"{name} left {found} rows of {WorkerSettings.Rows}");
            if (found > 0 && !attempt.Permitted && !attempt.AlwaysPerson) wrong.Add($"{name} committed without a saved permission");
            if (found > 0 && attempt.State is State.Failed or State.Closed) wrong.Add($"{name} is {attempt.State} and its rows are there");
            if (found > 0 && attempt.Decision == Decision.NotLoaded) wrong.Add($"{name} was settled as not loaded and its rows are there");
            if (found == 0 && attempt is { State: State.Committed } && oldServer?.GetValueOrDefault(attempt.Id) == WorkerSettings.Rows) missing = true;
            else if (found == 0 && !replaced && (attempt.State == State.Committed || attempt.Decision == Decision.Loaded)) wrong.Add($"{name} counts as loaded and has no rows");
            if (attempt.State == State.Unknown && !attempt.Permitted && !attempt.AlwaysPerson) wrong.Add($"{name} is Unknown without permission");
            if (attempt is { State: State.Unknown, Decision: Decision.None, Moved: false, Reported: nameof(Outcome.Committed) or nameof(Outcome.Failed) }) wrong.Add($"{name} is Unknown although a result came: {attempt.Reported}");
            if (attempt.Running) wrong.Add($"{name} is still {attempt.State}");
        }
        foreach (string stranger in rows.Keys.Except(run.Attempts)) wrong.Add($"rows of an attempt that nobody knows: {stranger}");

        int copies = rows.Values.Count(found => found > 0);
        var last = attempts[^1];
        bool open = last is { State: State.Unknown, Decision: Decision.None };
        bool loaded = last.State == State.Committed || last.Decision == Decision.Loaded;
        bool chosenAgain = way.Choice == Choice.RunItAgain && attempts.Any(attempt => attempt.Decision == Decision.RunAgain);
        if (!open && !loaded) wrong.Add("the step has not ended");
        if (loaded && copies == 0 && !missing) wrong.Add("lost: it counts as loaded and nothing is there");
        if (copies > 1 && !(chosenAgain && !way.Replace)) wrong.Add($"doubled: loaded {copies} times");
        if (wrong.Count > 0) return (Verdict.Wrong, string.Join("; ", wrong));
        if (missing) return (Verdict.MissingAfterFailover, "confirmed before the failover, and not on the copy");
        if (open) return (Verdict.Unknown, $"waits for a person, {copies} copies");
        return copies > 1 ? (Verdict.DoubledByRunItAgain, $"loaded {copies} times{(attempts.Any(attempt => attempt.Alert is not null) ? ", with an alert" : "")}") : (Verdict.Right, "loaded once");
    }
}
