using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Varia.Proof.Contract;
using Varia.Proof.Stop;
using Varia.TestLibrary;

namespace Varia.StopTools;

/// <summary>What the steps and the Functions of the test do. Each notes when it begins and when it came to its end.</summary>
public static class Acts
{
    private static readonly Lock key = new();
    private static readonly ConcurrentDictionary<string, CountdownEvent> meetings = [];
    private static int piecesBegan, piecesPutBack;

    /// <summary>The Functions of the test, by their names.</summary>
    public static Dictionary<string, Func<Action<string>, Task<object>>> Functions { get; } = [];

    public static async Task<int> WorkAsync(string name, string how, Action<string> note)
    {
        note($"{name} began");
        switch (how)
        {
            case "ends": break;
            case "ends in spite of the Stop": Thread.Sleep(200); break;
            // As a library that takes its time. It comes to its end, but too late.
            case "ends after its time": SpinWait.SpinUntil(() => StopSign.Stopped); break;
            case "waits for the token": await Task.Delay(Timeout.Infinite, StopSign.Token); break;
            // With these three, .NET goes on with the code after them on the thread that tells of the Stop.
            case "waits with WaitAsync": await new TaskCompletionSource().Task.WaitAsync(StopSign.Token); break;
            case "waits with a timer":
                using (var timer = new PeriodicTimer(TimeSpan.FromDays(1))) await timer.WaitForNextTickAsync(StopSign.Token);
                break;
            case "waits with a callback":
                var called = new TaskCompletionSource();
                using (StopSign.Token.Register(() => called.TrySetCanceled())) await called.Task;
                break;
            case "loops": for (long turn = 0; ; turn++) { }
            case "fails": throw new InvalidOperationException($"{name} failed.");
            case "library spins": Library.Spin(); break;
            case "library sleeps": Library.Sleep(); break;
            case "library calls back": Library.CallForEver(() => LoopAndCleanUp(50), 50); break;
            // The count of cleanups would end it only after two minutes, so this needs the time without one.
            case "library calls back seldom": Library.CallForEver(() => LoopAndCleanUp(50), 1200); break;
            case "library calls back at once": Library.CallForEver(() => LoopAndCleanUp(50), 0); break;
            case "library calls back often": Library.CallForEver(() => LoopAndCleanUp(1), 0); break;
            case "library calls back with a new object": Library.CallForEver(() => { using var level = new Level(50, note); while (true) { } }, 0); break;
            case "library calls back with one object":
                var one = new Level(50, note);
                Library.CallForEver(() => { using (one) while (true) { } }, 0);
                break;
            case "calls itself, with finally": CallItself(150, note); break;
            case "calls itself, with using": CallItselfWithUsing(150, note); break;
            case "calls itself, with await using": await CallItselfAsync(150, note); break;
            case "waits for work that a cleanup left behind":
                Task later;
                try { }
                finally { later = Task.Run(() => { while (true) { } }); }
                await later;
                break;
            default: throw new ArgumentException(how);
        }
        note($"{name} ended");
        return 1;
    }

    private static void LoopAndCleanUp(int cleanup)
    {
        try { while (true) { } }
        finally { Thread.Sleep(cleanup); }
    }

    // The innermost cleanup runs first, and the long one last.
    private static void CallItself(int left, Action<string> note)
    {
        if (left == 0) while (true) { }
        try { CallItself(left - 1, note); }
        finally { PutLevelBack(left == 150 ? 3000 : 1, note); }
    }

    private static void CallItselfWithUsing(int left, Action<string> note)
    {
        if (left == 0) while (true) { }
        using var level = new Level(left == 150 ? 3000 : 1, note);
        CallItselfWithUsing(left - 1, note);
    }

    private static async Task CallItselfAsync(int left, Action<string> note)
    {
        if (left == 0) while (true) { }
        await using var level = new TwoParts(left == 150 ? 3000 : 1, note);
        await CallItselfAsync(left - 1, note);
    }

    private static void PutLevelBack(int milliseconds, Action<string> note)
    {
        if (milliseconds == 3000) note("long cleanup began");
        Thread.Sleep(milliseconds);
        if (milliseconds == 3000) note("long cleanup ended");
    }

    private sealed class Level(int milliseconds, Action<string> note) : IDisposable
    {
        public void Dispose() => PutLevelBack(milliseconds, note);
    }

    /// <summary>The usual pattern has two parts, one after the other. Here only the parts are cleanups.</summary>
    private sealed class TwoParts(int milliseconds, Action<string> note) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() => new(BothAsync());

        private async Task BothAsync()
        {
            await DisposeAsyncCore();
            Dispose(false);
        }

