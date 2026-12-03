using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The explorer.index.changed EVENT's sender (<see cref="IndexChangedNotifier"/>; docs/index-tiering-plan.md, Tiers: Index
/// changes are pushed): invalidated at once, attached and evicted coalesced per connection at most once every 500 ms, each list
/// capped at 64 and then truncated, a refused publish kept and sent again on the next tick, and publish never under its lock.
/// A clock of the checks' own drives every window, so nothing here waits on time but the one real-timer check.
/// </summary>
internal static class IndexChangedChecks
{
    public const string Argument = "--index-changed-checks";

    private sealed class Publisher
    {
        public readonly List<IndexChangedEvent> Sent = [];
        public bool Accept = true;
        public int Refused;
        public Action<IndexChangedEvent>? During;
        public Action<IndexChangedEvent>? Accepted;

        public bool Publish(object value)
        {
            var changed = (IndexChangedEvent)value;
            During?.Invoke(changed);
            if (!Accept) { Refused++; return false; }
            lock (Sent) Sent.Add(changed);
            Accepted?.Invoke(changed);
            return true;
        }
    }

    public static async Task RunAsync(Action<bool, string> check)
    {
        InvalidatedGoesAtOnce(check);
        AttachedAndEvictedCoalesce(check);
        ListsAreCappedAndTruncated(check);
        Utf8BudgetBoundsEventsAndInvalidatedDropsPendingAttached(check);
        RefusedEdgesWaitForTheTick(check);
        ForgetDropsTheConnection(check);
        PublishRunsOutsideTheLock(check);
        Payload(check);
        await RealTimerSendsCoalescedEdgeAsync(check);
        ServiceWiring(check);
    }

    private static void InvalidatedGoesAtOnce(Action<bool, string> check)
    {
        long now = 1_000;
        var publisher = new Publisher();
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        notifier.Invalidated("c1");
        notifier.Invalidated("c1");
        check(publisher.Sent is [{ Reason: "invalidated", ConnectionId: "c1", Sequence: 0 }, { Reason: "invalidated" }],
            "invalidated is sent at once, every time, never held for the 500 ms window");
        notifier.Tick();
        check(publisher.Sent.Count == 2, "a sent invalidated is not sent again at the next tick");
        notifier.Attached("c1", ["Sales"], null);
        notifier.Invalidated("c1");
        check(publisher.Sent.Count == 4 && publisher.Sent[3] is { Reason: "invalidated", Sequence: 1 },
            "invalidated carries the connection's attach sequence, and an attach just sent does not hold it back");
    }

    private static void AttachedAndEvictedCoalesce(Action<bool, string> check)
    {
        long now = 0;
        var publisher = new Publisher();
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        notifier.Attached("c1", ["A"], null);
        check(publisher.Sent is [{ Reason: "attached", Sequence: 1, Databases: ["A"] }] && notifier.Sequence("c1") == 1,
            "a connection's first attached goes at once with its sequence");
        now = 100;
        notifier.Attached("c1", ["B"], null);
        now = 200;
        notifier.Attached("c1", ["C", "B"], null);
        check(publisher.Sent.Count == 1 && notifier.Sequence("c1") == 3, "attaches within 500 ms of the last attached event wait, while the sequence still rises with each");
        // Evicted keeps a window of its own: the attached one just sent does not hold it.
        notifier.Evicted("c1", [("p", "d", "t1")]);
        check(publisher.Sent.Count == 2 && publisher.Sent[1] is { Reason: "evicted", Targets: [{ Project: "p", Dataset: "d", Name: "t1" }], Truncated: null },
            "evicted has a window of its own, apart from attached's");
        notifier.Attached("c2", ["X"], null);
        check(publisher.Sent.Count == 3 && publisher.Sent[2] is { ConnectionId: "c2", Sequence: 1 }, "each connection has its own window and sequence");
        now = 499;
        notifier.Tick();
        notifier.Evicted("c1", [("p", "d", "t2")]);
        notifier.Evicted("c1", [("p", "d", "t2"), ("p", "d", "t3")]);
        check(publisher.Sent.Count == 3, "nothing coalesced goes before its 500 ms are up");
        now = 500;
        notifier.Tick();
        check(publisher.Sent.Count == 4 && publisher.Sent[3] is { Reason: "attached", Sequence: 3, Databases: ["B", "C"], Truncated: null },
            "at 500 ms one attached event names every database attached meanwhile, once each, with the latest sequence");
        now = 700;
        notifier.Tick();
        check(publisher.Sent.Count == 5 && publisher.Sent[4] is { Reason: "evicted", Targets: [{ Name: "t2" }, { Name: "t3" }] },
            "the evicted window runs from its own last event, and its event names each target once");
        now = 5_000;
        notifier.Tick();
        check(publisher.Sent.Count == 5, "with nothing new, a tick sends nothing");
        notifier.Evicted("c1", []);
        check(publisher.Sent.Count == 5, "an eviction naming nothing, not truncated, sends nothing");
        notifier.Attached("c1", null, [("proj", "ds")]);
        check(publisher.Sent.Count == 6 && publisher.Sent[5] is { Reason: "attached", Databases: null, Datasets: [{ Project: "proj", Dataset: "ds" }], Sequence: 4 },
            "a BigQuery attach names datasets with their projects, and no databases");
    }

