using System.Diagnostics;
using System.Reflection;
using System.Text;
using Varia.Proof.Extensions;

namespace Varia.Proof.DebugNodes;

/// <summary>One debug session: starts a Function in a process of its own and talks to it over its standard input and output.</summary>
public sealed class Session : IAsyncDisposable
{
    private readonly Process process;
    private readonly Lock guard = new();
    private readonly Dictionary<int, FromRun> paused = [];
    private readonly List<string> log = [];
    private readonly Dictionary<int, TaskCompletionSource<string?>> questions = [];
    private readonly CancellationTokenSource over = new();
    private readonly string work = Directory.CreateTempSubdirectory("varia-debug-nodes-").FullName;
    private TaskCompletionSource changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Task reading;
    private int lastId;
    private Task<bool>? leaving;

    private const string Ended = "The Function has ended.";

    /// <summary>For tests: a Function that does not end after its client left is ended by force. The terminal client never does that.</summary>
    public static bool KillLeftovers { get; set; }

    /// <summary>The Function's program, built with stop points.</summary>
    public static string ProgramPath { get; } = Path.GetFullPath(typeof(Session).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(one => one.Key == "With").Value!);

    /// <param name="arguments">After "run": the Function and its options.</param>
    /// <param name="quiet">Never say that the client is there, as one that hangs.</param>
    /// <param name="deaf">Never read what the Function says.</param>
    public Session(IEnumerable<string> arguments, bool quiet = false, bool deaf = false)
    {
        process = Process.Start(new ProcessStartInfo(Compiler.DotNet, [ProgramPath, "run", .. arguments, "--client"])
        {
            RedirectStandardInput = true, RedirectStandardOutput = true, StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
            // Apart from the terminal. Otherwise its Ctrl+C would end the Function too, without its cleanup.
            StartDetached = true
        })!;
        reading = deaf ? Task.CompletedTask : Task.Run(ReadAsync);
        if (!quiet) _ = Task.Run(SayHereAsync);
    }

    /// <summary>Called for each message, in order.</summary>
    public event Action<FromRun>? Heard;
    public FunctionInfo[] Functions { get; private set; } = [];
    public int ProcessId => process.Id;
    public FromRun? Finished { get; private set; }
    /// <summary>The process has ended, or its output has.</summary>
    public bool Gone { get; private set; }
    public FromRun[] Paused { get { lock (guard) return [.. paused.Values.OrderBy(one => one.Flow)]; } }
    public string[] Log { get { lock (guard) return [.. log]; } }

    /// <summary>Waits until something is true. Looks again after each message.</summary>
    public async Task UntilAsync(Func<Session, bool> met, string what, int seconds = 60)
    {
        using var late = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        while (true)
        {
            Task next;
            lock (guard) next = changed.Task;
            if (met(this)) return;
            if (Gone) throw new InvalidOperationException($"The Function ended before {what}. {Finished?.Text}");
            try { await next.WaitAsync(late.Token); }
            catch (OperationCanceledException) { throw new TimeoutException($"Not within {seconds} seconds: {what}. Paused: {string.Join(", ", Paused.Select(one => $"{one.Calls![0].Item} {one.Calls[0].Node}"))}"); }
        }
    }

    /// <summary>Waits for a pause or for the end, and returns the pause.</summary>
    public async Task<FromRun?> PausedAsync()
    {
        await UntilAsync(session => session.Paused.Length > 0 || session.Finished is not null, "a pause");
        return Paused.FirstOrDefault();
    }

    public Task ReadyAsync() => UntilAsync(session => session.Functions.Length > 0, "hello");

    /// <summary>Asks and waits for the answer. Returns an error text, or null.</summary>
    public async Task<string?> AskAsync(ToRun message)
    {
        var answer = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        int id = Interlocked.Increment(ref lastId);
        lock (guard) { if (Finished is not null || Gone) return Ended; questions.Add(id, answer); }
        Send(message with { Id = id });
        return await answer.Task.WaitAsync(TimeSpan.FromSeconds(30));
    }

    /// <summary>Goes on or a step further. It is no longer paused from here on, so the next pause is a new one.</summary>
    public void Go(string how = "go", int flow = 0)
    {
        lock (guard) if (flow == 0) paused.Clear(); else paused.Remove(flow);
        Send(new() { Do = how, Flow = flow });
    }

    public void Send(ToRun message) => SendLine(Lines.Write(message));

