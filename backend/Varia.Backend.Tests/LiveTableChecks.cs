using System.Data.SqlTypes;
using System.Globalization;
using System.Text.Json;
using Varia.Backend.Live;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of the live tables (Live/LiveTables.cs): live memory (the subscription limit, the live share,
/// small pages, no forced collection), snapshot revisions (two alive, diff, tracking, departed rows, sort, filter, view, row
/// cap, facets, cell text equal to a query's, a new sort re-emitted from the held rows), append segments (settle window, late ids, dedupe bound, roll, restart, start,
/// budget), the synthetic source's multi-table, state-built, append and wide probes through LiveService, and row tones
/// (stored with their role, left out of Copy and Save, also of a revision retired while it is copied).</summary>
internal static class LiveTableChecks
{
    private static readonly LiveLimitsJson Limits = LiveCatalog.Current.Limits;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static async Task RunAsync(Action<bool, string> check)
    {
        CatalogChecks(check);
        StoreChecks(check);
        SnapshotChecks(check);
        ResortChecks(check);
        CellChecks(check);
        FacetChecks(check);
        AppendChecks(check);
        await SyntheticChecks(check);
        await ResortServiceChecks(check);
        await LogChecks(check);
        await EndChecks(check);
        await ToneChecks(check);
        SqlChecks(check);
    }

    private static LiveColumnJson Column(string id, string type = "int") => new(id, id, type);
    private static LiveProbeJson Probe(params LiveTableJson[] tables) => new("test.tables", "test", "Tables", "Tables", new(1000, 1000, 3_600_000), [], [.. tables], [], [], "memory");
    private static LiveTableJson ItemsTable(int rowCap = 100, bool departed = false, List<string>? facets = null) =>
        new("items", "snapshot", [Column("id"), Column("grp", "nvarchar"), Column("amount")], ["id"], rowCap, departed, facets);
    private static LiveTableJson Log(int batchRows = 100, int settleTicks = 2, int settleMs = 0) =>
        new("log", "append", [Column("id", "bigint"), Column("text", "nvarchar")], ["id"], Settle: new(settleTicks, settleMs), BatchRows: batchRows);
    private static LiveRow Item(long id, string? group, long? amount) => new([LiveCell.Of(id), LiveCell.Of(group), LiveCell.Of(amount)]);
    private static LiveRow Message(long id) => new([LiveCell.Of(id), LiveCell.Of("Message " + id)]);
    private static List<LiveRow> Items(params long[] ids) => [.. ids.Select(id => Item(id, "G" + id % 3, id * 10))];
    private static List<string?[]> Rows(ResultStore store, ResultDescriptor descriptor) => LiveResultChecks.RowsOf(store, descriptor);
    private static List<string?> Ids(ResultStore store, ResultDescriptor descriptor) => [.. Rows(store, descriptor).Select(row => row[0])];
    private static ResultStore Store(long global = 1L << 30) => new(global, global / 2);

    private static void CatalogChecks(Action<bool, string> check)
    {
        var catalog = LiveCatalog.Current;
        var grid = catalog.Probes[SyntheticSampler.GridProbe];
        var log = catalog.Probes[SyntheticSampler.LogProbe];
        check(catalog.Limits is { SnapshotRows: 10_000, SegmentRows: 200_000, SegmentBytes: 32L << 20, Segments: 2, SegmentResults: 8, BatchRows: 10_000, SubscriptionBytes: 64L << 20, BudgetShare: 0.25,
                FacetColumns: 7, FacetValues: 100, FacetCharacters: 128, FacetBytes: 32 * 1024, HiddenIntervalMs: 30_000 }
            && grid.Tables is [{ Mode: "snapshot", RowCap: 10_000, Departed: true, Facets: ["group"] }, { Mode: "snapshot", RowCap: 10, Departed: false, Facets: [] }]
            && grid.Views is ["even"] && grid.FilterMode == "memory"
            && log.Tables is [{ Mode: "append", Key: ["messageId"], Settle: { Ticks: 2, Ms: 0 }, BatchRows: 5000 }] && log.FilterMode == "restart"
            && catalog.Probes[SyntheticSampler.WideProbe].Tables is [{ Columns.Count: 23 }] && catalog.Sources.Values.All(source => source.Hidden == (source.Id is "agent.jobs" or "ssis.watched" ? "statusOnly" : "pause")),
            "the embedded catalogue carries the table limits, and each table's row cap, departed rows, facets, settle window and reads; only agent.jobs and ssis.watched keep status probes while hidden (statusOnly)");
        check(LiveErrors.IsTerminal("CATALOG_MISSING") && LiveErrors.IsTerminal("NOT_FOUND") && !LiveErrors.IsTerminal("BUDGET") && !LiveErrors.IsTerminal("BLOCKED"),
            "a missing SSISDB catalog and a missing followed object stop their probe (terminal); BUDGET and BLOCKED retry");
    }

    private static void StoreChecks(Action<bool, string> check)
    {
        // Live sets seal pages under the large object heap's threshold; a query's seal at 256 KiB.
        var store = Store();
        var text = new string('x', 100);
        ResultSetBuffer Fill(QueryBudget budget, ResultStore? into = null)
        {
            var set = (into ?? store).Open(budget, 0, 1, 1, "rows", [new ResultColumn("t", "nvarchar", "text")], [WireKind.Text])!;
            for (var i = 0; i < 20_000; i++) LiveTableSet.Write(set, new([LiveCell.Of(text)]));
            set.Complete();
            return set;
        }
        var live = Fill(new QueryBudget("live:pages", new LiveBudget(64L << 20)));
        var query = Fill(store.BeginQuery("query"));
        var livePages = live.PagesFor(0, int.MaxValue);
        var queryPages = query.PagesFor(0, int.MaxValue);
        check(livePages.Count > 10 && livePages.All(page => page.Length < 85_000) && queryPages.Max(page => page.Length) > 200_000 && live.RowsAvailable == 20_000,
            "a live table seals 64 KiB pages (off the large object heap) while a query's pages stay 256 KiB: " + livePages.Max(page => page.Length) + " and " + queryPages.Max(page => page.Length));
        var before = store.FreedSinceCollect;
        store.Release(live.ResultId);
        var afterLive = store.FreedSinceCollect;
        store.Release(query.ResultId);
        check(afterLive == before && store.FreedSinceCollect > afterLive && store.LiveUsedBytes == 0,
            "releasing a live table does not count toward the forced gen2 collection (a 1 s snapshot would trigger it every few seconds); a query's release does");

        // The subscription's limit: every revision has its own budget, and they share the subscription's.
        var limited = new LiveTableSet(Store(), Guid.NewGuid().ToString(), Limits with { SubscriptionBytes = 300 * 1024 });
        var wide = Enumerable.Range(1, 20_000).Select(id => Item(id, new string('g', 40), id)).ToList();
        var cut = limited.Snapshot(Probe(ItemsTable(20_000)), 0).Write(wide, new());
        check(cut is { Budget: true, Sample.Descriptor: { Truncated: "queryBudget", State: "complete" } } && cut.Sample.Descriptor.RowsStored < 20_000 && limited.Budget.UsedBytes <= 300 * 1024,
            "a revision past its subscription's limit stores what fits, marked queryBudget, and reports BUDGET");

        // All live tables together stay within the live share of the result budget; queries keep the rest.
        var shared = Store(1L << 20);
        shared.ShareWithLive(0.25);
        var first = new LiveTableSet(shared, Guid.NewGuid().ToString(), Limits);
        var share = first.Snapshot(Probe(ItemsTable(20_000)), 0).Write(wide, new());
        var hog = shared.BeginQuery("hog");
        var queryRoom = shared.TryReserve(hog, 500 * 1024, false, out _);
        check(share is { Budget: true, Sample.Descriptor.Truncated: "globalBudget" } && shared.LiveBytes == 256 * 1024 && shared.LiveUsedBytes <= 256 * 1024 && queryRoom,
            "live tables together hold at most a quarter of the result budget (globalBudget past it), and queries keep the rest: " + shared.LiveUsedBytes);
        shared.Return(hog, 500 * 1024);
        first.Release();
        check(shared.LiveUsedBytes == 0 && shared.UsedBytes == 0 && shared.Count == 0, "releasing a subscription's tables returns all of their live memory");

        // A live reservation the global budget refuses (queries hold it, though the live share has room) takes back what it
        // counted against the live share and the subscription, so refusals never leak live memory.
        var crowded = new ResultStore(1L << 20, 1L << 20);
        crowded.ShareWithLive(1);
        var queries = crowded.BeginQuery("queries");
        crowded.TryReserve(queries, 900 * 1024, false, out _);
        var subscriptionBudget = new LiveBudget(64L << 20);
        var refusedLive = !crowded.TryReserve(new QueryBudget("live:crowded", subscriptionBudget), 512 * 1024, false, out var refusal);
        check(refusedLive && refusal == TruncationReason.GlobalBudget && crowded.LiveUsedBytes == 0 && subscriptionBudget.UsedBytes == 0 && crowded.UsedBytes == 900 * 1024,
            "a live reservation the global budget refuses counts nothing against the live share or the subscription: " + crowded.LiveUsedBytes + " " + subscriptionBudget.UsedBytes);

        // A live table a Copy or Save job leases, released mid-job, frees its memory when the job ends, still outside the
        // forced collection's count; a query's leased release counts.
        var leasing = Store();
        var leasedLive = Fill(new QueryBudget("live:leased", new LiveBudget(64L << 20)), leasing);
        var leasedQuery = Fill(leasing.BeginQuery("leased"), leasing);
        var leased = leasedLive.TryLease() && leasedQuery.TryLease();
        var beforeLease = leasing.FreedSinceCollect;
        leasing.Release(leasedLive.ResultId);
        leasedLive.ReleaseLease();
        var afterLiveLease = leasing.FreedSinceCollect;
        leasing.Release(leasedQuery.ResultId);
        leasedQuery.ReleaseLease();
        check(leased && afterLiveLease == beforeLease && leasing.LiveUsedBytes == 0 && leasing.FreedSinceCollect > afterLiveLease,
            "a leased live table released mid-job frees its memory when the lease ends without counting toward the forced gen2 collection; a leased query's does");
    }

    private static void SnapshotChecks(Action<bool, string> check)
    {
        var store = Store();
        var set = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits);
        var probe = Probe(ItemsTable());
        var table = set.Snapshot(probe, 0);
        var one = table.Write(Items(1, 2, 3), new()).Sample!;
        var changed = Items(2, 3, 4);
        changed[0] = Item(2, "G2", 999);
        var two = table.Write(changed, new()).Sample!;
        var three = table.Write(Items(3, 4, 5), new(Track: new LiveTrackArgs("test.tables", 0, 5, ["4", "9", "3"]))).Sample!;
        check(one is { Revision: 1, Retired: null, Diff: null } && two is { Revision: 2, Retired: null, Diff: { Added: 1, Removed: 1, Changed: 1 } }
            && three is { Revision: 3, Diff: { Added: 1, Removed: 1, Changed: 0 } } && three.Retired is [var retired] && retired == one.Descriptor.ResultId && store.Find(retired) is null
            && store.Find(two.Descriptor.ResultId) is { IsComplete: true } && three.Tracked is { Seq: 5, Rows: [1, -1, 0] },
            "a snapshot keeps two revisions (the third retires the first), diffs keys against the previous one (added, removed, changed cells), and finds each tracked key's new row");

        // NULL and empty text are different cells: a value going from one to the other is a change.
        var nulls = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(probe, 0);
        nulls.Write([Item(1, null, 1), Item(2, "", 2)], new());
        var swapped = nulls.Write([Item(1, "", 1), Item(2, null, 2)], new()).Sample!;
        check(swapped.Diff is { Added: 0, Removed: 0, Changed: 2 }, "the diff tells NULL from empty text: a cell going from one to the other changes its row");

        // Sort: the user's keys, then the key, so equal values never trade places; NULL sorts first ascending.
        var tied = new List<LiveRow> { Item(5, "a", 7), Item(3, "b", 7), Item(4, "c", 9), Item(6, "d", null) };
        var descending = table.Write(tied, new([new LiveSortArgs("amount", true)])).Sample!;
        var descendingRows = Rows(store, descending.Descriptor);
        var ascending = table.Write(tied, new([new LiveSortArgs("amount", false)])).Sample!;
        var ascendingRows = Rows(store, ascending.Descriptor);
        var byText = table.Write([Item(1, "b", 1), Item(2, "B", 1), Item(3, "a", 1)], new([new LiveSortArgs("grp", false)])).Sample!;
        var byTextRows = Rows(store, byText.Descriptor);
        check(descendingRows.Select(row => row[0]).SequenceEqual(["4", "3", "5", "6"]) && ascendingRows.Select(row => row[0]).SequenceEqual(["6", "3", "5", "4"])
            && byTextRows.Select(row => row[0]).SequenceEqual(["3", "2", "1"]),
            "a sort orders by the user's columns, then the key; numbers as numbers, NULL first ascending, text case-insensitively and then exactly");
        // A key for another table leaves this one in the source's order; one for this table, or for every table, sorts it.
        var otherTable = table.Write(tied, new([new LiveSortArgs("amount", true, 1)])).Sample!;
        var thisTable = table.Write(tied, new([new LiveSortArgs("amount", true, 1), new LiveSortArgs("id", false, 0)])).Sample!;
        check(Rows(store, otherTable.Descriptor).Select(row => row[0]).SequenceEqual(["5", "3", "4", "6"]) && Rows(store, thisTable.Descriptor).Select(row => row[0]).SequenceEqual(["3", "4", "5", "6"]),
            "a sort key that names a table sorts only that table, so a grid's sort leaves the probe's other tables in their own order");

        // Filter (case-insensitive, on the named columns of this table only), view, row cap.
        var rows = new List<LiveRow> { Item(1, "Blue", 1), Item(2, "red", 2), Item(3, "BLUE", 3), Item(4, "green", 4) };
        var filtered = table.Write(rows, new(Filter: new LiveFilterArgs("blue"))).Sample!;
        var filteredRows = Rows(store, filtered.Descriptor);
        var named = table.Write(rows, new(Filter: new LiveFilterArgs("2", ["amount"]))).Sample!;
        var namedRows = Rows(store, named.Descriptor);
        var other = table.Write(rows, new(Filter: new LiveFilterArgs("blue", ["someOtherTablesColumn"]))).Sample!;
        var otherRows = Rows(store, other.Descriptor);
        var viewed = table.Write(rows, new(View: row => row.Cells[0].Value is long id && id % 2 == 0)).Sample!;
        var viewedRows = Rows(store, viewed.Descriptor);
        check(filteredRows.Select(row => row[0]).SequenceEqual(["1", "3"]) && namedRows.Select(row => row[0]).SequenceEqual(["2"]) && otherRows.Count == 4
            && viewedRows.Select(row => row[0]).SequenceEqual(["2", "4"]),
            "a memory filter matches stored cell text case-insensitively, in the columns it names (another table's columns leave this one whole), and a view keeps its own rows");
        var capped = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(3)), 0).Write(Items(1, 2, 3, 4, 5), new(), more: 2).Sample!;
        check(capped.Descriptor is { RowsStored: 3, RowsRead: 7, Truncated: "rowLimit" }, "a revision past its row cap stores the cap and says rowLimit, counting the rows the source left out");

        // Departed rows: a tracked row that left the source stays one revision, at the row it had, listed as departed.
        var departedSet = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits);
        var keeping = departedSet.Snapshot(Probe(ItemsTable(departed: true)), 0);
        var track = new LiveTrackArgs("test.tables", 0, 1, ["2"]);
        keeping.Write(Items(1, 2, 3), new(Track: track));
        var gone = keeping.Write(Items(3, 4, 5), new(Track: track)).Sample!;
        var goneRows = Rows(store, gone.Descriptor);
        var after = keeping.Write(Items(4, 5, 6), new(Track: track)).Sample!;
        var afterRows = Rows(store, after.Descriptor);
        var hidden = keeping.Write(Items(4, 5, 6), new(Filter: new LiveFilterArgs("nothing matches"), Track: new LiveTrackArgs("test.tables", 0, 2, ["5"]))).Sample!;
        var hiddenRows = Rows(store, hidden.Descriptor);
        var plain = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable()), 0);
        plain.Write(Items(1, 2, 3), new(Track: track));
        var plainGone = plain.Write(Items(3, 4, 5), new(Track: track)).Sample!;
        var plainGoneRows = Rows(store, plainGone.Descriptor);
        check(goneRows.Select(row => row[0]).SequenceEqual(["3", "2", "4", "5"]) && gone.Departed is [1] && gone.Tracked is { Rows: [1] } && gone.Diff is { Added: 2, Removed: 1, Changed: 0 }
            && goneRows[1].SequenceEqual(["2", "G2", "20"])
            && afterRows.Select(row => row[0]).SequenceEqual(["4", "5", "6"]) && after.Departed is null && after.Tracked is { Rows: [-1] }
            && hidden.Departed is null && hiddenRows.Count == 0
            && plainGone.Departed is null && plainGoneRows.Select(row => row[0]).SequenceEqual(["3", "4", "5"]),
            "a tracked row that left the source stays exactly one more revision, where it was and listed as departed; untracked, filtered-out rows and tables without departed rows never linger");

        // Rows a source read anew under new args (ssis.operations' filters run in SQL): a tracked row they leave out was filtered
        // away, so it does not linger, and the next write under the same args keeps departed rows again.
        var refiltering = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(departed: true)), 0);
        refiltering.Write(Items(1, 2, 3), new(Track: track));
        var refiltered = refiltering.Write(Items(3, 4, 5), new(Track: track, Refiltered: true)).Sample!;
        var refilteredRows = Rows(store, refiltered.Descriptor);
        var steady = refiltering.Write(Items(4, 5), new(Track: new LiveTrackArgs("test.tables", 0, 2, ["3"]))).Sample!;
        check(refilteredRows.Select(row => row[0]).SequenceEqual(["3", "4", "5"]) && refiltered.Departed is null && refiltered.Tracked is { Rows: [-1] }
            && steady.Departed is [0] && Rows(store, steady.Descriptor).Select(row => row[0]).SequenceEqual(["3", "4", "5"]),
            "rows read anew under new args name no departed row, so a filter never shows a selected row it excludes for one more sample; later writes keep departed rows again");

        // Only the list's first Linger keys (the grid's selected rows) stay; the rest are followed to place the selection.
        var lingering = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(departed: true)), 0);
        var some = new LiveTrackArgs("test.tables", 0, 1, ["2", "1"], 1);
        lingering.Write(Items(1, 2, 3), new(Track: some));
        var someGone = lingering.Write(Items(3, 4), new(Track: some)).Sample!;
        check(someGone is { Departed: [1], Tracked.Rows: [1, -1] } && Rows(store, someGone.Descriptor).Select(row => row[0]).SequenceEqual(["3", "2", "4"]),
            "a track list lingers only its first Linger keys when they leave; the keys after them are answered gone at once");

        // The renderer tracks a key after the revision that showed it: the next revision still keeps the row once it leaves.
        var late = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(departed: true)), 0);
        late.Write(Items(1, 2, 3), new());
        var lateGone = late.Write(Items(3, 4, 5), new(Track: new LiveTrackArgs("test.tables", 0, 1, ["2"]))).Sample!;
        var lateRows = Rows(store, lateGone.Descriptor);
        check(lateGone is { Departed: [1], Tracked.Rows: [1] } && lateRows[1].SequenceEqual(["2", "G2", "20"]),
            "a key tracked only after the revision that held it still keeps its row for one revision once it leaves");

        // Out of budget: nothing stored, BUDGET; the revision released for it is named by the next one stored.
        var full = new ResultStore(1L << 30, 1L << 29);
        var fullTable = new LiveTableSet(full, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable()), 0);
        var a = fullTable.Write(Items(1), new()).Sample!;
        var b = fullTable.Write(Items(2), new()).Sample!;
        full.ShareWithLive(0);
        var refused = fullTable.Write(Items(3), new());
        full.ShareWithLive(0.25);
        var back = fullTable.Write(Items(4), new());
        check(refused is { Sample: null, Budget: true } && back.Sample is { Retired: [var named1] } && named1 == a.Descriptor.ResultId && !back.Budget
            && full.Find(a.Descriptor.ResultId) is null && full.Find(b.Descriptor.ResultId) is { IsComplete: true },
            "a revision that cannot be stored reports BUDGET; the revisions released for it are named by the next stored one, so main forgets them");

        // Rows read anew under new args that the budget refused: the next stored write still names no departed row for them.
        var crowded = new ResultStore(1L << 30, 1L << 29);
        var crowdedTable = new LiveTableSet(crowded, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(departed: true)), 0);
        crowdedTable.Write(Items(1, 2, 3), new(Track: track));
        crowded.ShareWithLive(0);
        var refusedRefilter = crowdedTable.Write(Items(3, 4), new(Track: track, Refiltered: true));
        crowded.ShareWithLive(0.25);
        var storedRefilter = crowdedTable.Write(Items(3, 4), new(Track: track)).Sample;
        check(refusedRefilter.Sample is null && storedRefilter is { Departed: null, Tracked.Rows: [-1] },
            "rows read anew under new args keep no departed row though the budget refused their first write: the next stored one is still refiltered");
    }

    private static void CellChecks(Action<bool, string> check)
    {
        var store = Store();
        var spec = new LiveTableJson("cells", "snapshot", [Column("k", "nvarchar"), Column("n", "bigint"), Column("f", "float"), Column("r", "real"), Column("b", "bit"), Column("d", "decimal"),
            Column("t", "datetime2"), Column("m", "datetime"), Column("o", "datetimeoffset"), Column("g", "uniqueidentifier"), Column("z", "nvarchar")], ["k", "n"]);
        var moment = new DateTime(2026, 10, 8, 12, 34, 56, 123);
        LiveCell[] cells = [LiveCell.Of("ka"), LiveCell.Of(-42L), LiveCell.Of(0.1 + 0.2), LiveCell.Real(3.1415927f), LiveCell.Bit(true), LiveCell.Of(-123.4500m),
            LiveCell.DateTime2(moment, 3), LiveCell.DateTime(moment), LiveCell.Offset(new DateTimeOffset(moment, TimeSpan.FromHours(2)), 0), LiveCell.Of(Guid.Parse("6f9619ff-8b86-d011-b42d-00c04fc964ff")), LiveCell.Null];
        var sample = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(new LiveProbeJson("p", "s", "P", "P", new(1000, 1000, 1000), [], [spec], [], [], "none"), 0)
            .Write([new LiveRow(cells)], new(Track: new LiveTrackArgs("p", 0, 1, ["ka\u001f-42"]))).Sample!;
        var stored = Rows(store, sample.Descriptor)[0];
        string?[] expected = ["ka", "-42", "0.3", "3.141593", "1", "-123.4500", "2026-10-08 12:34:56.123", "2026-10-08 12:34:56.123", "2026-10-08 12:34:56 +02:00", "6F9619FF-8B86-D011-B42D-00C04FC964FF", null];
        check(stored.SequenceEqual(expected) && cells.Select(cell => cell.Text).SequenceEqual(expected) && sample.Tracked is { Rows: [0] }
            && new LiveRow(cells).Key([0, 1]) == string.Join('\u001f', stored[0], stored[1]) && sample.Descriptor.Columns.All(column => column.Wire == "text"),
            "live cells store exactly a query's display text (CellFormat) for every type they hold, and a key is the stored texts of its columns joined with U+001F: " + string.Join(" | ", stored));
        var longText = LiveCell.Of(new string('y', ColumnPlan.TextCap + 10));
        check(longText is { Truncated: true } && longText.Text!.Length == ColumnPlan.TextCap && LiveCell.Compare(LiveCell.Null, LiveCell.Of(1L)) < 0 && LiveCell.Compare(LiveCell.Of(2L), LiveCell.Of(10L)) < 0,
            "a text cell past the stored cell cap is cut and marked truncated, as a query's is; NULL sorts before values and numbers sort as numbers");
        // decimal and numeric past precision 28 hold values a .NET decimal cannot: SQL Server's own text, as a query shows it.
        var huge = LiveCell.Of(SqlDecimal.ConvertToPrecScale(SqlDecimal.Parse("1000000000000000000000000000000"), 38, 0));
        var scaled = LiveCell.Of(SqlDecimal.ConvertToPrecScale(new SqlDecimal(1.5m), 38, 2));
        var narrow = LiveCell.Of(SqlDecimal.ConvertToPrecScale(new SqlDecimal(1.5m), 10, 2));
        check(huge.Text == "1000000000000000000000000000000" && scaled.Text == "1.50" && narrow is { Text: "1.50", Value: decimal } && LiveCell.Compare(huge, LiveCell.Of(5L)) > 0
            && LiveCell.Compare(scaled, narrow) == 0,
            "a decimal past precision 28 keeps its exact text (a .NET decimal would overflow) and sorts as a number; up to 28 it is a decimal: " + huge.Text + " " + scaled.Text);
        check(LiveCatalog.Current.DataTypes.Order(StringComparer.Ordinal).SequenceEqual(LiveCells.Types.Order(StringComparer.Ordinal)) && LiveCatalog.Current.DataTypes.All(LiveCells.Supports)
            && LiveCells.Matches("numeric", "decimal") && LiveCells.Matches("decimal", "decimal") && !LiveCells.Matches("decimal", "numeric") && !LiveCells.Matches("numeric", "int"),
            "live tables store exactly the types the catalogue lets a table declare (liveDataTypes), and a numeric column matches the decimal SqlClient reports for it");
    }

    private static void FacetChecks(Action<bool, string> check)
    {
        var store = Store();
        var set = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits);
        var table = set.Snapshot(Probe(ItemsTable(facets: ["grp"])), 0);
        set.BeginTick();
        var rows = new List<LiveRow> { Item(1, "b", 1), Item(2, "a", 1), Item(3, "b", 1), Item(4, null, 1), Item(5, "c", 1) };
        var first = table.Write(rows, new(Filter: new LiveFilterArgs("zzz"))).Sample!;
        var firstRows = Rows(store, first.Descriptor);
        set.BeginTick();
        var same = table.Write(rows, new()).Sample!;
        set.BeginTick();
        var moved = table.Write([.. rows, Item(6, "c", 1)], new()).Sample!;
        check(first.Facets is [{ Column: "grp", More: null } facet] && facet.Values.SequenceEqual([new LiveFacetValue("b", 2), new LiveFacetValue("", 1), new LiveFacetValue("a", 1), new LiveFacetValue("c", 1)])
            && firstRows.Count == 0 && same.Facets is null
            && moved.Facets is [{ Values: [{ Text: "b", Count: 2 }, { Text: "c", Count: 2 }, { Text: "", Count: 1 }, { Text: "a", Count: 1 }] }],
            "facets count each value over every row the source gave (before the filter, NULL counted as blank text), most frequent first, and are sent only when they change");

        var many = Enumerable.Range(0, 150).Select(i => Item(i, (i < 120 ? "v" + i.ToString("D3") : new string('w', 200)), 1)).ToList();
        set.BeginTick();
        var capped = set.Snapshot(Probe(ItemsTable(facets: ["grp"])), 0).Write(many, new()).Sample!;
        var longOnly = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(facets: ["grp"])), 0);
        var cut = longOnly.Write([Item(1, new string('w', 200), 1)], new()).Sample!;
        check(capped.Facets is [{ More: true, Values.Count: 100 }] && capped.Facets[0].Values[0] is { Text.Length: 128, Count: 30 }
            && cut.Facets is [{ Values: [{ Text.Length: 128 }] }],
            "a facet holds at most 100 values (more: true past them) of at most 128 characters, so values that differ only past them count together");

        // Both tables are written every tick, as a source writes them: the first's steady facets take nothing from later ticks'
        // allowance, so the second's cut values arrive on the next tick.
        var tight = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits with { FacetBytes = 4 });
        var twoTables = Probe(ItemsTable(facets: ["grp"]), ItemsTable(facets: ["grp"]));
        var ticks = new List<(LiveSnapshotSample First, LiveSnapshotSample Second)>();
        for (var tick = 0; tick < 3; tick++)
        {
            tight.BeginTick();
            ticks.Add((tight.Snapshot(twoTables, 0).Write(rows, new()).Sample!, tight.Snapshot(twoTables, 1).Write(rows, new()).Sample!));
        }
        // The blank value's empty text costs nothing, so the second table's first cut keeps "b" and "".
        check(ticks[0].First.Facets is [{ More: null, Values.Count: 4 }] && ticks[0].Second.Facets is [{ More: true, Values.Count: 2 }]
            && ticks[1].First.Facets is null && ticks[1].Second.Facets is [{ Values.Count: 4, More: null }] && ticks[2].First.Facets is null && ticks[2].Second.Facets is null,
            "a tick's facet text is bounded across its tables (limits.live.facetBytes): what does not fit is left out (more), and the next tick sends it, since unchanged facets cost nothing");
    }

    private static void AppendChecks(Action<bool, string> check)
    {
        var store = Store();
        var limits = Limits with { SegmentRows = 5 };
        var set = new LiveTableSet(store, Guid.NewGuid().ToString(), limits);
        var probe = Probe(Log(batchRows: 3));
        var log = set.Append(probe, 0);
        log.Start(0, null, null, "p");
        var first = log.Append([Message(1), Message(2), Message(4)], 0).Sample!;
        var readRows = log.ReadRows;
        // Id 3 committed after 4: the next read covers 1 to 5 again, and only 3 and 5 are new.
        var second = log.Append([Message(1), Message(2), Message(3), Message(4), Message(5)], 0).Sample!;
        var settledBefore = log.SettledId;
        var third = log.Append([Message(3), Message(5)], 0);
        check(first is { Segment: 0, RolledFrom: null, Restarted: null, Descriptor: { RowsAvailable: 3, State: "open" } } && readRows == 6
            && second.Descriptor.RowsAvailable == 5 && Ids(store, second.Descriptor).SequenceEqual(["1", "2", "4", "3", "5"]) && settledBefore == 0
            && third.Sample is null && log.SettledId == 4 && log.Unsettled == 1,
            "an append table re-reads its unsettled ids, appends a late lower id once in arrival order, skips repeats, sends nothing when nothing changed, and settles ids seen two ticks ago");

        // A roll at the segment's row cap keeps two segments, naming the oldest retired.
        var rolled = log.Append([Message(6), Message(7)], 0).Sample!;
        var rolledIds = Ids(store, rolled.Descriptor);
        var firstComplete = store.Find(first.Descriptor.ResultId) is { IsComplete: true, RowsAvailable: 5 };
        var again = log.Append([.. Enumerable.Range(8, 5).Select(id => Message(id))], 0).Sample!;
        check(rolled is { Segment: 1, RolledFrom: { } from, Retired: null } && from == first.Descriptor.ResultId && rolledIds.SequenceEqual(["6", "7"]) && firstComplete
            && again is { Segment: 2, Retired: [var oldest] } && oldest == first.Descriptor.ResultId && store.Find(oldest) is null && Ids(store, again.Descriptor).SequenceEqual(["11", "12"]),
            "a segment at its cap completes and rolls to a new one (rolledFrom), and the oldest past two segments is released and named retired");

        // A new start retires every segment, starts the table again and carries the note row first.
        log.Start(10, null, new LiveRow([LiveCell.Null, LiveCell.Of(LiveStart.Note(10))]), "q");
        var restarted = log.Append([Message(9), Message(11), Message(12)], 0).Sample!;
        check(restarted is { Restarted: true, Segment: 3, Retired.Length: 2 } && log.Predicate == "q" && store.Find(restarted.Retired[0]) is null && store.Find(restarted.Retired[1]) is null
            && Rows(store, restarted.Descriptor) is [[null, "10 earlier rows are not shown."], ["11", _], ["12", _]],
            "a restart retires every segment it had, starts a new one with its note row, and reads only above its start");
        log.Start(0, 3, null, "r");
        var bounded = log.Append([Message(1), Message(2), Message(3), Message(4)], 0).Sample!;
        check(Ids(store, bounded.Descriptor).SequenceEqual(["1", "2"]) && log.Before == 3, "a start before an id ends the table there");

        // The remembered ids stay within twice the rows a read takes: the lowest settle early.
        var bounding = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Append(Probe(Log(batchRows: 3, settleTicks: 100)), 0);
        bounding.Start(0, null, null, "");
        bounding.Append([.. Enumerable.Range(1, 10).Select(id => Message(id))], 0);
        var timed = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Append(Probe(Log(settleTicks: 1, settleMs: 1000)), 0);
        timed.Start(0, null, null, "");
        timed.Append([Message(1)], 0);
        timed.Append([], 500);
        var early = timed.SettledId;
        timed.Append([], 1000);
        check(bounding is { DedupeBound: 6, Unsettled: 6, SettledId: 4 } && early == 0 && timed.SettledId == 1,
            "unsettled ids stay within the dedupe bound (the lowest settle first), and an id settles only after both the settle ticks and milliseconds");

        // Out of budget: the rows that did not fit are never seen, so the next read appends them once.
        var small = new ResultStore(1L << 20, 1L << 20);
        var tight = new LiveTableSet(small, Guid.NewGuid().ToString(), Limits).Append(Probe(Log()), 0);
        tight.Start(0, null, null, "");
        tight.Append([Message(1)], 0);
        var hog = small.BeginQuery("hog");
        small.TryReserve(hog, small.GlobalBytes - small.UsedBytes, false, out _);
        var big = Enumerable.Range(2, 3000).Select(id => new LiveRow([LiveCell.Of((long)id), LiveCell.Of(new string('m', 400))])).ToList();
        var refused = tight.Append(big, 0);
        var unseen = tight.Unsettled;
        small.Return(hog, hog.UsedBytes);
        var retried = tight.Append(big.Take(200).ToList(), 0);
        var segmentIds = retried.Sample is { } sample ? Ids(small, sample.Descriptor) : [];
        check(refused.Budget && unseen <= 1 && retried is { Budget: false, Sample: not null } && segmentIds.Count == segmentIds.Distinct().Count() && segmentIds.Contains("2"),
            "an append that runs out of budget reports BUDGET and leaves the rows unseen, so the next read stores them once: " + unseen + " " + segmentIds.Count);

        AppendBudgetChecks(check);
        AppendRollChecks(check);

        var cursors = set.Cursors();
        var kept = set.Keep(1);
        check(cursors is [{ Probe: "test.tables", Table: 0, SettledId: 0 }] && kept.Length == 1 && store.Find(kept[0]) is { IsComplete: true } && store.Find(bounded.Descriptor.ResultId) is not null,
            "a table set reports each started append table's cursor, and keeping completes and keeps the newest segment within the limit");
    }

    /// <summary>A message of about 2 KB.</summary>
    private static LiveRow Long(long id) => new([LiveCell.Of(id), LiveCell.Of(new string('m', 2000))]);

    /// <summary>Memory held by others for many ticks never costs an append table the rows it stored, and a late id it could not
    /// store is never settled past.</summary>
    private static void AppendBudgetChecks(Action<bool, string> check)
    {
        // A query streaming into the store takes back whatever frees after each tick, leaving 1 KiB: enough to open a segment,
        // never enough for a row. It holds most of the store from the start, so the table reserves exactly what each row needs
        // (less than one reservation step is free) and holds no spare bytes a squeezed row could use.
        var store = new ResultStore(1L << 20, 1L << 20);
        store.ShareWithLive(1);
        var hog = store.BeginQuery("hog");
        void Squeeze(long free) => store.TryReserve(hog, Math.Max(0, store.GlobalBytes - store.UsedBytes - free), false, out _);
        Squeeze(200 * 1024);
        var table = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Append(Probe(Log()), 0);
        table.Start(0, null, null, "");
        var first = table.Append([.. Enumerable.Range(1, 50).Select(id => Long(id))], 0).Sample!;
        var squeezed = new List<LiveTableWrite<LiveAppendSample>>();
        for (var tick = 0; tick < 6; tick++)
        {
            Squeeze(1024);
            squeezed.Add(table.Append([.. Enumerable.Range(51, 5 * (tick + 1)).Select(id => Long(id))], 0));
        }
        var held = store.Find(first.Descriptor.ResultId);
        var settledUnder = table.SettledId;
        store.Return(hog, hog.UsedBytes);
        var freed = table.Append([.. Enumerable.Range(51, 30).Select(id => Long(id))], 0).Sample;
        check(squeezed.All(write => write.Budget && write.Sample?.Retired is null && write.Sample?.Segment is null or 0) && held is { RowsAvailable: 50 } && settledUnder == 50
            && freed is { Segment: 1, Retired: null, RolledFrom: { } from } && from == first.Descriptor.ResultId && store.Find(from) is { RowsAvailable: 50 }
            && Ids(store, freed.Descriptor).SequenceEqual(Enumerable.Range(51, 30).Select(id => id.ToString(CultureInfo.InvariantCulture))),
            "an append table out of budget for many ticks keeps the segment it stored (never retired, no empty segment opened each tick) and settles nothing it could "
            + "not store; once memory frees, one new segment takes every row: " + string.Join(",", squeezed.Select(write => write.Sample?.Segment)) + " settled " + settledUnder);

        // A late id (below ids already seen) that does not fit is never settled past, so a later read stores it.
        var lateStore = new ResultStore(1L << 20, 1L << 20);
        lateStore.ShareWithLive(1);
        var lateHog = lateStore.BeginQuery("hog");
        lateStore.TryReserve(lateHog, lateStore.GlobalBytes - 200 * 1024, false, out _);
        var late = new LiveTableSet(lateStore, Guid.NewGuid().ToString(), Limits).Append(Probe(Log(settleTicks: 2)), 0);
        late.Start(0, null, null, "");
        late.Append([.. new long[] { 1, 2, 3, 4, 6, 7 }.Select(Long)], 0);
        late.Append([Long(6), Long(7)], 0);
        lateStore.TryReserve(lateHog, Math.Max(0, lateStore.GlobalBytes - lateStore.UsedBytes), false, out _);
        var lateRefused = late.Append([Long(5), Long(6), Long(7)], 0);
        var settledLate = late.SettledId;
        lateStore.Return(lateHog, lateHog.UsedBytes);
        var lateStored = late.Append([Long(5), Long(6), Long(7)], 0).Sample;
        check(lateRefused.Budget && settledLate == 4 && lateStored is not null && Ids(lateStore, lateStored.Descriptor).SequenceEqual(["5"]),
            "a late id that did not fit the budget holds the settled id below it (" + settledLate + "), so the next read stores it, once");

        // A restart whose first read fails keeps the segments it supersedes readable; the read that arrives retires them.
        var restartStore = Store();
        var restarting = new LiveTableSet(restartStore, Guid.NewGuid().ToString(), Limits).Append(Probe(Log()), 0);
        restarting.Start(0, null, null, "a");
        var shown = restarting.Append([Long(1), Long(2)], 0).Sample!;
        restarting.Start(0, null, null, "b");
        var stillReadable = restartStore.Find(shown.Descriptor.ResultId) is { IsReleased: false, RowsAvailable: 2 } && Ids(restartStore, shown.Descriptor).Count == 2;
        var arrived = restarting.Append([Long(2)], 0).Sample!;
        check(stillReadable && arrived is { Restarted: true, Retired: [var gone] } && gone == shown.Descriptor.ResultId && restartStore.Find(gone) is null,
            "a restart keeps the segments it supersedes readable until its first read arrives (a failed read leaves the renderer's view whole), and that read retires them");

        // The first read after a restart with no memory free, while a page read leases the old segment (its release frees
        // nothing yet): the old segment's release and the new one's open go together, so the sample naming it is still sent.
        var leaseStore = new ResultStore(1L << 20, 1L << 20);
        leaseStore.ShareWithLive(1);
        var leaseHog = leaseStore.BeginQuery("hog");
        var leasing = new LiveTableSet(leaseStore, Guid.NewGuid().ToString(), Limits).Append(Probe(Log()), 0);
        leasing.Start(0, null, null, "a");
        var leasedShown = leasing.Append([Long(1), Long(2)], 0).Sample!;
        leasing.Start(0, null, null, "b");
        var leasedSet = leaseStore.Find(leasedShown.Descriptor.ResultId)!;
        var leased = leasedSet.TryLease();
        leaseStore.TryReserve(leaseHog, leaseStore.GlobalBytes - leaseStore.UsedBytes, false, out _);
        var squeezedRestart = leasing.Append([Long(3)], 0);
        if (leased) leasedSet.ReleaseLease();
        var settledBack = leaseStore.UsedBytes <= leaseStore.GlobalBytes;
        check(leased && squeezedRestart is { Budget: true, Sample: { Restarted: true, Retired: [var leasedGone], Descriptor.RowsAvailable: 0 } } && leasedGone == leasedShown.Descriptor.ResultId
            && leaseStore.Find(leasedGone) is null && settledBack,
            "a restart whose first read finds no memory free still opens its segment with the bytes the old segments free, so the sample naming them retired is sent: "
            + (squeezedRestart.Sample is null ? "no sample" : "sample") + ", budget " + squeezedRestart.Budget);

        AppendPressureChecks(check);
    }

    /// <summary>Memory that frees and fills again tick after tick: each budget stop completes a segment early, and the rolls
    /// that follow never cost a kept segment while the table stays under its caps; the stored results stay bounded.</summary>
    private static void AppendPressureChecks(Action<bool, string> check)
    {
        static (List<LiveTableWrite<LiveAppendSample>> Writes, uint First, ResultStore Store) Alternate(LiveLimitsJson limits, int ticks)
        {
            var store = new ResultStore(1L << 20, 1L << 20);
            store.ShareWithLive(1);
            var hog = store.BeginQuery("hog");
            void Free(long free)
            {
                store.Return(hog, hog.UsedBytes);
                store.TryReserve(hog, Math.Max(0, store.GlobalBytes - store.UsedBytes - free), false, out _);
            }
            Free(300 * 1024);
            var table = new LiveTableSet(store, Guid.NewGuid().ToString(), limits).Append(Probe(Log()), 0);
            table.Start(0, null, null, "");
            var first = table.Append([.. Enumerable.Range(1, 100).Select(id => Long(id))], 0).Sample!;
            var writes = new List<LiveTableWrite<LiveAppendSample>>();
            var top = 100L;
            for (var tick = 0; tick < ticks; tick++)
            {
                Free(tick % 2 == 0 ? 1024 : 400 * 1024);
                top += 40;
                writes.Add(table.Append([.. Enumerable.Range((int)table.SettledId + 1, (int)(top - table.SettledId)).Select(id => Long(id))], 0));
            }
            return (writes, first.Descriptor.ResultId, store);
        }

        var (writes, first, store) = Alternate(Limits, 10);
        var named = writes.Select(write => write.Sample).OfType<LiveAppendSample>().ToList();
        var stored = named.Select(sample => sample.Descriptor.ResultId).Append(first).Distinct().Sum(id => store.Find(id)?.RowsAvailable ?? 0);
        check(writes.Count(write => write.Budget) >= 5 && named.Count(sample => sample.RolledFrom is not null) >= 3 && named.All(sample => sample.Retired is null)
            && store.Find(first) is { RowsAvailable: 100 } && stored < Limits.SegmentRows,
            "an append table whose memory frees and fills again each tick keeps every segment while it stays under its caps (no roll after a budget stop retires one): "
            + string.Join(",", writes.Select(write => (write.Budget ? "B" : "") + write.Sample?.Segment + (write.Sample?.Retired is { } gone ? "r" + gone.Length : ""))) + " stored " + stored);

        // Past limits.live.segmentResults the oldest goes whatever it holds, named retired, so the results stay bounded.
        var bounded = Limits with { SegmentResults = 3 };
        var (boundWrites, boundFirst, boundStore) = Alternate(bounded, 16);
        var held = new List<uint> { boundFirst };
        var consistent = true;
        var maxHeld = 1;
        foreach (var sample in boundWrites.Select(write => write.Sample).OfType<LiveAppendSample>())
        {
            foreach (var id in sample.Retired ?? []) consistent &= held.Remove(id) && boundStore.Find(id) is null;
            if (!held.Contains(sample.Descriptor.ResultId)) held.Add(sample.Descriptor.ResultId);
            maxHeld = Math.Max(maxHeld, held.Count);
        }
        consistent &= held.All(id => boundStore.Find(id) is not null);
        var firstGone = boundWrites.Select(write => write.Sample?.Retired).OfType<uint[]>().FirstOrDefault();
        check(consistent && maxHeld == 3 && firstGone is [var oldest] && oldest == boundFirst,
            "an append table holds at most segmentResults stored results: past them the oldest is retired and named, and every result it holds stays readable: held " + maxHeld + " " + string.Join(",", boundWrites.Select(write => write.Sample?.Retired?.Length ?? 0)));
    }

    /// <summary>One read that crosses a segment's cap twice opens one segment, so every stored row is in a segment a sample named.</summary>
    private static void AppendRollChecks(Action<bool, string> check)
    {
        var store = Store();
        var table = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits with { SegmentRows = 2 }).Append(Probe(Log()), 0);
        table.Start(0, null, null, "");
        var first = table.Append([Message(1)], 0).Sample!;
        var crossing = table.Append([.. Enumerable.Range(2, 5).Select(id => Message(id))], 0);
        var settled = table.SettledId;
        var firstIds = store.Find(first.Descriptor.ResultId) is null ? [] : Ids(store, first.Descriptor);
        var nextIds = crossing.Sample is { } crossed && store.Find(crossed.Descriptor.ResultId) is not null ? Ids(store, crossed.Descriptor) : [];
        var rest = table.Append([.. Enumerable.Range(2, 5).Select(id => Message(id))], 0).Sample!;
        check(crossing is { Budget: false, Sample: { Segment: 1, Retired: null, RolledFrom: { } from } next } && from == first.Descriptor.ResultId
            && firstIds.SequenceEqual(["1", "2"]) && nextIds.SequenceEqual(["3", "4"]) && settled < 5
            && rest is { Segment: 2, Retired: [var retired] } && retired == first.Descriptor.ResultId && rest.RolledFrom == next.Descriptor.ResultId && Ids(store, rest.Descriptor).SequenceEqual(["5", "6"]),
            "a read that would fill two segments opens one (a sample names only the newest) and leaves the rest for the next read, which rolls again: every stored row is in a segment main was told of");

        // A roll the budget refuses (the new segment opens, its first row does not fit) with a completed segment already kept:
        // the new segment is dropped and nothing is retired; the roll that later succeeds retires as a roll at the cap does.
        var refuseStore = new ResultStore(1L << 20, 1L << 20);
        refuseStore.ShareWithLive(1);
        var refuseHog = refuseStore.BeginQuery("hog");
        var capped = new LiveTableSet(refuseStore, Guid.NewGuid().ToString(), Limits with { SegmentRows = 3 }).Append(Probe(Log()), 0);
        capped.Start(0, null, null, "");
        var s0 = capped.Append([Long(1), Long(2), Long(3)], 0).Sample!;
        var s1 = capped.Append([Long(1), Long(2), Long(3), Long(4), Long(5), Long(6)], 0).Sample!;
        refuseStore.TryReserve(refuseHog, Math.Max(0, refuseStore.GlobalBytes - refuseStore.UsedBytes - 1024), false, out _);
        var countBefore = refuseStore.Count;
        var refusedRoll = capped.Append([Long(4), Long(5), Long(6), Long(7)], 0);
        var bothKept = refuseStore.Find(s0.Descriptor.ResultId) is { RowsAvailable: 3 } && refuseStore.Find(s1.Descriptor.ResultId) is { RowsAvailable: 3 } && refuseStore.Count == countBefore;
        refuseStore.Return(refuseHog, refuseHog.UsedBytes);
        var rolledLater = capped.Append([Long(4), Long(5), Long(6), Long(7)], 0).Sample;
        check(s1 is { Segment: 1, RolledFrom: { } s1From, Retired: null } && s1From == s0.Descriptor.ResultId && refusedRoll is { Budget: true, Sample: null } && bothKept
            && rolledLater is { Segment: 2, Retired: [var capRetired] } && capRetired == s0.Descriptor.ResultId && rolledLater.RolledFrom == s1.Descriptor.ResultId
            && Ids(refuseStore, rolledLater.Descriptor).SequenceEqual(["7"]),
            "a roll whose first row does not fit drops its new segment and retires nothing, even with a completed segment kept; the roll that later fits retires the oldest at the cap");
    }

    private static (Task<LiveEnd> Task, LiveRecorder Recorder, string Id) Subscribe(SqlService service, string[] probes, object args, string? resume = null, uint id = 1)
    {
        var recorder = new LiveRecorder(id);
        var subscription = Guid.NewGuid().ToString();
        var task = service.Live.SubscribeAsync(new LiveSubscribeArgs(subscription, Guid.NewGuid().ToString(), SyntheticSampler.Source, [.. probes.Select(probe => new LiveProbeArgs(probe, 1000))],
            JsonSerializer.SerializeToElement(args, Json), resume), recorder.Context, Json);
        return (task, recorder, subscription);
    }

    private static async Task<LiveEnd> Stop((Task<LiveEnd> Task, LiveRecorder Recorder, string Id) view)
    {
        view.Recorder.Context.Cancel(CancelReason.User);
        var end = await view.Task.WaitAsync(TimeSpan.FromSeconds(10));
        view.Recorder.Dispose();
        return end;
    }

    private static LiveSample? SampleOf(LiveTickEvent tick, string probe) => tick.Samples.FirstOrDefault(sample => sample.Probe == probe);

    /// <summary>Row tones: the tone column keeps its role in the stored result (the grid hides it and colours the row), and Copy
    /// and Save leave it out whatever columns they name, headers and JSON keys included. A copy leases the revision it reads,
    /// so a revision retired by the next samples while it is copied still copies whole.</summary>
    private static async Task ToneChecks(Action<bool, string> check)
    {
        var service = new SqlService(new ResultStore(1L << 30, 1L << 29), hooks: true);
        var view = Subscribe(service, [SyntheticSampler.GridProbe, SyntheticSampler.LogProbe], new { tickMs = 20, rows = 5, logRows = 4 }, id: 11);
        await view.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 2);
        service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Paused: true), Json);
        await Task.Delay(200);
        var items = view.Recorder.Ticks.Select(tick => SampleOf(tick, SyntheticSampler.GridProbe)?.Tables?.FirstOrDefault(table => table.Table == 0)).Last(table => table is not null)!.Descriptor;
        var log = view.Recorder.Ticks.SelectMany(tick => SampleOf(tick, SyntheticSampler.LogProbe)?.Append ?? []).Last().Descriptor;
        var itemRows = Rows(service.Results, items);
        var logRows = Rows(service.Results, log);
        string? Expected(long id) => (id % 5) switch { 0 => "error", 1 => "warning", 2 => "running", _ => null };
        check(items.Columns is [.., { Name: "tone", Role: "tone" }] && items.Columns.Take(4).All(column => column.Role is null) && log.Columns is [.., { Name: "tone", Role: "tone" }]
            && itemRows.Count == 5 && itemRows.All(row => row[4] == Expected(long.Parse(row[0]!, CultureInfo.InvariantCulture)))
            && logRows.Count > 0 && logRows.All(row => row[3] == (row[1] switch { "3" => "error", "2" => "warning", _ => null })),
            "the synthetic grid and log store a last tone column with its role, toned by group and by level");
        // The tone is never data: no sort or filter may name it (a filter's text never matching it is checked below).
        var naming = new List<string>();
        foreach (var patch in new[] { new LiveProbeArgs(SyntheticSampler.GridProbe, Filter: new LiveFilterArgs("warn", ["tone"])), new LiveProbeArgs(SyntheticSampler.GridProbe, Sort: [new LiveSortArgs("tone", false)]),
            new LiveProbeArgs(SyntheticSampler.GridProbe, Sort: [new LiveSortArgs("tone", true, 0)]) })
        {
            try
            {
                service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Probes: [patch]), Json);
                naming.Add("accepted " + JsonSerializer.Serialize(patch));
            }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { }
        }
        check(naming.Count == 0, "live.update refuses a filter or a sort that names a table's tone column: " + string.Join(", ", naming));
        await Stop(view);

        var store = Store();
        var jobs = new ResultJobs(store);
        var tableSet = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits);
        var spec = Probe(new LiveTableJson("toned", "snapshot", [Column("id"), Column("name", "nvarchar"), new LiveColumnJson("tone", "tone", "nvarchar", "tone")], ["id"]));
        var table = tableSet.Snapshot(spec, 0);
        List<LiveRow> Toned(long first) => [.. Enumerable.Range(0, 3).Select(offset => new LiveRow([LiveCell.Of(first + offset), LiveCell.Of("n" + (first + offset)), offset == 0 ? LiveCell.Of("error") : LiveCell.Null]))];
        // A filter's text matches only what the user can see: the tone text ("error") matches nothing.
        var byTone = table.Write(Toned(40), new(Filter: new LiveFilterArgs("ERROR"))).Sample!.Descriptor;
        var byName = table.Write(Toned(50), new(Filter: new LiveFilterArgs("n5"))).Sample!.Descriptor;
        check(byTone.RowsAvailable == 0 && byName.RowsAvailable == 3,
            "a snapshot filter over every column leaves the hidden tone column out: " + byTone.RowsAvailable + " rows by tone text, " + byName.RowsAvailable + " by name");
        {
            // A hidden identity column (Job History's job id) is matched only by a filter that names it, and Copy leaves it out.
            var keyed = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(new LiveTableJson("keyed", "snapshot", [Column("name", "nvarchar"), new LiveColumnJson("job", "Job", "nvarchar", "hidden")], ["job"])), 0);
            List<LiveRow> Keyed(long first) => [.. Enumerable.Range(0, 3).Select(offset => new LiveRow([LiveCell.Of("n" + (first + offset)), LiveCell.Of("job_" + (first + offset))]))];
            var byHidden = keyed.Write(Keyed(60), new(Filter: new LiveFilterArgs("job_6"))).Sample!.Descriptor;
            var byNamedHidden = keyed.Write(Keyed(70), new(Filter: new LiveFilterArgs("job_71", ["job"]))).Sample!.Descriptor;
            var keyedShown = keyed.Write(Keyed(1), new()).Sample!.Descriptor;
            var keyedCopy = await TextChecks.Copy(jobs, new ResultsCopyArgs(keyedShown.ResultId, [new CopyPartArgs([[0, ResultJobs.MaxSafeInteger]], [[0, 1]])], true, "lf", ResultJobs.MaxCopyBytes));
            check(byHidden.RowsAvailable == 0 && byNamedHidden.RowsAvailable == 1 && System.Text.Encoding.UTF8.GetString(keyedCopy.Text) == "name\nn1\nn2\nn3",
                $"a hidden column matches only a filter that names it, and Copy leaves it out: {byHidden.RowsAvailable} {byNamedHidden.RowsAvailable} {System.Text.Encoding.UTF8.GetString(keyedCopy.Text)}");
        }
        var shown = table.Write(Toned(1), new()).Sample!.Descriptor;
        // Every column, whole rows (the grid's Select All), with headers; then the tone column alone.
        var copy = await TextChecks.Copy(jobs, new ResultsCopyArgs(shown.ResultId, [new CopyPartArgs([[0, ResultJobs.MaxSafeInteger]], [[0, 2]])], true, "lf", ResultJobs.MaxCopyBytes));
        var toneOnly = await TextChecks.Copy(jobs, new ResultsCopyArgs(shown.ResultId, [new CopyPartArgs([[0, 0]], [[2, 2]])], false, "lf", ResultJobs.MaxCopyBytes));
        var estimate = ResultJobs.EstimateCopy(store.Find(shown.ResultId)!, [new CopyPartArgs([[0, ResultJobs.MaxSafeInteger]], [[0, 2]])], true, false);
        check(System.Text.Encoding.UTF8.GetString(copy.Text) == "id\tname\n1\tn1\n2\tn2\n3\tn3" && copy.Result.Rows == 3 && estimate >= copy.Text.Length && estimate < copy.Text.Length + 5
            && toneOnly.Text.Length == 0 && toneOnly.Result.Rows == 1,
            "Copy leaves a row tone column out of the header and every row, and from its estimate (an upper bound, without the tone's bytes); a copy of the tone alone copies no text: "
            + JsonSerializer.Serialize(System.Text.Encoding.UTF8.GetString(copy.Text)) + ", estimate " + estimate + ", tone alone " + toneOnly.Text.Length + " bytes, " + toneOnly.Result.Rows + " rows");
        var folder = Directory.CreateTempSubdirectory("varia-tone-");
        try
        {
            var csv = Path.Combine(folder.FullName, "toned.csv");
            var json = Path.Combine(folder.FullName, "toned.json");
            await jobs.ExportAsync(new ResultsExportArgs(shown.ResultId, csv, "csv", true, "NULL", Guid.NewGuid().ToString("N")), null);
            await jobs.ExportAsync(new ResultsExportArgs(shown.ResultId, json, "json", true, "NULL", Guid.NewGuid().ToString("N")), null);
            using var document = JsonDocument.Parse(File.ReadAllBytes(json));
            check(File.ReadAllText(csv) == "id,name\r\n1,n1\r\n2,n2\r\n3,n3\r\n"
                && document.RootElement.EnumerateArray().All(row => row.EnumerateObject().Select(member => member.Name).SequenceEqual(["id", "name"])),
                "Save Results As leaves a row tone column out of CSV (header too) and of JSON's keys");

            // The next two samples retire the revision being copied after its first page: the lease keeps it whole.
            var retiring = table.Write(Toned(10), new()).Sample!.Descriptor;
            var retiredMidCopy = false;
            var leasing = new ResultJobs(store) { AfterPage = () => { if (retiredMidCopy) return; table.Write(Toned(20), new()); table.Write(Toned(30), new()); retiredMidCopy = store.Find(retiring.ResultId) is null; } };
            var leased = await TextChecks.Copy(leasing, new ResultsCopyArgs(retiring.ResultId, [new CopyPartArgs([[0, ResultJobs.MaxSafeInteger]], [[0, 2]])], false, "lf", ResultJobs.MaxCopyBytes));
            check(retiredMidCopy && System.Text.Encoding.UTF8.GetString(leased.Text) == "10\tn10\n11\tn11\n12\tn12",
                "a copy of the live revision a grid shows completes when later samples retire that revision while it runs");
        }
        finally { folder.Delete(true); }
    }

    /// <summary>A new sort writes the next revision from the rows the newest one was built from (no source rows, no SQL): the
    /// cap picks the top rows by the new keys, departed rows stay, no change of order writes nothing, and rows that would not fit
    /// the hold allowance are not kept.</summary>
    private static void ResortChecks(Action<bool, string> check)
    {
        var store = Store();
        var set = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits);
        var table = set.Snapshot(Probe(ItemsTable(rowCap: 2)), 0);
        var source = new List<LiveRow> { Item(5, "a", 7), Item(3, "b", 7), Item(4, "c", 9), Item(6, "d", null) };
        var first = table.Write(source, new(), more: 1).Sample!;
        var firstIds = Ids(store, first.Descriptor);
        var held = set.HeldBytes;
        var resorted = table.Resort([new LiveSortArgs("amount", true)], new LiveTrackArgs("test.tables", 0, 2, ["4", "5"]));
        var resortedIds = resorted?.Sample is { } written ? Ids(store, written.Descriptor) : [];
        var same = table.Resort([new LiveSortArgs("amount", true)], null);
        var back = table.Resort(null, null);
        var third = table.Resort([new LiveSortArgs("amount", false, 1)], null);
        check(firstIds.SequenceEqual(["5", "3"]) && held > 0
            && resorted is { Budget: false, Sample: { Revision: 2, Retired: null, Diff: { Added: 1, Removed: 1, Changed: 0 }, Tracked: { Seq: 2, Rows: [0, -1] }, Facets: null } } r
            && resortedIds.SequenceEqual(["4", "3"]) && r.Sample.Descriptor is { RowsRead: 5, Truncated: "rowLimit" } && same is null
            && back is { Sample: { Revision: 3 } } b && b.Sample.Retired is [var gone] && gone == first.Descriptor.ResultId && Ids(store, b.Sample.Descriptor).SequenceEqual(["5", "3"])
            && third is null && set.HeldBytes == held,
            "a new sort re-emits the newest revision's rows in its order (the cap keeps the new top rows, the source's cut rows still counted), clearing it goes back to the source's order, and an unchanged order writes nothing");

        // The next sample replaces what is held; departed rows stay through a re-sort, in its order.
        var departing = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits).Snapshot(Probe(ItemsTable(departed: true)), 0);
        departing.Write(Items(1, 2, 3), new());
        var track = new LiveTrackArgs("test.tables", 0, 1, ["1"]);
        departing.Write(Items(2, 3), new(Track: track));
        var byId = departing.Resort([new LiveSortArgs("id", true)], track)!.Value.Sample!;
        check(Ids(store, byId.Descriptor).SequenceEqual(["3", "2", "1"]) && byId is { Departed: [2], Tracked.Rows: [2], Diff: { Added: 0, Removed: 0, Changed: 0 } },
            "a re-sort keeps the newest revision's departed rows, now where the new order puts them, and changes no cells");

        // Rows past the hold allowance (a quarter of the subscription's limit) go with their sample, and a new sort waits.
        var small = new LiveTableSet(store, Guid.NewGuid().ToString(), Limits with { SubscriptionBytes = 64 * 1024 });
        var big = small.Snapshot(Probe(ItemsTable(rowCap: 1000)), 0);
        big.Write([.. Enumerable.Range(1, 1000).Select(id => Item(id, "G", id))], new());
        var unheld = big.Resort([new LiveSortArgs("amount", true)], null);
        var fits = small.Snapshot(Probe(ItemsTable()), 0);
        fits.Write(Items(1, 2), new());
        var heldSmall = small.HeldBytes;
        small.Release();
        check(unheld is null && heldSmall == LiveSnapshotTable.Estimate([.. Items(1, 2).Select((row, at) => (row, false, at))]) && heldSmall <= small.HoldLimit && small.HeldBytes == 0 && set.HeldBytes == held,
            "rows that do not fit the hold allowance are not kept (the sort waits for the next sample); a table that fits counts its estimate, and releasing the tables returns it");
        set.Release();
        check(set.HeldBytes == 0, "releasing a subscription's tables drops the rows they held");
    }

    /// <summary>Through LiveService: a sort update reorders a probe at once, from its last sample, however far its next sample is
    /// (a 60 s tick here), also while the view is paused, and the re-sorted sample says so and costs nothing.</summary>
    private static async Task ResortServiceChecks(Action<bool, string> check)
    {
        var service = new SqlService(new ResultStore(1L << 30, 1L << 29), hooks: true);
        var store = service.Results;
        var view = Subscribe(service, [SyntheticSampler.TableProbe], new { tickMs = 60_000, rows = 6 }, id: 4);
        // The baseline and its quick second sample; the next is a minute away.
        await view.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 2);
        var sampled = SampleOf(view.Recorder.Ticks[1], SyntheticSampler.TableProbe)!.Tables![0];
        var sampledRows = Rows(store, sampled.Descriptor);
        service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Probes: [new LiveProbeArgs(SyntheticSampler.TableProbe, Sort: [new LiveSortArgs("value", true)])]), Json);
        var arrived = await view.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 3, 5000);
        var resorted = arrived ? SampleOf(view.Recorder.Ticks[2], SyntheticSampler.TableProbe) : null;
        var resortedRows = resorted?.Tables is [{ } entry] ? Rows(store, entry.Descriptor) : [];
        var values = resortedRows.Select(row => long.Parse(row[2]!, CultureInfo.InvariantCulture)).ToList();
        check(resorted is { Resorted: true, CostMs: 0, Metrics: null, Gap: null, ElapsedMs: null, Tables: [{ Revision: 3 }] } && resorted.Tables[0].Retired is [var retired]
            && store.Find(retired) is null && resortedRows.Select(row => row[0]).Order().SequenceEqual(sampledRows.Select(row => row[0]).Order()) && values.SequenceEqual(values.OrderDescending())
            && !values.SequenceEqual(sampledRows.Select(row => long.Parse(row[2]!, CultureInfo.InvariantCulture))),
            "a sort update re-emits the probe's last sample at once, in the new order (same rows, the oldest revision retired), marked resorted with no cost, metrics or gap");

        service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Paused: true), Json);
        service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Probes: [new LiveProbeArgs(SyntheticSampler.TableProbe, Clear: ["sort"])]), Json);
        var cleared = await view.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 4, 5000);
        var sourceOrder = cleared && SampleOf(view.Recorder.Ticks[3], SyntheticSampler.TableProbe) is { Resorted: true, Tables: [{ } back] } ? Ids(store, back.Descriptor) : [];
        check(sourceOrder.Count == 6 && sourceOrder.SequenceEqual(sampledRows.Select(row => row[0])),
            "clearing the sort while paused re-emits the rows in the source's order, without sampling");
        await Stop(view);
    }

    private static async Task SyntheticChecks(Action<bool, string> check)
    {
        var service = new SqlService(new ResultStore(1L << 30, 1L << 29), hooks: true);
        var store = service.Results;
        // New args read again at once, as a view or filter change does: a 30 s view's next sample comes within its minimum gap
        // (1 s), not 30 s later, under the new args. A filter chip on a slow view never waits out its interval. The update goes
        // after the baseline's quick second sample, so only the reread can bring a third within the check's wait.
        {
            var slow = Subscribe(service, [SyntheticSampler.TableProbe], new { tickMs = 30_000, rows = 5 }, id: 9);
            await slow.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 2);
            var clock = System.Diagnostics.Stopwatch.StartNew();
            service.Live.Update(new LiveUpdateArgs(slow.Id, SyntheticSampler.Source, Args: JsonSerializer.SerializeToElement(new { rows = 2 }, Json)), Json);
            var reread = await slow.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 3, 10_000);
            var waited = clock.ElapsedMilliseconds;
            var rows = reread && SampleOf(slow.Recorder.Ticks[2], SyntheticSampler.TableProbe)?.Tables?[0] is { } table ? table.Descriptor.RowsAvailable : -1;
            check(reread && waited < 5000 && rows == 2, "new args make a 30 s view read again within its minimum gap, under them (" + waited + " ms, " + rows + " rows)");
            await Stop(slow);
        }
        // Five items a sample, one per group: the group facets never change after the first.
        var view = Subscribe(service, [SyntheticSampler.GridProbe], new { tickMs = 20, rows = 5, errorEvery = 3 });
        await view.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 3);
        // Paused, so the newest revisions stay readable while they are checked.
        service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Paused: true), Json);
        await Task.Delay(200);
        var ticks = view.Recorder.Ticks.Take(3).ToList();
        var grids = ticks.Select(tick => SampleOf(tick, SyntheticSampler.GridProbe)).ToList();
        var groups = view.Recorder.Ticks.Select(tick => SampleOf(tick, SyntheticSampler.GridProbe)?.Tables?.FirstOrDefault(table => table.Table == 1)).Last(table => table is not null);
        check(grids[0]?.Tables is [{ Table: 0, Facets: [{ Column: "group", Values.Count: 5 }] }, { Table: 1 }] && groups is not null
            && Rows(store, groups.Descriptor).Select(row => row[0] + "=" + row[1]).SequenceEqual(["G0=1", "G1=1", "G2=1", "G3=1", "G4=1"])
            && grids[1]?.Tables is [{ Facets: null }, { Table: 1 }]
            && grids[2]?.Tables is [{ Table: 0 }] && ticks[2].Errors is [{ Code: "SQL_ERROR", Tables: [1], Terminal: false }],
            "one probe stores two tables a sample, the second built from the source's own state; facets come when they change; one failed statement names its table while the other arrives");

        // A view, a memory filter and departed rows, through live.update.
        async Task<List<string?[]>> Next(LiveProbeArgs patch)
        {
            // One revision under the new settings, read while the subscription is paused again.
            service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Paused: false, Probes: [patch]), Json);
            var seen = view.Recorder.Ticks.Count;
            await view.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= seen + 2);
            service.Live.Update(new LiveUpdateArgs(view.Id, SyntheticSampler.Source, Paused: true), Json);
            await Task.Delay(200);
            var latest = view.Recorder.Ticks.Select(tick => SampleOf(tick, SyntheticSampler.GridProbe)?.Tables?.FirstOrDefault(table => table.Table == 0)).Last(table => table is not null)!;
            return Rows(store, latest.Descriptor);
        }
        var evens = await Next(new LiveProbeArgs(SyntheticSampler.GridProbe, View: "even"));
        var filtered = await Next(new LiveProbeArgs(SyntheticSampler.GridProbe, Filter: new LiveFilterArgs("ITEM 1"), Clear: ["view"]));
        check(evens.Count > 0 && evens.All(row => long.Parse(row[0]!) % 2 == 0) && filtered.All(row => row[2]!.Contains("Item 1", StringComparison.Ordinal)),
            "an update's view keeps the view's rows, and its filter matches stored text case-insensitively");
        await Stop(view);

        // Paused while the track list is set, so the next revision is the first to see it. 1.5 s between samples: the pause must
        // come before the second sample, after a poll whose timer a starved CI runner can fire over 1 s late.
        var tracked = Subscribe(service, [SyntheticSampler.GridProbe], new { tickMs = 1500, rows = 4 }, id: 2);
        await tracked.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 1);
        service.Live.Update(new LiveUpdateArgs(tracked.Id, SyntheticSampler.Source, Paused: true), Json);
        await Task.Delay(200);
        var last = tracked.Recorder.Ticks[^1];
        var lowest = Ids(store, SampleOf(last, SyntheticSampler.GridProbe)!.Tables![0].Descriptor)[0]!;
        service.Live.Update(new LiveUpdateArgs(tracked.Id, SyntheticSampler.Source, Paused: false, Track: [new LiveTrackArgs(SyntheticSampler.GridProbe, 0, 3, [lowest])]), Json);
        var seen = tracked.Recorder.Ticks.Count;
        await tracked.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= seen + 1);
        var departedRows = Rows(store, SampleOf(tracked.Recorder.Ticks[seen], SyntheticSampler.GridProbe)!.Tables![0].Descriptor);
        await tracked.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= seen + 2);
        var departedTable = tracked.Recorder.Ticks.Skip(seen).Select(tick => SampleOf(tick, SyntheticSampler.GridProbe)?.Tables?.FirstOrDefault(table => table.Table == 0)).ToList();
        check(departedTable[0] is { Departed: [0], Tracked: { Seq: 3, Rows: [0] } } && departedRows[0][0] == lowest && departedTable[1] is { Departed: null, Tracked.Rows: [-1] },
            "a tracked item that left stays one revision as departed, then is gone");
        await Stop(tracked);

        var wide = Subscribe(service, [SyntheticSampler.WideProbe], new { tickMs = 20, rows = 50 }, id: 3);
        await wide.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 2);
        service.Live.Update(new LiveUpdateArgs(wide.Id, SyntheticSampler.Source, Paused: true), Json);
        await Task.Delay(200);
        var wideSample = SampleOf(wide.Recorder.Ticks[^1], SyntheticSampler.WideProbe);
        check(wideSample is { Tables: [{ Descriptor: { Columns.Count: 23, RowsAvailable: 50 } }], Status: [{ Id: "gen2", Value: int }] }
            && Rows(store, wideSample.Tables[0].Descriptor)[0][3] is { Length: 27 },
            "the wide probe stores 23 typed columns a sample and reports the backend's gen2 collections");
        await Stop(wide);

        var refused = new List<string>();
        foreach (var args in new object[] { new { start = new { tail = 0 } }, new { start = new { tail = 200_001 } }, new { start = "end" }, new { start = new { tail = 1, before = 2 } },
            new { start = new { before = 0 } }, new { logLevel = 4 }, new { logRows = 10_001 }, new { lateEvery = 0 } })
        {
            try
            {
                var bad = Subscribe(service, [SyntheticSampler.LogProbe], args, id: 9);
                await bad.Task.WaitAsync(TimeSpan.FromSeconds(5));
                refused.Add("accepted " + JsonSerializer.Serialize(args));
            }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { }
        }
        check(refused.Count == 0, "the synthetic args refuse what main's schema refuses: start positions, log level, rows and lateness out of bounds: " + string.Join(", ", refused));
    }

    private static async Task LogChecks(Action<bool, string> check)
    {
        var service = new SqlService(new ResultStore(1L << 30, 1L << 29), hooks: true);
        var store = service.Results;
        var log = Subscribe(service, [SyntheticSampler.LogProbe], new { tickMs = 20, logRows = 4, lateEvery = 2 });
        await log.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 8);
        // Paused, so the segment stops growing while it is read.
        service.Live.Update(new LiveUpdateArgs(log.Id, SyntheticSampler.Source, Paused: true), Json);
        await Task.Delay(200);
        var appended = log.Recorder.Ticks.Select(tick => SampleOf(tick, SyntheticSampler.LogProbe)?.Append?[0]).Where(sample => sample is not null).ToList();
        var ids = Ids(store, appended[^1]!.Descriptor).Select(text => long.Parse(text!)).ToList();
        var resume = log.Recorder.Ticks.LastOrDefault(tick => tick.Resume is not null)?.Resume;
        var outOfOrder = ids.Zip(ids.Skip(1)).Any(pair => pair.Second < pair.First);
        // Every visible message is there once; only the one held back for the next sample may be missing.
        check(ids.Count == ids.Distinct().Count() && outOfOrder && Enumerable.Range(1, (int)ids.Max()).Select(id => (long)id).Except(ids).Count() <= 1 && resume is not null,
            "late messages (an id visible after higher ones) are appended exactly once, in arrival order, and the settled id moves the resume token: " + string.Join(",", ids.Take(12)));

        // A filter change restarts the table under the new predicate.
        service.Live.Update(new LiveUpdateArgs(log.Id, SyntheticSampler.Source, Paused: false, Probes: [new LiveProbeArgs(SyntheticSampler.LogProbe, Filter: new LiveFilterArgs("7"))]), Json);
        var seen = log.Recorder.Ticks.Count;
        await log.Recorder.WaitAsync(recorder => recorder.Ticks.Skip(seen).Any(tick => SampleOf(tick, SyntheticSampler.LogProbe)?.Append?[0].Restarted == true));
        var restart = log.Recorder.Ticks.Skip(seen).Select(tick => SampleOf(tick, SyntheticSampler.LogProbe)?.Append?[0]).First(sample => sample?.Restarted == true)!;
        check(restart.Retired is { Length: >= 1 } retired && retired.All(id => store.Find(id) is null) && Rows(store, restart.Descriptor).All(row => row[2]!.Contains('7')),
            "a new filter on a restart-mode probe retires the table's segments and starts it again under the filter");
        var end = await Stop(log);
        check(end.Resume is { } token && LiveResume.Decode(token).Contains(SyntheticSampler.LogProbe, StringComparison.Ordinal), "the end carries the last resume token");

        // Resumed from a token: the table reads only above the settled id it names.
        var settled = long.Parse(LiveResume.Decode(resume!).Split(',')[^1].TrimEnd(']', '}'));
        var resumed = Subscribe(service, [SyntheticSampler.LogProbe], new { tickMs = 20, logRows = 200 }, resume, id: 4);
        await resumed.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 1);
        var resumedRows = SampleOf(resumed.Recorder.Ticks[0], SyntheticSampler.LogProbe)?.Append?[0] is { } first ? Ids(store, first.Descriptor).Select(text => long.Parse(text!)).ToList() : [];
        check(settled > 0 && resumedRows.Count > 0 && resumedRows.Min() == settled + 1, "a subscription resumed with a token starts its append table after the settled id: " + settled + " then " + resumedRows.FirstOrDefault());
        await Stop(resumed);

        // A tail start: the last rows, after a note row naming the ones left out; a new start through args restarts.
        var tail = Subscribe(service, [SyntheticSampler.LogProbe], new { tickMs = 20, logRows = 5, start = new { tail = 2 } }, id: 5);
        await tail.Recorder.WaitAsync(recorder => recorder.Ticks.Count >= 1);
        // The segment goes on growing; the first sample's rows are the ones its descriptor counts.
        var tailFirst = SampleOf(tail.Recorder.Ticks[0], SyntheticSampler.LogProbe)!.Append![0].Descriptor;
        var tailRows = Rows(store, tailFirst).Take((int)tailFirst.RowsAvailable).ToList();
        service.Live.Update(new LiveUpdateArgs(tail.Id, SyntheticSampler.Source, Args: JsonSerializer.SerializeToElement(new { start = new { before = 3 } }, Json)), Json);
        seen = tail.Recorder.Ticks.Count;
        await tail.Recorder.WaitAsync(recorder => recorder.Ticks.Skip(seen).Any(tick => SampleOf(tick, SyntheticSampler.LogProbe)?.Append?[0].Restarted == true));
        var before = tail.Recorder.Ticks.Skip(seen).Select(tick => SampleOf(tick, SyntheticSampler.LogProbe)?.Append?[0]).FirstOrDefault(sample => sample?.Restarted == true);
        check(tailRows is [[null, null, "3 earlier rows are not shown.", null], ["4", "0", "Message 4", null], ["5", "1", "Message 5", null]] && before is not null && Ids(store, before.Descriptor).SequenceEqual(["1", "2"]),
            "a tail start shows the last rows after a note row, and a new start before an id restarts the table ending there: " + string.Join(" | ", tailRows.Select(row => string.Join(",", row))));
        await Stop(tail);
        check(store.Count == 0, "ended subscriptions leave no live table stored");
    }

    private static async Task EndChecks(Action<bool, string> check)
    {
        var service = new SqlService(new ResultStore(1L << 30, 1L << 29), hooks: true);
        var store = service.Results;
        var view = Subscribe(service, [SyntheticSampler.GridProbe, SyntheticSampler.LogProbe, SyntheticSampler.TableProbe], new { tickMs = 20, endAfterTicks = 4, logRows = 2 });
        var end = await view.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var ticks = view.Recorder.Ticks;
        uint Newest(string probe, int table, bool append = false) => ticks.Select(tick => SampleOf(tick, probe)).Select(sample => append ? sample?.Append?.FirstOrDefault(entry => entry.Table == table)?.Descriptor.ResultId
            : sample?.Tables?.FirstOrDefault(entry => entry.Table == table)?.Descriptor.ResultId).Last(id => id is not null)!.Value;
        uint[] expected = [Newest(SyntheticSampler.GridProbe, 0), Newest(SyntheticSampler.GridProbe, 1), Newest(SyntheticSampler.TableProbe, 0), Newest(SyntheticSampler.LogProbe, 0, true)];
        check(end is { Ended: "sourceEnded" } && end.Kept is { } kept && kept.Order().SequenceEqual(expected.Order()) && kept.All(id => store.Find(id) is { IsComplete: true }) && store.Count == kept.Length,
            "a source that ends keeps each snapshot table's newest revision and each append table's segments, complete and readable, and releases the rest");
        store.Release(end.Kept!);
        view.Recorder.Dispose();
    }

    private static void SqlChecks(Action<bool, string> check)
    {
        check(SqlSampler.Pattern("50%_a[b]\\") == "%50\\%\\_a\\[b]\\\\%" && SqlSampler.Pattern("x") == "%x%",
            "a restart filter becomes a LIKE pattern with its wildcards escaped (ESCAPE N'\\'), so the text matches only itself");
        var spec = Probe(ItemsTable(), Log());
        var good = new LiveQuery("test.tables", 17, "SELECT 1;", [], null, null, []) { Tables = [new(0), new(1, "SELECT 1;")] };
        var missing = good with { Tables = [new(0)] };
        var tailOnSnapshot = good with { Tables = [new(0, "SELECT 1;"), new(1)] };
        var badType = new LiveQuery("p", 17, "SELECT 1;", [], null, null, []) { Tables = [new(0)] };
        var badSpec = new LiveProbeJson("p", "s", "P", "P", new(1000, 1000, 1000), [], [new LiveTableJson("t", "snapshot", [Column("x", "image")], ["x"])], [], [], "none");
        check(good.Problems(spec).Count == 0 && missing.Problems(spec).Count == 1 && tailOnSnapshot.Problems(spec).Count == 1 && badType.Problems(badSpec).Count == 1
            && good.Texts(LiveSql.UncommittedPrologue).Count() == 2 && LiveCells.Supports("datetimeoffset") && !LiveCells.Supports("image") && LiveCells.Matches("sysname", "nvarchar") && !LiveCells.Matches("int", "bigint"),
            "a SQL probe's query reads each of its tables once, in order, with a tail only for append tables and only types live tables store");
    }
}
