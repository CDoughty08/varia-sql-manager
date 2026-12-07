using System.Diagnostics;
using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.Results;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of the result store: budgets and their truncation reasons, page sealing, the page directory,
/// releases, query events, and results.read / results.close through the protocol host.</summary>
internal static class StoreChecks
{
    private static readonly IReadOnlyList<ResultColumn> W1Columns = [.. SyntheticRows.Columns("W1").Select(column => new ResultColumn(column.Name, column.DataType, column.Wire == WireKind.Text ? "text" : "binary"))];
    private static readonly IReadOnlyList<WireKind> W1Wires = [.. SyntheticRows.Columns("W1").Select(column => column.Wire)];

    private static ResultSetBuffer Open(ResultStore store, QueryBudget query, int index = 0) => store.Open(query, index, 1, 1, "rows", W1Columns, W1Wires)
        ?? throw new InvalidOperationException("The result set was not kept.");

    /// <summary>Ingests synthetic W1 rows as a query would: rows past a failed reservation are counted, not stored.</summary>
    private static void Fill(ResultSetBuffer set, long first, long count)
    {
        for (var row = first; row < first + count; row++)
        {
            set.CountRow();
            if (set.BeginRow() is not { } builder) continue;
            SyntheticRows.WriteCells("W1", row, builder);
            set.TryCommitRow();
        }
    }

    private static int StoredRows(ResultSetBuffer set) => set.PagesFor(0, int.MaxValue).Sum(page => PageReader.Read(PinnedPage.Body(page), set.Wires).Rows.Length);

    public static void Run(Action<bool, string> check)
    {
        FusedReadChecks.ReturnedRooms(check);
        FusedReadChecks.SnapshotKeepsNoBodies(check);
        // The budget's size: a quarter of the machine's memory between 256 MiB and 16 GiB, or the user's limit as it is,
        // up to three quarters of the memory and never under 256 MiB. A query has half.
        const long MiB = 1L << 20, GiB = 1L << 30;
        check(ResultStore.GlobalBytesFor(8 * GiB) == 2 * GiB && ResultStore.GlobalBytesFor(32 * GiB) == 8 * GiB && ResultStore.GlobalBytesFor(64 * GiB) == 16 * GiB
            && ResultStore.GlobalBytesFor(256 * GiB) == 16 * GiB && ResultStore.GlobalBytesFor(512 * MiB) == 256 * MiB && ResultStore.GlobalBytesFor(0) == 256 * MiB,
            "the automatic result budget is a quarter of the memory, at least 256 MiB and at most 16 GiB");
        check(ResultStore.GlobalBytesFor(8 * GiB, 4 * GiB) == 4 * GiB && ResultStore.GlobalBytesFor(8 * GiB, 32 * GiB) == 6 * GiB && ResultStore.GlobalBytesFor(256 * GiB, 64 * GiB) == 64 * GiB
            && ResultStore.GlobalBytesFor(8 * GiB, 100 * MiB) == 256 * MiB && ResultStore.GlobalBytesFor(128 * MiB, 8 * GiB) == 256 * MiB
            && ResultStore.GlobalBytesFor(8 * GiB, 0) == 2 * GiB && ResultStore.GlobalBytesFor(8 * GiB, -5) == 2 * GiB,
            "a result memory limit is used as it is, past the automatic 16 GiB too, up to three quarters of the memory and never under 256 MiB; none or a bad one is automatic");
        var limited = ResultStore.FromSystem(null, 300 * MiB);
        var automatic = ResultStore.FromSystem();
        check(limited.GlobalBytes is >= 256 * MiB and <= 300 * MiB && limited.QueryBytes == limited.GlobalBytes / 2 && limited.ChecksSystemMemory
            && automatic.GlobalBytes is >= 256 * MiB and <= 16 * GiB && automatic.QueryBytes == automatic.GlobalBytes / 2 && ResultStore.FromSystem(4L << 20, 300 * MiB).GlobalBytes == 4L << 20,
            "a store with the user's limit still gives a query half and still stops under low memory; the test hooks' budget wins over it");

        // Working memory: a large request, and any that only makes an operation faster, is refused under high memory load
        // as a page of rows is; a small one is not, so a busy machine still sorts a small result.
        var pressed = false;
        var machine = new ResultStore(4 * GiB, 2 * GiB, () => (pressed ? 100 : 0, 50));
        var work = machine.BeginQuery("work");
        var calm = machine.TryReserveWork(work, ResultStore.WorkCheckBytes) && machine.TryReserveSpare(work, MiB) && machine.TryReserveWork(work, MiB);
        pressed = true;
        check(calm && !machine.TryReserveWork(work, ResultStore.WorkCheckBytes) && !machine.TryReserveSpare(work, ResultStore.WorkCheckBytes) && !machine.TryReserveSpare(work, MiB, true)
            && machine.TryReserveSpare(work, MiB) && machine.TryReserveSpare(work, ResultStore.WorkCheckBytes, false) && machine.TryReserveWork(work, ResultStore.WorkCheckBytes - 1)
            && work.UsedBytes == 3 * ResultStore.WorkCheckBytes + 3 * MiB - 1 && work.Stopped == TruncationReason.None,
            "under high memory load working and spare memory of 64 MiB or more is refused, and spare memory asked to be checked; smaller amounts are not, and none of it stops the query");
        // A sort key takes its memory a page or a value at a time: it asks for the check once for every 64 MiB it holds.
        var asked = new List<bool>();
        var keys = new ViewSorter.KeyMemory((_, large) => { asked.Add(large); return true; }, _ => { });
        foreach (var step in new[] { 40, 40, 40, 40, 1, 200 }) keys.TryReserve(step * MiB);
        check(asked.SequenceEqual([false, true, false, true, false, true]), "a key's memory asks to be checked each time it passes another 64 MiB held: " + string.Join(",", asked));
        // The load is the runtime's reading at its last collection: one older than a second is taken again.
        var collections = GC.CollectionCount(0);
        var (load, threshold) = ResultStore.OperatingSystemMemory(Environment.TickCount64 + ResultStore.LoadReadingMs);
        check(load > 0 && threshold > 0 && GC.CollectionCount(0) > collections, "a stale reading of the memory load is refreshed by a collection of the youngest generation (" + load / MiB + " of " + threshold / MiB + " MiB)");
        check(ResultStore.MayCompact(1 * GiB, 2 * GiB, false) && ResultStore.MayCompact(0, 0, false) && !ResultStore.MayCompact(1 * GiB, 512 * MiB, false) && !ResultStore.MayCompact(1 * GiB, 512 * MiB, true)
            && ResultStore.MayCompact(7 * GiB, 7 * GiB, false) && ResultStore.MayCompact(8 * GiB, 8 * GiB, false) && !ResultStore.MayCompact(9 * GiB, 12 * GiB, false) && ResultStore.MayCompact(9 * GiB, 12 * GiB, true),
            "a forced collection compacts only what is no more than was released, and more than 8 GiB only when the machine is low on memory: nothing else returns what was released");
        // Readings follow one another whatever the clock a check gave: one from a later time does not hold the next back.
        var again = GC.CollectionCount(0);
        ResultStore.OperatingSystemMemory(Environment.TickCount64);
        check(GC.CollectionCount(0) > again, "a reading stamped later than now is taken again");
        // Threads taking a key's memory together see each 64 MiB passed exactly once between them.
        var crossings = 0;
        var shared = new ViewSorter.KeyMemory((_, large) => { if (large) Interlocked.Increment(ref crossings); return true; }, _ => { });
        Parallel.For(0, 8, _ => { for (var step = 0; step < 4096; step++) shared.TryReserve(MiB / 4); });
        var refusing = new ViewSorter.KeyMemory((_, _) => false, _ => { });
        long returned = 0;
        var counted = new ViewSorter.KeyMemory((_, _) => false, bytes => returned += bytes);
        counted.TryReserve(MiB);
        counted.ReturnAll();
        check(crossings == 8 * 4096 / 4 / 64 && !refusing.TryReserve(MiB) && returned == 0, $"a key's memory taken by many threads asks once for each 64 MiB, and a refusal holds nothing: {crossings} {returned}");
        // Working memory taken in many small steps (a profile's long values, a diff's cells, a pivot's figures) asks the
        // memory load once for every 64 MiB it holds, not at every step, and is refused under high load once past one.
        var readings = 0;
        var loaded = false;
        var stepped = new ResultStore(4 * GiB, 2 * GiB, () => { readings++; return (loaded ? 100 : 0, 50); });
        var stepQuery = stepped.BeginQuery("steps");
        var steps = new WorkSteps(stepped, stepQuery);
        var calmSteps = Enumerable.Range(0, 63).All(_ => steps.TryReserve(MiB)) && readings == 0;
        var calmCrossing = steps.TryReserve(MiB) && readings == 1;
        loaded = true;
        var underLoad = Enumerable.Range(0, 63).All(_ => steps.TryReserve(MiB)) && readings == 1;
        var refusedCrossing = !steps.TryReserve(MiB) && readings == 2 && steps.LowMemory && !steps.TryReserve(MiB) && readings == 3;
        var largeStep = !new WorkSteps(stepped, stepQuery).TryReserve(ResultStore.WorkCheckBytes) && readings == 4;
        check(calmSteps && calmCrossing && underLoad && refusedCrossing && largeStep && steps.Held == 127 * MiB && stepQuery.UsedBytes == 127 * MiB && stepQuery.Stopped == TruncationReason.None,
            $"working memory taken in small steps reads the memory load once for each 64 MiB held and is refused under high load past it, asking again at the next step; a refusal holds nothing and stops nothing: {readings} {steps.Held / MiB} {stepQuery.UsedBytes / MiB}");
        var small = new ResultStore(4 * MiB, 4 * MiB);
        var budgetSteps = new WorkSteps(small, small.BeginQuery("small"));
        check(!budgetSteps.TryReserve(5 * MiB) && !budgetSteps.LowMemory && budgetSteps.Held == 0, "a step the budget refuses is not low memory and holds nothing");
        var crossingSteps = 0;
        var sharedStore = new ResultStore(16 * GiB, 16 * GiB, () => { Interlocked.Increment(ref crossingSteps); return (0, 50); });
        var sharedSteps = new WorkSteps(sharedStore, sharedStore.BeginQuery("shared"));
        Parallel.For(0, 8, _ => { for (var step = 0; step < 4096; step++) sharedSteps.TryReserve(MiB / 4); });
        check(crossingSteps == 8 * 4096 / 4 / 64 && sharedSteps.Held == 8 * 4096 * (MiB / 4), $"steps taken by many threads read the memory load once for each 64 MiB between them: {crossingSteps}");
        check(ResultStore.LimitFromEnvironment("300") == 300 * MiB && ResultStore.LimitFromEnvironment("1048576") == 1024 * GiB && ResultStore.LimitFromEnvironment("1") == MiB
            && new[] { "1048577", "0", "-5", "+5", " 5", "5 ", "5.0", "0x10", "", "lots", "99999999999999999999" }.All(text => ResultStore.LimitFromEnvironment(text) is null)
            && ResultStore.LimitFromEnvironment(null) is null,
            "the limit main gives is digits alone, 1 MiB to 1 TiB; anything else is no limit");

        var low = false;
        var store = new ResultStore(1000, 600, () => (low ? 100 : 0, 50));
        var a = store.BeginQuery("s1");
        var b = store.BeginQuery("s2");
        check(store.TryReserve(a, 500, true, out _) && !store.TryReserve(a, 200, true, out var queryFull) && queryFull == TruncationReason.QueryBudget
            && store.TryReserve(b, 400, false, out _) && !store.TryReserve(b, 200, false, out var globalFull) && globalFull == TruncationReason.GlobalBudget,
            "reservations stop at the query's half of the budget first, then at the global budget");
        low = true;
        check(!store.TryReserve(b, 1, true, out var system) && system == TruncationReason.SystemMemory && store.TryReserve(b, 1, false, out _),
            "high memory load refuses reservations checked at a seal, before any budget");
        check(!new ResultStore(1000, 600).ChecksSystemMemory && !ResultStore.FromSystem(4L << 20).ChecksSystemMemory && ResultStore.FromSystem().ChecksSystemMemory && store.ChecksSystemMemory,
            "only the process's own store watches the machine's memory load: stores built for checks, and the test hooks' budget override, keep to their budgets however busy the machine is");
        store.Return(a, 500);
        store.Return(b, 401);
        check(store.UsedBytes == 0 && a.UsedBytes == 0 && b.UsedBytes == 0, "returned bytes leave both counters at zero");

        // Sealing: the first page at 64 rows, then at 4,096 rows or 256 KiB, and the rest when the set completes.
        store = new ResultStore(1L << 30, 1L << 29);
        var query = store.BeginQuery("s");
        var set = Open(store, query);
        Fill(set, 0, 63);
        var sealDelay = set.SealDelay;
        check(set.RowsAvailable == 0 && set.HasPendingRows && sealDelay is { } first && first <= TimeSpan.FromMilliseconds(20), "rows wait in the builder until the first page fills (64 rows) or 20 ms pass");
        Fill(set, 63, 1);
        check(set.RowsAvailable == 64 && !set.HasPendingRows, "the first page is sealed at 64 rows, so the first rows are readable at once");
        Fill(set, 64, 10_000);
        var pages = set.PagesFor(0, int.MaxValue);
        check(pages.Skip(1).All(page => page.Rows == PageBuilder.MaxRows || page.Length >= PageBuilder.SealBytes) && set.SealDelay is { } laterDelay && laterDelay <= TimeSpan.FromMilliseconds(200),
            "later pages seal at 4,096 rows or 256 KiB, and idle rows after 200 ms (" + string.Join(",", pages.Select(page => page.Rows)) + ")");
        set.Complete();
        pages = set.PagesFor(0, int.MaxValue);
        var contiguous = pages.Select((page, i) => i == 0 ? page.FirstRow == 0 : page.FirstRow == pages[i - 1].FirstRow + pages[i - 1].Rows).All(ok => ok);
        check(set.IsComplete && set.RowsAvailable == 10_064 && StoredRows(set) == 10_064 && contiguous, "completing a set seals its last rows into contiguous pages");
        var random = new Random(7);
        var lookups = true;
        for (var i = 0; i < 200; i++)
        {
            var firstRow = random.NextInt64(0, 11_000);
            var maxRows = random.Next(1, 6000);
            var expected = pages.Where(page => page.FirstRow < firstRow + maxRows && page.FirstRow + page.Rows > firstRow).ToList();
            lookups &= set.PagesFor(firstRow, maxRows).SequenceEqual(expected);
        }
        check(lookups, "the page directory finds exactly the pages that overlap a row range");
        var descriptor = set.Describe();
        check(descriptor is { State: "complete", RowsRead: 10_064, RowsStored: 10_064, RowsAvailable: 10_064, Truncated: null } && descriptor.BytesStored == pages.Sum(page => (long)page.Length)
            && query.UsedBytes == store.UsedBytes && Held.Bytes(store) >= pages.Sum(page => (long)page.StoredLength) + pages.Count * ResultStore.PageOverhead
            && Held.Bytes(store) < pages.Sum(page => (long)page.StoredLength) + 256 * 1024,
            "a complete set is charged its pages plus overhead and metadata (" + store.UsedBytes + " for " + descriptor.BytesStored + " bytes)");

        // A full budget rolls back the row being written, stops the query, and later sets store nothing.
        store = new ResultStore(2L << 20, 3L << 19);
        query = store.BeginQuery("s");
        set = Open(store, query);
        Fill(set, 0, 20_000);
        set.Complete();
        var later = store.Open(query, 1, 1, 1, "rows", W1Columns, W1Wires);
        var truncated = set.Describe();
        check(truncated.Truncated == "queryBudget" && truncated.RowsRead == 20_000 && truncated.RowsStored < 20_000 && truncated.RowsStored == StoredRows(set) && truncated.RowsAvailable == truncated.RowsStored
            && later is null && query.UsedBytes <= store.QueryBytes,
            "one query stores at most half the budget: whole rows only, later sets of the query are not kept, and the reason is reported (" + truncated.RowsStored + " rows kept)");
        var other = Open(store, store.BeginQuery("s2"));
        Fill(other, 0, 20_000);
        other.Complete();
        check(other.Describe() is { Truncated: "globalBudget", RowsStored: > 0 and < 20_000 } && store.UsedBytes <= store.GlobalBytes, "another query stops at the global budget");

        // Column metadata is reserved like rows: a set whose metadata does not fit is not kept, and its query stops.
        store = new ResultStore(64 * 1024, 64 * 1024);
        query = store.BeginQuery("s");
        IReadOnlyList<ResultColumn> wide = [.. Enumerable.Range(0, 4096).Select(i => new ResultColumn("column_" + i, "int", "text"))];
        var refused = store.Open(query, 0, 1, 1, "rows", wide, [.. wide.Select(_ => WireKind.Text)]);
        check(refused is null && query.Stopped == TruncationReason.QueryBudget && store.UsedBytes == 0 && store.Count == 0 && store.Open(query, 1, 1, 1, "rows", W1Columns, W1Wires) is null,
            "a result set whose column metadata exceeds the budget is not kept, and the query keeps no later sets");

        // Memory pressure is checked at each seal: the page just sealed is kept, nothing after it is stored.
        low = false;
        store = new ResultStore(1L << 30, 1L << 29, () => (low ? 100 : 0, 50));
        query = store.BeginQuery("s");
        set = Open(store, query);
        Fill(set, 0, 64);
        low = true;
        Fill(set, 64, 9000);
        set.Complete();
        check(set.Describe() is { Truncated: "systemMemory", RowsStored: < 9064 } && set.RowsAvailable == StoredRows(set) && set.RowsAvailable >= 64 && query.Stopped == TruncationReason.SystemMemory,
            "high memory load stops storing rows after the current page, and stops the query");
        // A query's own set stops its query at its last seal too: the set is whole, and later sets store nothing.
        query = store.BeginQuery("last");
        set = Open(store, query);
        Fill(set, 0, 10);
        set.Complete();
        check(set.Describe() is { Truncated: null, RowsStored: 10, State: "complete" } && query.Stopped == TruncationReason.SystemMemory && store.Open(query, 1, 1, 1, "rows", W1Columns, W1Wires) is null,
            "high memory load at a query set's final seal keeps the set whole and stops the query");
        // A derived set (a pivot, a diff) stops only itself, at the row after the page sealed under pressure.
        query = store.BeginQuery("derived");
        var derived = store.Open(query, 0, 1, 1, "pivot", W1Columns, W1Wires, derived: true)!;
        Fill(derived, 0, 9000);
        derived.Complete();
        check(derived.Describe() is { Truncated: "systemMemory", RowsStored: 64 } && derived.RowsAvailable == 64 && query.Stopped == TruncationReason.None,
            $"high memory load stops a derived set after the current page and leaves its query's budget open: {derived.Describe().RowsStored} {query.Stopped}");
        // Its last seal has no row after it: the set is whole, so nothing marks it.
        var last = store.Open(query, 1, 1, 1, "pivot", W1Columns, W1Wires, derived: true)!;
        Fill(last, 0, 10);
        last.Complete();
        var exact = store.Open(query, 2, 1, 1, "pivot", W1Columns, W1Wires, derived: true)!;
        Fill(exact, 0, 64);
        exact.Complete();
        check(last.Describe() is { Truncated: null, RowsStored: 10, State: "complete" } && exact.Describe() is { Truncated: null, RowsStored: 64, State: "complete" } && query.Stopped == TruncationReason.None,
            "a derived set whose last page is sealed under high memory load is kept whole and not marked truncated");
        low = false;
        var after = store.Open(query, 3, 1, 1, "pivot", W1Columns, W1Wires, derived: true)!;
        Fill(after, 0, 200);
        after.Complete();
        check(after.Describe() is { Truncated: null, RowsStored: 200 }, "the query stores another derived set once memory is free again");
        // A derived set's first refusal ends it, as it ends a query's: a smaller row that would fit is not stored after
        // the gap, so its stored rows stay a prefix of the rows read.
        store = new ResultStore(16 * 1024, 16 * 1024);
        query = store.BeginQuery("gap");
        var gap = store.Open(query, 0, 1, 1, "pivot", [new ResultColumn("t", "nvarchar(max)", "text")], [WireKind.Text], derived: true)!;
        var kept = 0;
        for (; kept < 1000; kept++)
        {
            gap.CountRow();
            if (gap.BeginRow() is not { } builder) break;
            builder.AppendText(new string('x', 1000));
            if (!gap.TryCommitRow()) break;
        }
        var room = store.TryReserve(query, 64, false, out _);
        if (room) store.Return(query, 64);
        gap.CountRow();
        var next = gap.BeginRow();
        check(kept is > 0 and < 1000 && room && next is null && !gap.TryReserveRows(1) && gap.Describe() is { Truncated: "queryBudget" } described && described.RowsStored == kept && query.Stopped == TruncationReason.None,
            $"a derived set stores nothing after the first row the budget refuses, though a smaller one would fit: {kept} {room} {next is null} {query.Stopped}");

        // Releases: re-executing on a session and results.close return the memory (closing a session or disconnecting does not
        // release anything; SqlService no longer calls the store then).
        store = new ResultStore(1L << 30, 1L << 29);
        var first1 = Open(store, store.BeginQuery("tab-1"));
        Fill(first1, 0, 100);
        first1.Complete();
        var first2 = Open(store, store.BeginQuery("tab-2"));
        Fill(first2, 0, 100);
        var third = Open(store, store.BeginQuery("tab-3"));
        Fill(third, 0, 100);
        third.Complete();
        var rerun = store.BeginQuery("tab-1");
        check(store.Find(first1.ResultId) is null && first1.IsReleased && store.WasReleased(first1.ResultId) && !store.WasReleased(999), "a new query on a session releases the session's earlier results");
        Fill(first2, 100, 100);
        check(first2.Describe().RowsStored == 200 && store.ReleaseSession("tab-2") == 1 && first2.Describe().State == "released" && first2.PagesFor(0, int.MaxValue).Count == 0,
            "closing a session releases its results, even while they are being written");
        var fourth = Open(store, rerun);
        Fill(fourth, 0, 100);
        fourth.Complete();
        check(store.Count == 2 && store.Release(fourth.ResultId) && store.Release(third.ResultId) && !store.Release(third.ResultId) && store.Count == 0 && store.UsedBytes == 0,
            "closing results returns every byte to the budget");

        LimitChanges(check);
        Leases(check);
        Pins(check);
        Collection(check);
        Events(check);
        StreamingSeals(check);
        MemoryReports(check);
        HostReads(check);
    }

