using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Varia.Proof.Extensions;

namespace Varia.Proof.DebugNodes;

/// <summary>The other end of the client's lines: standard input and output of this process.</summary>
public sealed class ClientLines
{
    private const int MostWaitingLines = 10_000;

    private readonly BlockingCollection<string> outgoing = new(MostWaitingLines);
    private readonly TaskCompletionSource started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TimeSpan silence;
    private volatile bool goOnWithout;
    private readonly FunctionMap[] maps;
    private readonly Thread writer;
    private long heard = Stopwatch.GetTimestamp();
    private int lost;

    /// <param name="silence">How long the client may say nothing. A living one says every second that it is there.</param>
    /// <param name="goOnWithout">Whether the Function goes on without pauses if the client is lost. Otherwise it is stopped.</param>
    public ClientLines(FunctionMap[] maps, DebugSettings settings, TimeSpan silence, bool goOnWithout, CancellationTokenSource stop)
    {
        (this.maps, this.silence, this.goOnWithout) = (maps, silence, goOnWithout);
        Debugger = new(settings, stop, Send, why => End(why, false));
        // Threads of their own, in the background: a client that does not read must not keep the process alive.
        writer = new(Write) { IsBackground = true };
        writer.Start();
        new Thread(Read) { IsBackground = true }.Start();
        new Thread(Watch) { IsBackground = true }.Start();
        Send(new() { Kind = "hello", Process = Environment.ProcessId, Functions = [.. maps.Select(map => map.Describe())] });
    }

    public NodeDebugger Debugger { get; }
    /// <summary>The client has said what to pause on, or is lost.</summary>
    public Task Started => started.Task;
    /// <summary>Why the Function goes on alone or was stopped, if the client did not ask for it.</summary>
    public string? Alone { get; private set; }

    public void Send(FromRun message)
    {
        // Also after the client has closed its end: it may still read how the Function ends.
        try { if (outgoing.TryAdd(Lines.Write(message))) return; }
        // The Function has just ended, and with it the last line. An answer to the client is too late.
        catch (InvalidOperationException) { return; }
        // The client does not read. It can do without a line of the log, but would never learn of a pause.
        if (message.Kind != "log") Task.Run(() => End("the client does not read", goOnWithout));
    }

    /// <summary>Gives the last lines a moment to leave.</summary>
    public void Finish(FromRun last)
    {
        Send(last);
        outgoing.CompleteAdding();
        writer.Join(TimeSpan.FromSeconds(2));
    }

    private void Write()
    {
        try
        {
            using Stream output = Console.OpenStandardOutput();
            foreach (string line in outgoing.GetConsumingEnumerable()) { output.Write(Encoding.UTF8.GetBytes(line + "\n")); output.Flush(); }
        }
        catch (IOException) { End("the client is gone", goOnWithout); }
    }

    private void Read()
    {
        try
        {
            using var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            while (input.ReadLine() is { } line) { Volatile.Write(ref heard, Stopwatch.GetTimestamp()); Do(Lines.Read<ToRun>(line)); }
        }
        // A line that is not a message ends the talk too, as nobody knows what the client wanted.
        catch (Exception error) when (error is IOException or JsonException) { }
        End("the client is gone", goOnWithout);
    }

    private void Watch()
    {
        while (Volatile.Read(ref lost) == 0)
        {
            Thread.Sleep(100);
            if (Stopwatch.GetElapsedTime(Volatile.Read(ref heard)) > silence) End("the client is silent", goOnWithout);
        }
    }

    private void End(string why, bool goOn)
    {
        if (Interlocked.Exchange(ref lost, 1) != 0) return;
        Alone = why;
        if (goOn) Debugger.Leave();
        else Debugger.StopAsync().GetAwaiter().GetResult();
        started.TrySetResult();
    }

    private void Do(ToRun message)
    {
        string? error = null;
        try
        {
            switch (message.Do)
            {
                case "here": return;
                case "start": started.TrySetResult(); break;
                case "pause" or "remove": error = SetPause(message); break;
                case "now": Debugger.PauseNow(); break;
                case "go": error = Debugger.Go(message.Flow, null); break;
                case "next" or "into" or "out": error = Debugger.Go(message.Flow, message.Do); break;
                case "set": error = Debugger.Change(message.Flow, message.Name!, message.Value!); break;
                // Not on this thread, which must go on reading while the Function cleans up.
                case "stop": Task.Run(async () => { await Debugger.StopAsync(); started.TrySetResult(); }); break;
                case "leave": goOnWithout = true; Debugger.Leave(); started.TrySetResult(); break;
                default: error = $"{message.Do} is not known."; break;
            }
        }
        catch (Exception failure) { error = failure.Message; }
        if (message.Id != 0) Send(new() { Kind = "answer", Answer = message.Id, Error = error });
    }

    private string? SetPause(ToRun message)
    {
        FunctionMap? map = maps.FirstOrDefault(one => one.Name == message.Function);
        int node = map is null ? -1 : Array.FindIndex(map.Nodes, one => one.Name == message.Node);
        if (node < 0) return $"There is no node {message.Function}/{message.Node}.";
        Func<object?[], bool>? when = null;
        if (message.Condition is not null)
        {
            // Compiled from C# by the client. It shares the types of this program.
            Extension condition = Extension.Load(message.Condition, shared: [typeof(FunctionMap).Assembly]);
            conditions.Add(condition);
            when = condition.Assembly.GetType("Condition")!.GetMethod("When")!.CreateDelegate<Func<object?[], bool>>();
        }
        Debugger.SetPause(map!, node, message.Do == "remove" ? null : new(when));
        return null;
    }

    // An extension must be kept as long as its code may run.
    private readonly List<Extension> conditions = [];
}
