using System.Net;
using System.Net.Sockets;

/// <summary>What a worker process is told on its first line of input. Sql runs after the rows, in the same transaction. Marked: the
/// SQL can act before the commit, so permission comes first. Null if no person changed the mark, and then the target reads the SQL. Trigger:
/// the load fires one that does this. BadRow: the second half breaks a rule of the table with the trigger. Without: a rule that is left out, to
/// show what it is good for. Mistake: a rule that is broken on purpose. OneAtATime: a step that replaces its rows takes a lock first, so that its
/// attempts wait for each other.</summary>
record WorkerSettings(Server Server, int CoordinatorPort, string Step, string Attempt, string Process, bool Replace, bool Marker, string? Sql = null, bool? Marked = null, bool WithValue = false, string? Trigger = null, bool BadRow = false, Rule? Without = null, string? Mistake = null, bool OneAtATime = false)
{
    public const int Rows = 100;
}

/// <summary>Connection: for SQL that got permission first, the old attempt is over only when its connection is gone. End: a row in a temporary table
/// tells after an error if the transaction was committed. Look: permission comes first if there is a trigger or nobody can tell. Hides: a
/// procedure, or SQL that catches errors, is Unknown when it fails.</summary>
enum Rule { Connection, End, Look, Hides }

/// <summary>Runs one attempt in a process of its own. It prints "at [point]" and waits for a line before it goes on, so that a fault can
/// strike exactly there, and "sending" as the note that a commit is about to be sent. The note is in the pipe before the commit is
/// in the network, and what is in a pipe survives the process that wrote it.</summary>
static class Worker
{
    public static async Task RunAsync()
    {
        var settings = Json.Read<WorkerSettings>((await Console.In.ReadLineAsync())!);
        using var line = new CoordinatorLine(() => new(IPAddress.Loopback, settings.CoordinatorPort), 500);
        OldTransaction? old = null;
        var (outcome, why) = await LoadAsync(settings, line, seen => old = seen);
        await line.AskUntilAnsweredAsync(new Request("result", settings.Attempt, settings.Process, Old: old, Outcome: outcome, Why: why));
        Console.WriteLine($"done {outcome} {why}");
    }

    private static bool Expected(Exception error) => error is System.Data.Common.DbException or InvalidOperationException or IOException or SocketException;

    private static async Task At(string point)
    {
        Console.WriteLine($"at {point}");
        if (await Console.In.ReadLineAsync() is null) Environment.Exit(3);
    }

    private static async Task<(Outcome, string?)> LoadAsync(WorkerSettings settings, CoordinatorLine line, Action<OldTransaction> seen)
    {
        ILoad? load = null;
        // Hiding: SQL is running, or has failed, whose error does not say what it did.
        bool permitted = false, marked = false, hiding = false;
        bool Holds(Rule rule) => settings.Without != rule;
        async Task<Inside> LookInsideAsync()
        {
            var inside = await load!.LookInsideAsync();
            seen(inside.Old);
            return inside;
        }
        async Task<bool> AskAsync(OldTransaction old, bool first = false)
        {
            // Asked first, something else than Rune's own commit may still act after the transaction.
            old = old with { UntilGone = first && Holds(Rule.Connection) };
            await At("asking");
            // No answer never means yes: it asks again until there is one.
            permitted = (await line.AskUntilAnsweredAsync(new Request("may commit", settings.Attempt, settings.Process, Old: old))).Yes;
            return permitted;
        }
        // After an error, how did the transaction end that Rune did not end? Marked SQL may have written something of its own after a ROLLBACK, so
        // there "not committed" says nothing. Without an answer it is like any lost line: without permission nothing was sent that lasts, and
        // with it only the target itself can say no.
        async Task<Outcome> HowItEndedAsync()
        {
            bool? committed = marked || hiding || load is null ? null : Holds(Rule.End) ? await load.WasCommittedAsync() : false;
            if (settings.Mistake == "calls a lost question failed") committed ??= false;
            return committed switch { true => Outcome.Ended, false => Outcome.Failed, null => permitted ? Outcome.NoAnswer : Outcome.Failed };
        }
        try
        {
            var target = ITarget.Of(settings.Server);
            load = await target.BeginAsync(settings.Step, settings.Attempt);
            await At("open");
            if (Holds(Rule.Look) && await load.WhyAskFirstAsync(settings.Trigger, settings.Replace, null) is not null)
            {
                if (!await AskAsync((await LookInsideAsync()).Old, first: true)) return (Outcome.Failed, "refused");
                Console.WriteLine("sending");
            }
            if (settings.Replace) await load.ClearAsync(settings.OneAtATime);
            await load.AddRowsAsync(0, WorkerSettings.Rows / 2, settings.Trigger);
            await At("half");
            await load.AddRowsAsync(WorkerSettings.Rows / 2, WorkerSettings.Rows / 2, settings.Trigger, settings.BadRow);
            if (settings.Marker) await load.MarkAsync();
            if (settings.Sql is not null)
            {
                marked = settings.Marked ?? target.WhyMarked(settings.Sql) is not null;
                if (!permitted && (marked || Holds(Rule.Look) && await load.WhyAskFirstAsync(null, false, settings.Sql) is not null))
                {
                    if (!await AskAsync((await LookInsideAsync()).Old, first: true)) return (Outcome.Failed, "refused");
                    Console.WriteLine("sending");
                }
                hiding = Holds(Rule.Hides) && target.HidesWhatItDid(settings.Sql);
                var (error, endedIt) = await load.RunAsync(settings.Sql, settings.WithValue);
                if (error is not null)
                {
                    string got = $"the SQL got {error}";
                    // Most errors roll the transaction back, so its end alone says nothing. Only for marked SQL it may have been a commit.
                    if (hiding || (marked || endedIt) && !(await LookInsideAsync()).StillOpen) return (Outcome.Ended, got);
                    return (marked ? Outcome.Failed : await HowItEndedAsync(), got);
                }
                hiding = false;
                await At("ran");
            }
            await At("loaded");
            var inside = await LookInsideAsync();
            if (!inside.StillOpen) return (Outcome.Ended, "the SQL ended the transaction");
            if (inside.Failed) return (Outcome.Failed, "the SQL had an error that the driver did not report");
            if (inside.Extra > 0 && settings.Mistake != "ignores extra") return (Outcome.Failed, "the SQL left a transaction open inside the one of the load");
            if (!permitted && !await AskAsync(inside.Old)) return (Outcome.Failed, "refused");
            await At("permitted");
            Console.WriteLine("sending");
            await At("noted");
            var (outcome, why) = await load.CommitAsync();
            await At("answered");
            if (settings.Mistake == "calls a lost reply failed" && outcome == Outcome.NoAnswer) outcome = Outcome.Failed;
            return (outcome, why);
        }
        catch (Exception error) when (Expected(error))
        {
            return (hiding && !permitted ? Outcome.Ended : await HowItEndedAsync(), error.Message);
        }
        finally
        {
            if (load is not null) await load.DisposeAsync();
        }
    }
}
