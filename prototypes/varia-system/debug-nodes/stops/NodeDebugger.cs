namespace Varia.Proof.DebugNodes;

public sealed record DebugSettings
{
    /// <summary>Everything else also stops at its next node while something is paused.</summary>
    public bool HoldOthers { get; init; }
    /// <summary>Time limits of the Function go on during a pause. Only to show what then happens.</summary>
    public bool ClocksGoOn { get; init; }
    /// <summary>How long a pause may last. Then the Function is stopped.</summary>
    public TimeSpan LongestPause { get; init; } = TimeSpan.FromMinutes(30);
}

/// <summary>Decides at each stop point whether to pause, and does what the client says. It knows nothing of processes or lines.</summary>
public sealed class NodeDebugger(DebugSettings settings, CancellationTokenSource stop, Action<FromRun> tell, Action<string> tooLong)
{
    private sealed record Paused(At At, string Why, TaskCompletionSource Wait);

    private readonly Lock guard = new();
    private readonly Dictionary<int, Paused> paused = [];
    private readonly Dictionary<FunctionMap, int> pauses = [];
    private volatile bool watched, anyMayStop;
    private bool now, holding, over;
    private int flows = 1, steps;

    /// <summary>False if no stop point can matter. Each stop point reads this first.</summary>
    public bool Watched => watched;
    /// <summary>A step, a pause now, or holding the others can end at any node.</summary>
    public bool AnyMayStop => anyMayStop;

    public Flow NewFlow(Flow parent) => new(Interlocked.Increment(ref flows), parent);

    /// <summary>Returns what to wait for, or null to go on.</summary>
    public Task? Reach(At at, CancellationToken token)
    {
        string? why = null;
        // The condition is code of the project, so it runs outside the lock.
        if (at.PauseHere is { } pause)
            try { if (pause.When is null || pause.When(at.Shown)) why = "pause"; }
            catch (Exception error) { why = "condition-failed: " + error.Message; }
        TaskCompletionSource wait;
        lock (guard)
        {
            if (over) return null;
            Flow? stepping = at.Flow;
            while (stepping is not null && (stepping.Step is null || stepping != at.Flow && stepping.Step.OnlyHere)) stepping = stepping.Parent;
            if (why is null && now) why = "now";
            if (why is null && stepping?.Step is { } step && step.EndsAt(at.Depth)) why = step.Kind;
            // What the client steps through is not held, or it could not get to its next node.
            if (why is null && holding && stepping is null) why = "held";
            if (why is null) return null;
            if (stepping is not null && why != "held") { stepping.Step = null; steps--; }
            if (why != "held") { now = false; holding |= settings.HoldOthers; }
            // The continuation runs on another thread, so that releasing one never runs its code here.
            wait = new(TaskCreationOptions.RunContinuationsAsynchronously);
            paused.Add(at.Flow.Number, new(at, why, wait));
            Update();
            // Told within the lock: an answer cannot come before the client knows of the pause.
            tell(new() { Kind = "paused", Flow = at.Flow.Number, Why = why, Calls = [.. Calls(at)] });
        }
        return WaitAsync(at, wait, token);
    }

    private async Task WaitAsync(At at, TaskCompletionSource wait, CancellationToken token)
    {
        TimeLimit[] limits = settings.ClocksGoOn ? [] : [.. at.Flow.Limits];
        foreach (TimeLimit limit in limits) limit.Hold();
        try
        {
            // Stop comes through the token of the place. A cleanup lane has another one, so there a Stop only ends the pause.
            using CancellationTokenRegistration ends = token.Register(() => wait.TrySetCanceled(token));
            using var longest = new Timer(_ => tooLong($"a pause took longer than {settings.LongestPause.TotalSeconds:0.#} seconds"), null, settings.LongestPause, Timeout.InfiniteTimeSpan);
            await wait.Task.ConfigureAwait(false);
            // A Stop can come before the line above that listens to the token. Then the pause was only ended, and the node must not run.
            token.ThrowIfCancellationRequested();
        }
        finally
        {
            foreach (TimeLimit limit in limits) limit.Release();
            lock (guard) if (paused.TryGetValue(at.Flow.Number, out Paused? one) && one.Wait == wait) paused.Remove(at.Flow.Number);
        }
    }

    private static IEnumerable<PlaceInfo> Calls(At at)
    {
        for (At? one = at; one is not null; one = one.Caller) yield return one.Describe();
    }

    /// <summary>An item has ended. A step that began in it goes on after the loop.</summary>
    public void End(Flow flow)
    {
        lock (guard)
        {
            if (over) return;
            if (flow.Step is { } step)
            {
                flow.Step = null;
                if (flow.Parent!.Step is null) flow.Parent.Step = step with { OnlyHere = true };
                else steps--;
                Update();
            }
            tell(new() { Kind = "item-ended", Flow = flow.Number });
        }
    }

    // --- What the client asks for ---

    public void SetPause(FunctionMap map, int node, Pause? pause)
    {
        lock (guard)
        {
            if (over) return;
            pauses.TryAdd(map, 0);
            pauses[map] += (pause is null ? 0 : 1) - (map.Pauses[node] is null ? 0 : 1);
            Volatile.Write(ref map.Pauses[node], pause);
            Update();
        }
    }

    public void PauseNow() { lock (guard) { if (over) return; now = true; Update(); } }

    /// <param name="flow">0 for everything that is paused.</param>
    /// <param name="step">next, into or out, or null to go on.</param>
    public string? Go(int flow, string? step)
    {
        lock (guard)
        {
            if (flow != 0 && !paused.ContainsKey(flow)) return $"{flow} is not paused.";
            if (flow == 0) holding = false;
            foreach ((int number, Paused one) in paused.Where(pair => flow == 0 || pair.Key == flow).ToArray())
            {
                if (step is not null) { one.At.Flow.Step = new(step, one.At.Depth); steps++; }
                paused.Remove(number);
                Update();
                one.Wait.TrySetResult();
            }
            Update();
            return null;
        }
    }

    public string? Change(int flow, string name, string text)
    {
        lock (guard) return paused.TryGetValue(flow, out Paused? one) ? one.At.Change(name, text) : $"{flow} is not paused.";
    }

    /// <summary>From here on nothing pauses any more. Everything that is paused goes on.</summary>
    public void Leave()
    {
        lock (guard) { over = true; Update(); }
        Release();
    }

    /// <summary>Stops the Function. Its cleanup lanes run, and nothing pauses in them.</summary>
    public async Task StopAsync()
    {
        lock (guard) { over = true; Update(); }
        // First the tokens. If the pauses ended before, a node could still run after the Stop.
        await stop.CancelAsync();
        // What is still paused now is in a cleanup lane, which must run to its end.
        Release();
    }

    private void Release()
    {
        lock (guard) foreach (Paused one in paused.Values.ToArray()) one.Wait.TrySetResult();
    }

    private void Update()
    {
        anyMayStop = !over && (now || holding || steps > 0);
        watched = !over && (anyMayStop || pauses.Values.Any(count => count > 0));
    }
}