    private static void ListsAreCappedAndTruncated(Action<bool, string> check)
    {
        long now = 0;
        var publisher = new Publisher();
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        notifier.Attached("c1", Enumerable.Range(0, 70).Select(i => "db" + i), null);
        check(publisher.Sent is [{ Truncated: true, Databases.Count: IndexChangedNotifier.MaxItems }] && publisher.Sent[0].Databases![63] == "db63",
            "an attach of more than 64 databases names the first 64 and is marked truncated");
        notifier.Evicted("c1", Enumerable.Range(0, 64).Select(i => ("p", "d", "t" + i)));
        check(publisher.Sent[1] is { Truncated: null, Targets.Count: 64 }, "exactly 64 targets are not truncated");
        now = 1_000;
        notifier.Evicted("c1", [("p", "d", "t")], truncated: true);
        check(publisher.Sent[2] is { Reason: "evicted", Truncated: true, Targets.Count: 1 }, "an eviction the index says was truncated is marked so");
        now = 2_000;
        notifier.Evicted("c1", [], truncated: true);
        check(publisher.Sent[3] is { Reason: "evicted", Truncated: true, Targets.Count: 0 }, "a truncated eviction naming nothing still goes, so the renderer un-records every target");
        now = 3_000;
        notifier.Evicted("c1", [("p", "d", new string('n', IndexChangedNotifier.MaxNameChars + 1)), ("", "d", "t"), ("p", "d", "ok")]);
        check(publisher.Sent[4] is { Truncated: true, Targets: [{ Name: "ok" }] }, "a target past main's bounds is not sent: the event is marked truncated instead of failing main's schema");
        now = 4_000;
        notifier.Attached("c1", [new string('d', IndexChangedNotifier.MaxDatabaseChars + 1)], [("p", new string('s', IndexChangedNotifier.MaxDatasetChars + 1))]);
        check(publisher.Sent[5] is { Reason: "attached", Truncated: true, Databases: null, Datasets: null }, "a database or dataset past main's bounds marks the attach truncated");
        // Coalesced attaches past the cap are truncated too.
        now = 10_000;
        notifier.Attached("c2", ["first"], null);
        for (var i = 0; i < 70; i++) notifier.Attached("c2", ["more" + i], null);
        now = 10_500;
        notifier.Tick();
        check(publisher.Sent[^1] is { ConnectionId: "c2", Truncated: true, Databases.Count: 64, Sequence: 71 }, "coalesced attaches past 64 databases are truncated");
    }

    private static void RefusedEdgesWaitForTheTick(Action<bool, string> check)
    {
        long now = 0;
        var publisher = new Publisher { Accept = false };
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        notifier.Invalidated("c1");
        check(publisher.Sent.Count == 0 && publisher.Refused == 1, "a refused invalidated is not sent");
        notifier.Tick();
        check(publisher.Sent.Count == 0 && publisher.Refused == 2, "the next tick offers it again while the control lane still refuses");
        // Sticky: what arrives while it waits does not replace it, and it still goes first.
        notifier.Attached("c1", ["A"], null);
        notifier.Evicted("c1", [("p", "d", "t1")]);
        publisher.Refused = 0;
        publisher.Accept = true;
        notifier.Tick();
        check(publisher.Sent is [{ Reason: "invalidated" }, { Reason: "attached", Databases: ["A"] }, { Reason: "evicted", Targets: [{ Name: "t1" }] }],
            "once the lane accepts, the sticky invalidated goes first, then the attach and the eviction that waited behind it");
        notifier.Tick();
        check(publisher.Sent.Count == 3, "an edge is cleared once accepted, and never sent twice");
        // A refused attach keeps its names, and merges with what arrives before the retry.
        now = 1_000;
        publisher.Accept = false;
        notifier.Attached("c1", ["B"], null);
        notifier.Attached("c1", ["C"], null);
        check(publisher.Sent.Count == 3, "a refused attach waits");
        publisher.Accept = true;
        notifier.Tick();
        check(publisher.Sent.Count == 4 && publisher.Sent[3] is { Reason: "attached", Databases: ["B", "C"], Sequence: 3 },
            "the retried attach names what it held and what came meanwhile, with the current sequence");
        // Refused part way: what was accepted stays sent, the rest waits.
        now = 2_000;
        var calls = 0;
        publisher.During = _ => publisher.Accept = ++calls == 1;
        notifier.Invalidated("c2");
        notifier.Invalidated("c3");
        var accepted = publisher.Sent.Count;
        publisher.During = null;
        publisher.Accept = true;
        notifier.Tick();
        check(publisher.Sent.Count == accepted + 1 && publisher.Sent.Count(item => item.Reason == "invalidated" && item.ConnectionId is "c2" or "c3") == 2,
            "after a refusal part way, the next tick sends only the edges still unsent");
        // A refused truncated eviction stays truncated.
        now = 3_000;
        publisher.Accept = false;
        notifier.Evicted("c1", [("p", "d", "x")], truncated: true);
        publisher.Accept = true;
        notifier.Tick();
        check(publisher.Sent[^1] is { Reason: "evicted", Truncated: true, Targets: [{ Name: "x" }] }, "a refused eviction keeps its truncated mark");
        // A publish that throws is a refusal, not a lost edge or a dead timer.
        publisher.During = _ => throw new InvalidOperationException("boom");
        notifier.Invalidated("c4");
        publisher.During = null;
        notifier.Tick();
        check(publisher.Sent[^1] is { Reason: "invalidated", ConnectionId: "c4" }, "a publish that throws keeps the edge for the next tick");
    }