    /// <summary>The limit changed on a running store (results.setMemoryLimit, ResultStore.Resize): raising it gives running
    /// and new queries the room at once; lowering it below use drops nothing and refuses what is asked until releases bring
    /// use under it; a stopped query stays stopped; a query's own ceiling stays; concurrent changes keep every counter whole.</summary>
    private static void LimitChanges(Action<bool, string> check)
    {
        const long MiB = 1L << 20, GiB = 1L << 30;
        // The figures a limit gives, as at launch (GlobalBytesFor of the machine's memory), with the live share kept.
        var sized = new ResultStore(2 * GiB, GiB, machineMemory: () => 8 * GiB);
        sized.ShareWithLive(0.5);
        var four = sized.SetLimit(4 * GiB) && sized is { GlobalBytes: 4 * GiB, QueryBytes: 2 * GiB, LiveBytes: 2 * GiB };
        var capped = sized.SetLimit(1024 * GiB) && sized is { GlobalBytes: 6 * GiB, QueryBytes: 3 * GiB };
        var floor = sized.SetLimit(100 * MiB) && sized is { GlobalBytes: 256 * MiB, QueryBytes: 128 * MiB };
        var automatic = sized.SetLimit(null) && sized is { GlobalBytes: 2 * GiB, QueryBytes: GiB, LiveBytes: GiB };
        var fixedStore = ResultStore.FromSystem(4L << 20);
        check(four && capped && floor && automatic && !fixedStore.SetLimit(GiB) && fixedStore is { GlobalBytes: 4L << 20, QueryBytes: 2L << 20 } && ResultStore.FromSystem(null, 300 * MiB).SetLimit(null),
            "a limit set on a running store sizes it as at launch (up to three quarters of memory, never under 256 MiB, 0 automatic) and keeps the live share; the test hooks' fixed budget does not change");

        // Raised: a query storing rows goes on into the new room, a new one has it at once, and so does working memory.
        var store = new ResultStore(2L << 20, 1L << 20);
        var running = store.BeginQuery("running");
        var growing = Open(store, running);
        Fill(growing, 0, 100);
        var stopped = store.BeginQuery("stopped");
        var full = Open(store, stopped);
        Fill(full, 0, 20_000);
        full.Complete();
        var stopReason = stopped.Stopped;
        store.Resize(1L << 30, 1L << 29);
        Fill(growing, 100, 20_000);
        growing.Complete();
        var fresh = Open(store, store.BeginQuery("fresh"));
        Fill(fresh, 0, 20_000);
        fresh.Complete();
        check(stopReason != TruncationReason.None && growing.Describe() is { Truncated: null, RowsStored: 20_100 } && fresh.Describe() is { Truncated: null, RowsStored: 20_000 }
            && store.TryReserveWork(running, 64 * MiB) && store.TryReserveSpare(running, MiB),
            $"raising the limit lets a running query, a new one and working memory use the room at once: {growing.Describe().Truncated} {fresh.Describe().Truncated}");
        check(stopped.Stopped == stopReason && store.Open(stopped, 1, 1, 1, "rows", W1Columns, W1Wires) is null && full.Describe().Truncated is "queryBudget" or "globalBudget",
            "a query that stopped storing stays stopped when the limit is raised");

        // Lowered below use: nothing stored is dropped, a running query stops at its next reservation, a new one stores
        // nothing and working memory is refused, until releases bring use under the new figure.
        store = new ResultStore(1L << 30, 1L << 29);
        var kept = Open(store, store.BeginQuery("kept"));
        Fill(kept, 0, 20_000);
        kept.Complete();
        var loading = store.BeginQuery("loading");
        var cut = Open(store, loading);
        Fill(cut, 0, 100);
        var used = store.UsedBytes;
        var keptBytes = kept.Budget.UsedBytes;
        store.Resize(used / 2, used / 4);
        Fill(cut, 100, 20_000);
        cut.Complete();
        var late = store.BeginQuery("late");
        var refusedOpen = store.Open(late, 0, 1, 1, "rows", W1Columns, W1Wires);
        var work = store.BeginQuery("work");
        // The budget before the rows are read: in the packed pass reading caches pages, charged as working memory.
        var keptCharge = kept.Budget.UsedBytes;
        check(StoredRows(kept) == 20_000 && kept.Describe().Truncated is null && keptCharge == keptBytes && store.UsedBytes > store.GlobalBytes && cut.Describe() is { Truncated: "globalBudget" or "queryBudget", RowsStored: >= 100 and < 20_100 }
            && loading.Stopped != TruncationReason.None && refusedOpen is null && late.Stopped == TruncationReason.GlobalBudget && !store.TryReserveWork(work, 1) && !store.TryReserveSpare(work, 1),
            $"lowering the limit below use drops nothing, stops a running query and refuses new rows and working memory: {cut.Describe().Truncated} {cut.Describe().RowsStored} {late.Stopped} {StoredRows(kept)} {keptCharge - keptBytes} {store.UsedBytes} {store.GlobalBytes} {loading.Stopped} {refusedOpen is null}");
        store.Release(kept.ResultId);
        store.Release(cut.ResultId);
        var again = Open(store, store.BeginQuery("again"));
        Fill(again, 0, 100);
        again.Complete();
        check(store.UsedBytes <= store.GlobalBytes && again.Describe() is { Truncated: null, RowsStored: 100 } && loading.Stopped != TruncationReason.None,
            "once releases bring use under the lowered limit a new query stores again; the stopped one stays stopped");

        // The figure a query stopped at is kept as it was then: the truncation note and the summary's budget name it, not
        // a figure the limit was changed to afterwards. Only a budget stop has one. Unpacked: the first set must fill the budget
        // the second one meets.
        store = new ResultStore(2L << 20, 3L << 19) { Packing = PagePacking.Off };
        var halfFull = store.BeginQuery("half");
        var halfSet = Open(store, halfFull);
        Fill(halfSet, 0, 20_000);
        halfSet.Complete();
        var wholeFull = store.BeginQuery("whole");
        var wholeSet = Open(store, wholeFull);
        Fill(wholeSet, 0, 20_000);
        wholeSet.Complete();
        var atStop = (halfFull.Stopped, halfFull.StoppedBytes, wholeFull.Stopped, wholeFull.StoppedBytes);
        store.Resize(1L << 30, 1L << 29);
        var raisedAfter = (halfFull.StoppedBytes, wholeFull.StoppedBytes);
        store.Resize(1L << 19, 1L << 18);
        var loweredAfter = (halfFull.StoppedBytes, wholeFull.StoppedBytes);
        var pressured = new ResultStore(1L << 30, 1L << 29, () => (100, 50));
        var pressedQuery = pressured.BeginQuery("pressed");
        var pressedSet = Open(pressured, pressedQuery);
        Fill(pressedSet, 0, 9000);
        pressedSet.Complete();
        check(atStop == (TruncationReason.QueryBudget, 3L << 19, TruncationReason.GlobalBudget, 2L << 20) && raisedAfter == (3L << 19, 2L << 20) && loweredAfter == (3L << 19, 2L << 20)
            && pressedQuery.Stopped == TruncationReason.SystemMemory && pressedQuery.StoppedBytes is null && store.BeginQuery("open").StoppedBytes is null,
            $"a query keeps the budget figure it stopped at, whatever the limit becomes; only a budget stop has one: {atStop} {raisedAfter} {loweredAfter} {pressedQuery.StoppedBytes}");
        // Its live share and subscription limit are the figures for a live table.
        var liveStore = new ResultStore(1L << 30, 1L << 29);
        liveStore.ShareWithLive(0.001);
        var liveQuery = new QueryBudget("live:stop", new LiveBudget(64L << 20));
        var liveShare = liveStore.LiveBytes;
        var refusedShare = !liveStore.TryReserve(liveQuery, liveShare + 1, false, out var shareReason);
        liveQuery.Stop(shareReason);
        var limitQuery = new QueryBudget("live:limit", new LiveBudget(1024));
        var refusedLimit = !liveStore.TryReserve(limitQuery, 2048, false, out var limitReason);
        limitQuery.Stop(limitReason);
        check(refusedShare && liveQuery.StoppedBytes == liveShare && refusedLimit && limitQuery.StoppedBytes == 1024,
            $"a live table stops at the live share or its subscription's limit, and keeps that figure: {liveQuery.StoppedBytes} {limitQuery.StoppedBytes}");

        // A query's own ceiling (an actual plan's) stays: the smaller of it and the store's half holds.
        store = new ResultStore(1L << 20, 1L << 19);
        var plan = new QueryBudget("plan", maxBytes: 1000);
        var overCeiling = !store.TryReserve(plan, 2000, false, out var ceilingReason) && ceilingReason == TruncationReason.QueryBudget;
        store.Resize(1L << 30, 1L << 29);
        var stillOver = !store.TryReserve(plan, 2000, false, out _);
        store.Resize(1000, 500);
        check(overCeiling && stillOver && !store.TryReserve(plan, 600, false, out var halfReason) && halfReason == TruncationReason.QueryBudget && store.TryReserve(plan, 500, false, out _),
            "a query's own ceiling stays when the limit changes, and the smaller of it and the new half holds");

        // Concurrent changes: reservations, returns, the live share and resizes together leave every counter whole, never
        // let use pass the larger figure, and leave the live share a fraction of the figure in force. Each worker holds
        // until refused (or 40 MiB), so together they press on the global, query and live figures, not under them.
        store = new ResultStore(64 * MiB, 32 * MiB);
        var queries = Enumerable.Range(0, 8).Select(i => store.BeginQuery("c" + i)).ToArray();
        var live = new QueryBudget("live:c", new LiveBudget(64 * MiB));
        long highest = 0, highestQuery = 0, highestLive = 0;
        var done = 0;
        var refusals = 0;
        var resizer = Task.Run(() =>
        {
            for (var i = 0; i < 4000; i++)
            {
                if (i % 2 == 0) store.Resize(8 * MiB, 4 * MiB); else store.Resize(64 * MiB, 32 * MiB);
                store.ShareWithLive(i % 3 == 0 ? 0.25 : 0.5);
            }
            Volatile.Write(ref done, 1);
        });
        Parallel.For(0, queries.Length + 1, index =>
        {
            var query = index < queries.Length ? queries[index] : live;
            long held = 0;
            // Each goes on for 2,000 steps after the resizes end, so the last figure (64 MiB) is pressed whatever the timing.
            for (var tail = 0; tail < 2000; tail += Volatile.Read(ref done))
            {
                var reserved = store.TryReserve(query, 64 * 1024, false, out _);
                if (reserved)
                {
                    held += 64 * 1024;
                    Raise(ref highest, store.UsedBytes);
                    Raise(ref highestQuery, query.UsedBytes);
                    Raise(ref highestLive, store.LiveUsedBytes);
                }
                else Interlocked.Increment(ref refusals);
                if (!reserved || held >= 40 * MiB) { store.Return(query, held); held = 0; }
            }
            store.Return(query, held);
        });
        resizer.Wait();
        var whole = store.UsedBytes == 0 && store.LiveUsedBytes == 0 && live.Live!.UsedBytes == 0 && queries.All(query => query.UsedBytes == 0);
        // The last ShareWithLive (i = 3999) set a quarter of the figure the last Resize (64 MiB) left.
        var shareFollows = store.LiveBytes == 16 * MiB && store.GlobalBytes == 64 * MiB;
        store.Resize(8 * MiB, 4 * MiB);
        long filled = 0;
        foreach (var query in queries) while (store.TryReserve(query, 64 * 1024, false, out _)) filled += 64 * 1024;
        // Pressed: use went past the small figure (8 MiB) and reservations were refused, yet never past the large one.
        check(whole && highest is > 8 * MiB and <= 64 * MiB && highestQuery <= 32 * MiB && highestLive <= 32 * MiB && refusals > 0 && shareFollows && store.LiveBytes == 2 * MiB && filled == 8 * MiB,
            $"reservations under concurrent limit changes keep every counter whole and within the larger figure, and the next reservations keep to the figure in force: {whole} {highest} {highestQuery} {highestLive} {refusals} {store.LiveBytes} {filled}");
    }

