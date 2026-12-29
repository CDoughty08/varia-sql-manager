using System.Diagnostics;

/// <summary>What the step is set to do if the result is unknown. MarkerCheck is the example that blocks the old attempt.</summary>
enum Choice { AskAPerson, RunItAgain, MyOwnCheck, MarkerCheck }

/// <summary>One way to set up a step. Sees: its login has the right to see old transactions. Replace: the step deletes its rows and loads them
/// again, so it is designed to be repeated.</summary>
sealed record Way(string Name, Choice Choice, bool Sees, bool Replace = false)
{
    public static readonly Way[] All =
    [
        new("ask a person, with the right", Choice.AskAPerson, true),
        new("ask a person, without the right", Choice.AskAPerson, false),
        new("run it again, adds rows, with the right", Choice.RunItAgain, true),
        new("run it again, adds rows, without the right", Choice.RunItAgain, false),
        new("run it again, replaces rows, with the right", Choice.RunItAgain, true, true),
        new("run it again, replaces rows, without the right", Choice.RunItAgain, false, true),
        new("my own check, with the right", Choice.MyOwnCheck, true),
        new("my own check, without the right", Choice.MyOwnCheck, false),
        new("my own check with a marker, without the right", Choice.MarkerCheck, false)
    ];
}

/// <summary>Runs one step until it is loaded or waits for a person, as Rune would.</summary>
sealed class StepRun(CoordinatorHost coordinator, Server login, Way way, string? mistake = null)
{
    private const int MaxAttempts = 4;
    /// <summary>Rules that are left out on purpose.</summary>
    public const string CountsLate = "counts a late result", TrustsNumber = "trusts the number", ForgetsCopy = "forgets the copy", LooksFirst = "looks before it reads the word";
    public string Step { get; } = Guid.NewGuid().ToString("N");
    public List<string> Attempts { get; } = [];
    public List<string> Story { get; } = [];
    public State FirstState { get; private set; }
    public string? FirstWhy { get; private set; }
    /// <summary>The database said how the transaction of the first attempt ended, so nobody was asked.</summary>
    public bool FirstSettledByTarget { get; private set; }
    /// <summary>No worker had to be ended by the test, and none broke.</summary>
    public bool AllEnded { get; private set; } = true;
    /// <summary>Waits while the database is away, which is before each attempt after the first and before each look.</summary>
    public Func<Task> UntilThere { get; init; } = () => Task.CompletedTask;
    /// <summary>For a test: what happens between the two things that Rune reads about an Unknown, the word of the old worker and the target.</summary>
    public Func<Task> Between { get; init; } = () => Task.CompletedTask;
    /// <summary>Every look at an old transaction, with what it said.</summary>
    public List<Sight> Sights { get; } = [];
    private readonly ITarget _target = ITarget.Of(login);
    private readonly Stopwatch _clock = Stopwatch.StartNew();

    public void Note(string text) { lock (Story) Story.Add($"{_clock.ElapsedMilliseconds} ms: {text}"); }

    /// <summary>The fault strikes only the first attempt. Afterwards every worker has come to its end.</summary>
    public async Task RunAsync(Injection? injection = null, WorkerSettings? special = null, Func<Machine, string, Task>? atPoint = null)
    {
        var machines = new List<Machine>();
        try
        {
            while (Attempts.Count < MaxAttempts)
            {
                bool first = Attempts.Count == 0;
                if (!first) await UntilThere();
                var settings = (special ?? new WorkerSettings(login, 0, "", "", "", way.Replace, way.Choice == Choice.MarkerCheck)) with { Server = login, Step = Step, Mistake = mistake };
                var (machine, attempt) = await Machine.BeginAsync(coordinator, settings, first ? injection is null ? atPoint : injection.AtPointAsync : null);
                machines.Add(machine);
                Attempts.Add(attempt);
                Note($"attempt {Attempts.Count} begins");
                var state = await coordinator.UntilOverAsync(attempt);
                Note($"it is {state.State}: {state.Why}");
                if (first)
                {
                    (FirstState, FirstWhy) = (state.State, state.Why);
                    // Early enough for a careful decision to go on. A hasty one needs no end of the fault, which then comes after it.
                    if (injection is not null && mistake != "looks too early") _ = Task.Run(async () => { await Task.Delay(800); injection.Release(); Note("the fault is over"); });
                }
                if (state.State == State.Committed) state = await StillThereAsync(state);
                if (state.State == State.Unknown)
                {
                    var decision = await DecideAsync(await HearAsync(state));
                    if (decision != Decision.None) await coordinator.AskAsync(new Request("settle", attempt, Decision: decision, Why: "decided by the test"));
                    // An open question can still be answered by the old worker, when it comes back.
                    else await Task.WhenAny(machine.Ended, Task.Delay(5000));
                    state = await HearAsync(await coordinator.ReadAsync(attempt));
                    Note($"decision {decision}, now {state.State} and {state.Decision}");
                }
                if (state.State == State.Committed || state.State == State.Unknown && state.Decision is Decision.Loaded or Decision.None) break;
            }
        }
        finally
        {
            injection?.Release();
            foreach (var machine in machines)
            {
                AllEnded &= await machine.EndAsync();
                await machine.DisposeAsync();
            }
        }
    }

    /// <summary>What the target knows by itself comes before what the step is set to do.</summary>
    private Decision? SaidByTarget(Attempt attempt, Sight sight)
    {
        if (attempt.AlwaysPerson || sight is not (Sight.Committed or Sight.RolledBack)) return null;
        if (attempt.Id == Attempts[0]) FirstSettledByTarget = true;
        return sight == Sight.Committed ? Decision.Loaded : Decision.NotLoaded;
    }