    private static void ForgetDropsTheConnection(Action<bool, string> check)
    {
        long now = 0;
        var publisher = new Publisher();
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        notifier.Attached("c1", ["A"], null);
        notifier.Attached("c1", ["B"], null);
        publisher.Accept = false;
        notifier.Invalidated("c1");
        notifier.Forget("c1");
        publisher.Accept = true;
        now = 1_000;
        notifier.Tick();
        check(publisher.Sent.Count == 1 && notifier.Connections == 0 && notifier.Sequence("c1") == 0,
            "a disconnect forgets the connection's unsent edges, its window and its sequence");
        // A refusal racing a disconnect does not bring the connection back.
        publisher.During = _ => notifier.Forget("c2");
        publisher.Accept = false;
        notifier.Invalidated("c2");
        check(notifier.Connections == 0, "an edge refused after its connection was forgotten is dropped, not restored");
    }

    private static void PublishRunsOutsideTheLock(Action<bool, string> check)
    {
        long now = 0;
        var publisher = new Publisher();
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        var otherThread = false;
        var reentered = false;
        publisher.During = changed =>
        {
            if (changed.Reason != "invalidated") return;
            // Another thread reads the notifier while publish runs: it would wait forever were publish under the notifier's lock.
            otherThread = Task.Run(() => notifier.Sequence("c1")).Wait(TimeSpan.FromSeconds(10));
            if (reentered) return;
            reentered = true;
            // A call from inside publish (an outbound path that reports back) is sent by the sender already running.
            notifier.Attached("c1", ["A"], null);
        };
        notifier.Invalidated("c1");
        check(otherThread, "publish runs outside the notifier's lock: another thread is not held while it runs");
        check(publisher.Sent is [{ Reason: "invalidated" }, { Reason: "attached", Databases: ["A"] }], "a call made during publish is sent by the running sender, after the edge it was made during");
        // Many threads at once: every edge is sent exactly once, in no deadlock.
        publisher.During = null;
        publisher.Sent.Clear();
        Parallel.For(0, 200, i => notifier.Invalidated("p" + (i % 20)));
        notifier.Tick();
        check(publisher.Sent.Count is >= 20 and <= 200 && publisher.Sent.Select(item => item.ConnectionId).Distinct().Count() == 20,
            "concurrent invalidations from many threads all reach publish, none lost");
    }

    private static void Payload(Action<bool, string> check)
    {
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        check(JsonSerializer.Serialize(new IndexChangedEvent("c1", "invalidated", 0), json) == "{\"type\":\"explorer.index.changed\",\"connectionId\":\"c1\",\"reason\":\"invalidated\",\"sequence\":0}",
            "an invalidated event carries its type first and leaves out the lists and truncated");
        check(JsonSerializer.Serialize(new IndexChangedEvent("c1", "evicted", 2, Targets: [new("p", "d", "t")], Truncated: true), json)
            == "{\"type\":\"explorer.index.changed\",\"connectionId\":\"c1\",\"reason\":\"evicted\",\"sequence\":2,\"targets\":[{\"project\":\"p\",\"dataset\":\"d\",\"name\":\"t\"}],\"truncated\":true}",
            "an evicted event names its targets and says truncated only when it is");
        check(JsonSerializer.Serialize(new IndexChangedEvent("c1", "attached", 1, Databases: ["A"], Datasets: [new("p", "d")]), json)
            == "{\"type\":\"explorer.index.changed\",\"connectionId\":\"c1\",\"reason\":\"attached\",\"sequence\":1,\"databases\":[\"A\"],\"datasets\":[{\"project\":\"p\",\"dataset\":\"d\"}]}",
            "an attached event names databases and datasets in main's shape");
    }

