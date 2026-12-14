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
        ShuffledPackedBaselineAndCrossTabDiff(check);
        SameBudgetTwoBatchDescriptor(check);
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

        // 25% GlobalBytes cap: pinning a result whose charge exceeds 25% of GlobalBytes fails with TOO_LARGE,
        // names the 25% baseline memory limit, and leaks 0 bytes.
        var smallStore = new ResultStore(4L << 20, 2L << 20) { Packing = PagePacking.Off, SealBytes = 64 * 1024 };
        using var smallSvc = new SqlService(smallStore);
        var sb = smallStore.BeginQuery("cap-check");
        // ~1.2 MiB result fits in query budget (2 MiB) but exceeds 25% BaselineBudget (1 MiB).
        var bigRows = Enumerable.Range(0, 1200).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string('a', 1024), "1.00" }).ToArray();
        var bigSet = Fill(smallStore, sb, 0, bigRows);
        var usedBefore = smallStore.UsedBytes;
        string? capCode = null;
        string? capMessage = null;
        try { smallSvc.DispatchAsync("results.pinBaseline", JsonSerializer.SerializeToElement(new { resultId = bigSet.ResultId, generation = 1 }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); }
        catch (RequestException error) { capCode = error.Code; capMessage = error.Message; }
        check(capCode == "TOO_LARGE" && capMessage is not null && capMessage.Contains("baseline memory limit (25%", StringComparison.Ordinal)
            && smallStore.BaselineCount == 0 && smallStore.BaselineUsedBytes == 0 && smallStore.UsedBytes == usedBefore,
            $"single baseline exceeding 25% GlobalBytes blames 25% baseline limit and leaks 0 bytes: code={capCode} msg={capMessage} baseUsed={smallStore.BaselineUsedBytes} delta={smallStore.UsedBytes - usedBefore}");

        // Combined baselines exceeding 25% GlobalBytes also blame the 25% baseline memory limit.
        smallStore.Release(bigSet.ResultId);
        var sb2 = smallStore.BeginQuery("cap-check-combined");
        var medRows = Enumerable.Range(0, 600).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string('b', 1024), "1.00" }).ToArray();
        var medSet = Fill(smallStore, sb2, 0, medRows);
        var firstBase = (ResultsPinBaselineResult)smallSvc.DispatchAsync("results.pinBaseline", JsonSerializer.SerializeToElement(new { resultId = medSet.ResultId, generation = 1, label = "First Med" }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
        var usedAfterFirst = smallStore.UsedBytes;
        string? combinedCode = null;
        string? combinedMessage = null;
        try { smallSvc.DispatchAsync("results.pinBaseline", JsonSerializer.SerializeToElement(new { resultId = medSet.ResultId, generation = 1, label = "Second Med" }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); }
        catch (RequestException error) { combinedCode = error.Code; combinedMessage = error.Message; }
        check(combinedCode == "TOO_LARGE" && combinedMessage is not null && combinedMessage.Contains("baseline memory limit (25%", StringComparison.Ordinal)
            && smallStore.BaselineCount == 1 && smallStore.UsedBytes == usedAfterFirst,
            $"combined baselines exceeding 25% GlobalBytes blame 25% baseline limit and leak 0 bytes: code={combinedCode} msg={combinedMessage} delta={smallStore.UsedBytes - usedAfterFirst}");
        smallStore.UnpinBaseline(firstBase.Descriptor.ResultId);
        smallStore.Release(medSet.ResultId);

        // Global budget refusal with 0 baselines pinned: pinning a result well under the 25% baseline cap MUST NOT blame the 25% baseline limit!
        var globalStore = new ResultStore(4L << 20, 2L << 20) { Packing = PagePacking.Off, SealBytes = 64 * 1024 };
        using var globalSvc = new SqlService(globalStore);
        var g1 = globalStore.BeginQuery("global-fill-1");
        var g2 = globalStore.BeginQuery("global-fill-2");
        var g3 = globalStore.BeginQuery("global-pin-src");
        var fillRows = Enumerable.Range(0, 1500).Select(i => new string?[] { i.ToString(CultureInfo.InvariantCulture), new string('c', 1024), "1.00" }).ToArray();
        Fill(globalStore, g1, 0, fillRows);
        Fill(globalStore, g2, 0, fillRows);
        // ~600 KiB source is well below the 1 MiB (25%) baseline cap, while globalStore has ~3.6 MiB / 4 MiB used so pinning exceeds GlobalBytes.
        var pinSrc = Fill(globalStore, g3, 0, medRows);
        var globalUsedBefore = globalStore.UsedBytes;
        string? globalCode = null;
        string? globalMessage = null;
        try { globalSvc.DispatchAsync("results.pinBaseline", JsonSerializer.SerializeToElement(new { resultId = pinSrc.ResultId, generation = 1, label = "Global Full" }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); }
        catch (RequestException error) { globalCode = error.Code; globalMessage = error.Message; }
        check(globalCode == "TOO_LARGE" && globalMessage is not null
            && !globalMessage.Contains("baseline memory limit", StringComparison.OrdinalIgnoreCase)
            && !globalMessage.Contains("25%", StringComparison.Ordinal)
            && globalMessage.Contains("Close other results", StringComparison.Ordinal)
            && globalStore.BaselineCount == 0 && globalStore.BaselineUsedBytes == 0 && globalStore.UsedBytes == globalUsedBefore,
            $"pin refusal from full global budget uses global-budget wording (not 25% baseline limit) and leaks 0 bytes: code={globalCode} msg={globalMessage} used={globalStore.UsedBytes}/{globalStore.GlobalBytes}");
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

        // Tab B has rows in reverse order to exercise cross-budget baseline diffs and MemoryDetail.
        // (ShuffledPackedBaselineAndCrossTabDiff below tests the true non-local > MinSlice path and unpack counts.)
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

    /// <summary>Packed baseline and cross-tab left sides with > RowIdentity.MinSlice shuffled rows so Local() is false:
    /// temporary bodies charged to targetBudget keep unpacks near the page count, leave the baseline/foreign set packed
    /// and its budget untouched, return all temporary bytes on finish, and return TOO_LARGE when targetBudget refuses.</summary>
    private static void ShuffledPackedBaselineAndCrossTabDiff(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.EveryComplete, SealBytes = 16 * 1024 };
        using var service = new SqlService(store);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;

        // 2 * RowIdentity.MinSlice (65,536) rows across many 16 KiB pages so ResultDiffer.Runs >= 2 parallel Align threads and Local() is false.
        const int totalRows = 2 * RowIdentity.MinSlice;
        var budgetA = store.BeginQuery("shuffled-tab-a");
        var rowsA = new string?[totalRows][];
        for (var i = 0; i < totalRows; i++)
            rowsA[i] = [i.ToString(CultureInfo.InvariantCulture), $"Item-{i:D6}-payload-text", "10.00"];
        var setA = Fill(store, budgetA, 0, rowsA);
        var pinned = Call<ResultsPinBaselineResult>("results.pinBaseline", new { resultId = setA.ResultId, generation = 1, label = "Shuffled Baseline" });
        var baseId = pinned.Descriptor.ResultId;
        var baseSet = store.Find(baseId)!;
        var basePages = baseSet.SealedSnapshot();
        var baseUsedBefore = store.BaselineUsedBytes;

        // Deterministic Fisher-Yates shuffle of right rows with 2% changed (every 50th row).
        var perm = Enumerable.Range(0, totalRows).ToArray();
        var rng = new Random(424242);
        for (var i = perm.Length - 1; i > 0; i--)
        {
            var j = rng.Next(i + 1);
            (perm[i], perm[j]) = (perm[j], perm[i]);
        }
        var expectedChanged = 0;
        var budgetB = store.BeginQuery("shuffled-tab-b");
        var rowsB = new string?[totalRows][];
        for (var i = 0; i < totalRows; i++)
        {
            var srcIdx = perm[i];
            var changed = srcIdx % 50 == 0;
            if (changed) expectedChanged++;
            rowsB[i] = [srcIdx.ToString(CultureInfo.InvariantCulture), $"Item-{srcIdx:D6}-payload-text", changed ? "99.00" : "10.00"];
        }
        var setB = Fill(store, budgetB, 0, rowsB);
        var rightPages = setB.SealedSnapshot();

        // Confirm Local() is genuinely false for this shuffled mapping over the packed baseline.
        bool nonLocal;
        using (var pin = baseSet.Pin()) nonLocal = !ResultDiffer.Local(basePages, perm, default);
        check(basePages.Length >= 40 && baseSet.HasPacked && nonLocal,
            $"shuffled packed baseline fixture fails Local(): pages={basePages.Length} packed={baseSet.HasPacked} nonLocal={nonLocal}");

        // 1. Packed baseline on left vs shuffled Tab B on right: unpacks stay near page count, baseline stays packed, BaselineBudget untouched.
        var budgetBBefore = budgetB.UsedBytes;
        var unpacksBefore = store.PackingSnapshot().PagesUnpacked;
        var diffBase = Call<ResultsDiffResult>("results.diff", new { left = baseId, right = setB.ResultId, context = 0 });
        var unpacksDelta = store.PackingSnapshot().PagesUnpacked - unpacksBefore;
        // Identify (Probe + EachPage) unpacks left+right <= 2x, temp unpack unpacks left 1x, Align + Write unpack right 2x
        // (and left 0x!) -> total unpacks stay <= 4 * (leftPages + rightPages) (vs ~totalRows = 40,960 without temp unpack).
        var maxExpectedUnpacks = 4L * (basePages.Length + rightPages.Length) + 16;
        check(diffBase.Changed == expectedChanged && diffBase.Same == totalRows - expectedChanged && diffBase.Added == 0 && diffBase.Removed == 0
            && baseSet.HasPacked && store.BaselineUsedBytes == baseUsedBefore && unpacksDelta <= maxExpectedUnpacks,
            $"shuffled packed-baseline diff keeps unpacks near page count and leaves baseline packed: changed={diffBase.Changed}/{expectedChanged} unpacks={unpacksDelta} (max={maxExpectedUnpacks}, pages={basePages.Length}+{rightPages.Length}) basePacked={baseSet.HasPacked} baseDelta={store.BaselineUsedBytes - baseUsedBefore}");
        store.Release(diffBase.Descriptor.ResultId);
        check(budgetB.UsedBytes == budgetBBefore,
            $"releasing shuffled baseline diff returns all temporary working bytes to targetBudget: delta={budgetB.UsedBytes - budgetBBefore}");

        // 2. Cross-tab packed foreign left (setA) vs shuffled right (setB), owner = setB: setA stays packed, budgetA untouched, unpacks near page count.
        var budgetABefore = budgetA.UsedBytes;
        var unpacksBeforeCross = store.PackingSnapshot().PagesUnpacked;
        var diffCross = Call<ResultsDiffResult>("results.diff", new { left = setA.ResultId, right = setB.ResultId, owner = setB.ResultId, context = 0 });
        var unpacksDeltaCross = store.PackingSnapshot().PagesUnpacked - unpacksBeforeCross;
        check(diffCross.Changed == expectedChanged && setA.HasPacked && budgetA.UsedBytes == budgetABefore && unpacksDeltaCross <= maxExpectedUnpacks,
            $"shuffled cross-tab diff keeps unpacks near page count and leaves foreign left packed: unpacks={unpacksDeltaCross} (max={maxExpectedUnpacks}) leftPacked={setA.HasPacked} deltaA={budgetA.UsedBytes - budgetABefore}");
        store.Release(diffCross.Descriptor.ResultId);

        // 3. When targetBudget refuses temporary left bodies, Compare fails with TOO_LARGE, never mutating baseline or leaking bytes.
        var tightStore = new ResultStore(64L << 20, 4L << 20) { Packing = PagePacking.EveryComplete, SealBytes = 16 * 1024 };
        var tightA = tightStore.BeginQuery("tight-a");
        var tightSetA = Fill(tightStore, tightA, 0, rowsA);
        var tightBase = tightStore.PinBaseline(tightSetA, out _, "Tight Base");
        var tightB = tightStore.BeginQuery("tight-b");
        var tightSetB = Fill(tightStore, tightB, 0, rowsB);
        var tightBasePages = tightBase.SealedSnapshot();
        var tightRightPages = tightSetB.SealedSnapshot();
        // Reserve nearly all of tightB's remaining query budget so temporary unpacked bodies (~3.5 MiB) cannot fit while
        // Identify/Match rooms (512 KiB headroom) succeed, proving TOO_LARGE comes from BodiesTogether.
        var pad = Math.Max(0, tightStore.QueryLimit(tightB) - tightB.UsedBytes - 512 * 1024);
        var padded = pad > 0 && tightStore.TryReserveWork(tightB, pad);
        var tightBaseUsed = tightStore.BaselineUsedBytes;
        var tightBUsed = tightB.UsedBytes;
        var stages = new DiffStages();
        string? refusalCode = null;
        try { ResultDiffer.Compare(tightBase, tightBasePages, tightSetB, tightRightPages, false, default, stages: stages, workBudget: tightB); }
        catch (RequestException error) { refusalCode = error.Code; }
        check(padded && refusalCode == "TOO_LARGE" && stages.Matching > 0 && !stages.Unpacked && tightBase.HasPacked && tightStore.BaselineUsedBytes == tightBaseUsed && tightB.UsedBytes == tightBUsed,
            $"refused temporary left unpack returns TOO_LARGE from BodiesTogether without mutating baseline or leaking bytes: code={refusalCode} matching={stages.Matching} unpacked={stages.Unpacked} packed={tightBase.HasPacked} baseDelta={tightStore.BaselineUsedBytes - tightBaseUsed} deltaB={tightB.UsedBytes - tightBUsed}");
        if (padded) tightStore.Return(tightB, pad);
    }

    /// <summary>Same-budget two-batch comparison opens its diff descriptor with right's index, batch number, and iteration
    /// (matching main's convention so ResultsStack/ResultsTabs captions name the new batch rather than the old).</summary>
    private static void SameBudgetTwoBatchDescriptor(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.Off };
        using var service = new SqlService(store);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;

        var budget = store.BeginQuery("two-batch-tab");
        var left = Fill(store, budget, index: 0, [["1", "Alpha", "10.00"]], batchNumber: 1, iteration: 1);
        var right = Fill(store, budget, index: 2, [["1", "Alpha", "20.00"]], batchNumber: 2, iteration: 3);

        var diff = Call<ResultsDiffResult>("results.diff", new { left = left.ResultId, right = right.ResultId, context = 0 });
        check(diff.Descriptor.Index == 2 && diff.Descriptor.BatchNumber == 2 && diff.Descriptor.Iteration == 3,
            $"same-budget diff descriptor uses right's index/batch/iteration: got {diff.Descriptor.Index}/{diff.Descriptor.BatchNumber}/{diff.Descriptor.Iteration}");
    }
}
