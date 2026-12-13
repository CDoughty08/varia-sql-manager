using System.Globalization;
using System.Text.Json;
using Varia.Backend;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

internal static partial class DiffChecks
{
    /// <summary>Pinned baselines and cross-budget diffs (QOL-12): dedicated BaselineBudget (max 8, max 25% GlobalBytes,
    /// TOO_LARGE), independent baseline-owned StoredPages (including packed-page cloning), cross-budget diff charging
    /// targetBudget (never BaselineBudget), Executing/REMOTE_RESULT guards, and ResultMemoryDetail.Baselines.</summary>
    private static void BaselineChecks(Action<bool, string> check)
    {
        BaselineLifecycleAndCaps(check);
        BaselinePackedCloning(check);
        CrossBudgetDiffAndMemoryDetail(check);
    }

    private static void BaselineLifecycleAndCaps(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.Off };
        using var service = new SqlService(store);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
        string? Code(string method, object args)
        {
            try { Call<object>(method, args); return null; }
            catch (RequestException error) { return error.Code; }
        }

        // Pin, survive source session re-execute, rename, and unpin.
        var sessionA = "baseline-session-a";
        var budgetA = store.BeginQuery(sessionA);
        var src = Fill(store, budgetA, 0, [["1", "Alpha", "10.00"], ["2", "Beta", "20.00"]]);
        var pinned = Call<ResultsPinBaselineResult>("results.pinBaseline", new { resultId = src.ResultId, generation = 1, label = "  Q1 Snapshot  " });
        var baseId = pinned.Descriptor.ResultId;
        check(baseId != src.ResultId && pinned.Label == "Q1 Snapshot" && pinned.SourceResultId == src.ResultId && store.BaselineCount == 1 && store.BaselineUsedBytes > 0,
            $"pinning creates an independent baseline under BaselineBudget: id={baseId} label={pinned.Label} used={store.BaselineUsedBytes}");

        // Re-executing or closing the source session does NOT release the pinned baseline.
        store.BeginQuery(sessionA);
        check(store.Find(src.ResultId) is null && store.Find(baseId) is { IsComplete: true } kept && kept.Budget.Baseline is not null && kept.Budget.SessionId == $"baseline:{baseId}",
            "pinned baseline survives source query re-execution under its own baseline:<id> budget");

        // Rename works and rejects invalid/control labels.
        var renamed = Call<ResultsRenameBaselineResult>("results.renameBaseline", new { resultId = baseId, generation = 1, label = "Q1 Final" });
        check(renamed.Label == "Q1 Final" && Code("results.renameBaseline", new { resultId = baseId, generation = 1, label = "   " }) == "INVALID_PARAMS"
            && Code("results.renameBaseline", new { resultId = baseId, generation = 1, label = "bad\nlabel" }) == "INVALID_PARAMS"
            && Code("results.renameBaseline", new { resultId = baseId, generation = 1, label = new string('x', 129) }) == "INVALID_PARAMS",
            "renameBaseline updates label and rejects empty, multiline, or overlong labels");

        // Reject open, executing, non-table, and windowed REMOTE_RESULT sources.
        var budgetB = store.BeginQuery("baseline-session-b");
        var openSet = store.Open(budgetB, 0, 1, 1, "rows", Columns, Wires)!;
        check(Code("results.pinBaseline", new { resultId = openSet.ResultId, generation = 1 }) == "RESULT_OPEN", "pinBaseline rejects open result sets");
        openSet.Complete();
        budgetB.Executing = true;
        check(Code("results.pinBaseline", new { resultId = openSet.ResultId, generation = 1 }) == "BUSY", "pinBaseline rejects results whose query is still executing");
        budgetB.Executing = false;
        var pivot = Fill(store, budgetB, 1, [["1", "a", "1"]], kind: "pivot");
        check(Code("results.pinBaseline", new { resultId = pivot.ResultId, generation = 1 }) == "INVALID_PARAMS", "pinBaseline rejects non-table results");
        var windowed = Fill(store, budgetB, 2, [["1", "a", "1"]]);
        var remote = RemoteResult.Create(store, windowed.ResultId, Wires, 10, false, 64, 1L << 20, new(1), (_, _, _, _) => Task.CompletedTask);
        store.Demote(windowed, remote, 10);
        check(Code("results.pinBaseline", new { resultId = windowed.ResultId, generation = 1 }) == "REMOTE_RESULT", "pinBaseline rejects windowed BigQuery results with REMOTE_RESULT");