    private static async Task RealTimerSendsCoalescedEdgeAsync(Action<bool, string> check)
    {
        var second = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var publisher = new Publisher();
        publisher.Accepted = changed => { if (changed.Sequence == 2) second.TrySetResult(); };
        using var notifier = new IndexChangedNotifier(publisher.Publish);
        notifier.Attached("c1", ["A"], null);
        notifier.Attached("c1", ["B"], null);
        // No tick: the notifier's own timer sends the coalesced edge once its window is up (generous: a loaded runner).
        var sent = await Task.WhenAny(second.Task, Task.Delay(TimeSpan.FromSeconds(30))) == second.Task;
        check(sent && publisher.Sent is [{ Sequence: 1 }, { Sequence: 2, Databases: ["B"] }], "without a tick, the product's timer sends a coalesced attach once its 500 ms are up");
    }

    private static void ServiceWiring(Action<bool, string> check)
    {
        var events = new List<object>();
        using var service = new SqlService(publish: value => { lock (events) events.Add(value); return true; });
        check(ReferenceEquals(service.Search.IndexChanges, service.IndexChanges), "SqlService hands the index its explorer.index.changed sender");
        service.IndexChanges.Invalidated("11111111-1111-4111-8111-111111111111");
        lock (events) check(events.OfType<IndexChangedEvent>().Any(item => item.Reason == "invalidated"), "the service's sender publishes through the backend's global event path");
    }

    private static void Utf8BudgetBoundsEventsAndInvalidatedDropsPendingAttached(Action<bool, string> check)
    {
        // 1. 64 max-length 3-byte Unicode targets (~400 KiB raw) are capped by the UTF-8 byte budget so the MessagePack body
        //    never exceeds ProtocolLimits.EventBody (256 KiB) and never head-of-line blocks Publish.
        long now = 0;
        var publisher = new Publisher();
        using var notifier = new IndexChangedNotifier(publisher.Publish, () => now);
        var unicodeProject = new string('あ', 100);
        var unicodeDataset = new string('い', 1000);
        var targets = Enumerable.Range(0, 64).Select(i => (unicodeProject, unicodeDataset, new string('う', 990) + i.ToString("D4"))).ToList();
        notifier.Evicted("c-uni", targets);
        var sent = publisher.Sent.Single();
        var encoded = JsonBridge.Encode(sent, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        check(sent.Truncated == true && sent.Targets is { Count: > 0 and < 64 } && encoded.Length <= ProtocolLimits.EventBody,
            $"Unicode 64-item eviction is truncated within UTF-8 budget so encoded body ({encoded.Length} B) fits EventBody ({ProtocolLimits.EventBody} B)");

        // Refusal + restore merges more Unicode targets without exceeding the byte budget either.
        now = 1_000;
        publisher.Accept = false;
        notifier.Evicted("c-uni", targets.Take(20));
        notifier.Evicted("c-uni", targets.Skip(20));
        publisher.Accept = true;
        notifier.Tick();
        var restored = publisher.Sent[^1];
        var restoredBody = JsonBridge.Encode(restored, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        check(restored.Truncated == true && restoredBody.Length <= ProtocolLimits.EventBody,
            $"restored Unicode eviction stays truncated within EventBody ({restoredBody.Length} B)");

        // 2. Invalidated discards any prior coalesced attached edge so stale pre-Clear attaches never arrive after invalidated.
        now = 2_000;
        publisher.Sent.Clear();
        notifier.Attached("c-inv", ["dbA"], null);
        now = 2_100;
        notifier.Attached("c-inv", ["dbB"], null); // coalesced (due at 2500)
        now = 2_200;
        notifier.Invalidated("c-inv");
        now = 3_000;
        notifier.Tick();
        check(publisher.Sent is [{ Reason: "attached", Databases: ["dbA"] }, { Reason: "invalidated" }],
            $"pre-invalidation coalesced attached edge is discarded by Invalidated (sent={string.Join(",", publisher.Sent.Select(e => e.Reason))})");

        // Post-invalidation Attached queued while Invalidated awaits retry still sends after Invalidated.
        now = 4_000;
        publisher.Sent.Clear();
        publisher.Accept = false;
        notifier.Invalidated("c-inv");
        notifier.Attached("c-inv", ["dbAfter"], null);
        publisher.Accept = true;
        notifier.Tick();
        check(publisher.Sent is [{ Reason: "invalidated" }, { Reason: "attached", Databases: ["dbAfter"] }],
            "post-invalidation attached edge sends after invalidated once Publish accepts again");
    }
}
