using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.SqlClient;
using Varia.Backend.Actions;
using Varia.Backend.Explorer;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of D1c: the 3211 parser and the progress throttle, progress kept out of an action's messages, runner v2's
/// step progress, the long gate (per Varia connection and in all, critic A26) and the shutdown drain of long jobs.</summary>
internal static class ActionProgressChecks
{
    private static readonly ServerProfile Box2022 = new(16, "16.0.4135.4", 3, "sa", false, true, false, 16);

    public static async Task RunAsync(Action<bool, string> check)
    {
        Parser(check);
        Throttle(check);
        Messages(check);
        Catalogue(check);
        await RunnerAsync(check);
        await LateHoldersAsync(check);
        await GatesAsync(check);
        await DrainAsync(check);
        await StatementStopAsync(check);
        await BatchStopAsync(check);
    }

    private static async Task BatchStopAsync(Action<bool, string> check)
    {
        using var connection = new SqlConnection();
        using var source = new CancellationTokenSource();
        using var release = new ManualResetEventSlim();
        var entered = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var offers = 0;
        var removals = 0;
        Action Offer(SqlBatchStop _) { offers++; return () => removals++; }
        var stop = new SqlBatchStop(connection, source.Token, () =>
        {
            entered.SetResult(Environment.CurrentManagedThreadId);
            release.Wait(TimeSpan.FromSeconds(30));
        }, Offer);
        try
        {
            var requestThread = Environment.CurrentManagedThreadId;
            source.Cancel();
            var sender = await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var finishing = stop.FinishAsync(null);
            check(sender != requestThread && !finishing.IsCompleted, "a blocked attention leaves the request thread free and keeps the connection reserved");
            stop.NotifyDelayed();
            stop.NotifyDelayed();
            check(!finishing.IsCompleted && !release.IsSet && offers == 1 && removals == 0,
                "a slow attention offers a choice once without racing a connection close or declaring failure");
            release.Set();
            await finishing.WaitAsync(TimeSpan.FromSeconds(10));
            stop.IfWaiting(() => offers++);
            check(offers == 1 && removals == 1 && !await stop.CloseFromObserverAsync(() => Task.FromResult(true)),
                "normal completion withdraws the offer and refuses late observer results and a late Close Connection");
        }
        finally { release.Set(); }

        using var settled = new CancellationTokenSource();
        var next = new SqlBatchStop(connection, settled.Token, () => { }, Offer);
        await next.FinishAsync(null);
        settled.Cancel();
        next.NotifyDelayed();
        check(offers == 1 && removals == 1, "a queued progress timer cannot offer to close the next batch's session");

        using var ending = new CancellationTokenSource();
        var explicitStop = new SqlBatchStop(connection, ending.Token, () => { }, Offer);
        check(!await explicitStop.CloseFromObserverAsync(() => Task.FromResult(true)), "a running command cannot be killed by a close request");
        ending.Cancel();
        explicitStop.NotifyDelayed();
        var answer = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var closing = explicitStop.CloseFromObserverAsync(() => answer.Task);
        check(!await explicitStop.CloseFromObserverAsync(() => Task.FromResult(true)), "a second close cannot race the first");
        var finished = explicitStop.FinishAsync(null);
        check(!finished.IsCompleted, "a session stays reserved until an already sent close answers");
        answer.SetResult(true);
        await finished.WaitAsync(TimeSpan.FromSeconds(10));
        check(await closing && offers == 2 && removals == 2, "the claimed close completed before the batch released its session");
    }

    /// <summary>A host whose connections open only once released, so a job holds its gates for as long as a check needs.</summary>
    private sealed class HeldHost : IActionHost
    {
        public readonly ConcurrentQueue<string> Opened = new();
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public bool IgnoreStop { get; init; }
        public ServerProfile Profile(string connectionId) => Box2022;
        public SqlConnection Connection(string connectionId) => new("Application Name=" + connectionId + ";Data Source=" + Unreachable.Source + ";Connect Timeout=1;Pooling=false;Encrypt=false");
        public async Task OpenAsync(SqlConnection connection, CancellationToken token)
        {
            Opened.Enqueue(new SqlConnectionStringBuilder(connection.ConnectionString).ApplicationName);
            await (IgnoreStop ? Release.Task : Release.Task.WaitAsync(token));
            throw new OperationCanceledException(token);
        }
        public bool ClearPoolsFor(string connectionId, string database) => false;
        public void DatabaseChanged(string connectionId, string database, string? newName) { }
        public bool FreeDatabase(string connectionId, string database) => false;
        public IReadOnlySet<int> PoolSessions(string connectionId) => new HashSet<int>();
    }