        // 8-baseline cap: 7 more succeed (total 8), 9th fails with TOO_LARGE, unpinning 1 frees slot & budget.
        var ids = new List<uint> { baseId };
        for (var i = 1; i < ResultStore.MaxBaselines; i++)
        {
            var next = Call<ResultsPinBaselineResult>("results.pinBaseline", new { resultId = openSet.ResultId, generation = 1, label = $"Base {i + 1}" });
            ids.Add(next.Descriptor.ResultId);
        }
        check(store.BaselineCount == ResultStore.MaxBaselines && Code("results.pinBaseline", new { resultId = openSet.ResultId, generation = 1, label = "Base 9" }) == "TOO_LARGE",
            $"pinning enforces MaxBaselines ({ResultStore.MaxBaselines}) and returns TOO_LARGE on the 9th");

        var unpinned = Call<ResultsUnpinBaselineResult>("results.unpinBaseline", new { resultId = ids[0], generation = 1 });
        check(unpinned.Unpinned && store.BaselineCount == ResultStore.MaxBaselines - 1 && store.Find(ids[0]) is null,
            "unpinBaseline releases the baseline and frees a slot");
        var unpinnedAgain = Call<ResultsUnpinBaselineResult>("results.unpinBaseline", new { resultId = ids[0], generation = 1 });
        check(!unpinnedAgain.Unpinned, "unpinBaseline is idempotent when already unpinned");
        // Cannot unpin a regular non-baseline result set.
        var notBaseline = Call<ResultsUnpinBaselineResult>("results.unpinBaseline", new { resultId = openSet.ResultId, generation = 1 });
        check(!notBaseline.Unpinned && store.Find(openSet.ResultId) is not null, "unpinBaseline never releases a non-baseline result set");

        foreach (var id in ids.Skip(1)) Call<ResultsUnpinBaselineResult>("results.unpinBaseline", new { resultId = id, generation = 1 });
        check(store.BaselineCount == 0 && store.BaselineUsedBytes == 0, $"unpinning all baselines returns BaselineUsedBytes to 0: {store.BaselineUsedBytes}");