        private async ValueTask DisposeAsyncCore() => await Task.Yield();
        private void Dispose(bool _) => PutLevelBack(milliseconds, note);
    }

    /// <summary>One of many pieces beside each other. Only the last one to begin says so.</summary>
    public static async Task WaitAsPieceAsync(int all, Action<string> note)
    {
        if (Interlocked.Increment(ref piecesBegan) == all) note("work began");
        await Task.Delay(Timeout.Infinite, StopSign.Token);
    }

    /// <summary>The cleanup of the first piece is long. The others begin and end beside it.</summary>
    public static async Task PutPieceBackAsync(Action<string> note)
    {
        if (Interlocked.Increment(ref piecesPutBack) == 1) await PutBackAsync("long cleanup", 3, note);
    }

    /// <summary>A cleanup with many small ones inside it, one after the other. It takes 3 seconds, however long a pause is on this system.</summary>
    public static void PutManyBack(string name, Action<string> note)
    {
        note($"{name} began");
        long begin = Stopwatch.GetTimestamp();
        // More than a step may have in a row, right at the beginning.
        for (int part = 0; part < 150 || Stopwatch.GetElapsedTime(begin).TotalSeconds < 3; part++)
        {
            try { }
            finally { if (part >= 150) Thread.Sleep(20); }
        }
        note($"{name} ended");
    }

    /// <summary>A cleanup. It has loops and waits with a token, so it does not come to its end if either one sees the Stop.</summary>
    public static async Task<int> PutBackAsync(string name, double seconds, Action<string> note)
    {
        note($"{name} began");
        int turns = 0;
        for (; turns < 1000; turns++) { }
        await Task.Delay(TimeSpan.FromSeconds(seconds), StopSign.Token);
        while (turns > 0) turns--;
        note($"{name} ended");
        return 1;
    }

    /// <summary>A cleanup that holds its thread until five with this name have begun.</summary>
    public static void Meet(string name, Action<string> note)
    {
        CountdownEvent five = meetings.GetOrAdd(name, _ => new(5));
        note("cleanup began");
        five.Signal();
        five.Wait(StopSign.Token);
        note("cleanup ended");
    }

    public static Action<string> NoteFor(IStepContext context)
    {
        string log = context.Setting<string>("log");
        return text =>
        {
            lock (key) File.AppendAllText(log, $"{text}\n");
            context.Point(text);
        };
    }
}

[Tool("Work")]
public sealed class Work : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop) => await Acts.WorkAsync(context.Setting<string>("name"), context.Setting("how", "ends"), Acts.NoteFor(context));
}

[Tool("Put back")]
public sealed class PutBack : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        if (context.Setting("library", "") is { Length: > 0 } how) return await Acts.WorkAsync(context.Setting<string>("name"), how, Acts.NoteFor(context));
        return await Acts.PutBackAsync(context.Setting<string>("name"), context.Setting("seconds", 0.02), Acts.NoteFor(context));
    }
}

[Tool("Function")]
public sealed class CallFunction : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop) => Acts.Functions[context.Setting<string>("function")](Acts.NoteFor(context))!;
}

/// <summary>An author who runs five pieces beside each other in one step.</summary>
[Tool("Five beside each other")]
public sealed class FiveBeside : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        Action<string> note = Acts.NoteFor(context);
        string name = context.Setting<string>("name"), how = context.Setting<string>("how");
        await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => Task.Run(async () =>
        {
            using (StopSign.Apart())
            {
                try { await Acts.WorkAsync("work", how, note); }
                finally { Acts.Meet(name, note); }
            }
        })));
        return null;
    }
}

/// <summary>Waits for work that began in pieces which are over.</summary>
[Tool("Wait later")]
public sealed class WaitLater : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        List<Task> waiting = [];
        for (int piece = 0; piece < 3; piece++)
        {
            using (StopSign.Apart()) waiting.Add(Task.Delay(Timeout.Infinite, StopSign.Token));
        }
        Acts.NoteFor(context)("work began");
        await Task.WhenAll(waiting);
        return null;
    }
}

/// <summary>Does not know what became of its first try.</summary>
[Tool("Lost reply")]
public sealed class LostReply : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        string first = context.Setting<string>("log") + ".first";
        Action<string> note = Acts.NoteFor(context);
        note("lost reply began");
        if (!File.Exists(first))
        {
            File.WriteAllText(first, "");
            throw new UnknownResultException("The reply was lost.");
        }
        switch (context.Setting("then", "ends"))
        {
            case "loops":
                note("second try began");
                while (true) { }
            case "fails": throw new InvalidOperationException("The login failed.");
        }
        note("lost reply ended");
        return Task.FromResult<object?>(null);
    }
}

/// <summary>A container with a mistake: it fails when its lane has ended. Lane: steps.</summary>
[Tool("Broken container")]
public sealed class BrokenContainer : IGraphContainer
{
    public Decision Decide(IMoment now) => now.Event is Started ? new(null, new StartLane("steps", "", new Dictionary<string, object?>())) : throw new InvalidOperationException("A mistake in the container.");
}

/// <summary>A container that also saves a list when it ends. Setting: gives (what is in its last answer). Lane: steps.</summary>
[Tool("Saves at its end")]
public sealed class SavesAtItsEnd : IGraphContainer
{
    public Decision Decide(IMoment now)
    {
        if (now.Event is Started) return new(null, new StartLane("steps", "", new Dictionary<string, object?>()));
        // .NET refuses to turn a type into JSON.
        object wrong = typeof(int);
        return now.Setting<string>("gives") switch
        {
            "a list" => new(null, new SaveList("last", ["one", 2]), new Finish(Outcome.Succeeded, "result")),
            "a list that cannot be saved" => new(null, new SaveList("last", [wrong]), new Finish(Outcome.Succeeded)),
            _ => new(null, new Finish(Outcome.Succeeded, wrong))
        };
    }
}