    /// <summary>Is the target still the one that the old attempt wrote to? Then a result that came late settles it. If a copy took over, it does not.
    /// The look comes after the word. The other way round, a copy could take over and the word arrive between the two, and it would count.</summary>
    private async Task<Attempt> HearAsync(Attempt attempt)
    {
        await UntilThere();
        if (attempt.State != State.Unknown || attempt.Decision != Decision.None || attempt.Old is null) return attempt;
        async Task<bool> HeardAsync() => (await coordinator.ReadAsync(attempt.Id)).Reported == nameof(Outcome.Committed);
        async Task<bool> MovedAsync() => (await ReachAsync(() => _target.WhatChangedAsync(attempt.Old))).Length > 0;
        bool looksFirst = mistake == LooksFirst, one = await (looksFirst ? MovedAsync() : HeardAsync());
        await Between();
        bool other = await (looksFirst ? HeardAsync() : MovedAsync());
        var (heard, moved) = looksFirst ? (other, one) : (one, other);
        if (moved) await coordinator.AskAsync(new Request("moved", attempt.Id));
        else if (heard) await coordinator.AskAsync(new Request("settle", attempt.Id, Decision: Decision.Loaded, Why: "the old worker confirmed it"));
        return await coordinator.ReadAsync(attempt.Id);
    }

    /// <summary>The worker heard "committed" from the server that it wrote to. That counts only if this one still answers now: its word may have been on its way while a copy
    /// took over. A copy that takes over after this look is found only by the look before a retry.</summary>
    private async Task<Attempt> StillThereAsync(Attempt attempt)
    {
        if (attempt.Old is null || mistake == CountsLate) return attempt;
        string[] changed = await ReachAsync(() => _target.WhatChangedAsync(attempt.Old));
        if (changed.Length == 0) return attempt;
        Note($"committed, but not on the server that answers now: {string.Join(" and ", changed)}");
        await coordinator.AskAsync(new Request("moved", attempt.Id));
        return await coordinator.ReadAsync(attempt.Id);
    }

    /// <summary>Asks again while the database is away.</summary>
    private async Task<T> ReachAsync<T>(Func<Task<T>> ask)
    {
        for (var waited = Stopwatch.StartNew(); ; await Task.Delay(200))
        {
            try { return await ask(); }
            catch (Exception error) when (error is System.Data.Common.DbException or IOException or InvalidOperationException && waited.Elapsed.TotalSeconds < 60) { Note($"no answer: {error.GetType().Name}"); }
            await UntilThere();
        }
    }

    /// <summary>What this server has committed counts as loaded only once its copy has it too, if commits wait for one. Otherwise it says the same as a reply that never came.</summary>
    private async Task<Decision> DecideAsync(Attempt attempt)
    {
        while (true)
        {
            // Both looks have to be at the same server.
            async Task<string> WhichAsync() => attempt.Old is null ? "" : string.Join(" ", await ReachAsync(() => _target.WhatChangedAsync(attempt.Old)));
            string before = await WhichAsync();
            var decision = await ReachAsync(() => DecideOnceAsync(attempt));
            if (decision != Decision.Loaded || mistake == ForgetsCopy) return decision;
            bool kept = await ReachAsync(_target.CopyHasItAsync);
            if (await WhichAsync() == before && kept) return decision;
            Note(kept ? "another server answers now" : "committed, but the copy does not have it yet");
            await Task.Delay(200);
        }
    }

    private Task<Sight> LookAsync(OldTransaction old) => mistake == TrustsNumber ? _target.LookAtNumberAsync(old.Number) : _target.LookAsync(old);

    private async Task<Decision> DecideOnceAsync(Attempt attempt)
    {
        // The database may know by itself. SQL Server never says how a transaction ended.
        if (attempt.State != State.Unknown || attempt.Decision != Decision.None) return attempt.Decision;
        var sight = attempt.Old is null ? Sight.CannotSee : await LookAsync(attempt.Old);
        Sights.Add(sight);
        Note($"the old transaction: {sight}");
        if (SaidByTarget(attempt, sight) is { } said) return said;
        var choice = attempt.AlwaysPerson ? Choice.AskAPerson : way.Choice;
        if (choice == Choice.MarkerCheck)
        {
            for (int i = 0; i < 40; i++)
            {
                var marker = await _target.CloseMarkerAsync(attempt.Id);
                Note($"marker: {marker}");
                if (marker == Marker.AlreadyThere) return Decision.Loaded;
                // A marker speaks only for its transaction. SQL that ends it by itself can write rows afterwards.
                if (marker == Marker.Closed) return attempt.Old is { UntilGone: true } ? Decision.None : Decision.NotLoaded;
            }
            return Decision.None;
        }
        if (mistake == "looks too early") return await _target.CountAsync(Step) > 0 ? Decision.Loaded : Decision.NotLoaded;
        while (sight == Sight.Active) { await Task.Delay(50); sight = await LookAsync(attempt.Old!); }
        if (SaidByTarget(attempt, sight) is { } saidLater) return saidLater;
        if (choice == Choice.RunItAgain) return Decision.RunAgain;
        // Rows that are there have been committed. Rows that are missing mean something only once the old transaction is over, and
        // the look comes after that. A person who is told that it may still be running does the same, and otherwise waits.
        // A trigger that commits can leave a part of them, and then only a person can put it right.
        int rows = await _target.CountAsync(Step);
        if (rows >= WorkerSettings.Rows) return Decision.Loaded;
        if (rows > 0) return Decision.None;
        return sight == Sight.CannotSee ? Decision.None : Decision.NotLoaded;
    }
}