    /// <summary>The embedded catalogue with one action marked long (and its cleanup budget set), as D1f's restore will be.</summary>
    internal static ActionsCatalog WithLong(string action, long? cleanupMs = null)
    {
        using var stream = typeof(ActionsCatalog).Assembly.GetManifestResourceStream("Varia.Backend.Actions.actions-catalog.json")!;
        var json = JsonNode.Parse(stream)!;
        foreach (var row in json["actions"]!.AsArray())
            if (row!["action"]!.GetValue<string>() == action)
            {
                row["long"] = true;
                if (cleanupMs is { } ms) row["cleanupMs"] = ms;
            }
        return ActionsCatalog.Parse(new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(json)));
    }

    private static void Parser(Action<bool, string> check)
    {
        check(ActionProgress.Parse("5 percent processed.") == 5 && ActionProgress.Parse("100 percent processed.") == 100 && ActionProgress.Parse("0 percent processed.") == 0
            && ActionProgress.Parse("Verarbeitet: 37 Prozent.") == 37 && ActionProgress.Parse("percent processed.") is null && ActionProgress.Parse("101 percent processed.") is null
            && ActionProgress.Parse("1000 percent processed.") is null && ActionProgress.Parse("") is null,
            "message 3211's percent is its first number of up to three digits, 0 to 100, whatever the server's language");
    }

    private static void Throttle(Action<bool, string> check)
    {
        long now = 1_000;
        var sent = new List<string>();
        var due = new List<Action>();
        var delays = new List<long>();
        var progress = new ActionProgress(value => sent.Add(Short(value)), TimeSpan.FromMilliseconds(250), () => now,
            (delay, run) => { delays.Add((long)delay.TotalMilliseconds); due.Add(run); });
        var early = progress.Observe(3211, "5 percent processed.");
        progress.Begin(2);
        var other = progress.Observe(4035, "Processed 100 pages.");
        // Inside the interval the step's start opened: held for the trailing edge, and a later one replaces it.
        progress.Observe(3211, "10 percent processed.");
        now += 100;
        progress.Observe(3211, "20 percent processed.");
        now += 150;
        progress.Observe(3211, "30 percent processed.");
        due[0]();
        now += 10;
        progress.Begin(3);
        now += 10;
        progress.Observe(3211, "40 percent processed.");
        now += 300;
        progress.Observe(3211, "garbled");
        // The trailing edge sends the held 40 when the interval ends, though no message follows it.
        due[1]();
        now += 30;
        // A percent still held when the next step starts goes out first, then the new step's start.
        progress.Observe(3211, "70 percent processed.");
        progress.Begin(4);
        due[2]();
        check(early && !other && sent.SequenceEqual(["2:0", "2:30", "3:0", "3:40", "3:70", "4:0"]) && delays.SequenceEqual([250L, 240L, 220L])
            && progress.PercentOf(2) == 30 && progress.PercentOf(3) == 70 && progress.PercentOf(4) is null && progress.PercentOf(0) is null,
            "progress EVENTs announce each step's start, carry the running step's percent at most once per interval, and send the last one "
            + "the interval held back when it ends or before the next step starts; every percent still counts for its step's reply: "
            + string.Join(" ", sent) + " after " + string.Join(",", delays));
        var silent = new ActionProgress(null, TimeSpan.Zero);
        silent.Begin(0);
        check(silent.Observe(3211, "50 percent processed.") && silent.PercentOf(0) == 50, "with no listener a step still records its percent");

        // The default clock and timer: a step's last percent arrives by itself once the interval ends, with no message after it.
        var real = new List<string>();
        using var arrived = new ManualResetEventSlim();
        var timed = new ActionProgress(value => { lock (real) { real.Add(Short(value)); if (real[^1] == "0:100") arrived.Set(); } }, TimeSpan.FromMilliseconds(250));
        timed.Begin(0);
        timed.Observe(3211, "95 percent processed.");
        timed.Observe(3211, "100 percent processed.");
        var flushed = arrived.Wait(15_000);
        // A starved CI runner can stall past the interval between Begin and the 95, which then goes out at once (or by its own trailing edge).
        lock (real)
            check(flushed && (real.SequenceEqual(["0:0", "0:100"]) || real.SequenceEqual(["0:0", "0:95", "0:100"])),
                "the trailing edge sends a held percent when the interval ends: " + string.Join(" ", real));
    }

    private static string Short(object value)
    {
        var element = JsonSerializer.SerializeToElement(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        return element.GetProperty("type").GetString() == "action.progress" && element.EnumerateObject().Count() == 3
            ? element.GetProperty("step").GetInt32() + ":" + element.GetProperty("percent").GetInt32() : "?" + element;
    }

    private static void Messages(Action<bool, string> check)
    {
        var progress = new ActionProgress(null, TimeSpan.Zero);
        progress.Begin(0);
        var log = new ActionService.MessageLog(2, 20, progress);
        for (var percent = 1; percent <= 50; percent++) log.Add(10, 3211, percent + " percent processed.");
        log.Add(16, 50000, "an error is not an informational message");
        log.Add(0, 4035, "Processed 368 pages for database 'x', file 'x' on file 1.");
        log.Add(10, 3014, "BACKUP DATABASE successfully processed 370 pages.");
        log.Add(10, 15477, "Caution: one more than kept.");
        var bare = new ActionService.MessageLog(4, 20, null);
        bare.Add(10, 3211, "5 percent processed.");
        bare.Add(10, 5701, "Changed database context.");
        var kept = log.Collected();
        check(kept.Count == 2 && kept[0].StartsWith("Processed 368", StringComparison.Ordinal) && kept[0].Length == 20 && kept[1].StartsWith("BACKUP DATABASE", StringComparison.Ordinal)
            && progress.PercentOf(0) == 50 && bare.Collected().SequenceEqual(["Changed database context."[..19] + "…"]),
            "progress messages (3211) feed the step's percent and never count toward an action's kept messages: " + string.Join(" | ", kept) + " / " + string.Join(" | ", bare.Collected()));
    }

    private static void Catalogue(Action<bool, string> check)
    {
        var catalog = ActionsCatalog.Current;
        var options = new ActionServiceOptions();
        check(catalog.Limit("longPerConnection") == options.LongPerConnection && catalog.Limit("longTotal") == options.LongTotal
            && catalog.Limit("progressEventMs") == (long)options.ProgressInterval.TotalMilliseconds && options.LongPerConnection == 1 && options.LongTotal == 2,
            "the long gate and the progress interval come from the catalogue's limits");
        var marked = WithLong("delete", 30_000);
        check(catalog.Actions.Where(catalog.IsLong).SequenceEqual(["restore", "restoreFiles", "startAgent", "stopAgent", "restartAgent"]) && marked.IsLong("delete") && !marked.IsLong("rename") && !marked.IsLong("createTable")
            && marked.CleanupBudget("delete") == TimeSpan.FromSeconds(30),
            "an action is long only when the catalogue marks it (Restore Database, D1f; Restore Files and Filegroups, D1g; SQL Server Agent's Start, Stop and Restart, AG-2)");
    }

    private static async Task RunnerAsync(Action<bool, string> check)
    {
        using var service = new ActionService(new HeldHost());
        await using var connection = new SqlConnection("Data Source=" + Unreachable.Source + ";Connect Timeout=1;Pooling=false;Encrypt=false");
        var events = new List<string>();
        var progress = new ActionProgress(value => events.Add(Short(value)), TimeSpan.Zero);
        RunStep Step(string title, params int[] percents) => new(title, _ =>
        {
            foreach (var percent in percents) progress.Observe(3211, percent + " percent processed.");
            return title == "Fail" ? Task.FromException(ConnectionFailureChecks.Sql(3013, 1, 16, "server", "BACKUP DATABASE is terminating abnormally.")) : Task.CompletedTask;
        });
        RunStep[] plan = [Step("Prepare"), Step("Restore", 10, 60, 100), Step("Verify", 40), Step("Fail"), Step("After")];
        var outcome = await service.RunStepsAsync(connection, plan, null, CancellationToken.None, TimeSpan.FromSeconds(1), progress: progress);
        check(outcome.Steps.Select(step => step.Title + ":" + step.Progress).SequenceEqual(["Prepare:", "Restore:100", "Verify:40", "Fail:", "After:"])
            && events.SequenceEqual(["0:0", "1:0", "1:10", "1:60", "1:100", "2:0", "2:40", "3:0"]),
            "runner v2 announces each step it starts and counts its progress for its index in the reply, and each step carries the last percent it reached: "
            + string.Join(", ", outcome.Steps.Select(step => step.Title + ":" + step.Progress)) + " | " + string.Join(" ", events));
    }

    private static async Task<string> Outcome(Task<ActionExecuteResult> run)
    {
        try { var result = await run; return result.Error?.Code ?? "OK"; }
        catch (RequestException error) { return error.Code + ": " + error.Message; }
        catch (OperationCanceledException) { return "CANCELLED"; }
    }

    private static RunStep[] Nothing(SqlConnection _) => [];

    /// <summary>How long the holders get to open their connections. It returns as soon as they have, so it is generous: a Windows
    /// runner once stalled every suite for 20 s here.</summary>
    private const int HoldersWaitMs = 60_000;

    /// <summary>Waits for the holders to take their gates. The probes that follow must find those gates taken: one that ran first
    /// would take the gate itself and wait in HeldHost for the release that comes only after it is awaited, which hung the whole
    /// check to the step's timeout. So when the holders are late this ends them, fails the check, and the caller skips its probes.</summary>
    internal static async Task<bool> HoldersOpenedAsync(Func<int> opened, int count, int waitMs, Action release, Task[] holders, Action<bool, string> check, string what)
    {
        if (SpinWait.SpinUntil(() => opened() == count, waitMs)) return true;
        release();
        await Task.WhenAll(holders);
        check(false, what + ": the " + count + " holding actions did not open their connections within " + waitMs + " ms (" + opened() + " did), so the gates were not probed");
        return false;
    }

    private static async Task GatesAsync(Action<bool, string> check)
    {
        var host = new HeldHost();
        using var service = new ActionService(host, new ActionServiceOptions { GateWait = TimeSpan.FromMilliseconds(200) }, WithLong("delete"));
        using var stop = new CancellationTokenSource();
        var first = Outcome(service.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "delete", Nothing, null, stop.Token));
        var second = Outcome(service.ExecuteStepsAsync("B", Guid.NewGuid().ToString(), "delete", Nothing, null, stop.Token));
        if (!await HoldersOpenedAsync(() => host.Opened.Count, 2, HoldersWaitMs, () => { stop.Cancel(); host.Release.TrySetResult(); }, [first, second], check, "the long gate")) return;
        // A's long gate is taken: another long action on A waits gateWaitMs, then BUSY; one on C finds both long slots taken.
        var sameConnection = await Outcome(service.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "delete", Nothing, null, stop.Token));
        var third = await Outcome(service.ExecuteStepsAsync("C", Guid.NewGuid().ToString(), "delete", Nothing, null, stop.Token));
        // A rename on A takes the execute gate, which the running long action does not hold.
        var rename = Outcome(service.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "rename", Nothing, null, stop.Token));
        var renameOpened = SpinWait.SpinUntil(() => host.Opened.Count == 3, 15_000);
        stop.Cancel();
        host.Release.TrySetResult();
        var ended = await Task.WhenAll(first, second, rename);
        // A and B start together, so either may open first; the rename on A always opens third.
        var opened = host.Opened.ToArray();
        const string LongBusy = "BUSY: Another restore, backup or SQL Server Agent start or stop is running on this connection. Retry after it finishes.";
        const string LongElsewhere = "BUSY: Restores, backups or SQL Server Agent starts and stops are already running on other connections. Retry after one finishes.";
        check(sameConnection == LongBusy && third == LongElsewhere && renameOpened && opened.Length == 3 && opened.Take(2).Order(StringComparer.Ordinal).SequenceEqual(["A", "B"]) && opened[2] == "A" && ended.All(code => code.StartsWith("CANCELLED", StringComparison.Ordinal)),
            $"the long gate allows one long action per Varia connection and two in all, says which (this connection, or the others when all long slots are taken), and leaves the execute gate free: {sameConnection} / {third} / {string.Join(", ", ended)} / {string.Join(",", opened)}");

        var shortHost = new HeldHost();
        using var shortService = new ActionService(shortHost, new ActionServiceOptions { GateWait = TimeSpan.FromMilliseconds(200) });
        using var shortStop = new CancellationTokenSource();
        var holding = Outcome(shortService.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "delete", Nothing, null, shortStop.Token));
        var holdingB = Outcome(shortService.ExecuteStepsAsync("B", Guid.NewGuid().ToString(), "delete", Nothing, null, shortStop.Token));
        if (!await HoldersOpenedAsync(() => shortHost.Opened.Count, 2, HoldersWaitMs, () => { shortStop.Cancel(); shortHost.Release.TrySetResult(); }, [holding, holdingB], check, "the execute gate")) return;
        var busy = await Outcome(shortService.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "rename", Nothing, null, shortStop.Token));
        var elsewhere = await Outcome(shortService.ExecuteStepsAsync("C", Guid.NewGuid().ToString(), "rename", Nothing, null, shortStop.Token));
        shortStop.Cancel();
        shortHost.Release.TrySetResult();
        await Task.WhenAll(holding, holdingB);
        check(busy == "BUSY: Other object actions are running on this connection. Retry after they finish."
            && elsewhere == "BUSY: Object actions are already running on other connections. Retry after they finish.",
            "a second action on a Varia connection whose execute gate is taken is BUSY, worded for this connection (critic A26), and one refused "
            + "because actions on other connections hold every slot says so: " + busy + " / " + elsewhere);
    }

    /// <summary>Holders that never open (a stalled runner): the wait gives up, ends them and reports it, where it used to go on to
    /// a probe that then held the gate for good.</summary>
    private static async Task LateHoldersAsync(Action<bool, string> check)
    {
        var host = new HeldHost();
        using var service = new ActionService(host, new ActionServiceOptions { GateWait = TimeSpan.FromMilliseconds(200) }, WithLong("delete"));
        using var stop = new CancellationTokenSource();
        var only = Outcome(service.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "delete", Nothing, null, stop.Token));
        var reports = new List<(bool Passed, string Name)>();
        // Two are awaited and one exists, so the count is never reached.
        var opened = await HoldersOpenedAsync(() => host.Opened.Count, 2, 300, () => { stop.Cancel(); host.Release.TrySetResult(); }, [only], (passed, name) => reports.Add((passed, name)), "late holders");
        check(!opened && only.IsCompleted && reports is [(false, var name)] && name.StartsWith("late holders: the 2 holding actions did not open", StringComparison.Ordinal),
            "a gate check whose holders are late ends them and fails by name, and never probes a gate nobody holds");
    }

    private static async Task DrainAsync(Action<bool, string> check)
    {
        check(new ActionService(new HeldHost()).DrainLong(), "with no long action running, a shutdown has nothing to wait for");
        // A long job that ignores Stop (SQL Server still ending a RESTORE): the drain waits for its Stop wait, then gives up.
        var stuck = new HeldHost { IgnoreStop = true };
        using var stuckService = new ActionService(stuck, new ActionServiceOptions { StopGrace = TimeSpan.FromMilliseconds(100) }, WithLong("delete", 200));
        var stuckRun = Outcome(stuckService.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "delete", Nothing, null, CancellationToken.None));
        var shortRun = Outcome(stuckService.ExecuteStepsAsync("B", Guid.NewGuid().ToString(), "rename", Nothing, null, CancellationToken.None));
        SpinWait.SpinUntil(() => stuck.Opened.Count == 2, 15_000);
        stuckService.CancelAll();
        var watch = Stopwatch.StartNew();
        var gaveUp = !stuckService.DrainLong();
        var waited = watch.ElapsedMilliseconds;
        // Neither job can end before stuck.Release below (their requests answer sooner), so a drain that returned gave up on
        // a job still running.
        var stillRunning = stuckService.ActiveJobs == 2;
        // The same job finishing inside its wait: the drain returns once it ended.
        var held = new HeldHost { IgnoreStop = true };
        // A 30 s Stop wait, so a release a starved CI runner fires late still lands well inside it, and drainedMs's bound can be wide.
        using var service = new ActionService(held, new ActionServiceOptions { StopGrace = TimeSpan.FromSeconds(15) }, WithLong("delete", 15_000));
        var run = Outcome(service.ExecuteStepsAsync("A", Guid.NewGuid().ToString(), "delete", Nothing, null, CancellationToken.None));
        SpinWait.SpinUntil(() => held.Opened.Count == 1, 15_000);
        service.CancelAll();
        // The watch starts before the release is scheduled, so a stall between the two cannot make the drain look too quick.
        watch.Restart();
        _ = Task.Delay(300).ContinueWith(_ => held.Release.TrySetResult(), TaskScheduler.Default);
        var drained = service.DrainLong();
        var drainedMs = watch.ElapsedMilliseconds;
        var jobEnded = run.IsCompleted || await Task.WhenAny(run, Task.Delay(15_000)) == run;
        stuck.Release.TrySetResult();
        await Task.WhenAll(stuckRun, shortRun, run);
        // The stuck drain's wait is 300 ms. Its upper bound only has to tell that from the waits it must not use (the default
        // Stop grace or cleanup budget, 10 s each), and five copies on three CPUs returned from it 5.3 s late; a wait with no
        // bound never returns at all. The released job's drain returns true only once the job ended, which the release allows;
        // its bound sits under the 30 s Stop wait, which a drain that did not return when the job ended would take.
        check(gaveUp && stillRunning && waited is >= 250 and < 9_000 && drained && drainedMs is >= 250 and < 25_000 && jobEnded,
            $"after CancelAll a shutdown waits for each long job (not the others) up to its Stop wait plus cleanup budget, and returns once they ended: gave up after {waited} ms"
            + $" (jobs still running then: {stillRunning}), drained in {drainedMs} ms (drained: {drained}, request answered: {jobEnded})");
    }

    private static async Task StatementStopAsync(Action<bool, string> check)
    {
        var previous = ActionService.StatementStop.Fallback;
        ActionService.StatementStop.Fallback = TimeSpan.FromMilliseconds(50);
        try
        {
            // A Stop triggered from another thread as soon as an earlier InfoMessage listener (CollectMessages, SqlService's onInfo)
            // notes the first message must see streaming == true and defer to the reader thread's OnMessage, never cancel off-thread.
            await using var connection = new SqlConnection();
            var cancels = new ConcurrentQueue<int>();
            using var cts = new CancellationTokenSource();
            var stop = new ActionService.StatementStop(() => cancels.Enqueue(Environment.CurrentManagedThreadId), cts.Token);
            stop.Attach(connection);
            try
            {
                using var registration = cts.Token.UnsafeRegister(static state => ((ActionService.StatementStop)state!).FromOtherThread(), stop);
                ActionService.StatementStop.NoteMessage(connection);
                await Task.Run(() => cts.Cancel());
                var deferredOffThread = cancels.IsEmpty;
                var readerThread = Environment.CurrentManagedThreadId;
                stop.OnMessage();
                await Task.Delay(120);
                check(deferredOffThread && cancels.ToArray().SequenceEqual([readerThread]),
                    "NoteMessage marks the active StatementStop streaming before an earlier InfoMessage listener triggers Stop from another thread, "
                    + "so the cancel runs once on the reader thread (deferred: " + deferredOffThread + ", cancels: " + string.Join(",", cancels) + ", reader: " + readerThread + ")");
            }
            finally { stop.Detach(connection); }

            // If no second message arrives after NoteMessage + off-thread Stop, the fallback still cancels once.
            var lateCancels = 0;
            using var fallbackCts = new CancellationTokenSource();
            var fallbackStop = new ActionService.StatementStop(() => Interlocked.Increment(ref lateCancels), fallbackCts.Token);
            fallbackStop.Attach(connection);
            try
            {
                using var registration = fallbackCts.Token.UnsafeRegister(static state => ((ActionService.StatementStop)state!).FromOtherThread(), fallbackStop);
                ActionService.StatementStop.NoteMessage(connection);
                await Task.Run(() => fallbackCts.Cancel());
                var immediate = Volatile.Read(ref lateCancels) == 0;
                var fired = SpinWait.SpinUntil(() => Volatile.Read(ref lateCancels) == 1, 5_000);
                fallbackStop.OnMessage();
                check(immediate && fired && Volatile.Read(ref lateCancels) == 1,
                    "a streaming StatementStop whose next message never arrives falls back once (" + immediate + ", " + fired + ", " + Volatile.Read(ref lateCancels) + ")");
            }
            finally { fallbackStop.Detach(connection); }

            // Before any message arrives, an off-thread Stop cancels immediately once; a later OnMessage does not cancel again.
            var earlyCancels = 0;
            using var earlyCts = new CancellationTokenSource();
            var earlyStop = new ActionService.StatementStop(() => Interlocked.Increment(ref earlyCancels), earlyCts.Token);
            earlyStop.Attach(connection);
            try
            {
                using var registration = earlyCts.Token.UnsafeRegister(static state => ((ActionService.StatementStop)state!).FromOtherThread(), earlyStop);
                earlyCts.Cancel();
                var once = Volatile.Read(ref earlyCancels) == 1;
                earlyStop.OnMessage();
                check(once && Volatile.Read(ref earlyCancels) == 1,
                    "a StatementStop with no message yet cancels immediately once (" + Volatile.Read(ref earlyCancels) + ")");
            }
            finally { earlyStop.Detach(connection); }

            // Detach() before the fallback timer fires disarms the late cancel deterministically so it never hits a disposed command or reused session (#1746).
            var detachedCancels = 0;
            ActionService.StatementStop.Fallback = TimeSpan.FromSeconds(30);
            try
            {
                using var detachCts = new CancellationTokenSource();
                var detachStop = new ActionService.StatementStop(() => Interlocked.Increment(ref detachedCancels), detachCts.Token);
                detachStop.Attach(connection);
                bool armedBeforeDetach, disarmedAfterDetach;
                using (var registration = detachCts.Token.UnsafeRegister(static state => ((ActionService.StatementStop)state!).FromOtherThread(), detachStop))
                {
                    ActionService.StatementStop.NoteMessage(connection);
                    detachCts.Cancel();
                    armedBeforeDetach = detachStop.HasPendingFallbackTimer && Volatile.Read(ref detachedCancels) == 0;
                    detachStop.Detach(connection);
                    disarmedAfterDetach = !detachStop.HasPendingFallbackTimer;
                }
                // Even if an already-queued ThreadPool timer callback enters Late() after Detach(), it must not invoke cancel().
                detachStop.TriggerLateForChecks();
                check(armedBeforeDetach && disarmedAfterDetach && Volatile.Read(ref detachedCancels) == 0,
                    $"StatementStop.Detach disarms a pending fallback cancel so it never fires after statement completion (armed={armedBeforeDetach}, disarmed={disarmedAfterDetach}, cancels={Volatile.Read(ref detachedCancels)})");
            }
            finally { ActionService.StatementStop.Fallback = TimeSpan.FromMilliseconds(50); }

            // Detach() before FromOtherThread() prevents any cancel from firing.
            var postDetachCancels = 0;
            using var postDetachCts = new CancellationTokenSource();
            var postDetachStop = new ActionService.StatementStop(() => Interlocked.Increment(ref postDetachCancels), postDetachCts.Token);
            postDetachStop.Attach(connection);
            postDetachStop.Detach(connection);
            postDetachStop.FromOtherThread();
            check(Volatile.Read(ref postDetachCancels) == 0,
                "StatementStop.FromOtherThread after Detach never fires cancel (" + Volatile.Read(ref postDetachCancels) + ")");

            // StatementStop wrapping a disposed SqlCommand never throws ObjectDisposedException (#1731).
            var disposedCommand = new SqlCommand();
            disposedCommand.Dispose();
            using var disposedCts = new CancellationTokenSource();
            var disposedStop = new ActionService.StatementStop(disposedCommand, disposedCts.Token);
            var disposedThrew = false;
            try { disposedStop.FromOtherThread(); }
            catch (Exception) { disposedThrew = true; }
            check(!disposedThrew, "StatementStop.Cancel swallows ObjectDisposedException on a disposed SqlCommand");
        }
        finally { ActionService.StatementStop.Fallback = previous; }
    }
}
