using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Varia.Proof.Contract;

namespace Varia.Loops;

/// <summary>
/// For each in a graph. Settings: in, item (the name of the variable), key, at-once, keep-going. Lane: each.
/// </summary>
[Tool("For each")]
public sealed class InGraph : IGraphContainer
{
    private const string List = "items";

    // The settings are part of it, because working them out again later could give another answer.
    public sealed record Progress(string Variable, int AtOnce, bool KeepGoing, int Count, int Next, int Running, int Failed);

    public Decision Decide(IMoment now)
    {
        if (now.Event is not LaneEnded ended) return Begin(now);
        Progress before = now.State<Progress>();
        return Continue(now, before with { Running = before.Running - 1, Failed = before.Failed + (ended.Outcome == Outcome.Failed ? 1 : 0) }, null);
    }

    private static Decision Begin(IMoment now)
    {
        string variable = now.Has("item") ? now.Setting<string>("item") : "item";
        List<Entry<JsonElement>> entries = Items.Of(now.Setting<JsonElement[]>("in"), now.Has("key") ? value => now.Setting<JsonElement>("key", (variable, value)) : null);
        int atOnce = Items.AtOnce(now.Has("at-once") ? now.Setting<int>("at-once") : 1);
        return Continue(now, new(variable, atOnce, now.Has("keep-going") && now.Setting<bool>("keep-going"), entries.Count, 0, 0, 0), entries);
    }

    /// <param name="fresh">The list, while it is not saved yet.</param>
    private static Decision Continue(IMoment now, Progress progress, List<Entry<JsonElement>>? fresh)
    {
        List<Command> commands = [];
        if (fresh is not null) commands.Add(new SaveList(List, fresh));
        for (; progress.Running < progress.AtOnce && progress.Next < progress.Count && (progress.KeepGoing || progress.Failed == 0); progress = progress with { Next = progress.Next + 1, Running = progress.Running + 1 })
        {
            Entry<JsonElement> entry = At(progress.Next);
            commands.Add(new StartLane("each", entry.Key, new Dictionary<string, object?> { [progress.Variable] = entry.Value }));
        }
        if (progress.Running == 0)
        {
            // The lanes were started in the order of the list, so the ones that ran are the first ones.
            Item[] items = [.. now.Ended.Select(lane => new Item(lane.Key, lane.Outcome, lane.Error, lane.Result)), .. Enumerable.Range(progress.Next, progress.Count - progress.Next).Select(place => new Item(At(place).Key, Outcome.NotStarted, null, null))];
            commands.Add(progress.Failed == 0 ? new Finish(Outcome.Succeeded, items) : new Finish(Outcome.Failed, items, Items.Failed(progress.Failed, progress.Count)));
        }
        return new(progress, commands);

        Entry<JsonElement> At(int place) => fresh is not null ? fresh[place] : now.Saved<Entry<JsonElement>>(List, place);
    }
}
