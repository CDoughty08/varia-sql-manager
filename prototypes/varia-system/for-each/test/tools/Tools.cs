using System;
using System.Collections.Generic;
using System.IO;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Varia.Proof.Contract;

namespace Varia.TestTools;

/// <summary>Writes one file. It is safe to repeat: the same step always writes the same file, and it appears whole.</summary>
[Tool("Write file")]
public sealed class WriteFile : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        string file = context.Setting<string>("file"), text = context.Setting<string>("text");
        if (context.Setting("refuse", false)) throw new InvalidOperationException($"{Path.GetFileName(file)} is refused.");
        context.Point("before it");
        string half = $"{file}.half";
        await using (StreamWriter writer = File.CreateText(half))
        {
            await writer.WriteAsync(text.AsMemory(0, text.Length / 2), stop);
            await writer.FlushAsync(stop);
            context.Point("half written");
            await writer.WriteAsync(text.AsMemory(text.Length / 2), stop);
        }
        context.Point("written under another name");
        File.Move(half, file, overwrite: true);
        context.Point("after it");
        return text.Length;
    }
}

/// <summary>Ends once as many of these steps run at the same time as it is told. If they never do, it fails.</summary>
[Tool("Meet")]
public sealed class Meet : IGraphStep
{
    private static int here;
    private static readonly TaskCompletionSource All = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        if (Interlocked.Increment(ref here) == context.Setting<int>("number")) All.SetResult();
        await All.Task.WaitAsync(TimeSpan.FromMinutes(1), stop);
        return null;
    }
}

[Tool("Nothing")]
public sealed class Nothing : IGraphStep
{
    public Task<object?> RunAsync(IStepContext context, CancellationToken stop) => Task.FromResult<object?>(null);
}

/// <summary>Breaks one rule of containers, as its setting says, when its first lane has ended. Lane: inside.</summary>
[Tool("Rule breaker")]
public sealed class RuleBreaker : IGraphContainer
{
    public Decision Decide(IMoment now)
    {
        if (now.Event is Started) return new(null, Start("inside", "1"), Start("inside", "2"));
        return now.Setting<string>("rule") switch
        {
            "same key" => new(null, Start("inside", "1")),
            "no such lane" => new(null, Start("outside", "1")),
            "hides a variable" => new(null, new StartLane("inside", "3", new Dictionary<string, object?> { ["outer"] = 1 })),
            "takes the name of a node" => new(null, new StartLane("inside", "3", new Dictionary<string, object?> { ["nothing"] = 1 })),
            "too early" => new(null, new Finish(Outcome.Succeeded)),
            "waits" => new(null),
            "two ends at once" => new(null, new Finish(Outcome.Succeeded), new Finish(Outcome.Failed)),
            "key is null" => new(null, Start("inside", null!)),
            "keys that are the same once saved" => new(null, Start("inside", "\uD800"), Start("inside", "\uD801")),
            "variables that are the same once saved" => new(null, new StartLane("inside", "3", new Dictionary<string, object?> { ["\uD800"] = 1, ["\uD801"] = 2 })),
            "list without a name" => new(null, new SaveList(null!, [1]), Start("inside", "3")),
            "lists that are the same once saved" => new(null, new SaveList("\uD800", [1]), new SaveList("\uD801", [1]), Start("inside", "3")),
            "same list" => new(null, new SaveList("one", [1]), new SaveList("one", [2]), Start("inside", "3")),
            "neither succeeded nor failed" => new(null, new Finish(Outcome.NotStarted)),
            "command of its own" => new(null, new Unknown()),
            "throws" => throw new InvalidOperationException("A mistake in the container."),
            _ => throw new JsonException()
        };
    }

    private static StartLane Start(string lane, string key) => new(lane, key, new Dictionary<string, object?>());

    private sealed record Unknown : Command;
}

/// <summary>A container whose object cannot be made.</summary>
[Tool("Broken container")]
public sealed class BrokenContainer : IGraphContainer
{
    public BrokenContainer() => throw new InvalidOperationException("It cannot be made.");
    public Decision Decide(IMoment now) => new(null);
}