/// <summary>Every kind of loop that C# has, without an end.</summary>
[Tool("Endless")]
public sealed class Endless : IGraphStep
{
    public static readonly string[] Kinds = ["while", "do", "for", "foreach", "foreach with a pattern", "await foreach", "goto", "goto case", "without a body", "inside a lambda", "inside a local function", "inside another method", "on another thread", "in a catch that swallows everything", "in an iterator", "in parallel"];

    private static readonly int[] one = [1];
    private int turns;

    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        Acts.NoteFor(context)("endless began");
        switch (context.Setting<string>("kind"))
        {
            case "while": while (true) turns++;
            case "do": do turns++; while (turns != -1); break;
            case "for": for (; ; ) turns++;
            case "foreach": foreach (int number in Numbers()) turns += number; break;
            case "foreach with a pattern": foreach ((int left, int right) in Pairs()) turns += left - right; break;
            case "await foreach": await foreach (int number in NumbersAsync()) turns += number; break;
            case "goto":
            again:
                turns++;
                goto again;
            case "goto case":
                switch (turns & 1)
                {
                    case 0: turns++; goto case 1;
                    case 1: turns++; goto case 0;
                }
                break;
            case "without a body": while (turns++ != -1) ; break;
            case "inside a lambda": Array.ForEach(one, _ => { while (true) turns++; }); break;
            case "inside a local function":
                Local();
                void Local() { while (true) turns++; }
                break;
            case "inside another method": Forever(); break;
            case "on another thread": await Task.Run(Forever); break;
            case "in a catch that swallows everything":
                while (true)
                {
                    try { Forever(); }
                    catch (Exception) { turns = 0; }
                }
            case "in an iterator": Enumerable.Count(Numbers(), number => number == 0); break;
            case "in parallel": Parallel.For(0, 2, _ => Forever()); break;
            default: throw new ArgumentException("No such kind.");
        }
        return null;
    }

    private void Forever() { while (true) turns++; }
    private static IEnumerable<int> Numbers() { while (true) yield return 1; }
    private static IEnumerable<(int, int)> Pairs() { while (true) yield return (1, 2); }
    private static async IAsyncEnumerable<int> NumbersAsync()
    {
        while (true)
        {
            await Task.Yield();
            yield return 1;
        }
    }
}

/// <summary>Cleanups that an author writes in C#. Each has a loop, and one that waits asks for the token again.</summary>
[Tool("Own cleanup")]
public sealed class OwnCleanup : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        Action<string> note = Acts.NoteFor(context);
        using var plain = new Plain(note);
        using var arrow = new Arrow(note);
        await using var waits = new Waits(note);
        await using var shorter = new Shorter(note);
        await using var parts = new Parts(note);
        await using var answers = new Answers(note);
        try
        {
            try
            {
                note("own work began");
                while (true) { }
            }
            finally
            {
                Close();
                foreach (int part in new[] { 1, 2 }) await Task.Delay(part, StopSign.Token);
                note("inner finally ended");
            }
        }
        finally
        {
            // With the token of the work this wait is over at once.
            bool ended = false;
            try { await Task.Delay(1, stop); } catch (OperationCanceledException) { ended = true; }
            note($"outer finally ended, old token {(ended ? "stopped" : "not stopped")}");
        }
    }

    private static void Close() { for (int turn = 0; turn < 10; turn++) { } }

    private sealed class Plain(Action<string> note) : IDisposable
    {
        public void Dispose()
        {
            for (int turn = 0; turn < 10; turn++) { }
            note("Dispose ended");
        }
    }

    private sealed class Arrow(Action<string> note) : IDisposable
    {
        public void Dispose() => Close();
        private void Close()
        {
            for (int turn = 0; turn < 10; turn++) { }
            note("Dispose with an arrow ended");
        }
    }

    private sealed class Waits(Action<string> note) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync()
        {
            for (int turn = 0; turn < 10; turn++) await Task.Delay(1, StopSign.Token);
            note("DisposeAsync ended");
        }
    }

    private sealed class Shorter(Action<string> note) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync() => await CloseAsync("DisposeAsync with an arrow", note);
    }

    // Only the part is async here and in the next one, so only the part can be the cleanup.
    private sealed class Parts(Action<string> note) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() => DisposeAsyncCore();
        private async ValueTask DisposeAsyncCore() => await CloseAsync("DisposeAsyncCore with an arrow", note);
    }

    private sealed class Answers(Action<string> note) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() => new(DisposeAsyncCore().AsTask());
        private async ValueTask<bool> DisposeAsyncCore() => await CloseAsync("DisposeAsyncCore with a result", note);
    }

    private static async Task<bool> CloseAsync(string name, Action<string> note)
    {
        for (int turn = 0; turn < 10; turn++) await Task.Delay(1, StopSign.Token);
        note($"{name} ended");
        return true;
    }
}
