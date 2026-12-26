/// <summary>The places in time where something can go wrong, in order.</summary>
enum Point { Open, HalfLoaded, Loaded, RequestOnItsWay, YesOnItsWay, Permitted, Noted, CommitOnItsWay, CommitDone, Answered, ResultOnItsWay, ResultSaved }

enum Fault
{
    WorkerDies, MachineStalls, CoordinatorDies,
    DatabaseLineCut, DatabaseLineHeld, DatabaseLineDrops,
    CoordinatorLineCut, CoordinatorLineHeld, CoordinatorLineDrops, CoordinatorLineDown
}

/// <summary>Lets one fault strike at one point of one attempt. Some faults last until <see cref="Release"/>: then the machine comes back, and
/// what was held arrives.</summary>
sealed class Injection(Fault fault, Point point, CoordinatorHost coordinator)
{
    private const int Moment = 700;
    private Action _release = () => { };

    /// <summary>Set once the fault has really happened.</summary>
    public bool Struck { get; private set; }

    public void Release() => Interlocked.Exchange(ref _release, () => { })();

    /// <summary>The point where the worker waits just before this one.</summary>
    private static string Before(Point point) => point switch
    {
        Point.Open => "open",
        Point.HalfLoaded => "half",
        Point.Loaded => "loaded",
        Point.RequestOnItsWay or Point.YesOnItsWay => "asking",
        Point.Permitted => "permitted",
        Point.Noted or Point.CommitOnItsWay or Point.CommitDone => "noted",
        _ => "answered"
    };

    public Task AtPointAsync(Machine machine, string said)
    {
        if (said != Before(point) || Struck) return Task.CompletedTask;
        (Relay Line, Direction Way)? held = point switch
        {
            Point.RequestOnItsWay or Point.ResultOnItsWay => (machine.Worker, Direction.Request),
            Point.YesOnItsWay or Point.ResultSaved => (machine.Worker, Direction.Reply),
            Point.CommitOnItsWay => (machine.Database, Direction.Request),
            Point.CommitDone => (machine.Database, Direction.Reply),
            _ => null
        };
        if (held is null) return StrikeAsync(machine, null);
        // Between saving and answering is inside the coordinator, so there it dies by itself.
        if (fault == Fault.CoordinatorDies && held.Value.Line == machine.Worker) return DieInsideAsync(machine, held.Value.Way);
        // The worker goes on until the message is in the relay. Then the fault strikes.
        var caught = held.Value.Line.HoldNext(held.Value.Way);
        _ = Task.Run(async () => { await caught; await StrikeAsync(machine, held.Value.Line); });
        return Task.CompletedTask;
    }

    private async Task DieInsideAsync(Machine machine, Direction way)
    {
        string message = point is Point.RequestOnItsWay or Point.YesOnItsWay ? "may commit" : "result";
        await coordinator.AskAsync(new Request("die at", At: $"{message}, {(way == Direction.Request ? "before" : "between")}"));
        _ = Task.Run(async () => { await coordinator.DiedAsync(); await ReviveAsync(machine); });
    }

    private async Task ReviveAsync(Machine machine)
    {
        await Task.Delay(200);
        await coordinator.StartAgainAsync();
        machine.CoordinatorMoved(coordinator.Where.Port);
        Struck = true;
    }

    private async Task StrikeAsync(Machine machine, Relay? held)
    {
        Relay[] toCoordinator = [machine.Worker, machine.Beside];
        void Pass() { if (held is not null) held.Set(Line.Pass); }
        void Both(Line line) { foreach (var relay in toCoordinator) relay.Set(line); }
        switch (fault)
        {
            case Fault.WorkerDies:
                machine.Kill();
                _release = Pass;
                break;
            case Fault.MachineStalls:
                machine.Freeze();
                _release = () => { Pass(); machine.Thaw(); };
                break;
            case Fault.CoordinatorDies:
                coordinator.Kill();
                Pass();
                _ = Task.Run(() => ReviveAsync(machine));
                return;
            case Fault.DatabaseLineCut:
                machine.Database.Cut();
                machine.Database.Set(Line.Pass);
                Pass();
                break;
            case Fault.DatabaseLineHeld or Fault.DatabaseLineDrops:
                machine.Database.Set(fault == Fault.DatabaseLineHeld ? Line.Hold : Line.Drop);
                if (held != machine.Database) Pass();
                _ = Task.Run(async () =>
                {
                    await Task.Delay(Moment);
                    if (fault == Fault.DatabaseLineDrops) machine.Database.Cut();
                    machine.Database.Set(Line.Pass);
                });
                break;
            case Fault.CoordinatorLineCut:
                foreach (var relay in toCoordinator) relay.Cut();
                Both(Line.Pass);
                Pass();
                break;
            default:
                Both(fault switch { Fault.CoordinatorLineHeld => Line.Hold, Fault.CoordinatorLineDrops => Line.Drop, _ => Line.Down });
                if (held == machine.Database) Pass();
                _release = () =>
                {
                    if (fault == Fault.CoordinatorLineDrops) foreach (var relay in toCoordinator) relay.Cut();
                    Both(Line.Pass);
                };
                break;
        }
        Struck = true;
        await Task.CompletedTask;
    }

    /// <summary>Where the first attempt must end according to the page, before anybody decides something about an Unknown.</summary>
    public static State Expected(Fault fault, Point point)
    {
        bool saved = point >= Point.YesOnItsWay, reported = point == Point.ResultSaved;
        return fault switch
        {
            // Without the note nothing was sent, although permission had been given.
            Fault.WorkerDies => reported ? State.Committed : point >= Point.Noted ? State.Unknown : State.Closed,
            Fault.CoordinatorDies or Fault.DatabaseLineHeld or Fault.CoordinatorLineCut => State.Committed,
            Fault.DatabaseLineCut or Fault.DatabaseLineDrops => point <= Point.Loaded ? State.Failed : point <= Point.CommitDone ? State.Unknown : State.Committed,
            _ => reported ? State.Committed : saved ? State.Unknown : State.Closed
        };
    }
}