    private static void Raise(ref long highest, long seen)
    {
        for (var top = Interlocked.Read(ref highest); seen > top; top = Interlocked.Read(ref highest))
            if (Interlocked.CompareExchange(ref highest, seen, top) == top) return;
    }

    /// <summary>The service's results.setMemoryLimit: main only, on the control lane, bounded 0 to 1024 GiB, and the status
    /// bar's figure follows by a results.memory event before it answers, though use is unchanged.</summary>
    private static void MemoryLimitMethod(Action<bool, string> check)
    {
        const long GiB = 1L << 30;
        var globals = new List<long>();
        var store = new ResultStore(2 * GiB, GiB, machineMemory: () => 8 * GiB);
        using var service = new SqlService(store, publish: value =>
        {
            var report = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            if (report.GetProperty("type").GetString() == "results.memory") lock (globals) globals.Add(report.GetProperty("globalBytes").GetInt64());
            return true;
        });
        object Set(string body) => service.DispatchAsync("results.setMemoryLimit", JsonDocument.Parse(body).RootElement, HostChecks.Json).GetAwaiter().GetResult();
        long? Last() { lock (globals) return globals.Count > 0 ? globals[^1] : null; }
        service.ReportMemory();
        var raised = (ResultsMemoryLimitResult)Set("{\"limitGiB\":4}");
        var afterRaise = Last();
        var capped = (ResultsMemoryLimitResult)Set("{\"limitGiB\":1024}");
        var automatic = (ResultsMemoryLimitResult)Set("{\"limitGiB\":0}");
        check(raised is { Applied: true, GlobalBytes: 4 * GiB, QueryBytes: 2 * GiB } && afterRaise == 4 * GiB && capped.GlobalBytes == 6 * GiB && automatic.GlobalBytes == 2 * GiB && Last() == 2 * GiB
            && JsonSerializer.Serialize(raised, HostChecks.Json) == "{\"applied\":true,\"globalBytes\":4294967296,\"queryBytes\":2147483648}",
            $"results.setMemoryLimit applies the limit at once, clamped as at launch, and the status bar's figure follows before it answers: {afterRaise} {capped.GlobalBytes} {automatic.GlobalBytes}");
        // A summary's budget carries the figure its query stopped at, and leaves it out when there is none.
        var stoppedJson = JsonSerializer.Serialize(service.SummaryBudget(3L << 30), HostChecks.Json);
        var openJson = JsonSerializer.Serialize(service.SummaryBudget(), HostChecks.Json);
        check(stoppedJson.Contains("\"stoppedBytes\":3221225472") && !openJson.Contains("stoppedBytes"), "a query summary's budget names the figure its query stopped at, and only then: " + stoppedJson + " " + openJson);
        var refusals = new[] { "{\"limitGiB\":1025}", "{\"limitGiB\":-1}", "{}", "{\"limitGiB\":null}", "{\"limitGiB\":1.5}", "{\"limitGiB\":4,\"extra\":1}" }.Select(body =>
        {
            try { Set(body); return "accepted"; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "json"; }
        }).ToArray();
        check(refusals.SequenceEqual(["INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "json", "json"]) && store.GlobalBytes == 2 * GiB
            && service.LaneOf("results.setMemoryLimit") == RequestLane.Control && SqlService.MethodNames.Contains("results.setMemoryLimit"),
            "results.setMemoryLimit refuses a limit outside 0 to 1024 GiB, a missing or non-integer one and unknown members, changing nothing, and runs on the control lane: " + string.Join(",", refusals));
    }

    /// <summary>results.memory reports small increases without a query summary, and reports memory released by
    /// results.close before the response.</summary>
    private static void MemoryReports(Action<bool, string> check)
    {
        var reports = new List<long>();
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store, publish: value =>
        {
            var report = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            if (report.GetProperty("type").GetString() == "results.memory")
                lock (reports) reports.Add(report.GetProperty("usedBytes").GetInt64());
            return true;
        });
        long? Last() { lock (reports) return reports.Count > 0 ? reports[^1] : null; }
        var first = Open(store, store.BeginQuery("s1"));
        Fill(first, 0, 1000);
        first.Complete();
        service.ReportMemory();
        var reported = store.UsedBytes;
        var afterFirst = Last();
        var second = Open(store, store.BeginQuery("s2"));
        Fill(second, 0, 1000);
        second.Complete();
        service.ReportMemory();
        var afterRise = Last();
        var usedAfterRise = store.UsedBytes;
        var close = JsonSerializer.SerializeToElement(new { resultIds = new[] { first.ResultId, second.ResultId } }, HostChecks.Json);
        var closed = (ResultsCloseResult)service.DispatchAsync("results.close", close, HostChecks.Json).GetAwaiter().GetResult();
        check(reported > 0 && afterFirst == reported && afterRise == usedAfterRise
            && usedAfterRise > reported && usedAfterRise - reported < 64L * 1024 * 1024 && closed.Closed == 2 && Last() == 0,
            "results.memory reports a small rise and the fall to 0 before results.close answers: " + afterFirst + ", " + afterRise + ", " + Last());

        // A summary counts as a report, but has no detail: the next check sends the same sample once with it (the Memory
        // panel's results follow the query), then nothing until a change, and a subsequent close still reports 0.
        int Count() { lock (reports) return reports.Count; }
        var third = Open(store, store.BeginQuery("s3"));
        Fill(third, 0, 1000);
        third.Complete();
        // The service's own timer checks once a second too: report the rise first, so the only event left to send is the
        // one the summary owes, whichever check sends it.
        service.ReportMemory();
        var before = Count();
        var summary = service.SummaryBudget();
        service.ReportMemory();
        var afterSummary = Count();
        var detailSample = Last();
        service.ReportMemory();
        var afterAgain = Count();
        close = JsonSerializer.SerializeToElement(new { resultIds = new[] { third.ResultId } }, HostChecks.Json);
        closed = (ResultsCloseResult)service.DispatchAsync("results.close", close, HostChecks.Json).GetAwaiter().GetResult();
        check(summary.UsedBytes > 0 && afterSummary == before + 1 && detailSample == summary.UsedBytes && afterAgain == afterSummary && closed.Closed == 1 && Count() == afterSummary + 1 && Last() == 0,
            "results.memory sends a summary's sample once more with its detail, then deduplicates it, and reports the fall to 0 when the results are closed: " + before + ", " + afterSummary + ", " + afterAgain + ", " + Count() + ", " + Last());

        MemoryBudgetReports(check);
        MemoryLimitMethod(check);
        MemoryDetailReports(check);
    }

    /// <summary>The results.memory event's detail (the Memory panel's Nerd metrics): totals over the stored sets, the
    /// largest few in order, and with nothing compressed yet, stored equal to the rows as read and the codec off.</summary>
    private static void MemoryDetailReports(Action<bool, string> check)
    {
        JsonElement? last = null;
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store, publish: value =>
        {
            var report = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            if (report.GetProperty("type").GetString() == "results.memory") last = report;
            return true;
        });
        service.ReportMemory();
        var empty = last!.Value;
        var emptyDetail = empty.GetProperty("detail");
        check(empty.GetProperty("usedBytes").GetInt64() == 0 && emptyDetail.GetProperty("logicalBytes").GetInt64() == 0 && emptyDetail.GetProperty("largest").GetArrayLength() == 0
            && emptyDetail.GetProperty("heap").GetProperty("committedBytes").GetInt64() is var committed && committed >= 0
            && emptyDetail.GetProperty("heap").GetProperty("freeBytes").GetInt64() is var free && free >= 0 && free <= committed
            && empty.EnumerateObject().First().Name == "type",
            "results.memory's detail for an empty store holds no results, names the managed heap (zeros before the first collection, free within committed), and the event still starts with its type: " + empty);

        var sets = new List<ResultSetBuffer>();
        for (var index = 0; index < ResultStore.MaxLargest + 2; index++)
        {
            var set = Open(store, store.BeginQuery("s" + index), index);
            Fill(set, 0, 200 * (index + 1));
            set.Complete();
            sets.Add(set);
        }
        var live = store.Open(new QueryBudget("live", new LiveBudget(64L << 20)), 0, 1, 1, "rows", W1Columns, W1Wires)!;
        Fill(live, 0, 100);
        live.Complete();
        service.ReportMemory();
        var detail = last!.Value.GetProperty("detail");
        var largest = detail.GetProperty("largest").EnumerateArray().ToArray();
        var expected = sets.Select(set => (Id: set.ResultId, Bytes: set.Progress().BytesStored)).OrderByDescending(set => set.Bytes).Take(ResultStore.MaxLargest).ToArray();
        var total = sets.Sum(set => set.Progress().BytesStored) + live.Progress().BytesStored;
        var codec = detail.GetProperty("codec");
        if (store.Packing == PagePacking.EveryComplete)
        {
            // The packed pass: every complete set is packed, the live table never is, and the figures say so.
            var stored = sets.Sum(set => set.Memory().StoredBytes) + live.BytesStored;
            var packed = sets.Sum(set => set.Memory().Packed);
            check(detail.GetProperty("logicalBytes").GetInt64() == total && detail.GetProperty("storedBytes").GetInt64() == stored && stored < total
                && detail.GetProperty("compressedBytes").GetInt64() == packed && detail.GetProperty("packedLogicalBytes").GetInt64() == total - live.BytesStored
                && largest.Length == ResultStore.MaxLargest
                && largest.Select(entry => (Id: entry.GetProperty("resultId").GetUInt32(), Bytes: entry.GetProperty("logicalBytes").GetInt64())).SequenceEqual(expected)
                && largest.All(entry => entry.GetProperty("storedBytes").GetInt64() < entry.GetProperty("logicalBytes").GetInt64() && entry.GetProperty("state").GetString() == "packed")
                && codec.GetProperty("name").GetString() == ResultStore.CodecName && codec.GetProperty("level").GetInt32() == PageCodec.Quality && codec.GetProperty("pagesPacked").GetInt64() > 0,
                "results.memory's detail totals packed sets as read and as stored, marks them packed and names the codec: " + detail);
        }
        else check(detail.GetProperty("logicalBytes").GetInt64() == total && detail.GetProperty("storedBytes").GetInt64() == total
            && detail.GetProperty("compressedBytes").GetInt64() == 0 && detail.GetProperty("packedLogicalBytes").GetInt64() == 0 && detail.GetProperty("cacheBytes").GetInt64() == 0
            && largest.Length == ResultStore.MaxLargest
            && largest.Select(entry => (Id: entry.GetProperty("resultId").GetUInt32(), Bytes: entry.GetProperty("logicalBytes").GetInt64())).SequenceEqual(expected)
            && largest.All(entry => entry.GetProperty("storedBytes").GetInt64() == entry.GetProperty("logicalBytes").GetInt64() && entry.GetProperty("state").GetString() == "raw"
                && !entry.TryGetProperty("progress", out _) && !entry.TryGetProperty("live", out _))
            && !codec.TryGetProperty("name", out _) && !codec.TryGetProperty("level", out _) && codec.GetProperty("pagesPacked").GetInt64() == 0 && codec.GetProperty("cacheLookups").GetInt64() == 0,
            "results.memory's detail totals every stored set, live tables too, names the largest " + ResultStore.MaxLargest + " as read in order, raw with stored equal to read, and reports the codec off: " + detail);

        // A live view's table is named as one when it is among the largest.
        foreach (var set in sets) store.Release(set.ResultId);
        service.ReportMemory();
        var only = last!.Value.GetProperty("detail").GetProperty("largest").EnumerateArray().ToArray();
        check(only is [var entry] && entry.GetProperty("resultId").GetUInt32() == live.ResultId && entry.GetProperty("live").GetBoolean(),
            "results.memory's detail marks a live view's table, which no Results tab names: " + last);
    }