    public void SendLine(string line)
    {
        try { lock (process) { process.StandardInput.Write(line + "\n"); process.StandardInput.Flush(); } }
        // The Function ended meanwhile, or this client is leaving.
        catch (Exception error) when (error is IOException or ObjectDisposedException) { }
    }

    /// <summary>Sets a pause, with a condition in C# if there is one. Returns an error text, or null.</summary>
    public async Task<string?> PauseAtAsync(string function, string node, string? condition = null)
    {
        string? folder = null;
        if (condition is not null)
        {
            NodeInfo? known = Functions.FirstOrDefault(one => one.Name == function)?.Nodes.FirstOrDefault(one => one.Name == node);
            if (known is null) return $"There is no node {function}/{node}.";
            string source = Path.Combine(work, $"condition-{Interlocked.Increment(ref lastId)}.cs");
            folder = Path.ChangeExtension(source, null);
            // Each value of the node is a variable with its own type, so the condition is ordinary C#.
            await File.WriteAllTextAsync(source, $$"""
                using System;
                using System.Linq;
                using Varia.Proof.DebugNodes;
                public static class Condition
                {
                    public static bool When(object[] values)
                    {
                        {{string.Join(" ", known.Variables.Select((one, index) => $"{one.FullType} {one.Name} = ({one.FullType})values[{index}];"))}}
                #line 1 "condition"
                        return ({{condition}});
                    }
                }
                """);
            CompileResult made = await Compiler.CompileAsync(new() { Name = "Condition", Sources = [source], Output = folder, Shared = [ProgramPath] });
            if (!made.Succeeded) return string.Join(Environment.NewLine, made.Errors);
        }
        return await AskAsync(new() { Do = "pause", Function = function, Node = node, Condition = folder });
    }

    /// <summary>Waits until the process has ended.</summary>
    public async Task EndedAsync() => await process.WaitForExitAsync(new CancellationTokenSource(TimeSpan.FromSeconds(90)).Token);

    private async Task ReadAsync()
    {
        while (await process.StandardOutput.ReadLineAsync() is { } line)
        {
            FromRun message = Lines.Read<FromRun>(line);
            lock (guard)
            {
                switch (message.Kind)
                {
                    case "hello": Functions = message.Functions!; break;
                    case "paused": paused.Add(message.Flow, message); break;
                    case "log": log.Add(message.Text!); break;
                    case "answer": if (questions.Remove(message.Answer, out var question)) question.TrySetResult(message.Error); break;
                    case "finished": Finished = message; paused.Clear(); NoMoreAnswers(); break;
                }
                Heard?.Invoke(message);
            }
            Changed();
        }
        lock (guard) { Gone = true; NoMoreAnswers(); }
        Changed();
    }

    // The Function may end before it has answered the last question. Called within the lock.
    private void NoMoreAnswers()
    {
        foreach (TaskCompletionSource<string?> question in questions.Values) question.TrySetResult(Ended);
        questions.Clear();
    }

    private void Changed()
    {
        lock (guard) { TaskCompletionSource now = changed; changed = new(TaskCreationOptions.RunContinuationsAsynchronously); now.TrySetResult(); }
    }

    private async Task SayHereAsync()
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        try { while (await timer.WaitForNextTickAsync(over.Token)) Send(new() { Do = "here" }); }
        catch (OperationCanceledException) { }
    }

    /// <summary>Ends the talk without ending the process: the Function sees that the client is gone, and stops and cleans up or goes on, as it was started.</summary>
    /// <returns>Whether the Function ended within ten seconds.</returns>
    public Task<bool> LeaveAsync() => leaving ??= LeaveWithinAsync(TimeSpan.FromSeconds(10));

    private async Task<bool> LeaveWithinAsync(TimeSpan time)
    {
        await over.CancelAsync();
        try { lock (process) process.StandardInput.Close(); }
        catch (IOException) { }
        using var late = new CancellationTokenSource(time);
        try { await process.WaitForExitAsync(late.Token); await reading; return true; }
        catch (OperationCanceledException) { return false; }
    }

    public async ValueTask DisposeAsync()
    {
        if (!await LeaveAsync() && KillLeftovers) { process.Kill(); await process.WaitForExitAsync(); }
        process.Dispose();
        try { Directory.Delete(work, recursive: true); }
        // On Windows a loaded condition can be in use for another moment. It is in the folder for temporary files.
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