        // 25% GlobalBytes cap: pinning a result whose charge exceeds 25% of GlobalBytes fails with TOO_LARGE and leaks 0 bytes.
        var smallStore = new ResultStore(4L << 20, 2L << 20) { Packing = PagePacking.Off, SealBytes = 64 * 1024 };
        using var smallSvc = new SqlService(smallStore);
        var sb = smallStore.BeginQuery("cap-check");
        // ~1.2 MiB result fits in query budget (2 MiB) but exceeds 25% BaselineBudget (1 MiB).
        var bigRows = Enumerable.Range(0, 1200).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string('a', 1024), "1.00" }).ToArray();
        var bigSet = Fill(smallStore, sb, 0, bigRows);
        var usedBefore = smallStore.UsedBytes;
        string? capCode = null;
        try { smallSvc.DispatchAsync("results.pinBaseline", JsonSerializer.SerializeToElement(new { resultId = bigSet.ResultId, generation = 1 }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); }
        catch (RequestException error) { capCode = error.Code; }
        check(capCode == "TOO_LARGE" && smallStore.BaselineCount == 0 && smallStore.BaselineUsedBytes == 0 && smallStore.UsedBytes == usedBefore,
            $"baseline exceeding 25% GlobalBytes fails with TOO_LARGE and leaks 0 bytes: code={capCode} baseUsed={smallStore.BaselineUsedBytes} delta={smallStore.UsedBytes - usedBefore}");
    }

    private static void BaselinePackedCloning(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.EveryComplete, SealBytes = 16 * 1024 };
        var budget = store.BeginQuery("packed-source");
        var rows = Enumerable.Range(0, 600).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string((char)('a' + (i % 5)), 120), "12.34" }).ToArray();
        var source = Fill(store, budget, 0, rows);
        check(source.HasPacked, "source is packed before cloning");
        var srcPages = source.SealedSnapshot();
        var beforeSnap = store.PackingSnapshot();
        var baseline = store.PinBaseline(source, out _, "Packed Base");
        var basePages = baseline.SealedSnapshot();
        var afterSnap = store.PackingSnapshot();

        check(basePages.Length == srcPages.Length && basePages.Length > 1
            && Enumerable.Range(0, basePages.Length).All(i => !ReferenceEquals(srcPages[i], basePages[i]) && ReferenceEquals(basePages[i].Set, baseline) && ReferenceEquals(srcPages[i].Set, source)),
            "cloned baseline owns distinct StoredPage instances bound to the baseline buffer");
        check(baseline.HasPacked && afterSnap.PackedBytes == beforeSnap.PackedBytes * 2 && afterSnap.PackedLogicalBytes == beforeSnap.PackedLogicalBytes * 2,
            $"packed cloning accounts packedBytes and packedLogical in store.Held: before={beforeSnap.PackedBytes}/{beforeSnap.PackedLogicalBytes} after={afterSnap.PackedBytes}/{afterSnap.PackedLogicalBytes}");

        // Switch to OnRequest so unpinning doesn't immediately re-pack under EveryComplete before we inspect HasPacked.
        store.Packing = PagePacking.OnRequest;
        // Unpacking the source does NOT affect the baseline's packed pages or budget; releasing source keeps baseline intact.
        using (var pin = source.Pin()) source.TryUnpackAll();
        check(!source.HasPacked && baseline.HasPacked, "unpacking source leaves cloned baseline packed");
        store.Release(source.ResultId);
        check(Text(baseline).Count == rows.Length && baseline.HasPacked, "releasing source keeps cloned baseline readable and packed");

        // Unpacking then re-packing then unpinning the baseline leaves global packed counters and BaselineUsedBytes at 0.
        using (var pin = baseline.Pin()) baseline.TryUnpackAll();
        check(!baseline.HasPacked && store.PackingSnapshot().PackedBytes == 0 && store.PackingSnapshot().PackedLogicalBytes == 0,
            "unpacking cloned baseline zeroes store packed counters");
        store.Packing = PagePacking.EveryComplete;
        baseline.Pack();
        check(baseline.HasPacked && store.PackingSnapshot().PackedBytes > 0, "cloned baseline packs independently");
        store.UnpinBaseline(baseline.ResultId);
        var endSnap = store.PackingSnapshot();
        check(store.BaselineUsedBytes == 0 && store.UsedBytes == 0 && endSnap.PackedBytes == 0 && endSnap.PackedLogicalBytes == 0,
            $"unpinning cloned baseline zeroes all budget and packed counters: used={store.UsedBytes} baseUsed={store.BaselineUsedBytes} packed={endSnap.PackedBytes}");
    }

    private static void CrossBudgetDiffAndMemoryDetail(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.EveryComplete, SealBytes = 16 * 1024 };
        using var service = new SqlService(store);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
        string? Code(string method, object args)
        {
            try { Call<object>(method, args); return null; }
            catch (RequestException error) { return error.Code; }
        }

        var budgetA = store.BeginQuery("tab-a");
        var rowsA = Enumerable.Range(0, 300).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), $"Item-{i}", "10.00" }).ToArray();
        var setA = Fill(store, budgetA, 0, rowsA);
        var pinned = Call<ResultsPinBaselineResult>("results.pinBaseline", new { resultId = setA.ResultId, generation = 1, label = "Baseline A" });
        var baseId = pinned.Descriptor.ResultId;
        var baseSet = store.Find(baseId)!;
        var baseUsedBefore = store.BaselineUsedBytes;

        // Tab B has rows in reverse order so non-local access path is exercised against the packed baseline.
        var budgetB = store.BeginQuery("tab-b");
        var rowsB = Enumerable.Range(0, 300).Reverse().Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), $"Item-{i}", i % 50 == 0 ? "99.00" : "10.00" }).ToArray();
        var setB = Fill(store, budgetB, 0, rowsB);

        // 1. Baseline (left) vs Tab B (right): charges targetBudget (budgetB), NEVER BaselineBudget, and keeps baseline packed!
        var diff1 = Call<ResultsDiffResult>("results.diff", new { left = baseId, right = setB.ResultId, context = -1 });
        var diffSet1 = store.Find(diff1.Descriptor.ResultId)!;
        check(diff1.Changed == 6 && diff1.Same == 294 && ReferenceEquals(diffSet1.Budget, budgetB) && store.BaselineUsedBytes == baseUsedBefore && baseSet.HasPacked,
            $"baseline-on-left diff charges Tab B's budget, never BaselineBudget, and keeps baseline packed: changed={diff1.Changed} baseDelta={store.BaselineUsedBytes - baseUsedBefore} packed={baseSet.HasPacked}");

        // 2. Tab B (left) vs Baseline (right) (swapped) with Replaces: allowance and new diff charge budgetB!
        var diff2 = Call<ResultsDiffResult>("results.diff", new { left = setB.ResultId, right = baseId, context = 0, replaces = diff1.Descriptor.ResultId });
        var diffSet2 = store.Find(diff2.Descriptor.ResultId)!;
        check(diff2.Changed == 6 && ReferenceEquals(diffSet2.Budget, budgetB) && store.BaselineUsedBytes == baseUsedBefore,
            $"baseline-on-right diff with replaces charges Tab B's budget, never BaselineBudget: baseDelta={store.BaselineUsedBytes - baseUsedBefore}");
        store.Release([diff1.Descriptor.ResultId, diff2.Descriptor.ResultId]);

        // 3. Cross-tab diff (Tab A vs Tab B) with explicit owner = Tab B, plus Executing check on RIGHT side.
        budgetB.Executing = true;
        check(Code("results.diff", new { left = setA.ResultId, right = setB.ResultId, owner = setB.ResultId }) == "BUSY",
            "cross-budget diff checks Executing on BOTH left and right sides");
        budgetB.Executing = false;
        var budgetABefore = budgetA.UsedBytes;
        var cross = Call<ResultsDiffResult>("results.diff", new { left = setA.ResultId, right = setB.ResultId, owner = setB.ResultId, context = 0 });
        var crossSet = store.Find(cross.Descriptor.ResultId)!;
        check(cross.Changed == 6 && ReferenceEquals(crossSet.Budget, budgetB) && budgetA.UsedBytes == budgetABefore,
            $"cross-tab diff with explicit owner charges Tab B and leaves Tab A untouched: deltaA={budgetA.UsedBytes - budgetABefore}");
        store.Release(cross.Descriptor.ResultId);

        // 4. Reject baseline-vs-baseline and owner=baseline.
        var pinned2 = Call<ResultsPinBaselineResult>("results.pinBaseline", new { resultId = setB.ResultId, generation = 1, label = "Baseline B" });
        check(Code("results.diff", new { left = baseId, right = pinned2.Descriptor.ResultId }) == "INVALID_PARAMS"
            && Code("results.diff", new { left = baseId, right = setB.ResultId, owner = baseId }) == "INVALID_PARAMS",
            "diff rejects baseline-vs-baseline and rejects a baseline as comparison owner");

        // 5. ResultMemoryDetail.Baselines ALWAYS lists small baselines even when >8 much larger results fill Largest.
        var tinyBudget = store.BeginQuery("tiny-tab");
        var tinySet = Fill(store, tinyBudget, 0, [["1", "t", "1.00"]]);
        var tinyPin = Call<ResultsPinBaselineResult>("results.pinBaseline", new { resultId = tinySet.ResultId, generation = 1, label = "Tiny Baseline" });
        for (var k = 0; k < ResultStore.MaxLargest + 2; k++)
        {
            var bigBudget = store.BeginQuery($"large-tab-{k}");
            var largeRows = Enumerable.Range(0, 100).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string('z', 200), "5.00" }).ToArray();
            Fill(store, bigBudget, 0, largeRows);
        }
        var detail = store.MemoryDetail();
        var inLargest = detail.Largest.Any(entry => entry.ResultId == tinyPin.Descriptor.ResultId);
        var inBaselines = detail.Baselines?.FirstOrDefault(b => b.ResultId == tinyPin.Descriptor.ResultId);
        check(!inLargest && inBaselines is not null && inBaselines.Label == "Tiny Baseline" && inBaselines.Rows == 1
            && detail.Baselines!.Count == 3 && detail.BaselineUsedBytes == store.BaselineUsedBytes && detail.BaselineLimitBytes == store.BaselineBytes,
            $"ResultMemoryDetail.Baselines reports tiny baseline omitted from Largest: inLargest={inLargest} baselines={detail.Baselines?.Count} label={inBaselines?.Label}");

        // 6. H1: Reject pivoting a pinned baseline (never leak an orphaned pivot in BaselineBudget) and reject pinning a baseline of a baseline.
        var baseUsedBeforePivot = store.BaselineUsedBytes;
        check(Code("results.pivot", new { resultId = baseId, rows = new[] { 1 }, values = new[] { new { column = 0, aggregate = "count" } } }) == "INVALID_PARAMS"
            && store.BaselineUsedBytes == baseUsedBeforePivot,
            "PivotAsync rejects pinned baselines with INVALID_PARAMS and does not leak into BaselineBudget");
        check(Code("results.pinBaseline", new { resultId = baseId, generation = 1, label = "Nested Baseline" }) == "INVALID_PARAMS",
            "PinBaseline rejects pinning an already-pinned baseline with INVALID_PARAMS");

        // 7. L1: Reject generation <= 0 on baseline RPCs.
        check(Code("results.pinBaseline", new { resultId = setA.ResultId, generation = 0, label = "Bad Gen" }) == "INVALID_PARAMS"
            && Code("results.unpinBaseline", new { resultId = baseId, generation = 0 }) == "INVALID_PARAMS"
            && Code("results.renameBaseline", new { resultId = baseId, generation = 0, label = "Bad Gen" }) == "INVALID_PARAMS",
            "baseline RPCs reject generation <= 0 with INVALID_PARAMS");

        // 8. M3: HasSpare / TryReserveSpare check shared BaselineBudget.UsedBytes across multiple baselines.
        var spareStore = new ResultStore(4L << 20, 2L << 20) { Packing = PagePacking.Off, SealBytes = 64 * 1024 };
        // BaselineBytes = 1 MiB; spare threshold is 7/8 of 1 MiB = 896 KiB.
        var sb = spareStore.BeginQuery("spare-tab");
        var halfRows = Enumerable.Range(0, 480).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string('q', 1000), "1.00" }).ToArray();
        var halfSet = Fill(spareStore, sb, 0, halfRows);
        var b1 = spareStore.PinBaseline(halfSet, out _, "B1");
        var b2 = spareStore.PinBaseline(halfSet, out _, "B2");
        // Each individual baseline is ~490 KiB (< 896 KiB), but together BaselineUsedBytes (~980 KiB) exceeds 7/8 of BaselineBytes!
        check(b1.Budget.UsedBytes < spareStore.BaselineBytes * 7 / 8
            && b2.Budget.UsedBytes < spareStore.BaselineBytes * 7 / 8
            && spareStore.BaselineUsedBytes > spareStore.BaselineBytes * 7 / 8
            && !spareStore.HasSpare(b2.Budget)
            && !spareStore.TryReserveSpare(b2.Budget, 1024),
            $"HasSpare/TryReserveSpare check shared BaselineBudget.UsedBytes across baselines: used={spareStore.BaselineUsedBytes} limit={spareStore.BaselineBytes}");

        // 9. M1: Unsent / Dropped RequestContext releases the newly pinned baseline and zeroes BaselineCount & BaselineUsedBytes.
        var dropStore = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.Off, SealBytes = 16 * 1024 };
        using var dropService = new SqlService(dropStore);
        var dropBudget = dropStore.BeginQuery("drop-tab");
        var dropSet = Fill(dropStore, dropBudget, 0, [["1", "alpha", "1.00"], ["2", "beta", "2.00"]]);
        using (var unsentCtx = new RequestContext(1, "results.pinBaseline", RequestLane.Control, 0))
        {
            var res = (ResultsPinBaselineResult)dropService.DispatchAsync("results.pinBaseline",
                JsonSerializer.SerializeToElement(new { resultId = dropSet.ResultId, generation = 1, label = "Unsent" }, HostChecks.Json),
                HostChecks.Json, unsentCtx).GetAwaiter().GetResult()!;
            check(dropStore.BaselineCount == 1 && dropStore.BaselineUsedBytes > 0 && unsentCtx.Unsent is not null && unsentCtx.Dropped is not null,
                "PinBaseline registers Unsent and Dropped cleanup callbacks on RequestContext");
            unsentCtx.Unsent?.Invoke();
            check(dropStore.BaselineCount == 0 && dropStore.BaselineUsedBytes == 0 && dropStore.Find(res.Descriptor.ResultId) is null,
                $"context.Unsent releases leaked baseline and zeroes BaselineBudget: count={dropStore.BaselineCount} used={dropStore.BaselineUsedBytes}");
        }
        using (var droppedCtx = new RequestContext(2, "results.pinBaseline", RequestLane.Control, 0))
        {
            var res = (ResultsPinBaselineResult)dropService.DispatchAsync("results.pinBaseline",
                JsonSerializer.SerializeToElement(new { resultId = dropSet.ResultId, generation = 1, label = "Dropped" }, HostChecks.Json),
                HostChecks.Json, droppedCtx).GetAwaiter().GetResult()!;
            droppedCtx.Dropped?.Invoke();
            check(dropStore.BaselineCount == 0 && dropStore.BaselineUsedBytes == 0 && dropStore.Find(res.Descriptor.ResultId) is null,
                $"context.Dropped releases leaked baseline and zeroes BaselineBudget: count={dropStore.BaselineCount} used={dropStore.BaselineUsedBytes}");
        }
    }
}
