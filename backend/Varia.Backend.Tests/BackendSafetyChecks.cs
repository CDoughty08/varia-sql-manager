using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Apache.Arrow;
using Apache.Arrow.Ipc;
using Apache.Arrow.Types;
using Google.Apis.Auth.OAuth2;
using Google.Apis.Bigquery.v2.Data;
using Google.Apis.Http;
using BqTable = Google.Apis.Bigquery.v2.Data.Table;
using Varia.Backend.Actions;
using Varia.Backend.Activity;
using Varia.Backend.BigQuery;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;
using Varia.Backend.Results;
using Varia.Backend.Scripting;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline regressions for backend cancellation, shutdown draining, BigQuery safety, concurrency, and identifier
/// preservation (H4, H5, H6, H7, H10, H49, H50, M12, M44, M45, M46, M50). Every check runs without external I/O or
/// machine-load dependence (<see cref="CheckStores.Unprobed"/>) and coordinates strictly on signals, never fixed sleeps.
/// </summary>
internal static class BackendSafetyChecks
{
    public const string Argument = "--backend-safety-checks";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await CancelledResultMutationsAsync(check);
        await BrokenStdoutRunsShutdownAsync(check);
        await PinnedCredentialTokenRefreshAsync(check);
        await BigQueryDdlAndBulkCancelOnDisconnectAsync(check);
        IdentifierPreservation(check);
        await BigQueryPropertiesCancellationAsync(check);
        await BigQuerySweepDisposalSafetyAsync(check);
        await ServerDiscoveryCancellationAsync(check);
        BigQueryJsonValidation(check);
        await BigQuerySessionConcurrencyAsync(check);
        DemotedRemoteResultRejectsSearchMemo(check);
        ActivityDetailsCpuSumUsesBigInt(check);
    }

    // --- H4: Cancelled / timed-out / unsent results.view, results.distinct, ValueListSnapshot, results.identify ---

    private sealed class HeldMutationDispatcher(SqlService service, string heldMethod) : IRequestDispatcher
    {
        public TaskCompletionSource Returned { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public IReadOnlyList<string> Methods => service.Methods;
        public RequestLane LaneOf(string method) => service.LaneOf(method);
        public bool AnswersStop(string method) => service.AnswersStop(method);
        public bool Sensitive(string method) => service.Sensitive(method);
        public (long GlobalBytes, long QueryBytes) ResultBudget => service.ResultBudget;

        public async Task<object> DispatchAsync(string method, JsonElement parameters, JsonSerializerOptions json, RequestContext? context)
        {
            var answer = await service.DispatchAsync(method, parameters, json, context);
            if (method == heldMethod)
            {
                Returned.TrySetResult();
                await Release.Task;
            }
            return answer;
        }

        public void CancelAll() => service.CancelAll();
        public void DrainCommitted() => service.DrainCommitted();
        public void Dispose() { }
    }

    private static ResultSetBuffer SeedRows(ResultStore store, int count)
    {
        var budget = new QueryBudget(Guid.NewGuid().ToString());
        var set = store.Open(budget, 0, 1, 1, "rows",
            [new("id", "int", "text", Nullable: false), new("label", "nvarchar", "text", Nullable: false)],
            [WireKind.Text, WireKind.Text])!;
        for (var i = 0; i < count; i++)
        {
            set.CountRow();
            var row = set.BeginRow()!;
            row.AppendText(i.ToString(System.Globalization.CultureInfo.InvariantCulture));
            row.AppendText("row-" + (i % 17));
            set.TryCommitRow(0);
        }
        set.Complete();
        return set;
    }

    private static ResultSetBuffer SeedValueList(ResultStore store, uint sourceResultId, int count)
    {
        var budget = new QueryBudget(Guid.NewGuid().ToString());
        var set = store.Open(budget, 0, 1, 1, "rows",
            [new("v", "STRING", "text", Nullable: true), new("n", "INT64", "text", Nullable: false), new("r", "INT64", "text", Nullable: false), new("k", "BOOL", "text", Nullable: false)],
            [WireKind.Text, WireKind.Text, WireKind.Text, WireKind.Text], derived: true)!;
        for (var i = 0; i < count; i++)
        {
            set.CountRow();
            var row = set.BeginRow()!;
            row.AppendText("val-" + i);
            row.AppendText("5");
            row.AppendText(i.ToString(System.Globalization.CultureInfo.InvariantCulture));
            row.AppendText("true");
            set.TryCommitRow(0);
        }
        set.Complete();
        set.ValueList = new RemoteValueList(new TableReference { ProjectId = "p", DatasetId = "d", TableId = "t" }, sourceResultId, 0, count, Capped: false);
        return set;
    }

    private static async Task CancelledResultMutationsAsync(Action<bool, string> check)
    {
        // H4a: results.view cancelled after ViewAsync returned (before TrySettle) preserves args.Replaces and leaks 0 bytes.
        {
            var store = CheckStores.Unprobed();
            using var service = new SqlService(store);
            var set = SeedRows(store, 200);
            var first = (ResultsViewResult)await service.DispatchAsync("results.view",
                JsonSerializer.SerializeToElement(new ResultsViewArgs(set.ResultId, [new ViewSortArgs(0, false, "value")]), HostChecks.Json), HostChecks.Json);
            var beforeBytes = store.UsedBytes;

            var held = new HeldMutationDispatcher(service, "results.view");
            using var host = new HostHarness(dispatcher: () => held);
            host.Hello();
            host.Request(1, "results.view", new ResultsViewArgs(set.ResultId, [new ViewSortArgs(0, true, "value")], Replaces: first.ViewId));
            await held.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
            // Active view is still intact before settlement.
            var aliveWhilePending = store.FindView(set.ResultId, first.ViewId) is not null;
            host.Send(FrameKind.Cancel, 1, 1, []);
            var cancelReply = host.Next(FrameKind.Response);
            held.Release.TrySetResult();
            var settled = SpinWait.SpinUntil(() => store.ViewCount == 1 && store.UsedBytes == beforeBytes, 15000);
            var keptOriginal = store.FindView(set.ResultId, first.ViewId) is not null;
            check(aliveWhilePending && cancelReply is not null && settled && keptOriginal,
                $"H4: late-cancelled results.view preserves args.Replaces and releases orphan view budget (alivePending={aliveWhilePending}, kept={keptOriginal}, views={store.ViewCount}, bytes={store.UsedBytes}/{beforeBytes})");

            // Normal non-cancelled results.view with args.Replaces commits and drops the replaced view.
            var committed = new HeldMutationDispatcher(service, "results.view");
            using var commitHost = new HostHarness(dispatcher: () => committed);
            commitHost.Hello();
            commitHost.Request(2, "results.view", new ResultsViewArgs(set.ResultId, [new ViewSortArgs(1, true, "value")], Replaces: first.ViewId));
            await committed.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
            committed.Release.TrySetResult();
            var okReply = commitHost.Next(FrameKind.Response);
            var replacedGone = SpinWait.SpinUntil(() => store.FindView(set.ResultId, first.ViewId) is null && store.ViewCount == 1, 15000);
            check(okReply is not null && replacedGone,
                $"H4: committed results.view closes args.Replaces after TrySettle (views={store.ViewCount})");

            // Unsent results.view (RESPONSE_TOO_LARGE via tiny MaxFrameBytes) preserves args.Replaces and leaks 0 bytes.
            var activeId = ((ResultsViewResult)await service.DispatchAsync("results.view",
                JsonSerializer.SerializeToElement(new ResultsViewArgs(set.ResultId, [new ViewSortArgs(0, false, "value")]), HostChecks.Json), HostChecks.Json)).ViewId;
            var beforeUnsent = store.UsedBytes;
            var viewsBeforeUnsent = store.ViewCount;
            using var tinyHost = new HostHarness(dispatcher: () => new HeldMutationDispatcher(service, "none"));
            tinyHost.Send(FrameKind.Hello, 0, 0, JsonBridge.Encode(new { Versions = new[] { 2, 2 }, Generation = 1, MaxFrameBytes = 16 }, HostChecks.Json));
            _ = tinyHost.Next(FrameKind.Hello);
            tinyHost.Request(3, "results.view", new ResultsViewArgs(set.ResultId, [new ViewSortArgs(0, true, "value")], Replaces: activeId));
            var errReply = tinyHost.Next(FrameKind.Response);
            var unsentClean = SpinWait.SpinUntil(() => store.ViewCount == viewsBeforeUnsent && store.UsedBytes == beforeUnsent, 15000);
            check(errReply is not null && unsentClean && store.FindView(set.ResultId, activeId) is not null,
                $"H4: unsent results.view preserves args.Replaces and releases orphan view budget (views={store.ViewCount}/{viewsBeforeUnsent}, bytes={store.UsedBytes}/{beforeUnsent})");

            // At MaxViewsPerResult without args.Replaces, late-cancelled results.view must not evict any existing view.
            var fullStore = CheckStores.Unprobed();
            using var fullService = new SqlService(fullStore);
            var fullSet = SeedRows(fullStore, 120);
            var activeIds = new List<uint>();
            for (var i = 0; i < ResultStore.MaxViewsPerResult; i++)
            {
                var v = (ResultsViewResult)await fullService.DispatchAsync("results.view",
                    JsonSerializer.SerializeToElement(new ResultsViewArgs(fullSet.ResultId, [new ViewSortArgs(i % 2, (i & 1) == 0, "value")]), HostChecks.Json), HostChecks.Json);
                activeIds.Add(v.ViewId);
            }
            var bytesAtCap = fullStore.UsedBytes;
            var capHeld = new HeldMutationDispatcher(fullService, "results.view");
            using (var capHost = new HostHarness(dispatcher: () => capHeld))
            {
                capHost.Hello();
                capHost.Request(1, "results.view", new ResultsViewArgs(fullSet.ResultId, [new ViewSortArgs(0, true, "value")]));
                await capHeld.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
                capHost.Send(FrameKind.Cancel, 1, 1, []);
                _ = capHost.Next(FrameKind.Response);
                capHeld.Release.TrySetResult();
            }
            var allPreserved = SpinWait.SpinUntil(() => fullStore.ViewCount == ResultStore.MaxViewsPerResult && fullStore.UsedBytes == bytesAtCap, 15000)
                && activeIds.All(id => fullStore.FindView(fullSet.ResultId, id) is not null);
            check(allPreserved,
                $"H4: late-cancelled results.view at MaxViewsPerResult preserves all {ResultStore.MaxViewsPerResult} active views and returns budget (views={fullStore.ViewCount}, bytes={fullStore.UsedBytes}/{bytesAtCap})");

            // A committed results.view at MaxViewsPerResult trims the oldest view once TrySettle wins.
            var capCommit = new HeldMutationDispatcher(fullService, "results.view");
            using (var capCommitHost = new HostHarness(dispatcher: () => capCommit))
            {
                capCommitHost.Hello();
                capCommitHost.Request(2, "results.view", new ResultsViewArgs(fullSet.ResultId, [new ViewSortArgs(1, false, "value")]));
                await capCommit.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
                capCommit.Release.TrySetResult();
                var committedReply = capCommitHost.Next(FrameKind.Response);
                var trimmed = SpinWait.SpinUntil(() => fullStore.ViewCount == ResultStore.MaxViewsPerResult && fullStore.FindView(fullSet.ResultId, activeIds[0]) is null, 15000);
                check(committedReply is not null && trimmed && activeIds.Skip(1).All(id => fullStore.FindView(fullSet.ResultId, id) is not null),
                    $"H4: committed results.view at MaxViewsPerResult trims oldest view after TrySettle (views={fullStore.ViewCount})");
            }
        }

        // H4b: results.distinct (regular AND BigQuery ValueListSnapshot) dropped on late cancel leaks 0 snapshots & 0 bytes.
        {
            var store = CheckStores.Unprobed();
            using var service = new SqlService(store);
            var set = SeedRows(store, 100);
            var valueList = SeedValueList(store, set.ResultId, 40);
            var beforeBytes = store.UsedBytes;

            foreach (var (targetId, label) in new[] { (set.ResultId, "stored"), (valueList.ResultId, "valueList") })
            {
                var held = new HeldMutationDispatcher(service, "results.distinct");
                using var host = new HostHarness(dispatcher: () => held);
                host.Hello();
                host.Request(1, "results.distinct", new ResultsDistinctArgs(targetId, 0));
                await held.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
                host.Send(FrameKind.Cancel, 1, 1, []);
                var cancelReply = host.Next(FrameKind.Response);
                held.Release.TrySetResult();
                var cleaned = SpinWait.SpinUntil(() => store.SnapshotCount == 0 && store.UsedBytes == beforeBytes, 15000);
                check(cancelReply is not null && cleaned,
                    $"H4: late-cancelled results.distinct ({label}) drops orphaned snapshot and returns budget (snaps={store.SnapshotCount}, bytes={store.UsedBytes}/{beforeBytes})");
            }
        }

        // H4c: results.identify cancelled after build (before TrySettle) preserves prior identity and leaks 0 bytes.
        {
            var store = CheckStores.Unprobed();
            using var service = new SqlService(store);
            var set = SeedRows(store, 150);
            await service.DispatchAsync("results.identify",
                JsonSerializer.SerializeToElement(new ResultsIdentifyArgs(set.ResultId, "column", 0), HostChecks.Json), HostChecks.Json);
            var original = store.FindIdentity(set.ResultId);
            var beforeBytes = store.UsedBytes;

            var held = new HeldMutationDispatcher(service, "results.identify");
            using var host = new HostHarness(dispatcher: () => held);
            host.Hello();
            host.Request(1, "results.identify", new ResultsIdentifyArgs(set.ResultId, "row"));
            await held.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
            host.Send(FrameKind.Cancel, 1, 1, []);
            var cancelReply = host.Next(FrameKind.Response);
            held.Release.TrySetResult();
            var cleaned = SpinWait.SpinUntil(() => ReferenceEquals(store.FindIdentity(set.ResultId), original) && store.UsedBytes == beforeBytes, 15000);
            check(original is not null && cancelReply is not null && cleaned,
                $"H4: late-cancelled results.identify preserves existing identity and returns budget (same={ReferenceEquals(store.FindIdentity(set.ResultId), original)}, bytes={store.UsedBytes}/{beforeBytes})");

            // Normal results.identify through ProtocolHost commits and installs the new identity.
            var commit = new HeldMutationDispatcher(service, "results.identify");
            using var commitHost = new HostHarness(dispatcher: () => commit);
            commitHost.Hello();
            commitHost.Request(2, "results.identify", new ResultsIdentifyArgs(set.ResultId, "row"));
            await commit.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
            commit.Release.TrySetResult();
            var okReply = commitHost.Next(FrameKind.Response);
            var swapped = SpinWait.SpinUntil(() => store.FindIdentity(set.ResultId) is { Column: -1 } && store.UsedBytes == beforeBytes, 15000);
            check(okReply is not null && swapped,
                $"H4: committed results.identify installs new identity and replaces old charge (col={store.FindIdentity(set.ResultId)?.Column}, bytes={store.UsedBytes}/{beforeBytes})");

            // Release between IdentifyAsync returning and TrySettle fails closed with RESULT_RELEASED (not ok) and leaks 0 bytes.
            var relStore = CheckStores.Unprobed();
            using var relService = new SqlService(relStore);
            var relSet = SeedRows(relStore, 100);
            var relHeld = new HeldMutationDispatcher(relService, "results.identify");
            using (var relHost = new HostHarness(dispatcher: () => relHeld))
            {
                relHost.Hello();
                relHost.Request(3, "results.identify", new ResultsIdentifyArgs(relSet.ResultId, "row"));
                await relHeld.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
                relStore.Release(relSet.ResultId);
                relHeld.Release.TrySetResult();
                var relReply = relHost.Next(FrameKind.Response);
                var relErr = relReply is { } f && JsonBridge.ParseControl(f.Body).TryGetProperty("error", out var err) ? err.GetProperty("code").GetString() : null;
                var relZero = SpinWait.SpinUntil(() => relStore.UsedBytes == 0 && relStore.IdentityCount == 0, 15000);
                check(relErr == "RESULT_RELEASED" && relZero,
                    $"H4: results.identify released before TrySettle answers RESULT_RELEASED instead of ok and leaks 0 bytes (err={relErr}, bytes={relStore.UsedBytes})");
            }

            // Demote between IdentifyAsync returning and TrySettle fails closed with REMOTE_RESULT (not ok) and leaks 0 bytes.
            var demStore = CheckStores.Unprobed();
            using var demService = new SqlService(demStore);
            var demSet = SeedRows(demStore, 100);
            var demHeld = new HeldMutationDispatcher(demService, "results.identify");
            using (var demHost = new HostHarness(dispatcher: () => demHeld))
            {
                demHost.Hello();
                demHost.Request(4, "results.identify", new ResultsIdentifyArgs(demSet.ResultId, "row"));
                await demHeld.Returned.Task.WaitAsync(TimeSpan.FromSeconds(15));
                using var lane = new SemaphoreSlim(1, 1);
                var remote = RemoteResult.Create(demStore, demSet.ResultId, demSet.Wires, 100, false, 64, 1L << 20, lane, (_, _, _, _) => Task.CompletedTask);
                demStore.Demote(demSet, remote, 100);
                var expectedBytes = demSet.ChargedBytes;
                demHeld.Release.TrySetResult();
                var demReply = demHost.Next(FrameKind.Response);
                var demErr = demReply is { } f && JsonBridge.ParseControl(f.Body).TryGetProperty("error", out var err) ? err.GetProperty("code").GetString() : null;
                var demClean = SpinWait.SpinUntil(() => demStore.IdentityCount == 0 && demStore.UsedBytes == expectedBytes, 15000);
                check(demErr == "REMOTE_RESULT" && demClean,
                    $"H4: results.identify demoted before TrySettle answers REMOTE_RESULT instead of ok and leaks 0 bytes (err={demErr}, bytes={demStore.UsedBytes}/{expectedBytes})");
            }
        }
    }

    // --- H5: Broken stdout triggers Shutdown() (BeginShutdown -> CancelAll -> DrainCommitted -> Dispose -> Exit) ---

    private sealed class FailOnDemandStream : Stream
    {
        private volatile bool fail;
        public TaskCompletionSource FirstWrite { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public void BreakPipe() => fail = true;
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => 0;
        public override long Position { get => 0; set { } }
        public override void Flush()
        {
            if (fail) throw new IOException("Broken pipe");
        }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count)
        {
            if (fail) throw new IOException("Broken pipe");
            FirstWrite.TrySetResult();
        }
    }

    private sealed class ShutdownOrderDispatcher(ManualResetEventSlim? drainStarted = null, ManualResetEventSlim? releaseDrain = null) : IRequestDispatcher
    {
        public ConcurrentQueue<string> Events { get; } = new();
        public TaskCompletionSource RequestStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public IReadOnlyList<string> Methods => ["test.hold", "test.write"];
        public RequestLane LaneOf(string method) => RequestLane.Control;
        public bool AnswersStop(string method) => false;
        public bool Sensitive(string method) => false;
        public (long GlobalBytes, long QueryBytes) ResultBudget => (1, 1);

        public async Task<object> DispatchAsync(string method, JsonElement parameters, JsonSerializerOptions json, RequestContext? context)
        {
            if (method == "test.hold")
            {
                RequestStarted.TrySetResult();
                try { await Task.Delay(Timeout.Infinite, context!.Token); }
                catch (OperationCanceledException) { Events.Enqueue("request:" + context!.Reason); }
                return new { Ok = true };
            }
            return new { Ok = true };
        }

        public void BeginShutdown() => Events.Enqueue("BeginShutdown");
        public void CancelAll() => Events.Enqueue("CancelAll");
        public void DrainCommitted()
        {
            Events.Enqueue("DrainCommitted");
            drainStarted?.Set();
            releaseDrain?.Wait(15000);
            Events.Enqueue("DrainDone");
        }
        public void Dispose() => Events.Enqueue("Dispose");
    }

    private static async Task BrokenStdoutRunsShutdownAsync(Action<bool, string> check)
    {
        // 1. Broken stdout runs full Shutdown (BeginShutdown -> CancelAll -> DrainCommitted -> Dispose) before exit 0.
        {
            var dispatcher = new ShutdownOrderDispatcher();
            var stream = new FailOnDemandStream();
            using var host = new HostHarness(options: new HostOptions { DrainTimeout = TimeSpan.FromSeconds(10) }, output: stream, dispatcher: () => dispatcher);
            host.Send(FrameKind.Hello, 0, 0, JsonBridge.Encode(new { Versions = new[] { 2, 2 }, Generation = 1 }, HostChecks.Json));
            // Wait for HELLO to flush through Outbound's BufferedStream before breaking the pipe so a starved writer
            // cannot coalesce HELLO and the next response into one Write call.
            await stream.FirstWrite.Task.WaitAsync(TimeSpan.FromSeconds(15));
            host.Request(1, "test.hold", new { });
            await dispatcher.RequestStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));
            // Next response triggers IOException("Broken pipe") on stdout.
            stream.BreakPipe();
            host.Request(2, "test.write", new { });
            var exited = host.Exited.Wait(15000);
            var events = dispatcher.Events.ToArray();
            var begin = System.Array.IndexOf(events, "BeginShutdown");
            var cancelAll = System.Array.IndexOf(events, "CancelAll");
            var drain = System.Array.IndexOf(events, "DrainCommitted");
            var dispose = System.Array.IndexOf(events, "Dispose");
            var reqShutdown = System.Array.IndexOf(events, "request:Shutdown");
            check(exited && host.Exits.TryPeek(out var code) && code == 0
                && begin >= 0 && cancelAll > begin && drain > cancelAll && dispose > drain && reqShutdown >= 0,
                $"H5: broken stdout runs full Shutdown (BeginShutdown -> CancelAll -> DrainCommitted -> Dispose) before exit 0: [{string.Join(", ", events)}]");
        }

        // 2. Concurrent Fatal while Shutdown is inside DrainCommitted never aborts DrainCommitted or exits with 2/-1.
        {
            using var drainStarted = new ManualResetEventSlim(false);
            using var releaseDrain = new ManualResetEventSlim(false);
            var dispatcher = new ShutdownOrderDispatcher(drainStarted, releaseDrain);
            var stream = new FailOnDemandStream();
            using var host = new HostHarness(options: new HostOptions { DrainTimeout = TimeSpan.FromSeconds(10) }, output: stream, dispatcher: () => dispatcher);
            host.Send(FrameKind.Hello, 0, 0, JsonBridge.Encode(new { Versions = new[] { 2, 2 }, Generation = 1 }, HostChecks.Json));
            await stream.FirstWrite.Task.WaitAsync(TimeSpan.FromSeconds(15));
            stream.BreakPipe();
            host.Request(1, "test.write", new { });
            var enteredDrain = drainStarted.Wait(15000);
            // Send a protocol-violating frame (HELLO after HELLO) while Shutdown holds DrainCommitted.
            host.Send(FrameKind.Hello, 0, 0, JsonBridge.Encode(new { Versions = new[] { 2, 2 }, Generation = 1 }, HostChecks.Json));
            var exitedEarly = host.Exited.Wait(50);
            releaseDrain.Set();
            var exited = host.Exited.Wait(15000);
            var events = dispatcher.Events.ToArray();
            var drainDone = System.Array.IndexOf(events, "DrainDone");
            var dispose = System.Array.IndexOf(events, "Dispose");
            var hasCode = host.Exits.TryPeek(out var code);
            check(enteredDrain && !exitedEarly && exited && hasCode && code == 0 && drainDone >= 0 && dispose > drainDone,
                $"H5: concurrent Fatal during Shutdown waits for DrainCommitted and exits 0 (early={exitedEarly}, hasCode={hasCode}, code={code}, events=[{string.Join(", ", events)}])");
        }

        // 3. Fatal on a broken stdout pipe keeps its non-zero protocol error exit code (never 0 or -1).
        {
            var stream = new FailOnDemandStream();
            stream.BreakPipe();
            using var host = new HostHarness(options: new HostOptions { DrainTimeout = TimeSpan.FromSeconds(10) }, output: stream);
            // Non-HELLO first frame triggers Fatal(ExitProtocolError = 2) while GOAWAY write breaks stdout.
            host.Send(FrameKind.Ping, 0, 0, []);
            var exited = host.Exited.Wait(15000);
            var hasCode = host.Exits.TryPeek(out var code);
            check(exited && hasCode && code == ProtocolHost.ExitProtocolError,
                $"H5: Fatal with broken stdout preserves ExitProtocolError ({ProtocolHost.ExitProtocolError}) without racing to 0/-1 (hasCode={hasCode}, code={code})");
        }
    }

    // --- H6: PinnedCredential token-refresh ABA race & exact-token verification ---

    private sealed class SequenceTokenCredential(Func<CancellationToken, Task<string>> next)
        : ComputeCredential(new Initializer(BigQueryIdentity.MetadataTokenUrl))
    {
        public override Task<string> GetAccessTokenForRequestAsync(string? authUri = null, CancellationToken cancellationToken = default) => next(cancellationToken);
    }

    private static async Task PinnedCredentialTokenRefreshAsync(Action<bool, string> check)
    {
        // 1. ABA race: Caller A fetches stale "tok-2" before gate, pauses while Caller B refreshes & verifies "tok-3".
        //    Caller A must re-read current "tok-3" under gate instead of overwriting `verified` with stale "tok-2".
        {
            var aGotOld = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var bDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var calls = 0;
            var currentToken = "tok-1";
            var fake = BigQueryFake.Google();
            var tokenInfoTokens = new ConcurrentQueue<string>();
            fake.On("POST", BigQueryFake.TokenInfo, req =>
            {
                var access = req.Form("access_token") ?? "";
                tokenInfoTokens.Enqueue(access);
                return access is "tok-1" or "tok-3"
                    ? new(200, "{\"email\":\"alice@example.com\",\"sub\":\"1\"}")
                    : new(200, "{\"email\":\"mallory@example.com\",\"sub\":\"2\"}");
            });
            var cred = GoogleCredential.FromComputeCredential(new SequenceTokenCredential(async _ =>
            {
                var n = Interlocked.Increment(ref calls);
                if (n == 1)
                {
                    aGotOld.TrySetResult();
                    await bDone.Task;
                    return "tok-2"; // Stale token captured before Caller B's refresh.
                }
                Volatile.Write(ref currentToken, "tok-3");
                return Volatile.Read(ref currentToken);
            }));
            var loaded = new LoadedCredential(cred, "user", null, null, null);
            var pinned = new PinnedCredential(loaded, new BigQueryPrincipal("user", "alice@example.com", BigQueryIdentity.Pin("user", "alice@example.com")), fake.Factory);
            pinned.Verified("tok-1");
            var refreshes = 0;
            pinned.Refreshed = () => Interlocked.Increment(ref refreshes);

            var taskA = pinned.GetAccessTokenForRequestAsync();
            await aGotOld.Task.WaitAsync(TimeSpan.FromSeconds(15));
            var tokB = await pinned.GetAccessTokenForRequestAsync();
            bDone.TrySetResult();
            var tokA = await taskA.WaitAsync(TimeSpan.FromSeconds(15));
            var tokC = await pinned.GetAccessTokenForRequestAsync();
            var checkedTokens = tokenInfoTokens.ToArray();
            check(tokB == "tok-3" && tokA == "tok-3" && tokC == "tok-3" && refreshes == 1 && checkedTokens.SequenceEqual(["tok-3"]),
                $"H6: concurrent ABA refresh does not overwrite verified with stale token or storm tokeninfo (A={tokA}, B={tokB}, C={tokC}, refreshes={refreshes}, tokeninfo=[{string.Join(",", checkedTokens)}])");
        }

        // 2. Wrong-token verification: if credential rotates between calls, PinnedCredential verifies the EXACT token it returns.
        {
            var n = 0;
            var fake = BigQueryFake.Google();
            var tokenInfoTokens = new ConcurrentQueue<string>();
            fake.On("POST", BigQueryFake.TokenInfo, req =>
            {
                var access = req.Form("access_token") ?? "";
                tokenInfoTokens.Enqueue(access);
                // tok-b belongs to Mallory; tok-c belongs to Alice. Verifying tok-c instead of tok-b would falsely accept tok-b!
                return access == "tok-b"
                    ? new(200, "{\"email\":\"mallory@example.com\",\"sub\":\"2\"}")
                    : new(200, "{\"email\":\"alice@example.com\",\"sub\":\"1\"}");
            });
            var cred = GoogleCredential.FromComputeCredential(new SequenceTokenCredential(_ =>
            {
                var step = Interlocked.Increment(ref n);
                return Task.FromResult(step == 1 ? "tok-b" : "tok-c");
            }));
            var loaded = new LoadedCredential(cred, "user", null, null, null);
            var pinned = new PinnedCredential(loaded, new BigQueryPrincipal("user", "alice@example.com", BigQueryIdentity.Pin("user", "alice@example.com")), fake.Factory);
            pinned.Verified("tok-a");
            string? code = null;
            try { await pinned.GetAccessTokenForRequestAsync(); }
            catch (RequestException error) { code = error.Code; }
            check(code == "AUTH_IDENTITY" && tokenInfoTokens.ToArray().SequenceEqual(["tok-b"]),
                $"H6: PinnedCredential verifies the exact refreshed token it would return (code={code}, checked=[{string.Join(",", tokenInfoTokens)}])");
        }
    }

    // --- H7: CancelDdlAsync holds a BigQueryConnection lease so jobs.cancel succeeds across Disconnect ---

    private static async Task BigQueryDdlAndBulkCancelOnDisconnectAsync(Action<bool, string> check)
    {
        using var rsa = RSA.Create(2048);
        var key = BigQueryCredentialChecks.Key(rsa.ExportPkcs8PrivateKeyPem());

        // 1. Script As > CREATE disconnected while getQueryResults is in flight still sends jobs.cancel.
        {
            var fake = BigQueryFake.Google();
            var queryStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var cancelSeen = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            fake.On("GET", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/datasets/sales",
                new BigQueryFake.Reply(200, "{\"datasetReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\"},\"location\":\"US\"}"));
            fake.On("POST", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/jobs", req =>
            {
                using var doc = JsonDocument.Parse(req.Body);
                if (doc.RootElement.TryGetProperty("configuration", out var cfg) && cfg.TryGetProperty("dryRun", out var dry) && dry.GetBoolean())
                    return BigQueryFake.Fixture("dry-run");
                var id = doc.RootElement.GetProperty("jobReference").GetProperty("jobId").GetString()!;
                return new(200, "{\"jobReference\":{\"projectId\":\"varia-alpha\",\"jobId\":\"" + id + "\",\"location\":\"US\"},\"status\":{\"state\":\"RUNNING\"}}");
            });
            fake.On("GET", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/queries/[^/]+", _ =>
            {
                queryStarted.TrySetResult();
                return new(200, "{\"jobComplete\":false}");
            });
            fake.On("POST", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/jobs/[^/]+/cancel", req =>
            {
                cancelSeen.TrySetResult(req.Url);
                return new(200, "{\"job\":{\"status\":{\"state\":\"DONE\"}}}");
            });
            using var service = new BigQueryService(new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([])));
            service.DdlPoll = TimeSpan.FromSeconds(10);
            var info = await service.ConnectAsync(new BigQueryConnectOptions("bigquery", "varia-alpha", "serviceAccountKey", KeyFile: "00000000-0000-4000-8000-000000000001", Location: "US",
                Credential: new BigQueryCredentialMaterial("file", key.ToJsonString())), CancellationToken.None);
            using var stop = new CancellationTokenSource();
            var target = new ObjectRefDto("bqTable", "orders", Project: "varia-alpha", Dataset: "sales");
            var scriptTask = service.ScriptAsync(new ScriptArgs(info.Id, Guid.NewGuid().ToString(), [target], "create", null!, MaximumBytesBilled: 100L << 20), target, "create", stop.Token);
            await queryStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));
            // Disconnect disposes the handle while CREATE is still running; lease must keep Client alive for jobs.cancel.
            service.Disconnect(info.Id);
            stop.Cancel();
            try { await scriptTask; } catch (OperationCanceledException) { }
            var cancelledUrl = await cancelSeen.Task.WaitAsync(TimeSpan.FromSeconds(15));
            check(cancelledUrl.EndsWith("/cancel", StringComparison.Ordinal),
                $"H7: Script As CREATE sends jobs.cancel across Disconnect via connection.Lease ({cancelledUrl})");
        }

        // 2. Bulk index build disconnected while getQueryResults is in flight still sends jobs.cancel.
        {
            var fake = BigQueryFake.Google();
            var queryStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var cancelSeen = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            fake.On("POST", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/jobs", req =>
            {
                using var doc = JsonDocument.Parse(req.Body);
                if (doc.RootElement.TryGetProperty("configuration", out var cfg) && cfg.TryGetProperty("dryRun", out var dry) && dry.GetBoolean())
                    return BigQueryFake.Fixture("dry-run");
                var id = doc.RootElement.GetProperty("jobReference").GetProperty("jobId").GetString()!;
                return new(200, "{\"jobReference\":{\"projectId\":\"varia-alpha\",\"jobId\":\"" + id + "\",\"location\":\"US\"},\"status\":{\"state\":\"RUNNING\"}}");
            });
            fake.On("GET", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/queries/[^/]+", _ =>
            {
                queryStarted.TrySetResult();
                return new(200, "{\"jobComplete\":false}");
            });
            fake.On("POST", @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha/jobs/[^/]+/cancel", req =>
            {
                cancelSeen.TrySetResult(req.Url);
                return new(200, "{\"job\":{\"status\":{\"state\":\"DONE\"}}}");
            });
            using var service = new BigQueryService(new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([])));
            service.DdlPoll = TimeSpan.FromSeconds(10);
            var info = await service.ConnectAsync(new BigQueryConnectOptions("bigquery", "varia-alpha", "serviceAccountKey", KeyFile: "00000000-0000-4000-8000-000000000001", Location: "US",
                Credential: new BigQueryCredentialMaterial("file", key.ToJsonString())), CancellationToken.None);
            using var stop = new CancellationTokenSource();
            var bulkBudget = new BigQueryBulkBudget(100L << 20);
            IBigQueryIndexSource source = service;
            var bulkTask = Task.Run(async () =>
            {
                await foreach (var _ in source.BulkAsync(info.Id, "varia-alpha", "US", false, 100L << 20, bulkBudget, (_, _) => true, stop.Token)) { }
            });
            await queryStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));
            service.Disconnect(info.Id);
            stop.Cancel();
            try { await bulkTask; } catch (Exception) { }
            var cancelledUrl = await cancelSeen.Task.WaitAsync(TimeSpan.FromSeconds(15));
            check(cancelledUrl.EndsWith("/cancel", StringComparison.Ordinal),
                $"H7: Bulk index build sends jobs.cancel across Disconnect via connection.Lease ({cancelledUrl})");
        }
    }

    // --- H10: Row.Name / Row.NameOrNull preserve whitespace in SQL Server identifiers ---

    private static void IdentifierPreservation(Action<bool, string> check)
    {
        var row = new ScriptPreflight.Row(new Dictionary<string, object?>
        {
            ["column_name"] = " col 1 ",
            ["parameter_name"] = "@p ",
            ["type_name"] = " my_udt ",
            ["type_schema"] = " s1 ",
            ["xml_schema"] = " xs ",
            ["xml_collection"] = " xc ",
            ["provider_name"] = " prov ",
            ["object_type"] = "P ",
            ["name"] = " app_login ",
            ["missing"] = null
        });
        var column = ScriptPreflight.Column(row);
        var param = ScriptPreflight.Parameter(row);
        check(column.Name == " col 1 " && column.Type.Name == " my_udt " && column.Type.Schema == " s1 "
            && column.Type.XmlSchema == " xs " && column.Type.XmlCollection == " xc "
            && param.Name == "@p " && row.NameOrNull("name") == " app_login " && row.NameOrNull("missing") is null
            && row.Text("object_type") == "P",
            "H10: ScriptPreflight.Row preserves leading/trailing whitespace on identifier columns while trimming fixed-width codes");

        var catalog = ScriptingCatalog.Current;
        var target = new ObjectRefDto("credential", " cred ");
        var verb = catalog.Verb("create")!;
        var resolved = ScriptPreflight.Decide(catalog, target, verb, new(" cred ", "Credential", "CREATE", "master"), "master",
            new ScriptPreflight.Row(new Dictionary<string, object?>
            {
                ["column_name"] = " default_col ",
                ["credential_identity"] = " ident ",
                ["provider_name"] = " crypto_prov "
            }));
        check(resolved.Target is { Column: " default_col ", Identity: " ident ", Provider: " crypto_prov " },
            $"H10: ScriptPreflight.Decide preserves whitespace on column_name, credential_identity and provider_name");

        var logins = ActionsCatalog.Current.Logins;
        var leadingSpace = new ScriptPreflight.Row(new Dictionary<string, object?> { ["name"] = " ##MS_Fake##" });
        var trailingSpace = new ScriptPreflight.Row(new Dictionary<string, object?> { ["name"] = "##MS_Fake## " });
        check(logins.SubtypeOf(300, "S", leadingSpace.Name("name")) == "sql"
            && logins.SubtypeOf(300, "S", trailingSpace.Name("name")) == "system",
            "H10: exact login name via Row.Name prevents leading-space login from being misclassified as a ##system## login");
    }

    // --- H49: bigquery.properties registers RequestId in RequestRegistry (duplicate refusal & Disconnect cancel) ---

    private static async Task BigQueryPropertiesCancellationAsync(Action<bool, string> check)
    {
        using var rsa = RSA.Create(2048);
        var key = BigQueryCredentialChecks.Key(rsa.ExportPkcs8PrivateKeyPem());
        var fake = BigQueryFake.Google();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fake.Hang = req =>
        {
            if (req.Url.Contains("/tables/orders", StringComparison.Ordinal))
            {
                entered.TrySetResult();
                return true;
            }
            return false;
        };
        using var service = new BigQueryService(new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([])));
        var info = await service.ConnectAsync(new BigQueryConnectOptions("bigquery", "varia-alpha", "serviceAccountKey", KeyFile: "00000000-0000-4000-8000-000000000001", Location: "US",
            Credential: new BigQueryCredentialMaterial("file", key.ToJsonString())), CancellationToken.None);

        var reqId = Guid.NewGuid().ToString();
        var args = new BigQueryPropertiesArgs(info.Id, reqId, "bqTable", "varia-alpha", "sales", "orders");
        var first = service.PropertiesAsync(args, CancellationToken.None);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var runningCount = service.RunningProperties;

        string? duplicateCode = null;
        try { await service.PropertiesAsync(args, CancellationToken.None); }
        catch (RequestException error) { duplicateCode = error.Code; }

        // Disconnect cancels registered bigquery.properties requests immediately.
        service.Disconnect(info.Id);
        string? disconnectCode = null;
        try { await first.WaitAsync(TimeSpan.FromSeconds(15)); }
        catch (RequestException error) { disconnectCode = error.Code; }

        check(runningCount == 1 && duplicateCode == "DUPLICATE_REQUEST" && disconnectCode == "CANCELLED" && service.RunningProperties == 0,
            $"H49: bigquery.properties registers RequestId, rejects duplicates, and cancels on Disconnect (running={runningCount}, dup={duplicateCode}, disc={disconnectCode}, after={service.RunningProperties})");

        // Caller token cancellation (from explorerCancel -> CANCEL frame) cancels in-flight bigquery.properties immediately.
        var entered2 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fake.Hang = req =>
        {
            if (req.Url.Contains("/tables/orders", StringComparison.Ordinal))
            {
                entered2.TrySetResult();
                return true;
            }
            return false;
        };
        var info2 = await service.ConnectAsync(new BigQueryConnectOptions("bigquery", "varia-alpha", "serviceAccountKey", KeyFile: "00000000-0000-4000-8000-000000000001", Location: "US",
            Credential: new BigQueryCredentialMaterial("file", key.ToJsonString())), CancellationToken.None);
        using var cancel = new CancellationTokenSource();
        var req2 = service.PropertiesAsync(new BigQueryPropertiesArgs(info2.Id, Guid.NewGuid().ToString(), "bqTable", "varia-alpha", "sales", "orders"), cancel.Token);
        await entered2.Task.WaitAsync(TimeSpan.FromSeconds(15));
        cancel.Cancel();
        var tokenCancelled = false;
        try { await req2.WaitAsync(TimeSpan.FromSeconds(15)); }
        catch (OperationCanceledException) { tokenCancelled = true; }
        check(tokenCancelled && service.RunningProperties == 0,
            $"H49: cancelling bigquery.properties request token aborts REST call and unregisters (cancelled={tokenCancelled}, running={service.RunningProperties})");
    }

    // --- H50: StopSweep does not dispose CTS while SweepAsync actively uses its token ---

    private sealed class SweepFakeSource(Func<CancellationToken, Task<BqTable>> onTable) : IBigQueryIndexSource
    {
        public string BillingProject(string connectionId) => "p";
        public string? Principal(string connectionId) => "bigquery:user:a@example.com";
        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery(["p"], false));
        public Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token) =>
            Task.FromResult(new BigQueryDatasetList(["ds"], false, new Dictionary<string, string> { ["ds"] = "US" }));
        public Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token) =>
            Task.FromResult(new BigQueryListing([new TableList.TablesData { TableReference = new TableReference { ProjectId = project, DatasetId = dataset, TableId = "t1" }, Type = "TABLE", CreationTime = 100 }], [], [], false));
        public Task<BqTable> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token) => onTable(token);
        public Task<Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token) =>
            Task.FromResult(new Routine());
        public async IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap,
            BigQueryBulkBudget budget, Func<string, string, bool> wanted, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken token)
        {
            await Task.CompletedTask;
            yield break;
        }
        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;
    }

    private sealed class DummySearchHost : IObjectSearchHost
    {
        public bool IsConnected(string connectionId) => false;
        public ServerProfile Profile(string connectionId) => throw new NotSupportedException();
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => throw new NotSupportedException();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) => throw new NotSupportedException();
        public void ClearSearchPools(string connectionId, string? database) { }
    }

    private static async Task BigQuerySweepDisposalSafetyAsync(Action<bool, string> check)
    {
        var hookEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseHook = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var disposedHit = 0;
        var tableCall = 0;
        var source = new SweepFakeSource(async ct =>
        {
            if (Interlocked.Increment(ref tableCall) == 1)
                return new BqTable { Type = "TABLE", CreationTime = 100, Schema = new TableSchema { Fields = [new TableFieldSchema { Name = "id", Type = "INT64" }] } };
            try
            {
                // Actively register with the sweep's token AFTER StopSweep has already returned: must NOT throw ObjectDisposedException.
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
                await Task.Delay(TimeSpan.FromSeconds(5), linked.Token);
                return new BqTable { Type = "TABLE", CreationTime = 100 };
            }
            catch (ObjectDisposedException)
            {
                Interlocked.Increment(ref disposedHit);
                throw;
            }
        });
        var now = DateTime.UtcNow;
        using var search = new ObjectSearchService(new DummySearchHost());
        search.UtcNow = () => now;
        search.SweepIdle = TimeSpan.FromMilliseconds(10);
        search.SweepPace = TimeSpan.FromMilliseconds(1);
        search.SweepGetting = async (_, _, _) =>
        {
            hookEntered.TrySetResult();
            await releaseHook.Task;
        };
        var id = Guid.NewGuid().ToString();
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
        now = now + search.SweepAfter + TimeSpan.FromMinutes(1);
        await hookEntered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        // StopSweep runs while SweepAsync is paused inside SweepGetting, right before SweepDatasetAsync passes `stop` to TableAsync.
        search.Forget(id);
        releaseHook.TrySetResult();
        var ended = SpinWait.SpinUntil(() => search.Sweeps == 0, 15000);

        // Also hammer rapid Forget right after build start (before Task.Run even enters SweepAsync).
        var rapidDisposed = 0;
        var quietSource = new SweepFakeSource(_ => Task.FromResult(new BqTable { Type = "TABLE", CreationTime = 100, Schema = new TableSchema { Fields = [new TableFieldSchema { Name = "id", Type = "INT64" }] } }));
        using var rapidSearch = new ObjectSearchService(new DummySearchHost());
        rapidSearch.SweepIdle = TimeSpan.FromMilliseconds(5);
        for (var i = 0; i < 20; i++)
        {
            var connId = Guid.NewGuid().ToString();
            try
            {
                await rapidSearch.IndexBigQueryAsync(new ObjectIndexArgs(connId, Guid.NewGuid().ToString()), quietSource, CancellationToken.None);
                rapidSearch.Forget(connId);
            }
            catch (ObjectDisposedException) { rapidDisposed++; }
        }
        var rapidEnded = SpinWait.SpinUntil(() => rapidSearch.Sweeps == 0, 15000);
        check(ended && disposedHit == 0 && rapidEnded && rapidDisposed == 0,
            $"H50: StopSweep never disposes CTS while SweepAsync uses its token (ended={ended}, ode={disposedHit}, rapidEnded={rapidEnded}, rapidOde={rapidDisposed})");
    }

    // --- M12: connections.discover honours cancellation immediately instead of pinning Metadata slot for 25 s ---

    private static async Task ServerDiscoveryCancellationAsync(Action<bool, string> check)
    {
        var started = new ManualResetEventSlim();
        var release = new ManualResetEventSlim();
        var calls = 0;
        var discovery = new ServerDiscovery(() =>
        {
            Interlocked.Increment(ref calls);
            started.Set();
            release.Wait(15_000);
            return [new DiscoveredServer("srv1", "16.0", "network")];
        }, TimeSpan.FromSeconds(25));

        using var cts = new CancellationTokenSource();
        var task = discovery.DiscoverAsync(new DiscoveryArgs("network"), cts.Token);
        var entered = started.Wait(15_000);
        cts.Cancel();
        var cancelled = false;
        try { await task.WaitAsync(TimeSpan.FromSeconds(5)); }
        catch (OperationCanceledException) { cancelled = true; }

        // A second caller coalesces onto the same in-flight enumeration and succeeds once released.
        var second = discovery.DiscoverAsync(new DiscoveryArgs("network"), CancellationToken.None);
        release.Set();
        var result = await second.WaitAsync(TimeSpan.FromSeconds(15));

        // SqlService forwards RequestContext cancellation to connections.discover.
        using var service = new SqlService(CheckStores.Unprobed());
        using var preCancelled = new RequestContext(1, "connections.discover", RequestLane.Metadata, 0);
        preCancelled.Cancel(CancelReason.User);
        var sqlCancelled = false;
        try { await service.DispatchAsync("connections.discover", JsonSerializer.SerializeToElement(new DiscoveryArgs("network"), HostChecks.Json), HostChecks.Json, preCancelled); }
        catch (OperationCanceledException) { sqlCancelled = true; }

        check(entered && cancelled && calls == 1 && result.Servers.Count == 1 && result.Servers[0].Server == "srv1" && sqlCancelled,
            $"M12: connections.discover cancels immediately while keeping provider coalescing (entered={entered}, cancelled={cancelled}, calls={calls}, sqlCancelled={sqlCancelled})");
    }

    // --- M44: BigQueryColumnPlan.IsJson rejects whitespace-only & concatenated JSON in REST and Arrow ---

    private static void BigQueryJsonValidation(Action<bool, string> check)
    {
        var invalid = new[] { "", " ", "   ", "\t\r\n", "{", "1 2", "{}{}", "true false" };
        var valid = new[] { "null", "true", "false", "42", "\"ok\"", "{}", "[1,2]", "  {\"a\":[true,null]}  " };
        check(invalid.All(text => !BigQueryColumnPlan.IsJson(text)) && valid.All(BigQueryColumnPlan.IsJson),
            "M44: BigQueryColumnPlan.IsJson rejects empty, whitespace-only, and multi-value strings while accepting single valid JSON values");

        // Verify both REST (WriteScalarText) and Arrow (ArrowColumnPlan) produce valid JSON for whitespace-only JSON fields in STRUCTs.
        using var schemaDoc = JsonDocument.Parse("{\"fields\":[{\"name\":\"s\",\"type\":\"STRUCT\",\"fields\":[{\"name\":\"j\",\"type\":\"JSON\"}]}]}");
        var plan = BigQueryColumnPlan.From(schemaDoc.RootElement)!;

        // REST path
        using var restDoc = JsonDocument.Parse("{\"f\":[{\"v\":{\"f\":[{\"v\":\"   \"}]}}]}");
        var restBuilder = new PageBuilder(1, plan.Wires, 0);
        restBuilder.BeginRow();
        plan.ReadRow(restDoc.RootElement, restBuilder, _ => { });
        restBuilder.CommitRow();
        var restPage = restBuilder.Seal(out _);
        var restText = Encoding.UTF8.GetString(PageView.Parse(restPage, 1).Span(0, 0));
        using var restParsed = JsonDocument.Parse(restText);
        var restOk = restParsed.RootElement.GetProperty("j").ValueKind == JsonValueKind.String
            && restParsed.RootElement.GetProperty("j").GetString() == "   ";

        // Arrow path
        var arrowJsonField = new Field("j", StringType.Default, nullable: true);
        var arrowStructType = new StructType([arrowJsonField]);
        var arrowSchema = new Schema([new Field("s", arrowStructType, nullable: true)], null);
        using var schemaStream = new MemoryStream();
        using (var writer = new ArrowStreamWriter(schemaStream, arrowSchema)) { writer.WriteStart(); writer.WriteEnd(); }
        var arrowPlan = ArrowColumnPlan.From(plan, schemaStream.ToArray())!;
        var jArray = new StringArray.Builder().Append("   ").Build();
        var sArray = new StructArray(arrowStructType, 1, [jArray], ArrowBuffer.Empty, 0);
        using var batch = new RecordBatch(arrowSchema, [sArray], 1);
        var arrowBuilder = new PageBuilder(1, plan.Wires, 0);
        arrowBuilder.BeginRow();
        arrowPlan.ReadRow(batch, 0, arrowBuilder, _ => { });
        arrowBuilder.CommitRow();
        var arrowPage = arrowBuilder.Seal(out _);
        var arrowText = Encoding.UTF8.GetString(PageView.Parse(arrowPage, 1).Span(0, 0));
        using var arrowParsed = JsonDocument.Parse(arrowText);
        var arrowOk = arrowParsed.RootElement.GetProperty("j").ValueKind == JsonValueKind.String
            && arrowParsed.RootElement.GetProperty("j").GetString() == "   ";

        check(restOk && arrowOk && restText == arrowText,
            $"M44: whitespace-only JSON field in STRUCT emits valid quoted JSON string in both REST and Arrow ({restText} == {arrowText})");
    }

    // --- M45: Concurrent reads/writes on BigQueryTabSession & BigQueryTail stay consistent ---

    private static async Task BigQuerySessionConcurrencyAsync(Action<bool, string> check)
    {
        using var service = new BigQueryService(new BigQueryEnvironment(null, BigQueryFake.Google().Factory, new SubjectTokens([])));
        var client = service.Client("p", AnonymousCredential.Instance, "US");
        using var connection = new BigQueryConnection("c1", new BigQueryConnectOptions("bigquery", "p", "adc", Location: "US"),
            client, BigQueryIdentity.Anonymous, "US");
        var session = new BigQueryTabSession("tab-1", connection);
        session.Id = "sess-1";
        using var stop = new CancellationTokenSource();
        var exceptions = new ConcurrentQueue<Exception>();
        var writer = Task.Run(() =>
        {
            try
            {
                for (var i = 0; i < 400; i++)
                {
                    var tail = new BigQueryTail("job-" + i, "US", false);
                    session.Tail = tail;
                    tail.Cancelled = true;
                    session.ActiveJob = true;
                    session.ActiveCancelled = (i & 1) == 0;
                    session.Transaction = (BigQueryTransaction)(i % 3);
                    session.SetDefaults("proj-" + i, "ds-" + i, true);
                    session.MarkDefaultsStale(true);
                    session.ClearStaleProject();
                    session.DefaultsRead();
                    session.TrackTempTable("tmp_" + (i % 32), (i & 3) == 0 ? "DROP" : "CREATE");
                    session.LastJobKey = "key-" + i;
                }
            }
            catch (Exception error) { exceptions.Enqueue(error); }
            finally { stop.Cancel(); }
        });
        var reader = Task.Run(() =>
        {
            try
            {
                while (!stop.IsCancellationRequested)
                {
                    _ = session.HoldsJob;
                    _ = session.Active;
                    _ = BigQueryService.Info(session);
                }
            }
            catch (Exception error) { exceptions.Enqueue(error); }
        });
        await Task.WhenAll(writer, reader).WaitAsync(TimeSpan.FromSeconds(15));
        check(exceptions.IsEmpty,
            $"M45: concurrent BigQueryTabSession mutations and Info/HoldsJob snapshots throw zero errors ({exceptions.Count})");
    }

    // --- M46: ResultSetBuffer.KeepSearchMemo refuses a demoted remote result and returns its budget ---

    private static void DemotedRemoteResultRejectsSearchMemo(Action<bool, string> check)
    {
        var store = CheckStores.Unprobed();
        var set = SeedRows(store, 50);
        using var lane = new SemaphoreSlim(1, 1);
        var remote = RemoteResult.Create(store, set.ResultId, set.Wires, 50, false, 64, 1L << 20, lane,
            (_, _, _, _) => Task.CompletedTask);
        var demoted = store.Demote(set, remote, 50);
        var beforeUsed = store.UsedBytes;
        var beforeCharged = set.ChargedBytes;
        const long memoBytes = 512;
        var reserved = set.TryReserveSpare(memoBytes);
        var memo = new SearchMemo("row", 0, 50, [SearchNarrowing.Kind.Ordinal, SearchNarrowing.Kind.Ordinal],
            [SearchNarrowing.Needs.None, SearchNarrowing.Needs.None], [null, null], [1UL], [0UL], false, false, memoBytes, revision: 0);
        set.KeepSearchMemo(memo);
        check(demoted && reserved && set.SearchMemo is null && set.ChargedBytes == beforeCharged && store.UsedBytes == beforeUsed,
            $"M46: KeepSearchMemo rejects demoted remote result and returns budget (memoNull={set.SearchMemo is null}, charged={set.ChargedBytes}/{beforeCharged}, used={store.UsedBytes}/{beforeUsed})");

        // Demote -> Promote round-trip (back in memory with remote == null, state == 0, revision bumped) still rejects stale rev-0 memo.
        var promoted = set.Promote(50);
        var promotedRev = set.Revision;
        var beforePromoteUsed = store.UsedBytes;
        var beforePromoteCharged = set.ChargedBytes;
        var reservedStale = set.TryReserveSpare(memoBytes);
        set.KeepSearchMemo(new SearchMemo("row", 0, 50, [SearchNarrowing.Kind.Ordinal, SearchNarrowing.Kind.Ordinal],
            [SearchNarrowing.Needs.None, SearchNarrowing.Needs.None], [null, null], [1UL], [0UL], false, false, memoBytes, revision: 0));
        var staleRejected = promoted && promotedRev > 0 && reservedStale && set.SearchMemo is null
            && set.ChargedBytes == beforePromoteCharged && store.UsedBytes == beforePromoteUsed;
        // A fresh memo matching the promoted revision is accepted and charged.
        var reservedFresh = set.TryReserveSpare(memoBytes);
        set.KeepSearchMemo(new SearchMemo("row", 0, 50, [SearchNarrowing.Kind.Ordinal, SearchNarrowing.Kind.Ordinal],
            [SearchNarrowing.Needs.None, SearchNarrowing.Needs.None], [null, null], [1UL], [0UL], false, false, memoBytes, revision: promotedRev));
        check(staleRejected && reservedFresh && set.SearchMemo is { Revision: var keptRev } && keptRev == promotedRev && set.ChargedBytes == beforePromoteCharged + memoBytes,
            $"M46: Demote->Promote round-trip rejects stale revision-0 memo and accepts current revision {promotedRev} (staleRejected={staleRejected}, keptRev={set.SearchMemo?.Revision})");
    }

    // --- M50: ActivitySql.Details casts q.cpu_time to bigint before SUM ---

    private static void ActivityDetailsCpuSumUsesBigInt(Action<bool, string> check)
    {
        var render = new ActivityRender(16, "box", TotalSpills: true, ServerState: true);
        var details = ActivitySql.Statements("activity.details", render);
        var session = details.Single(s => s.Id == "session");
        var lintErrors = ActivitySql.Lint(session, render);
        check(session.Text.Contains("SUM(CONVERT(bigint, q.cpu_time)) OVER () AS request_cpu_ms", StringComparison.Ordinal)
            && !session.Text.Contains("SUM(q.cpu_time)", StringComparison.Ordinal)
            && lintErrors.Count == 0,
            $"M50: ActivitySql.Details sums CONVERT(bigint, q.cpu_time) to avoid 32-bit int overflow and passes ActivitySql.Lint (lint={lintErrors.Count})");
    }
}