    private static void MemoryBudgetReports(Action<bool, string> check)
    {
        var reports = new List<(long Used, long Limit, long Seq)>();
        var details = new List<(int Texts, long ReadingBytes, long NameBytes)>();
        var sent = new List<IndexMemoryDetail>();
        var store = new ResultStore(1L << 30, 1L << 29);
        long resultsUsed = -1;
        Func<bool>? during = null;
        SqlService? self = null;
        using var service = self = new SqlService(store, publish: value =>
        {
            if (value is IndexMemoryEvent indexEvent)
            {
                lock (reports) sent.Add(indexEvent.Detail);
                if (during is { } inside) { during = null; if (!inside()) return false; }
            }
            var report = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            var used = report.GetProperty("usedBytes").GetInt64();
            if (report.GetProperty("type").GetString() == "results.memory")
            {
                Interlocked.Exchange(ref resultsUsed, used);
                return true;
            }
            lock (reports)
            {
                var detail = report.GetProperty("detail");
                details.Add((detail.GetProperty("texts").GetInt32(), detail.GetProperty("readingBytes").GetInt64(), detail.GetProperty("nameBytes").GetInt64()));
                reports.Add((used, report.GetProperty("globalBytes").GetInt64(), report.GetProperty("seq").GetInt64()));
                return reports.Count != 1;
            }
        });
        long clock = 0;
        service.IndexDetailClock = () => Volatile.Read(ref clock);
        service.ReportMemory();
        check(Interlocked.Read(ref resultsUsed) == 0, "results.memory reports the initial empty store");
        var pool = service.Search.Pool;
        service.ReportIndexMemory(); // Refused by the control lane.
        service.ReportIndexMemory(); // Retried with the same sequence.
        var name = pool.TryAcquire("dbo.Orders");
        service.ReportIndexMemory();
        service.ReportIndexMemory(); // No change to report.
        pool.Release([name]);
        service.ReportIndexMemory();
        var limit = service.Search.Limits.MemoryBytes;
        lock (reports)
            check(reports.SequenceEqual([(0L, limit, 1L), (0L, limit, 1L), (StringPool.Cost("dbo.Orders"), limit, 2L), (0L, limit, 3L)]),
                "explorer.index.memory reports the shared index budget, retries refused samples, and reports bytes released");
        lock (reports)
            check(details.SequenceEqual([(0, 0L, 0L), (0, 0L, 0L), (1, StringPool.Cost("dbo.Orders"), 0L), (0, 0L, 0L)]),
                "explorer.index.memory carries what the index holds, read as each event goes out (a pooled text no table holds yet is still being read)");
        lock (reports)
            check(ReferenceEquals(sent[0], sent[1]) && !ReferenceEquals(sent[1], sent[2]),
                "a refused index report's detail is kept for its retry rather than walking the index again");
        // A finished search (or build) changes no byte, yet its time goes out with the next check; a search changes nothing the
        // index holds, so its report reuses the last walk.
        var walks = service.Search.DetailWalks;
        service.Search.Finish(build: false, 7);
        service.ReportIndexMemory();
        service.ReportIndexMemory(); // Nothing more to report.
        lock (reports)
            check(reports.Count == 5 && reports[^1] == (0L, limit, 4L) && details.Count == 5 && sent[^1] is { LastSearchMs: 7, LastBuildMs: null }
                && service.Search.DetailWalks == walks,
                "a finished search sends an index report with its time though the budget is unchanged, without walking the index again");
        // While one report is walking (here, inside its publish), the timer's check skips its tick instead of queueing behind it.
        // The hook is set before the build finishes, so whichever thread sends the report (this one or the timer's) runs it.
        var skipped = false;
        during = () =>
        {
            var tick = Task.Run(() => self!.ReportIndexMemory(wait: false));
            skipped = tick.Wait(TimeSpan.FromSeconds(30));
            return true;
        };
        service.Search.Finish(build: true, 30);
        service.ReportIndexMemory();
        lock (reports)
            check(skipped && reports.Count == 6 && sent.Count == 6 && sent[^1] is { LastBuildMs: 30 } && service.Search.DetailWalks == walks + 1,
                "the timer's index report skips a tick while another report holds the walk, and never queues behind it; a finished build walks again");
        // While a build adds to the budget, the walk runs at most every few seconds: between walks a report brings the last walk up to
        // date, the pool's counts afresh and the growth as reading, and a fall walks at once.
        var grown = service.Search.DetailWalks;
        var read = pool.TryAcquire("dbo.Customers");
        service.ReportIndexMemory();
        var more = pool.TryAcquire("dbo.Invoices");
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.DetailWalks == grown && details[^1] == (2, StringPool.Cost("dbo.Customers") + StringPool.Cost("dbo.Invoices"), 0L)
                && sent[^1] is { LastBuildMs: 30, LastSearchMs: 7 },
                "a build's growth within the walk interval is reported without walking, the pool's counts afresh and the growth as reading");
        Interlocked.Add(ref clock, SqlService.IndexDetailWalkMs);
        var last = pool.TryAcquire("dbo.Payments");
        service.ReportIndexMemory();
        check(service.Search.DetailWalks == grown + 1, "once the interval has passed, a growing budget walks the index again");
        // A fall that stays at or above the last walk's figure is brought up to date without walking; any fall below it
        // (eviction, lowered limit, released lease) walks and publishes immediately rather than waiting for the walk interval.
        var extra = pool.TryAcquire("dbo.Credits");
        service.ReportIndexMemory();
        pool.Release([extra]);
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.DetailWalks == grown + 1 && details[^1] == (3, StringPool.Cost("dbo.Customers") + StringPool.Cost("dbo.Invoices") + StringPool.Cost("dbo.Payments"), 0L), "a fall back to the last walk's figure is reported without walking");
        var reported = reports.Count;
        pool.Release([read, more, last]);
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.DetailWalks == grown + 2 && reports.Count == reported + 1 && details[^1] == (0, 0L, 0L) && reports[^1].Used == 0,
                "a fall below the last walk's figure walks and publishes immediately without waiting for the walk interval");
        // A second check after the immediate shrink walk changes nothing and walks nothing.
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.DetailWalks == grown + 2 && reports.Count == reported + 1, "a repeat check after a shrink walk sends nothing");
        // A build stopped or failed part way keeps no time, but its end walks the index again so no read is left showing as running.
        var held = pool.TryAcquire("dbo.Refunds");
        service.ReportIndexMemory();
        var stopped = service.Search.DetailWalks;
        var builds = service.Search.Builds;
        service.Search.Ended();
        service.ReportIndexMemory();
        lock (reports)
            check(stopped == grown + 2 && service.Search.DetailWalks == grown + 3 && service.Search.Builds == builds + 1 && sent[^1] is { LastBuildMs: 30 },
                "a stopped build's end walks the index again, though the budget is unchanged, and keeps the last finished build's time");
        // A disconnect drops its index and walks at once, within the interval and below the last walk's figure.
        var connectionId = Guid.NewGuid().ToString();
        service.Search.Held(connectionId).Put(new DatabaseIndex("Gone", Array.Empty<IndexedObject>(), 0, 0, 0));
        var forgets = service.Search.Forgets;
        pool.Release([held]);
        service.Search.Forget(connectionId);
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.Forgets == forgets + 1 && service.Search.DetailWalks == grown + 4 && reports[^1].Used == 0,
                "a disconnect walks the index at once, though the walk interval has not passed");
        // A disconnect whose index freed no byte (it held only a set another connection shares) is still reported.
        var empty = Guid.NewGuid().ToString();
        service.Search.Held(empty).Put(new DatabaseIndex("Shared", Array.Empty<IndexedObject>(), 0, 0, 0));
        var before = reports.Count;
        service.Search.Forget(empty);
        service.ReportIndexMemory();
        lock (reports)
            check(reports.Count == before + 1 && service.Search.DetailWalks == grown + 5, "a disconnect that frees no byte still sends an index report");
        // A build that ends between reading the counters and the budget: the event carries the budget read after the counters,
        // and the next check sees the end and walks at once, so no read is left showing as running.
        var racing = pool.TryAcquire("dbo.Shipments");
        service.ReportIndexMemory();
        var raced = service.Search.DetailWalks;
        service.IndexCountersRead = () =>
        {
            service.IndexCountersRead = null;
            pool.Release([racing]);
            service.Search.Ended();
        };
        service.ReportIndexMemory();
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.DetailWalks == raced + 1 && reports[^1].Used == 0 && details[^1] == (0, 0L, 0L),
                "a build ending between the counters and the budget is walked at the next check, with nothing left as reading");
        // A read charges its records and texts as it runs, so holding it changes no byte: once the interval has passed, a last walk
        // that still shows reading is walked again, and a walk that finds nothing new sends nothing.
        var lateName = pool.TryAcquire("dbo.Late")!;
        var builder = new ObjectTable.Builder();
        builder.Text(lateName);
        builder.Add("procedure", "storedProcedures", null, null, lateName, null, false);
        var lateBytes = IndexMemory.RecordBytes + IndexMemory.SlotBytes;
        service.Search.Budget.Force(lateBytes);
        service.ReportIndexMemory();
        var beforeHeld = service.Search.DetailWalks;
        var reportsHeld = reports.Count;
        Interlocked.Add(ref clock, SqlService.IndexDetailWalkMs);
        service.ReportIndexMemory();
        var stillReading = (Walks: service.Search.DetailWalks, Reports: reports.Count);
        var lateConnection = Guid.NewGuid().ToString();
        service.Search.Held(lateConnection).Put(new DatabaseIndex("Late", builder.Build(), lateBytes, 0, 0, pooled: true));
        service.ReportIndexMemory();
        lock (reports)
            check(stillReading == (beforeHeld + 1, reportsHeld) && reports.Count == reportsHeld && service.Search.DetailWalks == beforeHeld + 1 && details[^1].ReadingBytes > 0,
                "a read still running is walked again after the interval, and a walk that finds nothing new sends nothing: " + stillReading);
        // The walk that finds it held is refused once (the control lane full); the next check sends it without walking again.
        Interlocked.Add(ref clock, SqlService.IndexDetailWalkMs);
        during = () => false;
        service.ReportIndexMemory();
        var refused = (Walks: service.Search.DetailWalks, Reports: reports.Count);
        service.ReportIndexMemory();
        lock (reports)
            check(refused == (beforeHeld + 2, reportsHeld) && service.Search.DetailWalks == beforeHeld + 2 && reports.Count == reportsHeld + 1
                && details[^1] == (1, 0L, StringPool.Cost("dbo.Late")) && reports[^1].Used == lateBytes + StringPool.Cost("dbo.Late"),
                "a database held without changing the budget stops showing as reading at the first check after the interval, and a refused walk is sent at the next check: " + refused);
        // A limit change (explorer.index.setMemoryLimit or explorer.index's memoryLimitMiB) is reported though no byte moved, once.
        var beforeLimit = reports.Count;
        service.Search.SetMemoryLimit(1024);
        service.ReportIndexMemory();
        service.ReportIndexMemory();
        lock (reports)
            check(reports.Count == beforeLimit + 1 && reports[^1].Limit == 1024L * 1024 * 1024 && reports[^1].Used == lateBytes + StringPool.Cost("dbo.Late"),
                "a changed index memory limit goes out with the next report, once, as the budget the Memory panel shows");
        service.Search.Forget(lateConnection);
        service.ReportIndexMemory();
        // A walk over a table of many texts grows the set; with no build running, it gives the arrays (no budget charges them) back.
        var wide = new ObjectTable.Builder();
        var wideNames = Enumerable.Range(0, 64).Select(at => pool.TryAcquire("dbo.Wide" + at)!).ToArray();
        foreach (var wideName in wideNames) wide.Text(wideName);
        foreach (var wideName in wideNames) wide.Add("table", "tables", null, null, wideName, null, false);
        var wideConnection = Guid.NewGuid().ToString();
        var wideBytes = 64 * (IndexMemory.RecordBytes + IndexMemory.SlotBytes);
        service.Search.Budget.Force(wideBytes);
        service.Search.Held(wideConnection).Put(new DatabaseIndex("Wide", wide.Build(), wideBytes, 0, 0, pooled: true));
        check(service.Search.MemoryDetail().Objects == 64 && service.Search.WalkSetCapacity < 16,
            "with no build running, a walk gives back its set's arrays, which no budget charges: " + service.Search.WalkSetCapacity);
        service.Search.Forget(wideConnection);
        service.ReportIndexMemory();
        // Live counters outside the walked index (scan scratch) publish immediately going up and returning to 0 without walking,
        // while a leased eviction (which moves bytes out of ListingBytes into LeasedEvictedBytes with unchanged Budget.Used)
        // forces an immediate re-walk so nothing is double-counted.
        var scratchBefore = (Walks: service.Search.DetailWalks, Reports: reports.Count);
        using (var slot = service.Search.ColdSearches.Pool.AcquireAsync(TimeSpan.FromSeconds(1), CancellationToken.None).GetAwaiter().GetResult())
        {
            service.ReportIndexMemory();
            lock (reports)
                check(slot is not null && service.Search.DetailWalks == scratchBefore.Walks
                    && reports.Count == scratchBefore.Reports + 1 && sent[^1].ScratchBytes == ColdSearchPool.SlotScratchBytes,
                    $"acquiring a cold-scan scratch slot publishes ScratchBytes immediately without walking (walks={service.Search.DetailWalks - scratchBefore.Walks}, scratch={sent[^1].ScratchBytes})");
        }
        service.ReportIndexMemory();
        lock (reports)
            check(service.Search.DetailWalks == scratchBefore.Walks
                && reports.Count == scratchBefore.Reports + 2 && sent[^1].ScratchBytes == 0,
                $"releasing a cold-scan scratch slot publishes ScratchBytes=0 immediately without walking (scratch={sent[^1].ScratchBytes})");

        var leasedConnection = Guid.NewGuid().ToString();
        var listingBytes = new byte[4096];
        var leasedDb = new DatabaseIndex("Leased", Array.Empty<IndexedObject>(), IndexStub.Bytes, 0, 0);
        service.Search.Budget.Force(IndexStub.Bytes + listingBytes.Length);
        service.Search.Held(leasedConnection).Put(leasedDb);
        leasedDb.AttachListing(listingBytes);
        leasedDb.ListingCharge = listingBytes.Length;
        service.ReportIndexMemory();
        var beforeLeasedEvict = (Walks: service.Search.DetailWalks, Reports: reports.Count);
        using (var lease = leasedDb.Lease(IndexLedgerTier.Listing))
        {
            var (_, evicted) = leasedDb.Evict(IndexLedgerTier.Listing, pool, service.Search.Budget, null, skipLeased: false, requireEvictable: false);
            service.ReportIndexMemory();
            lock (reports)
            {
                var d = sent[^1];
                var used = reports[^1].Used;
                check(evicted && service.Search.DetailWalks == beforeLeasedEvict.Walks + 1
                    && reports.Count == beforeLeasedEvict.Reports + 1
                    && d.ListingBytes == 0 && d.LeasedEvictedBytes == listingBytes.Length
                    && d.RecordBytes + d.StubBytes + d.ListingBytes + d.LeasedEvictedBytes + d.NameBytes + d.DefinitionBytes + d.ReadingBytes == used,
                    $"evicting a leased tier forces an immediate re-walk with zero double-counting (listing={d.ListingBytes}, leased={d.LeasedEvictedBytes}, used={used})");
            }
        }
        service.ReportIndexMemory();
        lock (reports)
            check(sent[^1].LeasedEvictedBytes == 0 && reports[^1].Used == IndexStub.Bytes,
                $"disposing the evicted lease shrinks and publishes LeasedEvictedBytes=0 immediately (leased={sent[^1].LeasedEvictedBytes}, used={reports[^1].Used})");
        service.Search.Forget(leasedConnection);
        service.ReportIndexMemory();
    }

    /// <summary>Released pages are large arrays that only a gen2 collection frees; the store triggers one itself.</summary>
    private static void Collection(Action<bool, string> check)
    {
        // Raw pages throughout: these measure what a release gives back, and packing frees memory of its own first.
        var store = new ResultStore(1L << 30, 1L << 30) { Packing = PagePacking.Off };
        var set = Open(store, store.BeginQuery("s"));
        Fill(set, 0, 600_000);
        set.Complete();
        var held = GC.GetTotalMemory(false);
        var collections = GC.CollectionCount(2);
        var stored = store.UsedBytes;
        store.Release(set.ResultId);
        SpinWait.SpinUntil(() => GC.CollectionCount(2) > collections, 15_000);
        var after = GC.GetTotalMemory(false);
        check(stored > 64L * 1024 * 1024 && GC.CollectionCount(2) > collections && held - after > stored / 2,
            "releasing more than 64 MiB of results collects them (" + held / 1048576 + " MB held, " + after / 1048576 + " MB after)");

        // results.close releases one id per call, and four results of about 25 MiB each are each below the threshold.
        foreach (var together in new[] { false, true })
        {
            store = new ResultStore(1L << 30, 1L << 30) { Packing = PagePacking.Off };
            List<ResultSetBuffer> sets = [];
            for (var i = 0; i < 4; i++)
            {
                var small = Open(store, store.BeginQuery("s" + i));
                Fill(small, 0, 120_000);
                small.Complete();
                sets.Add(small);
            }
            held = GC.GetTotalMemory(false);
            collections = GC.CollectionCount(2);
            stored = store.UsedBytes;
            var largest = sets.Max(item => item.Describe().BytesStored);
            var released = together ? store.Release(sets.Select(item => item.ResultId)) : sets.Count(item => store.Release(item.ResultId));
            SpinWait.SpinUntil(() => GC.CollectionCount(2) > collections, 15_000);
            after = GC.GetTotalMemory(false);
            check(largest < 64L * 1024 * 1024 && stored > 64L * 1024 * 1024 && released == 4 && store.UsedBytes == 0 && GC.CollectionCount(2) > collections && held - after > stored / 2,
                "releasing more than 64 MiB in results under 64 MiB each, " + (together ? "in one call" : "one at a time") + ", collects them ("
                + held / 1048576 + " MB held, " + after / 1048576 + " MB after)");
        }

        // Only a compacting collection returns memory to the operating system. Closing a large result while a small one
        // remains compacts (it copies little), and so does closing the last one, although it releases less than 64 MiB.
        store = new ResultStore(1L << 30, 1L << 30) { Packing = PagePacking.Off };
        var kept = Open(store, store.BeginQuery("kept"));
        Fill(kept, 0, 120_000);
        kept.Complete();
        var large = Open(store, store.BeginQuery("large"));
        Fill(large, 0, 600_000);
        large.Complete();
        // The working set, not GC.GetGCMemoryInfo(), which describes the heap as of the last collection.
        held = Environment.WorkingSet;
        var keptBytes = kept.Describe().BytesStored;
        var largeBytes = large.Describe().BytesStored;
        // Whether the release was followed by a full blocking collection that compacted.
        bool Compacts(Action release)
        {
            var index = GC.GetGCMemoryInfo(GCKind.FullBlocking).Index;
            release();
            SpinWait.SpinUntil(() => GC.GetGCMemoryInfo(GCKind.FullBlocking).Index > index, 15_000);
            var info = GC.GetGCMemoryInfo(GCKind.FullBlocking);
            return info.Index > index && info.Compacted;
        }
        var first = Compacts(() => store.Release(large.ResultId));
        var second = Compacts(() => store.Release(kept.ResultId));
        var left = Environment.WorkingSet;
        check(keptBytes is > 16L * 1024 * 1024 and < 64L * 1024 * 1024 && largeBytes > 64L * 1024 * 1024 && first && second && held - left > (keptBytes + largeBytes) / 2,
            "closing a large result, then the last small one, compacts both times and returns the memory (" + first + "/" + second + ", working set " + held / 1048576 + " MB, then " + left / 1048576 + " MB)");
    }

    private static void Events(Action<bool, string> check)
    {
        var events = new List<(JsonElement Body, bool Droppable)>();
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Open(store, store.BeginQuery("s"));
        var clock = Stopwatch.StartNew();
        using (var sink = new QueryEventSink((value, droppable) => { lock (events) events.Add((JsonSerializer.SerializeToElement(value, HostChecks.Json), droppable)); }))
        {
            sink.Opened(set);
            Fill(set, 0, PageBuilder.FirstPageRows);
            sink.Sealed(set);
            int immediate;
            lock (events) immediate = events.Count(item => Type(item.Body) == "progress");
            check(set.RowsAvailable == PageBuilder.FirstPageRows && immediate == 1, "the first sealed page is reported at once, not at the next progress tick");
            sink.Progress(0, 1, 1, 1);
            for (var i = 0; i < 50; i++)
            {
                Fill(set, i, 1);
                sink.RowsChanged();
                sink.Message(new("message " + i, i % 2 == 0 ? "info" : "error"));
                Thread.Sleep(10);
            }
            set.Complete();
            sink.Closed(set);
            // The tick is still live until the sink is disposed and may report progress for the sets still open (none here).
            Thread.Sleep(130);
            sink.Message(new("after close", "info"));
        }
        var elapsed = clock.ElapsedMilliseconds;
        var types = events.Select(item => Type(item.Body)).ToList();
        var closed = types.IndexOf("resultSet.closed");
        var progress = types.Count(type => type == "progress");
        var lastMessages = types.LastIndexOf("messages");
        check(types[0] == "resultSet.opened" && closed > 0 && types.LastIndexOf("resultSet.closed") == closed
            && events[closed].Body.GetProperty("descriptor").GetProperty("rowsAvailable").GetInt64() == set.RowsAvailable
            && events.Skip(closed + 1).Where(item => Type(item.Body) == "progress").All(item => item.Body.GetProperty("results").GetArrayLength() == 0)
            && lastMessages > closed && events[lastMessages].Body.GetProperty("messages").EnumerateArray().Last().GetProperty("text").GetString() == "after close"
            && events.Where(item => Type(item.Body) == "messages").SelectMany(item => item.Body.GetProperty("messages").EnumerateArray()).Any(entry => entry.GetProperty("kind").GetString() == "error")
            && progress >= 1 && progress <= elapsed / 100 + 2 && events.All(item => item.Droppable == Type(item.Body) is "progress" or "messages"),
            "query events: opened first, progress coalesced to 10 a second (" + progress + " in " + elapsed + " ms), messages batched and droppable, closed once with the final descriptor and never reported by later progress");
        var count = events.Count;
        Thread.Sleep(250);
        check(events.Count == count, "nothing is emitted after the sink is disposed");

        // Every set's first page is reported at once, within the 100 ms spacing too, so a script of one-row sets shows each
        // set's row without waiting for a tick; a set's later pages still wait for the spacing. A first page is reported
        // before Sealed returns (by Sealed, or by a tick that got there first); a later page may be reported once 100 ms
        // passed since the first, which a starved CI runner can make happen between two calls, so only sets whose two seals
        // fell within 100 ms judge the spacing.
        var reports = new List<(uint ResultId, long RowsAvailable)>();
        using (var sink = new QueryEventSink((value, _) =>
        {
            var body = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            if (body.GetProperty("type").GetString() != "progress") return;
            lock (reports) foreach (var result in body.GetProperty("results").EnumerateArray()) reports.Add((result.GetProperty("resultId").GetUInt32(), result.GetProperty("rowsAvailable").GetInt64()));
        }))
        {
            bool Reported(uint id, long rows) { lock (reports) return reports.Any(item => item.ResultId == id && item.RowsAvailable >= rows); }
            var query = store.BeginQuery("one-row sets");
            int sets = 0, firstAtOnce = 0, spaced = 0, laterAtOnce = 0;
            for (var i = 0; i < 20 && (i < 3 || spaced == 0); i++)
            {
                var single = Open(store, query, i);
                sets++;
                sink.Opened(single);
                Fill(single, 0, 1);
                single.Seal();
                var before = Environment.TickCount64;
                sink.Sealed(single);
                if (Reported(single.ResultId, 1)) firstAtOnce++;
                Fill(single, 1, 1);
                single.Seal();
                sink.Sealed(single);
                var later = Reported(single.ResultId, 2);
                if (Environment.TickCount64 - before < 100) { spaced++; if (later) laterAtOnce++; }
                single.Complete();
                sink.Closed(single);
            }
            check(firstAtOnce == sets && spaced > 0 && laterAtOnce == 0, "each set's first sealed page is reported at once, bypassing the coalescing; its later pages are not ("
                + firstAtOnce + " of " + sets + " first pages at once, " + laterAtOnce + " of " + spaced + " later pages within 100 ms)");
        }

        // A set that stopped storing says why in its progress, not only when it closes: the statement may read on for minutes.
        var said = new List<(uint ResultId, string? Truncated, long RowsRead, long RowsStored)>();
        using (var sink = new QueryEventSink((value, _) =>
        {
            var body = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            if (body.GetProperty("type").GetString() != "progress") return;
            lock (said) foreach (var result in body.GetProperty("results").EnumerateArray())
                said.Add((result.GetProperty("resultId").GetUInt32(), result.TryGetProperty("truncated", out var reason) ? reason.GetString() : null, result.GetProperty("rowsRead").GetInt64(), result.GetProperty("rowsStored").GetInt64()));
        }))
        {
            var small = new ResultStore(4L << 20, 1L << 20);
            var query = small.BeginQuery("full");
            var whole = Open(small, query);
            sink.Opened(whole);
            Fill(whole, 0, 1);
            whole.Seal();
            sink.Sealed(whole);
            var full = Open(small, query, 1);
            sink.Opened(full);
            Fill(full, 0, 200_000);
            full.Seal();
            sink.Sealed(full);
            List<(uint ResultId, string? Truncated, long RowsRead, long RowsStored)> seen;
            lock (said) seen = [.. said];
            check(query.Stopped == TruncationReason.QueryBudget && seen.Where(item => item.ResultId == whole.ResultId).All(item => item.Truncated is null)
                && seen.Any(item => item.ResultId == full.ResultId && item.Truncated == "queryBudget" && item.RowsRead == 200_000 && item.RowsStored < item.RowsRead),
                "progress says why a set stopped storing rows while it is still open, and nothing for a set that stores them all");
        }
    }

    /// <summary>Sealing committed rows while a row is open (mid-row TDS packet wait), deterministic first-page/idle
    /// seal thresholds, synchronized-only open-row sealing, and QueryEventSink timer auto-sealing.</summary>
    private static void StreamingSeals(Action<bool, string> check)
    {
        // 1. PageBuilder.SealCommitted preserves open row cells, bitmaps across byte boundaries, CellLength, and ExactValue.
        var openRowOk = true;
        var detail = "";
        foreach (var committedCount in new[] { 1, 7, 8, 9 })
        {
            var builder = new PageBuilder(1, [WireKind.Text, WireKind.Text, WireKind.Binary]);
            for (var r = 0; r < committedCount; r++)
            {
                builder.BeginRow();
                if (r % 2 == 0) { builder.AppendText("r" + r, truncated: r == committedCount - 1); builder.Measure(100 + r, 200 + r); }
                else { builder.AppendNull(error: r == 1); builder.Measure(0, 0, exact: false); }
                builder.AppendFloat(1.0 + r * 1e-16);
                builder.Measure(4, 8);
                builder.AppendBinary([(byte)r, (byte)(r + 1)]);
                builder.Measure(2, 2);
                builder.CommitRow();
            }
            // Start an open row with NULL/error/truncated/exact flags on col 0 and col 1, leaving col 2 unwritten.
            builder.BeginRow();
            builder.AppendText("open-cut", truncated: true);
            builder.Measure(999, 1998);
            builder.AppendFloat(1.0000000000000002);
            builder.Measure(1, 8);

            var firstPage = builder.SealCommitted(out var firstLengths);
            var decodedFirst = PageReader.Read(firstPage, [WireKind.Text, WireKind.Text, WireKind.Binary]);
            if (decodedFirst.FirstRow != 0 || decodedFirst.Rows.Length != committedCount || firstLengths.Rows != committedCount)
            { openRowOk = false; detail = "first page count mismatch at " + committedCount; break; }
            for (var r = 0; r < committedCount; r++)
            {
                var cell0 = decodedFirst.Rows[r][0];
                var wantNull = r % 2 != 0;
                var wantCut = !wantNull && r == committedCount - 1;
                var wantErr = wantNull && r == 1;
                if (wantNull ? (cell0.Flags & PageReader.Null) == 0 || ((cell0.Flags & PageReader.Error) != 0) != wantErr
                    : cell0.Text != "r" + r || ((cell0.Flags & PageReader.Truncated) != 0) != wantCut)
                { openRowOk = false; detail = "committed row " + r + " mismatch at " + committedCount; break; }
            }
            if (!openRowOk) break;
            if (firstLengths.Cells.Any(c => c.Row >= committedCount) || firstLengths.Exacts.Any(e => e.Row >= committedCount))
            { openRowOk = false; detail = "open row sidecar leaked into sealed page at " + committedCount; break; }

            // Finish col 2 of the open row and commit it on the next page.
            builder.AppendBinary([0xAA, 0xBB, 0xCC]);
            builder.Measure(3, 3);
            builder.CommitRow();
            var secondPage = builder.Seal(out var secondLengths);
            var decodedSecond = PageReader.Read(secondPage, [WireKind.Text, WireKind.Text, WireKind.Binary]);
            if (decodedSecond.FirstRow != committedCount || decodedSecond.Rows.Length != 1
                || decodedSecond.Rows[0][0].Text != "open-cut" || (decodedSecond.Rows[0][0].Flags & PageReader.Truncated) == 0
                || decodedSecond.Rows[0][2].Text != "0xAABBCC"
                || !secondLengths.TryCell(0, 0, out var openCell) || openCell.Chars != 999 || openCell.Bytes != 1998
                || !secondLengths.TryExact(0, 1, out var openExact) || openExact != 1.0000000000000002)
            { openRowOk = false; detail = "shifted open row mismatch at " + committedCount; break; }
        }
        // Also verify SealCommitted when open row has NULL + Error bit on a column where committed rows have no NULLs/Errors,
        // and verify AbortRow after SealCommitted leaves zero trace.
        var abortBuilder = new PageBuilder(1, [WireKind.Text, WireKind.Text]);
        for (var r = 0; r < 3; r++) { abortBuilder.BeginRow(); abortBuilder.AppendText("ok" + r); abortBuilder.AppendText("v" + r); abortBuilder.CommitRow(); }
        abortBuilder.BeginRow();
        abortBuilder.AppendNull(error: true);
        var sealedClean = abortBuilder.SealCommitted(out _);
        var decodedClean = PageReader.Read(sealedClean, [WireKind.Text, WireKind.Text]);
        abortBuilder.AbortRow();
        abortBuilder.BeginRow();
        abortBuilder.AppendText("after");
        abortBuilder.AppendText("abort");
        abortBuilder.CommitRow();
        var afterAbort = PageReader.Read(abortBuilder.Seal(), [WireKind.Text, WireKind.Text]);
        check(openRowOk && decodedClean.Rows.Length == 3 && decodedClean.Rows.All(r => r[0].Flags == 0)
            && afterAbort.FirstRow == 3 && afterAbort.Rows.Length == 1 && afterAbort.Rows[0][0].Text == "after" && afterAbort.Rows[0][0].Flags == 0,
            "PageBuilder.SealCommitted preserves open rows across byte boundaries, sidecars, exact floats, and AbortRow" + (detail.Length == 0 ? "" : ": " + detail));

        // 2. Deterministic TrySealIfDue thresholds and synchronized-only open-row gating.
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Open(store, store.BeginQuery("seals"));
        var beforeFirst = Environment.TickCount64;
        Fill(set, 0, 1);
        var afterFirst = Environment.TickCount64;
        var tooEarlyFirst = set.TrySealIfDue(beforeFirst + 19);
        var dueFirst = set.TrySealIfDue(afterFirst + 20);
        var rowsAfterFirst = set.RowsAvailable;
        var beforeIdle = Environment.TickCount64;
        Fill(set, 1, 1);
        var afterIdle = Environment.TickCount64;
        var tooEarlyIdle = set.TrySealIfDue(beforeIdle + 199);
        // Unsynchronized open row must never be sealed concurrently (protects BigQuery / ForXml writers); direct Seal() still guards open rows.
        set.CountRow();
        var unsync = set.BeginRow(synchronized: false)!;
        var blockedUnsync = set.TrySealIfDue(afterIdle + 500);
        var directSealThrew = false;
        try { set.Seal(); } catch (InvalidOperationException) { directSealThrew = true; }
        SyntheticRows.WriteCells("W1", 2, unsync);
        set.TryCommitRow();
        // Synchronized open row CAN seal earlier committed rows mid-row while holding SyncRoot for cell writes.
        set.CountRow();
        var sync = set.BeginRow(synchronized: true)!;
        lock (set.SyncRoot) sync.EndFormatted(CellFormat.WriteInteger(sync.BeginFormatted(), 3));
        var sealedMidRow = set.TrySealIfDue(afterIdle + 500);
        var rowsWhileMidRow = set.RowsAvailable;
        lock (set.SyncRoot)
        {
            sync.AppendText("Customer 0000000003 GmbH");
            sync.AppendText("2026-01-01 00:00:00.000");
            sync.AppendText("3.00");
            sync.AppendText("00000000-0000-0000-0000-000000000003");
            sync.AppendText("mid-row");
            sync.AppendText("1");
            sync.AppendFloat(3.5);
        }
        set.TryCommitRow();
        set.Complete();
        check(!tooEarlyFirst && dueFirst && rowsAfterFirst == 1 && !tooEarlyIdle && !blockedUnsync && directSealThrew
            && sealedMidRow && rowsWhileMidRow == 3 && set.RowsAvailable == 4 && StoredRows(set) == 4,
            "TrySealIfDue honours 20 ms first-page and 200 ms idle thresholds, skips unsynchronized open rows, preserves Seal() guard, and seals ahead of synchronized open rows");

        // 2b. Mid-row TrySealIfDue hitting low system memory stops TryCommitRow from committing past the stop (query and derived sets).
        var memLow = false;
        var memStore = new ResultStore(1L << 30, 1L << 29, () => (memLow ? 100 : 0, 50));
        var memQuery = memStore.BeginQuery("mem-mid-row");
        var memSet = Open(memStore, memQuery);
        Fill(memSet, 0, 1);
        var afterMemFirst = Environment.TickCount64;
        memSet.CountRow();
        var memOpen = memSet.BeginRow(synchronized: true)!;
        lock (memSet.SyncRoot) SyntheticRows.WriteCells("W1", 1, memOpen);
        memLow = true;
        var memSealed = memSet.TrySealIfDue(afterMemFirst + 20);
        var memCommitted = memSet.TryCommitRow();
        memSet.Complete();
        memLow = false;
        var derivedQuery = memStore.BeginQuery("derived-mid-row");
        var derivedSet = memStore.Open(derivedQuery, 0, 1, 1, "pivot", W1Columns, W1Wires, derived: true)!;
        Fill(derivedSet, 0, 1);
        var afterDerivedFirst = Environment.TickCount64;
        derivedSet.CountRow();
        var derivedOpen = derivedSet.BeginRow(synchronized: true)!;
        lock (derivedSet.SyncRoot) SyntheticRows.WriteCells("W1", 1, derivedOpen);
        memLow = true;
        var derivedSealed = derivedSet.TrySealIfDue(afterDerivedFirst + 20);
        var derivedCommitted = derivedSet.TryCommitRow();
        derivedSet.Complete();
        check(memSealed && !memCommitted && memQuery.Stopped == TruncationReason.SystemMemory
            && memSet.Describe() is { Truncated: "systemMemory", RowsStored: 1, RowsAvailable: 1 } && StoredRows(memSet) == 1
            && derivedSealed && !derivedCommitted && derivedQuery.Stopped == TruncationReason.None
            && derivedSet.Describe() is { Truncated: "systemMemory", RowsStored: 1, RowsAvailable: 1 } && StoredRows(derivedSet) == 1,
            "a mid-row TrySealIfDue that sees low system memory prevents the open row from committing past the stop (query and derived sets)");

        // 3. QueryEventSink timer seals an AutoSeal set mid-row and emits progress without any Task.Delay loop.
        using var firstReady = new ManualResetEventSlim();
        using var secondReady = new ManualResetEventSlim();
        var timerSet = Open(store, store.BeginQuery("timer-seal"));
        timerSet.AutoSeal = true;
        using (var sink = new QueryEventSink((value, _) =>
        {
            var body = JsonSerializer.SerializeToElement(value, HostChecks.Json);
            if (body.GetProperty("type").GetString() != "progress") return;
            foreach (var item in body.GetProperty("results").EnumerateArray())
            {
                if (item.GetProperty("resultId").GetUInt32() != timerSet.ResultId) continue;
                var avail = item.GetProperty("rowsAvailable").GetInt64();
                if (avail >= 1) firstReady.Set();
                if (avail >= 2) secondReady.Set();
            }
        }))
        {
            sink.Opened(timerSet);
            // Commit 1 row, open row 1 (simulating mid-row TDS stall), wait for 20 ms first-page timer seal.
            Fill(timerSet, 0, 1);
            timerSet.CountRow();
            var openBuilder = timerSet.BeginRow(synchronized: true)!;
            var firstSealed = firstReady.Wait(5000);
            var availFirst = timerSet.RowsAvailable;
            lock (timerSet.SyncRoot) SyntheticRows.WriteCells("W1", 1, openBuilder);
            timerSet.TryCommitRow();
            // Open row 2 mid-row, wait for 200 ms idle timer seal.
            timerSet.CountRow();
            openBuilder = timerSet.BeginRow(synchronized: true)!;
            var secondSealed = secondReady.Wait(5000);
            var availSecond = timerSet.RowsAvailable;
            lock (timerSet.SyncRoot) SyntheticRows.WriteCells("W1", 2, openBuilder);
            timerSet.TryCommitRow();
            timerSet.AutoSeal = false;
            timerSet.Complete();
            sink.Closed(timerSet);
            check(firstSealed && availFirst == 1 && secondSealed && availSecond == 2 && StoredRows(timerSet) == 3,
                $"QueryEventSink timer seals first page (20 ms) and idle page (200 ms) while a synchronized row is open ({availFirst}, {availSecond})");
        }
    }

    private static string Type(JsonElement body) => body.GetProperty("type").GetString()!;

    /// <summary>A copy or export leases its result: a release meanwhile stops reads and storage at once, but the pages and
    /// budget stay until the last lease ends.</summary>
    private static void Leases(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Open(store, store.BeginQuery("tab"));
        Fill(set, 0, 5000);
        var used = store.UsedBytes;
        check(set.TryLease() && set.TryLease() && set.Leases == 2, "a result can be leased more than once");
        var released = store.Release(set.ResultId);
        var pagesKept = set.PagesFor(0, int.MaxValue).Count;
        check(released && set.IsReleased && store.Find(set.ResultId) is null && store.WasReleased(set.ResultId) && pagesKept > 0 && store.UsedBytes == used && !set.TryLease()
            && set.BeginRow() is null, "releasing a leased result removes it from lookup and stops storing, but keeps its pages and budget (" + pagesKept + " pages)");
        set.ReleaseLease();
        check(store.UsedBytes == used && set.PagesFor(0, int.MaxValue).Count == pagesKept, "the pages stay while any lease remains");
        set.ReleaseLease();
        check(store.UsedBytes == 0 && set.PagesFor(0, int.MaxValue).Count == 0 && set.Leases == 0, "the last lease frees the pages and returns every byte");
        var plain = Open(store, store.BeginQuery("other"));
        Fill(plain, 0, 100);
        plain.Complete();
        check(plain.TryLease() && plain.IsComplete, "a complete result can be leased");
        plain.ReleaseLease();
        check(store.Release(plain.ResultId) && store.UsedBytes == 0, "a result whose leases ended is freed at once when released");
        var threw = false;
        try { plain.ReleaseLease(); } catch (InvalidOperationException) { threw = true; }
        check(threw, "ending a lease that was never taken is a bug, not a silent no-op");
    }

    /// <summary>Readers pin their result while they read its pages (ResultSetBuffer.Pin), and read bodies only through the
    /// accessor: a release meanwhile ends reads at once but frees the pages and budget when the last pin or lease ends.</summary>
    private static void Pins(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Open(store, store.BeginQuery("tab"));
        Fill(set, 0, 5000);
        set.Complete();
        var page = set.SealedSnapshot()[0];
        string? refused = null;
        try { page.Body(); } catch (InvalidOperationException error) { refused = error.Message; }
        byte[] pinned, leased;
        using (set.Pin()) pinned = page.Body();
        check(set.TryLease(), "a complete result can be leased");
        leased = page.Body();
        set.ReleaseLease();
        check(ResultSetBuffer.RequirePins && refused is not null && ReferenceEquals(pinned, leased) && pinned.Length == page.Length && set.Pins == 0,
            "the checks read a page only while its result is pinned or leased, and the accessor gives the page's bytes as sealed: " + refused);
        var other = Open(store, store.BeginQuery("other"));
        Fill(other, 0, 10);
        other.Complete();
        var wrongSet = false;
        using (other.Pin())
        {
            try { other.Body(page); } catch (ArgumentException) { wrongSet = true; }
        }
        check(wrongSet, "a page is read only through its own result's accessor");
        store.Release(other.ResultId);

        var used = store.UsedBytes;
        var first = set.Pin();
        var second = set.Pin();
        check(set.Pins == 2, "pins nest");
        var freedBefore = store.FreedSinceCollect;
        var released = store.Release(set.ResultId);
        var pagesKept = set.PagesFor(0, int.MaxValue).Count;
        check(released && set.IsReleased && store.Find(set.ResultId) is null && store.WasReleased(set.ResultId) && pagesKept > 0 && store.UsedBytes == used
            && store.FreedSinceCollect == freedBefore && !set.TryLease(),
            "releasing a pinned result removes it from lookup but keeps its pages and budget until the read ends (" + pagesKept + " pages)");
        var readWhileReleased = set.PagesFor(0, 1) is [var kept] && kept.Body().Length == kept.Length;
        first.Dispose();
        first.Dispose();
        check(readWhileReleased && set.Pins == 1 && store.UsedBytes == used && set.PagesFor(0, int.MaxValue).Count == pagesKept,
            "a read still pinned reads its pages after a release, and disposing a pin twice unpins once");
        second.Dispose();
        check(store.UsedBytes == 0 && set.PagesFor(0, int.MaxValue).Count == 0 && store.FreedSinceCollect > freedBefore,
            "the last pin frees the pages, returns every byte and counts them toward the next collection");
        var threw = false;
        try { set.Unpin(); } catch (InvalidOperationException) { threw = true; }
        check(threw, "ending a pin that was never taken is a bug, not a silent no-op");

        // An operation over the whole result stops when the result is released, rather than holding its pinned pages (and
        // budget) until it finishes, and answers RESULT_RELEASED.
        var running = Open(store, store.BeginQuery("running"));
        Fill(running, 0, 5000);
        running.Complete();
        using (var service = new SqlService(store))
        {
            var started = new ManualResetEventSlim();
            RequestException? stopped = null;
            var operation = Task.Run(async () =>
            {
                try
                {
                    await service.UntilReleased(work =>
                    {
                        using var held = running.Pin();
                        started.Set();
                        work.WaitHandle.WaitOne(TimeSpan.FromSeconds(30));
                        work.ThrowIfCancellationRequested();
                    }, CancellationToken.None, running);
                }
                catch (RequestException error) { stopped = error; }
            });
            started.Wait(TimeSpan.FromSeconds(15));
            var heldBytes = store.UsedBytes;
            store.Release(running.ResultId);
            var ended = operation.Wait(TimeSpan.FromSeconds(15));
            check(heldBytes > 0 && ended && stopped?.Code == "RESULT_RELEASED" && running.Pins == 0 && running.PagesFor(0, int.MaxValue).Count == 0 && store.UsedBytes == 0
                && running.Released.IsCancellationRequested,
                "releasing a result stops an operation over it at once, which answers RESULT_RELEASED and frees the pages it pinned");
        }

        // A view's pages (results.read with a view) pin the set while one is built, not while the reader holds it: a read
        // waiting for credit keeps no pin, and a release meanwhile frees the set and ends a read's pages. Copy and Save lease
        // the set and build every page whatever the release.
        var viewed = Open(store, store.BeginQuery("viewed"));
        Fill(viewed, 0, 20_000);
        viewed.Complete();
        var order = Enumerable.Range(0, (int)viewed.RowsAvailable).Reverse().ToArray();
        var reversed = store.AddView(viewed, order, [], false, true, 0, null);
        var saved = Open(store, store.BeginQuery("saved"));
        Fill(saved, 0, 20_000);
        saved.Complete();
        var savedView = store.AddView(saved, order, [], false, true, 0, null);
        check(saved.TryLease(), "a complete result can be leased for a Save");
        long savedRows = 0;
        var savedPages = 0;
        foreach (var built in ViewPages.Stored(savedView, 0, order.Length))
        {
            if (++savedPages == 1) store.Release(saved.ResultId);
            savedRows += built.Rows;
        }
        var keptForLease = saved.PagesFor(0, int.MaxValue).Count > 0;
        saved.ReleaseLease();
        check(savedPages > 1 && savedRows == order.Length && keptForLease && saved.PagesFor(0, int.MaxValue).Count == 0,
            "a Copy or Save through a view, leased, builds every page though its result is released mid-way, and the lease's end frees it");
        using (var reading = ViewPages.Build(reversed, 0, order.Length).GetEnumerator())
        {
            var gotFirst = reading.MoveNext();
            var heldBetween = viewed.Pins;
            store.Release(viewed.ResultId);
            var freedBetween = viewed.PagesFor(0, int.MaxValue).Count == 0;
            var more = reading.MoveNext();
            check(gotFirst && heldBetween == 0 && freedBetween && !more && viewed.Pins == 0,
                "a view's pages keep no pin between pages, so a release while the reader waits frees the set and ends them");
        }

        // A lease and a pin together: whichever ends last frees the set.
        var both = Open(store, store.BeginQuery("both"));
        Fill(both, 0, 5000);
        both.Complete();
        var pin = both.Pin();
        check(both.TryLease(), "a pinned result can be leased");
        store.Release(both.ResultId);
        both.ReleaseLease();
        var keptAfterLease = store.UsedBytes > 0 && both.PagesFor(0, int.MaxValue).Count > 0;
        pin.Dispose();
        check(keptAfterLease && store.UsedBytes == 0 && both.PagesFor(0, int.MaxValue).Count == 0,
            "a released result's last lease leaves it to the pin still held, and the pin's end frees it");
    }

    /// <summary>results.read and results.close through ProtocolHost with the real service and synthetic results.</summary>
    private static void HostReads(Action<bool, string> check)
    {
        var hostStore = new ResultStore(1L << 30, 1L << 29);
        using var host = new HostHarness(dispatcher: () => new SqlService(hostStore, hooks: true));
        var hello = host.Hello();
        check(hello.GetProperty("methods").EnumerateArray().Any(method => method.GetString() == SqlService.SynthesizeMethod), "test hooks announce debug.results.synthesize");
        host.Request(1, SqlService.SynthesizeMethod, new { shape = "W1", rows = 10_000 });
        var synthesized = JsonBridge.ParseControl(host.Next(FrameKind.Response, 15_000)!.Value.Body).GetProperty("result");
        var id = synthesized.GetProperty("resultId").GetUInt32();
        check(synthesized.GetProperty("rowsAvailable").GetInt64() == 10_000 && synthesized.GetProperty("state").GetString() == "complete", "synthetic rows are stored through the budgeted path");
        host.Request(2, "results.read", new { resultId = id, firstRow = 4000, maxRows = 5000 }, credit: 64 * 1024);
        // The first page may be late on a starved CI runner; a later one that misses the 300 ms of quiet only lowers the
        // count before more credit, and the frames after the credit are taken up to the response, not until a quiet spell.
        var frames = new List<Frame>();
        if (host.Next(FrameKind.Data, 15_000) is { } firstData) frames.Add(firstData);
        while (host.Next(FrameKind.Data, 300) is { } data) frames.Add(data);
        var stalled = frames.Count;
        host.Send(FrameKind.Credit, 2, 16 * 1024 * 1024, []);
        var endFrame = host.Next(FrameKind.Response, 15_000);
        while (host.Next(FrameKind.Data, 0) is { } data) frames.Add(data);
        var end = JsonBridge.ParseControl(endFrame!.Value.Body).GetProperty("result");
        var decoded = frames.Select(frame => PageReader.Read(frame.Body, W1Wires)).ToList();
        var contiguous = decoded.Select((page, i) => i == 0 || page.FirstRow == decoded[i - 1].FirstRow + decoded[i - 1].Rows.Length).All(ok => ok);
        check(stalled is >= 1 and < 4 && frames.Select(frame => frame.Header.Arg).SequenceEqual(Enumerable.Range(1, frames.Count).Select(i => (uint)i)) && contiguous
            && decoded[0].FirstRow <= 4000 && decoded[^1].FirstRow + decoded[^1].Rows.Length >= 9000 && decoded[0].Rows[0][0].Text == decoded[0].FirstRow.ToString(System.Globalization.CultureInfo.InvariantCulture)
            && end.GetProperty("nextRow").GetInt64() == decoded[^1].FirstRow + decoded[^1].Rows.Length && end.GetProperty("pages").GetInt32() == frames.Count && !end.GetProperty("complete").GetBoolean(),
            "results.read streams the stored pages covering a range, in sequence, within credit (" + stalled + " pages before more credit)");
        host.Request(3, "results.read", new { resultId = id, firstRow = 9000, maxRows = 65_536 }, credit: 16 * 1024 * 1024);
        var tailFrame = host.Next(FrameKind.Response, 15_000);
        while (host.Next(FrameKind.Data, 0) is not null) { }
        var tail = JsonBridge.ParseControl(tailFrame!.Value.Body).GetProperty("result");
        check(tail.GetProperty("complete").GetBoolean() && tail.GetProperty("nextRow").GetInt64() == 10_000, "reading to the end of a complete result reports complete");
        string? Code(uint request, string method, object parameters, long? credit = null)
        {
            host.Request(request, method, parameters, credit: credit);
            var body = JsonBridge.ParseControl(host.Next(FrameKind.Response, 15_000)!.Value.Body);
            return body.TryGetProperty("error", out var error) ? error.GetProperty("code").GetString() : null;
        }
        check(Code(4, "results.read", new { resultId = id, firstRow = 0, maxRows = 10 }) == "INVALID_REQUEST" && Code(5, "results.read", new { resultId = 999, firstRow = 0, maxRows = 10 }, 65_536) == "RESULT_NOT_FOUND"
            && Code(6, "results.read", new { resultId = id, firstRow = 0, maxRows = 65_537 }, 65_536) == "INVALID_PARAMS", "results.read needs credit, an existing result, and a bounded range");
        // A read waiting for credit holds no pin: closing its result frees the result at once, and the read then ends.
        var usedBefore = hostStore.UsedBytes;
        host.Request(20, SqlService.SynthesizeMethod, new { shape = "W1", rows = 10_000 });
        var stalledId = JsonBridge.ParseControl(host.Next(FrameKind.Response, 15_000)!.Value.Body).GetProperty("result").GetProperty("resultId").GetUInt32();
        var stalledSet = hostStore.Find(stalledId)!;
        host.Request(21, "results.read", new { resultId = stalledId, firstRow = 0, maxRows = 10_000 }, credit: 64 * 1024);
        var firstStalled = host.Next(FrameKind.Data, 15_000) is not null;
        while (host.Next(FrameKind.Data, 300) is not null) { }
        host.Request(22, "results.close", new { resultIds = new[] { stalledId } });
        // The read may answer before or after the close, whichever ends first.
        Frame? stalledEnd = null, closeEnd = null;
        while (closeEnd is null && host.Next(FrameKind.Response, 15_000) is { } answered)
            if (answered.Header.Id == 21) stalledEnd = answered;
            else closeEnd = answered;
        var freedWhileStalled = closeEnd is not null && stalledSet.Pins == 0 && stalledSet.PagesFor(0, int.MaxValue).Count == 0 && hostStore.UsedBytes == usedBefore;
        host.Send(FrameKind.Credit, 21, 16 * 1024 * 1024, []);
        stalledEnd ??= host.Next(FrameKind.Response, 15_000);
        var stalledBody = JsonBridge.ParseControl(stalledEnd!.Value.Body);
        while (host.Next(FrameKind.Data, 0) is not null) { }
        check(firstStalled && freedWhileStalled && stalledBody.TryGetProperty("error", out var stalledError) && stalledError.GetProperty("code").GetString() == "RESULT_RELEASED",
            "a read stalled on credit keeps no pin, so closing its result frees it at once, and the read answers RESULT_RELEASED");
        host.Request(7, "results.close", new { resultIds = new[] { id, 12345u } });
        var closed = JsonBridge.ParseControl(host.Next(FrameKind.Response, 15_000)!.Value.Body).GetProperty("result");
        check(closed.GetProperty("closed").GetInt32() == 1 && closed.GetProperty("usedBytes").GetInt64() == 0 && Code(8, "results.read", new { resultId = id, firstRow = 0, maxRows = 10 }, 65_536) == "RESULT_RELEASED",
            "results.close returns the memory, and later reads answer RESULT_RELEASED");
        check(Code(9, "results.close", new { resultIds = Array.Empty<uint>() }) == "INVALID_PARAMS", "results.close needs 1 to 1024 ids");

        // Analysis scaling bench: option parsing, sort/diff measurements, and clean TOO_LARGE reporting without leaking budget.
        var parsed = AnalysisScalingBench.ParseOptions(["--analysis-scaling-bench", "--rows", "100,200", "--budget-gib", "0.5", "--pack", "--only", "sort,diff"]);
        check(parsed.RowCounts.SequenceEqual([100L, 200L]) && Math.Abs(parsed.BudgetGiB - 0.5) < 1e-9 && parsed.Pack && parsed.Only is ["sort", "diff"],
            "AnalysisScalingBench parses --rows, --budget-gib, --pack and --only");
        var scaleStore = new ResultStore(16L << 20, 16L << 20);
        var scaleBudget = scaleStore.BeginQuery("scale-ok");
        var sortOk = JsonSerializer.Serialize(AnalysisScalingBench.MeasureSort(scaleStore, scaleBudget, 200, "sort-decimal", 1, 16L << 20, AnalysisScalingBench.SortColumns(200)));
        var diffKeyOk = JsonSerializer.Serialize(AnalysisScalingBench.MeasureDiff(scaleStore, scaleBudget, 200, "diff-key", true, 16L << 20));
        var diffRowsOk = JsonSerializer.Serialize(AnalysisScalingBench.MeasureDiff(scaleStore, scaleBudget, 200, "diff-rows", false, 16L << 20));
        check(sortOk.Contains("\"outcome\":\"ok\"") && sortOk.Contains("\"vsDeadline120s\":")
            && diffKeyOk.Contains("\"outcome\":\"ok\"") && diffKeyOk.Contains("\"matchMode\":\"Auto\"") && diffKeyOk.Contains("\"keyPair\":0")
            && diffRowsOk.Contains("\"outcome\":\"ok\"") && diffRowsOk.Contains("\"matchMode\":\"Rows\"") && diffRowsOk.Contains("\"keyPair\":-1")
            && scaleStore.UsedBytes == 0,
            "AnalysisScalingBench measures sort, keyed diff (Auto/keyPair 0) and whole-row diff (Rows/keyPair -1) cleanly and releases its budget");
        var tinyStore = new ResultStore(64L << 10, 64L << 10);
        var tinyBudget = tinyStore.BeginQuery("scale-tiny");
        var sortTooLarge = JsonSerializer.Serialize(AnalysisScalingBench.MeasureSort(tinyStore, tinyBudget, 10_000, "sort-decimal", 1, 64L << 10, AnalysisScalingBench.SortColumns(10_000)));
        var diffTooLarge = JsonSerializer.Serialize(AnalysisScalingBench.MeasureDiff(tinyStore, tinyBudget, 10_000, "diff-key", true, 64L << 10));
        check(sortTooLarge.Contains("\"outcome\":\"TOO_LARGE\"") && diffTooLarge.Contains("\"outcome\":\"TOO_LARGE\"") && tinyStore.UsedBytes == 0,
            "AnalysisScalingBench reports working-memory TOO_LARGE refusals cleanly without leaking budget");

        // Incremental PageBuilder.WorkingBytes accounting and conditional BeginRow synchronization.
        var wb = new PageBuilder(1, [WireKind.Text, WireKind.Binary]);
        var initialWorking = wb.WorkingBytes;
        wb.BeginRow();
        wb.AppendText(new string('x', 500));
        wb.AppendBinary(new byte[300], truncated: true);
        wb.CommitRow();
        var afterGrowth = wb.WorkingBytes;
        wb.BeginRow();
        wb.AppendNull(error: true);
        wb.AppendNull();
        wb.AbortRow();
        var afterBitmaps = wb.WorkingBytes;
        for (var r = 0; r < 100; r++)
        {
            wb.BeginRow();
            wb.AppendText("row-" + r);
            wb.AppendBinary([1, 2, 3, 4]);
            wb.CommitRow();
        }
        var afterOffsetsResize = wb.WorkingBytes;
        var sealedPage = wb.Seal();
        var decodedSealed = PageReader.Read(sealedPage, [WireKind.Text, WireKind.Binary]);
        check(initialWorking > 0 && afterGrowth > initialWorking && afterBitmaps == afterGrowth + 3L * (PageBuilder.MaxRows / 8)
            && afterOffsetsResize > afterBitmaps && wb.WorkingBytes == afterOffsetsResize && decodedSealed.Rows.Length == 101
            && decodedSealed.Rows[0][0].Text == new string('x', 500) && decodedSealed.Rows[100][0].Text == "row-99",
            $"PageBuilder incremental WorkingBytes tracks Data/Offsets/bitmap growth accurately and little-endian Seal decodes identically: {initialWorking} -> {afterGrowth} -> {afterBitmaps} -> {afterOffsetsResize}");

        var syncStore = new ResultStore(16L << 20, 8L << 20);
        var syncSet = syncStore.Open(syncStore.BeginQuery("sync-begin"), 0, 1, 1, "rows", [new ResultColumn("a", "int", "text")], [WireKind.Text])!;
        var b0 = syncSet.BeginRow(synchronized: true, out var lockFirst);
        b0!.AppendText("1");
        syncSet.TryCommitRow();
        var b1 = syncSet.BeginRow(synchronized: false, out var lockUnsync);
        b1!.AppendText("2");
        syncSet.TryCommitRow();
        var b2 = syncSet.BeginRow(synchronized: true, out var lockPending);
        b2!.AppendText("3");
        syncSet.TryCommitRow();
        syncSet.Complete();
        check(!lockFirst && !lockUnsync && lockPending && syncSet.RowsAvailable == 3,
            $"ResultSetBuffer.BeginRow only requires builder locking when synchronized and committed rows are pending: first={lockFirst} unsync={lockUnsync} pending={lockPending}");

        // Staged non-LOB row ingestion: preserves all cell flags/sidecars (text, binary, NULL, error, truncated, CellLength, ExactValue)
        // AND allows AutoSeal (TrySealIfDue) to seal committed rows while the next row is blocked mid-read in staging.
        var stageStore = new ResultStore(16L << 20, 8L << 20);
        var stageBudget = stageStore.BeginQuery("stage-row");
        ResultColumn[] stageCols =
        [
            new("t", "nvarchar(200)", "text"),
            new("f", "float", "text"),
            new("b", "varbinary(16)", "binary")
        ];
        WireKind[] stageWires = [WireKind.Text, WireKind.Text, WireKind.Binary];
        var stageSet = stageStore.Open(stageBudget, 0, 1, 1, "rows", stageCols, stageWires)!;
        stageSet.AutoSeal = true;
        var staging = PageBuilder.CreateStaging(stageSet.ResultId, stageSet.Wires);
        var inexact = 1.0000000000000002;
        var beforeFirstStage = Environment.TickCount64;
        for (var r = 0; r < 5; r++)
        {
            stageSet.CountRow();
            check(stageSet.CanStoreRow(), "CanStoreRow is true while open");
            staging.BeginRow();
            if (r == 1) { staging.AppendNull(error: true); staging.Measure(0, 0, exact: false); }
            else if (r == 2) { staging.AppendNull(); }
            else { staging.AppendText("row-" + r, truncated: r == 3); staging.Measure(100 + r, 200 + r); }
            staging.AppendFloat(r == 4 ? inexact : r);
            staging.Measure(4, 8);
            staging.AppendBinary([(byte)r, (byte)(r + 1)], truncated: r == 4);
            staging.Measure(2, 2);
            var stored = stageSet.TryStoreRow(staging, truncatedCellsInRow: r is 3 or 4 ? 1 : 0);
            staging.AbortRow();
            check(stored, "TryStoreRow stores staged row " + r);
        }
        // Simulate mid-row TDS packet block while row 5 is half-read in staging: TrySealIfDue must still surface rows 0..4!
        stageSet.CountRow();
        staging.BeginRow();
        staging.AppendText("row-5");
        staging.Measure(5, 10);
        var earlySeal = stageSet.TrySealIfDue(beforeFirstStage + 19);
        var midRowSealed = stageSet.TrySealIfDue(Environment.TickCount64 + 25);
        var availMidRow = stageSet.RowsAvailable;
        var sealedMidRow = stageSet.SealedPages;
        // Finish reading row 5 and store it on the next page, then verify idle seal resets and fires after 200 ms.
        staging.AppendFloat(5.0);
        staging.Measure(1, 8);
        staging.AppendBinary([5, 6]);
        staging.Measure(2, 2);
        var beforeIdleStage = Environment.TickCount64;
        var storedAfterSeal = stageSet.TryStoreRow(staging);
        staging.AbortRow();
        var tooEarlyIdle = stageSet.TrySealIfDue(beforeIdleStage + 199);
        var idleSealed = stageSet.TrySealIfDue(Environment.TickCount64 + 250);
        stageSet.Complete();
        var canStoreAfterComplete = stageSet.CanStoreRow();
        var stagePages = stageSet.PagesFor(0, int.MaxValue);
        var len0 = stagePages[0].Lengths;
        using var stagePin = stageSet.Pin()!;
        var decoded0 = PageReader.Read(stageSet.Body(stagePages[0]), stageWires);
        var decoded1 = PageReader.Read(stageSet.Body(stagePages[1]), stageWires);
        check(!earlySeal && midRowSealed && availMidRow == 5 && sealedMidRow == 1
            && storedAfterSeal && !tooEarlyIdle && idleSealed && !canStoreAfterComplete
            && stageSet.RowsAvailable == 6 && stageSet.Describe().TruncatedCells == 2
            && decoded0.Rows.Length == 5 && decoded1.Rows.Length == 1
            && decoded0.Rows[0][0].Text == "row-0"
            && (decoded0.Rows[1][0].Flags & PageReader.Null) != 0 && (decoded0.Rows[1][0].Flags & PageReader.Error) != 0
            && (decoded0.Rows[2][0].Flags & PageReader.Null) != 0 && (decoded0.Rows[2][0].Flags & PageReader.Error) == 0
            && decoded0.Rows[3][0].Text == "row-3" && (decoded0.Rows[3][0].Flags & PageReader.Truncated) != 0
            && (decoded0.Rows[4][2].Flags & PageReader.Truncated) != 0 && decoded0.Rows[4][2].Text == "0x0405"
            && decoded1.Rows[0][0].Text == "row-5"
            && len0.TryCell(3, 0, out var c3) && c3.Chars == 103 && c3.Bytes == 203
            && len0.TryCell(1, 0, out var c1) && !c1.Exact
            && len0.TryExact(4, 1, out var exactVal) && exactVal == inexact,
            $"TryStoreRow preserves cell data/flags/sidecars and lets AutoSeal fire during mid-row waits: midRow={midRowSealed} avail={availMidRow} idle={idleSealed} total={stageSet.RowsAvailable}");
    }
}
