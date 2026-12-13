using System.Diagnostics;
using Microsoft.Data.Sqlite;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Store-copies rules (docs/search-index.md, Tiers: Refused for disk space; Storage: Generations, Use and the
/// sweep, Damage; Clear, key reset and saving off):
/// <list type="number">
/// <item>Disk copy gone for held copies on sweep push-out, block damage hint row, and damaged-file replacement (delivered off-gate);</item>
/// <item>BigQuery DDL mark notices delivered off both <c>State.Gate</c> and <see cref="IndexStore"/>'s gate, preventing re-offer/re-save and exposing the pending-details hook;</item>
/// <item>Announce once: only fully hot units (Listing outside "fully hot") are announced after Clear, key reset, mode change, or first damaged-file replacement; nothing with saving off;</item>
/// <item>Clear (D6): bumps epoch, replaces file, drops units with cold parts or past the names cap, keeps and announces fully hot units once, and raises <see cref="ObjectSearchService.IndexInvalidated"/> for every connection with an index;</item>
/// <item>10-minute re-offer: fully hot copies at the slot's current version (not number-0, not <c>pendingPass2</c>, not save-lost), preserving <c>used_at</c>, rate-limited per unit on an injectable clock, page-aware admission pushing out only unheld units (never held), suppressed after push-out until used, preferring copies without <c>droppedAt</c>.</item>
/// </list>
/// </summary>
internal static class IndexStoreCopiesChecks
{
    public const string Argument = "--index-store-copies-checks";
    private static readonly string KeyA = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 11 + 3))]);
    private static readonly string KeyB = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 17 + 9))]);

    public static async Task RunAsync(Action<bool, string> check)
    {
        await DiskCopyGoneNoticesAsync(check);
        await BigQueryMarkNoticesAsync(check);
        await AnnounceOnceAndClearAsync(check);
        await ReofferRulesAndCadenceAsync(check);
        await Round1StoreCopiesHardeningAsync(check);
    }

    // ---- 1. Disk copy gone for held copies (sweep push-out, damaged block, damaged file) ----

    private static async Task DiskCopyGoneNoticesAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var now = new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Utc);
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        search.EvictionEnabled = true;
        search.Store.Clock = () => now;
        search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyA));
        await search.Store.WaitAsync(CancellationToken.None);

        var scope = IndexStoreScope.SqlServer("srv-copies", "sa", ownDatabase: false)!;
        var c1 = search.IndexForChecks("c1", scope);
        var c2 = search.IndexForChecks("c2", scope);

        var gateViolations = 0;
        var goneEvents = new List<(string Conn, string Db, IndexLeftOutCause Cause)>();
        var eventsGate = new object();
        search.CopyDiskGone = (connId, unit, cause) =>
        {
            if (search.Store.HoldsGate || search.HoldsStateGate("c1") || search.HoldsStateGate("c2"))
                Interlocked.Increment(ref gateViolations);
            lock (eventsGate) goneEvents.Add((connId, unit.Database, cause));
        };

        // Save PushedDb and KeptDb on c1, and load PushedDb into c2 so two connections hold copies of PushedDb.
        var pushed1 = LargeUnit(search.Budget, search.Pool, "PushedDb", 1, payloadChars: 24_000);
        pushed1.Number = search.Store.ReadNumber();
        c1.Put(pushed1);
        await search.Store.Idle();
        var savedPushed = search.Store.Find(scope, IndexUnitKind.Database, "PushedDb")!;
        var pushed2 = search.Store.Load(savedPushed, c2, search.Limits, search.Pool, token: CancellationToken.None).Value!;
        c2.Put(pushed2);
        var pushedStoredBytes = savedPushed.FileBytes;

        var kept = LargeUnit(search.Budget, search.Pool, "KeptDb", 2, payloadChars: 24_000);
        kept.Number = search.Store.ReadNumber();
        c1.Put(kept);
        await search.Store.Idle();
        check(pushed1.DiskCopy == IndexDiskCopy.Saved && pushed2.DiskCopy == IndexDiskCopy.Saved && kept.DiskCopy == IndexDiskCopy.Saved,
            "store-copies: saved and loaded copies start Stored");

        // Age PushedDb past the 10-minute HeldGrace while marking KeptDb used recently, then force a sweep push-out.
        now = now.AddMinutes(12);
        c1.Sink!.Used(kept);
        search.Store.FlushUses();
        await search.Store.Idle();
        // Limit fits ~2 units (KeptDb + IncomingDb) so PushedDb must be pushed out.
        search.Store.LimitForChecks = pushedStoredBytes * 2 + 4096;
        var incoming = LargeUnit(search.Budget, search.Pool, "IncomingDb", 3, payloadChars: 24_000);
        incoming.Number = search.Store.ReadNumber();
        c1.Put(incoming);
        await search.Store.Idle();

        check(pushed1.DiskCopy == IndexDiskCopy.Gone && pushed1.Generation == -1 && pushed1.GoneCause.HasFlag(IndexLeftOutCause.DiskSpace)
            && pushed2.DiskCopy == IndexDiskCopy.Gone && pushed2.Generation == -1 && pushed2.GoneCause.HasFlag(IndexLeftOutCause.DiskSpace)
            && kept.DiskCopy == IndexDiskCopy.Saved && incoming.DiskCopy == IndexDiskCopy.Saved,
            $"store-copies: sweep push-out marks every held copy of the pushed-out unit Gone(DiskSpace) (p1={pushed1.DiskCopy}/{pushed1.GoneCause}, p2={pushed2.DiskCopy}/{pushed2.GoneCause})");
        check(Volatile.Read(ref gateViolations) == 0, "store-copies: sweep push-out notice never runs under Store or State gate");
        // Evicting a tier of a pushed-out copy raises DiskSpace into its stub.
        c1.Evict(pushed1, IndexLedgerTier.Children);
        check(pushed1.Stub.LeftOutCause.HasFlag(IndexLeftOutCause.DiskSpace), "store-copies: evicting a pushed-out copy raises DiskSpace into its stub");

        // Block damage hint row: raises LimitForChecks, saves DamagedBlockDb on c1 and loads on c2 (evicting c2's Children first),
        // then queues DamageWork for that generation. Both held copies become Gone(Damage), and c2's already-cold stub gains Damage.
        search.Store.LimitForChecks = long.MaxValue;
        var dmg1 = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "DamagedBlockDb", 10);
        dmg1.Number = search.Store.ReadNumber();
        c1.Put(dmg1);
        await search.Store.Idle();
        var savedDmg = search.Store.Find(scope, IndexUnitKind.Database, "DamagedBlockDb")!;
        var dmg2 = search.Store.Load(savedDmg, c2, search.Limits, search.Pool, token: CancellationToken.None).Value!;
        c2.Put(dmg2);
        c2.Evict(dmg2, IndexLedgerTier.Children);
        check(!dmg2.FullyHot && !dmg2.Stub.LeftOutCause.HasFlag(IndexLeftOutCause.Damage), "store-copies: slimmed Stored copy has no Damage cause before block damage");

        search.Store.QueueDamageForTests(savedDmg);
        await search.Store.Idle();
        check(dmg1.DiskCopy == IndexDiskCopy.Gone && dmg1.GoneCause.HasFlag(IndexLeftOutCause.Damage)
            && dmg2.DiskCopy == IndexDiskCopy.Gone && dmg2.GoneCause.HasFlag(IndexLeftOutCause.Damage)
            && dmg2.Stub.LeftOutCause.HasFlag(IndexLeftOutCause.Damage),
            "store-copies: block damage hint row marks every held copy Gone(Damage) and raises Damage on already-cold stubs");
        check(Volatile.Read(ref gateViolations) == 0, "store-copies: block damage notice never runs under Store or State gate");

        // Damaged-file replacement (first): HotDb (fully hot) and SlimDb (Children evicted) are both Stored in index-0.db.
        var hotDb = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "HotDb", 20);
        hotDb.Number = search.Store.ReadNumber();
        c1.Put(hotDb);
        var slimDb = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "SlimDb", 21);
        slimDb.Number = search.Store.ReadNumber();
        c1.Put(slimDb);
        await search.Store.Idle();
        var hotGenBefore = hotDb.Generation;
        c1.Evict(slimDb, IndexLedgerTier.Children);
        check(hotDb.DiskCopy == IndexDiskCopy.Saved && slimDb.DiskCopy == IndexDiskCopy.Saved && !slimDb.FullyHot,
            "store-copies: HotDb and SlimDb stored before first damaged file");

        await CorruptAsync(search.Store.Db.Db!);
        // The host makes index-1.db current before it calls Opened, and the announce is queued only then: wait for HotDb's
        // announced save itself, not just the new file, or Idle can run in between and find nothing queued yet.
        var replaced1 = Until(() => search.Store.Db.Db is { Number: 1 } && search.Store.Saves
            && hotDb.DiskCopy == IndexDiskCopy.Saved && hotDb.Generation > hotGenBefore);
        await search.Store.Idle();
        var hotFound = search.Store.Find(scope, IndexUnitKind.Database, "HotDb");
        var slimFound = search.Store.Find(scope, IndexUnitKind.Database, "SlimDb");
        check(replaced1 && hotFound is not null && hotDb.DiskCopy == IndexDiskCopy.Saved && hotDb.Generation > hotGenBefore
            && slimFound is null && slimDb.DiskCopy == IndexDiskCopy.Gone && slimDb.GoneCause.HasFlag(IndexLeftOutCause.Damage)
            && slimDb.Stub.LeftOutCause.HasFlag(IndexLeftOutCause.Damage),
            $"store-copies: first damaged-file replacement marks copies Gone(Damage), announces only fully hot copies once to index-1.db, and leaves slimmed copies Gone(Damage) (hot={hotDb.DiskCopy}/{hotDb.Generation}>{hotGenBefore}, slim={slimDb.DiskCopy}/{slimDb.GoneCause})");
        check(Volatile.Read(ref gateViolations) == 0, "store-copies: damaged-file notice never runs under Store or State gate");

        // Second damaged file gives the store up: held Stored copy becomes Gone(Damage), nothing announced.
        var savedBeforeSecond = search.Store.Counts.Saved;
        await CorruptAsync(search.Store.Db.Db!);
        var gaveUp = Until(() => search.Store.Status is { Mode: "damaged" });
        await search.Store.Idle();
        check(gaveUp && !search.Store.Saves && hotDb.DiskCopy == IndexDiskCopy.Gone && hotDb.GoneCause.HasFlag(IndexLeftOutCause.Damage)
            && search.Store.Counts.Saved == savedBeforeSecond,
            "store-copies: second damaged file marks held Stored copies Gone(Damage) and announces nothing");
    }

    // ---- 2. BigQuery DDL mark notices ----

    private static async Task BigQueryMarkNoticesAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyA));
        await search.Store.WaitAsync(CancellationToken.None);

        var scopeA = IndexStoreScope.BigQuery("alice@example.com")!;
        var scopeB = IndexStoreScope.BigQuery("bob@example.com")!;
        var bq1 = search.IndexForChecks("bq1", scopeA);
        var bq2 = search.IndexForChecks("bq2", scopeA);
        var bqOther = search.IndexForChecks("bqOther", scopeB);
        search.TrackBigQuery("bq1");
        search.TrackBigQuery("bq2");
        search.TrackBigQuery("bqOther");

        var ds1 = BigQueryUnit(search, "proj-a", "sales", 2);
        ds1.StaleSeen = search.Store.StaleSeq;
        bq1.Put(ds1);
        await search.Store.Idle();
        var saved = search.Store.Find(scopeA, IndexUnitKind.Dataset, "proj-a", "sales")!;
        var ds2 = search.Store.Load(saved, bq2, search.Limits, search.Pool, token: CancellationToken.None).Value!;
        ds2.StaleSeen = ds1.StaleSeen;
        bq2.Put(ds2);
        var dsOther = BigQueryUnit(search, "proj-a", "sales", 2);
        dsOther.StaleSeen = search.Store.StaleSeq;
        bqOther.Put(dsOther);
        await search.Store.Idle();

        var gateViolations = 0;
        var markEvents = new List<(string Conn, string Project, string Dataset, long Mark)>();
        var eventsGate = new object();
        search.CopyMarked = (connId, project, dataset, mark) =>
        {
            if (search.Store.HoldsGate || search.HoldsStateGate("bq1") || search.HoldsStateGate("bq2") || search.HoldsStateGate("bqOther"))
                Interlocked.Increment(ref gateViolations);
            // Re-entering State.Gate from the hook must succeed without deadlock (proving State.Gate was released).
            _ = search.StaleMarkOf(connId);
            lock (eventsGate) markEvents.Add((connId, project, dataset, mark));
        };

        // MarkStale runs Sink.Stale UNDER bq1's State.Gate; notice must deliver off both State.Gate and Store.gate.
        search.MarkStale("bq1", "proj-a", "sales");
        await search.Store.Idle();

        List<(string Conn, string Project, string Dataset, long Mark)> snapshot;
        lock (eventsGate) snapshot = [.. markEvents];
        check(Volatile.Read(ref gateViolations) == 0, "store-copies: BigQuery mark notices never run under State.Gate or Store.gate");
        check(snapshot.Any(e => e.Conn == "bq1" && e.Project == "proj-a" && e.Dataset == "sales" && e.Mark > 0)
            && snapshot.Any(e => e.Conn == "bq2" && e.Project == "proj-a" && e.Dataset == "sales" && e.Mark > 0)
            && !snapshot.Any(e => e.Conn == "bqOther"),
            $"store-copies: DDL mark notice fires for every connection holding a copy in the principal's scope only ({snapshot.Count} events)");
        check(ds1.DiskCopy == IndexDiskCopy.Gone && ds2.DiskCopy == IndexDiskCopy.Gone && dsOther.DiskCopy == IndexDiskCopy.Saved
            && !ds1.SaveWhenHeld && !ds2.SaveWhenHeld && search.Store.IsCopyMarked(ds1) && search.Store.IsCopyMarked(ds2)
            && search.StaleMarkOf("bq2") is > 0,
            "store-copies: marked copies become Gone, marked for next whole read on peer connection, and never saved again");

        // Marked copy cannot be re-offered, announced, or saved again without a new read.
        var savedCount = search.Store.Counts.Saved;
        var reoffered = search.ReofferRefused();
        bq1.Announce(_ => true);
        search.Store.Save(scopeA, IndexUnitKind.Dataset, ds1);
        await search.Store.Idle();
        check(reoffered == 0 && search.Store.Counts.Saved == savedCount && search.Store.Find(scopeA, IndexUnitKind.Dataset, "proj-a", "sales") is null,
            "store-copies: a marked copy is never re-offered, announced, or saved again without a new read");

        // A new read begun AFTER the mark is not marked and saves cleanly.
        var fresh = BigQueryUnit(search, "proj-a", "sales", 3);
        fresh.StaleSeen = search.Store.StaleSeq;
        bq1.Put(fresh);
        await search.Store.Idle();
        check(fresh.DiskCopy == IndexDiskCopy.Saved && !search.Store.IsCopyMarked(fresh) && search.Store.Find(scopeA, IndexUnitKind.Dataset, "proj-a", "sales") is not null,
            "store-copies: a new read begun after the mark saves cleanly");

        // D13: whole-project mark keeps stored rows and cold parts (does not drop/mark held dataset copies).
        var dsAnalytics = BigQueryUnit(search, "proj-a", "analytics", 2);
        dsAnalytics.StaleSeen = search.Store.StaleSeq;
        bq2.Put(dsAnalytics);
        await search.Store.Idle();
        lock (eventsGate) markEvents.Clear();
        search.Store.MarkStale(scopeA, "proj-a", null);
        await search.Store.Idle();
        lock (eventsGate) snapshot = [.. markEvents];
        check(Volatile.Read(ref gateViolations) == 0 && !search.Store.IsCopyMarked(fresh) && !search.Store.IsCopyMarked(dsAnalytics)
            && search.Store.Find(scopeA, IndexUnitKind.Dataset, "proj-a", "analytics") is not null && snapshot.Count == 0,
            "store-copies: whole-project DDL mark keeps stored rows and held copies intact (D13)");
    }

    // ---- 3 & 4. Announce once, Clear (D6), key reset, mode change, saving off ----

    private static async Task AnnounceOnceAndClearAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        search.EvictionEnabled = true;
        search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyA));
        await search.Store.WaitAsync(CancellationToken.None);

        var scope = IndexStoreScope.SqlServer("srv-clear", "sa", ownDatabase: false)!;
        var conn = search.IndexForChecks("conn", scope);
        var coldOnlyConn = search.IndexForChecks("coldOnly", scope);
        _ = search.IndexForChecks("empty", scope); // no units, never built -> must not be invalidated

        var hot = UnitWithListing(search.Budget, search.Pool, "HotDb", 30, listingBytes: 128);
        hot.Number = search.Store.ReadNumber();
        conn.Put(hot);

        var slim = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "SlimDb", 31);
        slim.Number = search.Store.ReadNumber();
        conn.Put(slim);

        var stub = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "StubDb", 32);
        stub.Number = search.Store.ReadNumber();
        conn.Put(stub);

        var coldOnlyUnit = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "OnlyStubDb", 33);
        coldOnlyUnit.Number = search.Store.ReadNumber();
        coldOnlyConn.Put(coldOnlyUnit);
        await search.Store.Idle();

        // Evict HotDb's Listing only (Listing is outside "fully hot" -> HotDb stays FullyHot!).
        // Evict SlimDb's Children (cold part), StubDb's Names (past names cap), and coldOnlyUnit's Names.
        conn.Evict(hot, IndexLedgerTier.Listing);
        conn.Evict(slim, IndexLedgerTier.Children);
        conn.Evict(stub, IndexLedgerTier.Names);
        coldOnlyConn.Evict(coldOnlyUnit, IndexLedgerTier.Names);
        check(hot.FullyHot && hot.Extra.IsEmpty && !slim.FullyHot && stub.StubOnly && coldOnlyUnit.StubOnly,
            "store-copies: pre-Clear state has HotDb fully hot without Listing, SlimDb with cold Children, and StubDb/OnlyStubDb stub-only");

        var invalidated = new List<string>();
        var gateViolations = 0;
        search.IndexInvalidated = id =>
        {
            if (search.Store.HoldsGate || search.HoldsStateGate("conn") || search.HoldsStateGate("coldOnly"))
                Interlocked.Increment(ref gateViolations);
            lock (invalidated) invalidated.Add(id);
        };

        // Clear (D6): replaces index-0.db with index-1.db, drops SlimDb/StubDb/OnlyStubDb, keeps+announces HotDb once, raises invalidated.
        var savedBeforeClear = search.Store.Counts.Saved;
        await search.Store.ClearAsync();
        await search.Store.Idle();
        check(search.Store.Db.Db is { Number: 1 } && conn.Get("HotDb") == hot && conn.Get("SlimDb") is null && conn.Get("StubDb") is null
            && coldOnlyConn.Get("OnlyStubDb") is null,
            "store-copies: Clear drops cold/past-cap units from memory and keeps fully hot units (even without Listing)");
        check(search.Store.Find(scope, IndexUnitKind.Database, "HotDb") is not null
            && search.Store.Find(scope, IndexUnitKind.Database, "SlimDb") is null
            && search.Store.Find(scope, IndexUnitKind.Database, "StubDb") is null
            && hot.DiskCopy == IndexDiskCopy.Saved
            && search.Store.Counts.Saved == savedBeforeClear + 1,
            $"store-copies: Clear announces only fully hot units to index-1.db, once (saved delta={search.Store.Counts.Saved - savedBeforeClear}, skipped={search.Store.Counts.Skipped}, failed={search.Store.Counts.Failed}, saves={search.Store.Saves}, hotFind={search.Store.Find(scope, IndexUnitKind.Database, "HotDb") is not null}, hotDisk={hot.DiskCopy}, hotVer={hot.Version}, hotNum={hot.Number}, adopted={search.Store.Db.Counter.AdoptedAt})");
        check(Volatile.Read(ref gateViolations) == 0 && invalidated.Contains("conn") && invalidated.Contains("coldOnly") && !invalidated.Contains("empty"),
            $"store-copies: Clear raises IndexInvalidated off-gate for every connection with an index ({string.Join(",", invalidated)})");

        // Re-announcing on the same file does NOT save HotDb a second time.
        var savedAfterClear = search.Store.Counts.Saved;
        conn.Announce(_ => true);
        await search.Store.Idle();
        check(search.Store.Counts.Saved == savedAfterClear, "store-copies: announcing again on the same file does not re-save HotDb");

        // Key reset: drops cold unit, keeps and announces HotDb once to new file, raises IndexInvalidated.
        var slim2 = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "SlimKeyReset", 34);
        slim2.Number = search.Store.ReadNumber();
        conn.Put(slim2);
        await search.Store.Idle();
        conn.Evict(slim2, IndexLedgerTier.Definitions);
        invalidated.Clear();
        var savedBeforeKey = search.Store.Counts.Saved;
        search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyB, KeyReset: true));
        await search.Store.Idle();
        check(conn.Get("SlimKeyReset") is null && conn.Get("HotDb") == hot
            && search.Store.Find(scope, IndexUnitKind.Database, "HotDb") is not null
            && search.Store.Counts.Saved == savedBeforeKey + 1
            && invalidated.Contains("conn"),
            $"store-copies: key reset drops cold units, announces only fully hot once, and invalidates (saved delta={search.Store.Counts.Saved - savedBeforeKey})");

        // Mode change (encrypted -> clearText): drops cold unit, announces HotDb once, raises IndexInvalidated.
        var slim3 = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "SlimMode", 35);
        slim3.Number = search.Store.ReadNumber();
        conn.Put(slim3);
        await search.Store.Idle();
        conn.Evict(slim3, IndexLedgerTier.Children);
        invalidated.Clear();
        var savedBeforeMode = search.Store.Counts.Saved;
        search.Store.Configure(new IndexStoreConfigureArgs("clearText", folder.Path, 64, KeyB));
        await search.Store.Idle();
        check(search.Store.Mode == IndexStoreMode.ClearText && conn.Get("SlimMode") is null && conn.Get("HotDb") == hot
            && search.Store.Find(scope, IndexUnitKind.Database, "HotDb") is not null
            && search.Store.Counts.Saved == savedBeforeMode + 1
            && invalidated.Contains("conn"),
            $"store-copies: mode change drops cold units, announces only fully hot once, and invalidates (saved delta={search.Store.Counts.Saved - savedBeforeMode})");

        // Saving turned off: drops cold unit, keeps HotDb, announces NOTHING, raises IndexInvalidated.
        var slim4 = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "SlimOff", 36);
        slim4.Number = search.Store.ReadNumber();
        conn.Put(slim4);
        await search.Store.Idle();
        conn.Evict(slim4, IndexLedgerTier.Children);
        invalidated.Clear();
        var savedBeforeOff = search.Store.Counts.Saved;
        search.Store.Configure(new IndexStoreConfigureArgs("disabled", folder.Path, 64, null));
        await search.Store.Idle();
        check(!search.Store.Saves && conn.Get("SlimOff") is null && conn.Get("HotDb") == hot
            && search.Store.Counts.Saved == savedBeforeOff && invalidated.Contains("conn"),
            "store-copies: turning saving off drops cold units, keeps fully hot, announces nothing, and invalidates");
    }

    // ---- 5. 10-minute re-offer rules, cadence, no held push-out, exclusions, droppedAt preference ----

    private static async Task ReofferRulesAndCadenceAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var now = new DateTime(2026, 6, 2, 10, 0, 0, DateTimeKind.Utc);
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        search.EvictionEnabled = true;
        search.Store.Clock = () => now;
        search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyA));
        await search.Store.WaitAsync(CancellationToken.None);

        var scope = IndexStoreScope.SqlServer("srv-reoffer", "sa", ownDatabase: false)!;
        var c1 = search.IndexForChecks("c1", scope);
        var c2 = search.IndexForChecks("c2", scope);

        // (a) Refused unit evicted -> NOT re-offered while slimmed -> restored to fully hot -> re-offered!
        var anchor = LargeUnit(search.Budget, search.Pool, "AnchorDb", 100, payloadChars: 24_000);
        anchor.Number = search.Store.ReadNumber();
        c1.Put(anchor);
        await search.Store.Idle();
        var anchorBytes = search.Store.Find(scope, IndexUnitKind.Database, "AnchorDb")!.FileBytes;

        // Limit fits AnchorDb (~anchorBytes) + a small cushion, NOT AnchorDb + RefusedDb.
        // Because AnchorDb is held and used now, RefusedDb is refused for DiskSpace (not TooLarge since anchorBytes*1.5 > single unit).
        search.Store.LimitForChecks = anchorBytes + anchorBytes / 2;
        var refusedDb = LargeUnit(search.Budget, search.Pool, "RefusedDb", 101, payloadChars: 24_000);
        refusedDb.Number = search.Store.ReadNumber();
        c1.Put(refusedDb);
        await search.Store.Idle();
        check(refusedDb.DiskCopy == IndexDiskCopy.Gone && refusedDb.GoneCause == IndexLeftOutCause.DiskSpace && refusedDb.Stub.LastBytes > 0
            && search.Store.Find(scope, IndexUnitKind.Database, "RefusedDb") is null,
            $"store-copies: RefusedDb is refused for DiskSpace and records LastBytes ({refusedDb.Stub.LastBytes})");

        // While only held AnchorDb occupies the disk (even after aging AnchorDb past 10-min HeldGrace!), re-offer MUST NOT push out AnchorDb.
        now = now.AddMinutes(15);
        check(search.ReofferRefused() == 0, "store-copies: re-offer does not run when only held units would need to be pushed out");
        // Even a direct re-offer save must never push out held AnchorDb!
        search.Store.Save(scope, IndexUnitKind.Database, refusedDb, reoffer: true);
        await search.Store.Idle();
        check(anchor.DiskCopy == IndexDiskCopy.Saved && search.Store.Find(scope, IndexUnitKind.Database, "AnchorDb") is not null
            && search.Store.Find(scope, IndexUnitKind.Database, "RefusedDb") is null,
            "store-copies: re-offer save never pushes out another held unit (even past HeldGrace)");

        // Free space by raising limit, but evict RefusedDb's Children first: slimmed copy is NOT re-offered!
        search.Store.LimitForChecks = long.MaxValue;
        c1.Evict(refusedDb, IndexLedgerTier.Children);
        check(!refusedDb.FullyHot && search.ReofferRefused() == 0,
            "store-copies: refused unit with an evicted tier is not re-offered while slimmed");

        // Restore RefusedDb to fully hot by attaching Children back: now it IS re-offered and saved!
        var restore = LargeUnit(search.Budget, search.Pool, "RefusedDb", 101, payloadChars: 24_000);
        var attached = c1.Attach(refusedDb, refusedDb.Stamp, restore, IndexLedgerTier.Children);
        check(attached && refusedDb.FullyHot, "store-copies: attaching Children restores RefusedDb to fully hot");
        var offered = search.ReofferRefused();
        await search.Store.Idle();
        check(offered == 1 && refusedDb.DiskCopy == IndexDiskCopy.Saved && search.Store.Find(scope, IndexUnitKind.Database, "RefusedDb") is not null,
            "store-copies: refused unit is re-offered and saved once fully hot again");

        // (b) Re-offer pushes out UNHELD units (never held), preserves used_at, suppresses after push-out until used, and enforces 10-min cadence.
        // Put an unheld unit on disk via a temporary connection that disconnects.
        var tempConn = search.IndexForChecks("tempUnheld", scope);
        var unheld = LargeUnit(search.Budget, search.Pool, "UnheldDb", 102, payloadChars: 24_000);
        unheld.Number = search.Store.ReadNumber();
        tempConn.Put(unheld);
        await search.Store.Idle();
        tempConn.Dispose(); // UnheldDb is now unheld on disk!

        // Save CadenceDb at T1 so its recorded used_at is T1.
        var t1 = now;
        var cadence = LargeUnit(search.Budget, search.Pool, "CadenceDb", 103, payloadChars: 24_000);
        cadence.Number = search.Store.ReadNumber();
        c1.Put(cadence);
        await search.Store.Idle();
        var usedAtInitial = ReadUsedAt(folder.Path, search.Store.Find(scope, IndexUnitKind.Database, "CadenceDb")!.Identity);
        check(usedAtInitial == t1.Ticks, $"store-copies: initial save stamps used_at ({usedAtInitial})");

        // Age CadenceDb past HeldGrace while touching AnchorDb and RefusedDb; tighten limit so saving BlockerDb pushes out CadenceDb (and UnheldDb).
        now = now.AddMinutes(12);
        c1.Sink!.Used(anchor);
        c1.Sink!.Used(refusedDb);
        search.Store.FlushUses();
        await search.Store.Idle();
        search.Store.LimitForChecks = anchorBytes * 3 + anchorBytes / 2;
        var blocker = LargeUnit(search.Budget, search.Pool, "BlockerDb", 104, payloadChars: 24_000);
        blocker.Number = search.Store.ReadNumber();
        c1.Put(blocker);
        await search.Store.Idle();
        check(cadence.DiskCopy == IndexDiskCopy.Gone && search.Store.Find(scope, IndexUnitKind.Database, "CadenceDb") is null,
            "store-copies: CadenceDb pushed out by BlockerDb");

        // Add a fresh unheld unit Unheld2 under a raised limit, then tighten limit so CadenceDb fits ONLY by pushing out Unheld2 (not held units).
        search.Store.LimitForChecks = long.MaxValue;
        var tempConn2 = search.IndexForChecks("tempUnheld2", scope);
        var unheld2 = LargeUnit(search.Budget, search.Pool, "Unheld2Db", 105, payloadChars: 24_000);
        unheld2.Number = search.Store.ReadNumber();
        tempConn2.Put(unheld2);
        await search.Store.Idle();
        tempConn2.Dispose();
        // Currently on disk: AnchorDb, RefusedDb, BlockerDb (3 held) + Unheld2Db (1 unheld) = 4 units.
        // Set limit to fit 4 units (~4.5 * anchorBytes): CadenceDb (5th) fits ONLY by pushing out Unheld2Db!
        search.Store.LimitForChecks = anchorBytes * 4 + anchorBytes / 2;
        now = now.AddMinutes(5);
        var reofferByUnheld = search.ReofferRefused();
        await search.Store.Idle();
        var savedCadence = search.Store.Find(scope, IndexUnitKind.Database, "CadenceDb");
        var usedAtAfterReoffer = savedCadence is not null ? ReadUsedAt(folder.Path, savedCadence.Identity) : -1L;
        check(reofferByUnheld == 1 && savedCadence is not null && cadence.DiskCopy == IndexDiskCopy.Saved
            && search.Store.Find(scope, IndexUnitKind.Database, "Unheld2Db") is null
            && search.Store.Find(scope, IndexUnitKind.Database, "AnchorDb") is not null
            && usedAtAfterReoffer == t1.Ticks,
            $"store-copies: re-offer pushes out unheld unit, spares held units, and preserves used_at ({usedAtAfterReoffer} == {t1.Ticks})");

        // Push CadenceDb out AFTER it was saved by re-offer: must NOT be re-offered again until it is used!
        now = now.AddMinutes(12);
        c1.Sink!.Used(anchor);
        c1.Sink!.Used(refusedDb);
        c1.Sink!.Used(blocker);
        search.Store.FlushUses();
        await search.Store.Idle();
        var blocker2 = LargeUnit(search.Budget, search.Pool, "Blocker2Db", 106, payloadChars: 24_000);
        blocker2.Number = search.Store.ReadNumber();
        c1.Put(blocker2);
        await search.Store.Idle();
        check(cadence.DiskCopy == IndexDiskCopy.Gone, "store-copies: CadenceDb pushed out after its re-offer save");

        // Raise limit and advance well past 10 minutes: still NOT re-offered until used!
        search.Store.LimitForChecks = long.MaxValue;
        now = now.AddMinutes(20);
        check(search.ReofferRefused() == 0, "store-copies: unit pushed out after a re-offer is not re-offered until it is used");

        // Mark CadenceDb used -> now eligible and re-offered (stamping LastReofferTicks = now)!
        c1.Sink!.Used(cadence);
        var afterUse = search.ReofferRefused();
        await search.Store.Idle();
        check(afterUse == 1 && cadence.DiskCopy == IndexDiskCopy.Saved, "store-copies: once used, unit pushed out after re-offer is re-offered again");

        // Verify 10-minute cadence: push CadenceDb out via block damage (doesn't trigger PushedOutAfterReoffer),
        // then check re-offer at +5 min (blocked) and +10 min (allowed)!
        var savedCadence2 = search.Store.Find(scope, IndexUnitKind.Database, "CadenceDb")!;
        search.Store.QueueDamageForTests(savedCadence2);
        await search.Store.Idle();
        check(cadence.DiskCopy == IndexDiskCopy.Gone, "store-copies: CadenceDb marked Gone for cadence test");
        now = now.AddMinutes(5);
        check(search.ReofferRefused() == 0, "store-copies: re-offer blocked within 10 minutes of prior re-offer");
        now = now.AddMinutes(5);
        var afterCadence = search.ReofferRefused();
        await search.Store.Idle();
        check(afterCadence == 1 && cadence.DiskCopy == IndexDiskCopy.Saved, "store-copies: re-offer allowed once 10 minutes elapse");

        // (c) Exclusions: number-0, pendingPass2, save-lost, behind-version.
        var numZero = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "NumZeroDb", 110);
        numZero.Number = 0; // pre-configure / number-0
        numZero.MarkDiskGone(IndexLeftOutCause.DiskSpace);
        numZero.Stub.LastBytes = 1024;
        c1.Put(numZero);
        await search.Store.Idle();
        // Force a hint row on NumZeroDb's slot so a slot exists, yet copy is number-0.
        numZero.MarkDiskGone(IndexLeftOutCause.DiskSpace);

        var bqScope = IndexStoreScope.BigQuery("reoffer-bq@example.com")!;
        var bqConn = search.IndexForChecks("bqReoffer", bqScope);
        var pendingP2 = BigQueryUnit(search, "proj-r", "p2_ds", 2);
        pendingP2.StaleSeen = search.Store.StaleSeq;
        pendingP2.PendingPass2 = true;
        pendingP2.MarkDiskGone(IndexLeftOutCause.DiskSpace);
        pendingP2.Stub.LastBytes = 1024;
        bqConn.Put(pendingP2);

        // Save-lost copy: save vNew first, then try saving an older numbered copy (rejected by Accept -> save-lost).
        var lostDbNew = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "LostDb", 112);
        var olderNum = search.Store.ReadNumber();
        lostDbNew.Number = search.Store.ReadNumber();
        c1.Put(lostDbNew);
        await search.Store.Idle();
        var lostDbOld = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "LostDb", 113);
        lostDbOld.Number = olderNum;
        c2.Put(lostDbOld);
        await search.Store.Idle();
        check(search.Store.IsSaveLost(lostDbOld), "store-copies: copy whose save lost to a newer version is marked save-lost");
        // Push LostDb off disk (via damage) and remove lostDbNew so only lostDbOld remains held.
        search.Store.QueueDamageForTests(search.Store.Find(scope, IndexUnitKind.Database, "LostDb")!);
        await search.Store.Idle();
        c1.Remove(lostDbNew);
        lostDbOld.MarkDiskGone(IndexLeftOutCause.DiskSpace);
        lostDbOld.Stub.LastBytes = 1024;
        check(search.ReofferRefused() == 0, "store-copies: number-0, pendingPass2, and save-lost copies are never re-offered");

        // (d) Prefer a copy without its own droppedAt when several copies are at the slot's current version:
        // save SharedPrefDb on c1, load into c2 (both get current KeyGen & Version), damage on disk so both are Gone at
        // the same version, set c1's copy DroppedAt=42 and leave c2's unset (0).
        search.Store.LimitForChecks = long.MaxValue;
        var pref1 = TaggedUnit(search.Budget, search.Pool, "SharedPrefDb", "TableA", 122, payloadChars: 4_000);
        pref1.Number = search.Store.ReadNumber();
        c1.Put(pref1);
        await search.Store.Idle();
        var savedPref = search.Store.Find(scope, IndexUnitKind.Database, "SharedPrefDb")!;
        var pref2 = search.Store.Load(savedPref, c2, search.Limits, search.Pool, token: CancellationToken.None).Value!;
        c2.Put(pref2);
        // Damage on disk -> both pref1 and pref2 become Gone at the same slot.Version.
        search.Store.QueueDamageForTests(savedPref);
        await search.Store.Idle();
        // Mark pref1 with DroppedAt = 42, leave pref2 with DroppedAt = 0.
        search.Store.SetCopyDroppedAt(pref1, 42);
        check(pref1.DiskCopy == IndexDiskCopy.Gone && pref2.DiskCopy == IndexDiskCopy.Gone && pref1.Version == pref2.Version,
            "store-copies: both copies are Gone at the same version before re-offer");
        var prefOffered = search.ReofferRefused();
        await search.Store.Idle();
        // Because pref2 (without droppedAt) was chosen, pref2 gets the committed generation (> 0) and the saved row's
        // dropped_at is 0 (not 42); pref1 is updated via off-gate UnitSaved to Saved(0) so it does not stay stuck Gone (#82 #1c).
        var rowDroppedAt = ReadDroppedAt(folder.Path, search.Store.Find(scope, IndexUnitKind.Database, "SharedPrefDb")!.Identity);
        check(prefOffered == 1 && pref2.DiskCopy == IndexDiskCopy.Saved && pref2.Generation > 0
            && pref1.DiskCopy == IndexDiskCopy.Saved && pref1.Generation == 0 && rowDroppedAt == 0,
            $"store-copies: re-offer prefers the copy without its own droppedAt and updates sibling via UnitSaved (pref2={pref2.DiskCopy}/g{pref2.Generation}, pref1={pref1.DiskCopy}/g{pref1.Generation}, droppedAt={rowDroppedAt})");

        // (e) Page-aware admission: grow the store past 16 * PageSize (where page enforcement turns on) with held units so
        // pagesInUse > storedNow; verify re-offer predicts no room when stored+needed fits the limit but pagesInUse+needed does not,
        // and succeeds once the limit accommodates pagesInUse+needed.
        var pageSize = search.Store.Db.Db!.PageSize;
        var minPageLimit = pageSize * 16L;
        for (var i = 0; i < 16 && search.Store.Status!.PagesBytes!.Value <= minPageLimit; i++)
        {
            var pad = LargeUnit(search.Budget, search.Pool, "PagePad_" + i, 140 + i, payloadChars: 24_000);
            pad.Number = search.Store.ReadNumber();
            c1.Put(pad);
        }
        await search.Store.Idle();
        var pageUnit = LargeUnit(search.Budget, search.Pool, "PageAwareDb", 130, payloadChars: 24_000);
        pageUnit.Number = search.Store.ReadNumber();
        c1.Put(pageUnit);
        await search.Store.Idle();
        var savedPageUnit = search.Store.Find(scope, IndexUnitKind.Database, "PageAwareDb")!;
        var pageUnitBytes = savedPageUnit.FileBytes;
        search.Store.QueueDamageForTests(savedPageUnit);
        await search.Store.Idle();
        var pagesNow = search.Store.Status!.PagesBytes!.Value;
        var storedNow = search.Store.Status!.Bytes;
        var tightPageLimit = Math.Max(minPageLimit, storedNow + pageUnitBytes);
        check(pagesNow >= minPageLimit && tightPageLimit < pagesNow + pageUnitBytes,
            $"store-copies: page-aware setup reaches enforced page threshold with B-tree slack (pages={pagesNow}, stored={storedNow}, needed={pageUnitBytes}, minLimit={minPageLimit})");
        search.Store.LimitForChecks = tightPageLimit;
        check(search.ReofferRefused() == 0,
            $"store-copies: page-aware admission blocks re-offer when pagesInUse+needed exceeds limit (pages={pagesNow}, stored={storedNow}, needed={pageUnitBytes}, limit={tightPageLimit})");
        search.Store.LimitForChecks = pagesNow + pageUnitBytes + pageSize * 8;
        var pageOffered = search.ReofferRefused();
        await search.Store.Idle();
        check(pageOffered == 1 && pageUnit.DiskCopy == IndexDiskCopy.Saved,
            "store-copies: page-aware admission allows re-offer once pagesInUse+needed fits");

        c1.Dispose();
        c2.Dispose();
        bqConn.Dispose();
        check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
            $"store-copies: re-offer check drains memory to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
    }

    // ---- 5. Round 1 store-copies regression checks (#67 #6, #68 #3, #4, #6, #7, #8, #12) ----

    private static async Task Round1StoreCopiesHardeningAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var now = new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Utc);
        var scope = IndexStoreScope.SqlServer("srv-r1-sc", "sa", ownDatabase: false)!;
        var bqScope = IndexStoreScope.BigQuery("r1-sc-bq@example.com")!;

        // (a) #67 #6 (Store.Load sets Sync without premature Stub) + #68 #6 (MarkStored clears goneCause) +
        //     #68 #12 (Damage invokes RefusedOrPushed) + #68 #4 (re-offer works after Clear & across reopen without manual Number).
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Clock = () => now;
            var refusedOrPushedCalls = 0;
            search.Store.RefusedOrPushed = () => Interlocked.Increment(ref refusedOrPushedCalls);
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyA));
            await search.Store.WaitAsync(CancellationToken.None);

            var c1 = search.IndexForChecks("r1-c1", scope);
            var earlierDrop = search.Store.ReadNumber();
            var db = IndexCacheCoreChecks.Unit(search.Budget, search.Pool, "ReloadReofferDb", 801);
            db.Number = search.Store.ReadNumber();
            var syncBytes = new SqlSync(true, true, 7, 1_000, Guid.Empty, 3, Enumerable.Repeat((byte)0x5A, 32).ToArray(), 0).ToBytes();
            db.Sync = syncBytes;
            c1.Put(db);
            await search.Store.Idle();

            // #68 #6: MarkDiskGone(DiskLimit) then MarkStored clears goneCause.
            db.MarkDiskGone(IndexLeftOutCause.DiskLimit);
            check(db.GoneCause == IndexLeftOutCause.DiskLimit, "store-copies R1 #68.6: GoneCause records DiskLimit");
            db.MarkStored(db.Generation > 0 ? db.Generation : 1);
            check(db.GoneCause == IndexLeftOutCause.None, "store-copies R1 #68.6: MarkStored clears stale goneCause");

            // #68 #12: Damage invokes RefusedOrPushed.
            var callsBefore = Volatile.Read(ref refusedOrPushedCalls);
            search.Store.QueueDamageForTests(search.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!);
            await search.Store.Idle();
            check(Volatile.Read(ref refusedOrPushedCalls) > callsBefore,
                "store-copies R1 #68.12: IndexStore.Damage invokes RefusedOrPushed");

            // Re-save, then Clear (announced into new file -> AdoptedAt rose past db.Number), then damage -> re-offer STILL succeeds (#68 #4)!
            var reOffered1 = search.ReofferRefused();
            await search.Store.Idle();
            check(reOffered1 == 1 && db.DiskCopy == IndexDiskCopy.Saved, "store-copies R1: re-offer restored after damage");
            await search.Store.ClearAsync();
            await search.Store.Idle();
            check(db.DiskCopy == IndexDiskCopy.Saved, "store-copies R1: Clear re-announced fully hot db into new file");
            search.Store.QueueDamageForTests(search.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!);
            await search.Store.Idle();
            now = now.AddMinutes(11);
            var afterClearReoffer = search.ReofferRefused();
            await search.Store.Idle();
            check(afterClearReoffer == 1 && db.DiskCopy == IndexDiskCopy.Saved,
                $"store-copies R1 #68.4: re-offer succeeds on Clear-announced copy (offered={afterClearReoffer}, state={db.DiskCopy})");

            // #68 #7: Swapping preserves slot.DroppedAt on re-offer even when chosen copy has CopyDroppedAt == 0.
            // Use earlierDrop (< db.Number) so db remains eligible for the second re-offer.
            search.Store.QueueDamageForTests(search.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!);
            await search.Store.Idle();
            search.Store.SetCopyDroppedAt(db, earlierDrop);
            now = now.AddMinutes(11);
            check(search.ReofferRefused() == 1, $"store-copies R1 #68.7: first re-offer writes dropped_at={earlierDrop}");
            await search.Store.Idle();
            var dropped1 = ReadDroppedAt(folder.Path, search.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!.Identity);
            // Damage again, clear copy's own DroppedAt to 0, re-offer again: slot.DroppedAt (earlierDrop) MUST be preserved!
            search.Store.QueueDamageForTests(search.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!);
            await search.Store.Idle();
            search.Store.SetCopyDroppedAt(db, 0);
            now = now.AddMinutes(11);
            check(search.ReofferRefused() == 1, "store-copies R1 #68.7: second re-offer runs with copyDropped=0");
            await search.Store.Idle();
            var dropped2 = ReadDroppedAt(folder.Path, search.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!.Identity);
            check(dropped1 == earlierDrop && dropped2 == earlierDrop,
                $"store-copies R1 #68.7: re-offer preserves slot.DroppedAt when copyDropped==0 (expected={earlierDrop}, first={dropped1}, second={dropped2})");

            c1.Dispose();
        }

        // (b) Reopen store in fresh service: #67 #6 (Loaded unit's Stub preserves Sync & StaleSeen) + #68 #4 (prior-session loaded unit re-offers).
        {
            using var search2 = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search2.EvictionEnabled = true;
            search2.Store.Clock = () => now;
            search2.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 64, KeyA));
            await search2.Store.WaitAsync(CancellationToken.None);

            var c2 = search2.IndexForChecks("r1-c2", scope);
            var saved = search2.Store.Find(scope, IndexUnitKind.Database, "ReloadReofferDb")!;
            var loaded = search2.Store.Load(saved, c2, search2.Limits, search2.Pool, token: CancellationToken.None).Value!;
            loaded.StaleSeen = 12345;
            check(!loaded.Stub.Sync.IsEmpty && loaded.Stub.StaleSeen == 12345 && loaded.Stub.LastBytes == saved.FileBytes,
                $"store-copies R1 #67.6: Store.Load preserves Sync & lets caller set StaleSeen before Stub materializes (syncLen={loaded.Stub.Sync.Length}, staleSeen={loaded.Stub.StaleSeen}, lastBytes={loaded.Stub.LastBytes})");
            c2.Put(loaded);
            search2.Store.QueueDamageForTests(saved);
            await search2.Store.Idle();
            now = now.AddMinutes(11);
            var reopenedReoffer = search2.ReofferRefused();
            await search2.Store.Idle();
            check(reopenedReoffer == 1 && loaded.DiskCopy == IndexDiskCopy.Saved,
                $"store-copies R1 #68.4: prior-session loaded unit re-offers after damage without manual Number (offered={reopenedReoffer}, state={loaded.DiskCopy})");

            // (c) #68 #3: Turning saving OFF resets hot units' DiskCopy to None (never evictable), and BigQuery MarkStale
            //     with saving OFF does NOT flip DiskCopy to Gone or evict lower tiers!
            var bqConn = search2.IndexForChecks("r1-bq-off", bqScope);
            var bqDs = BigQueryUnit(search2, "proj-off", "ds_off", 2);
            bqDs.StaleSeen = search2.Store.StaleSeq;
            bqConn.Put(bqDs);
            await search2.Store.Idle();
            check(loaded.DiskCopy == IndexDiskCopy.Saved && bqDs.DiskCopy == IndexDiskCopy.Saved,
                "store-copies R1 #68.3: units start Saved before turning saving off");
            search2.Store.Configure(new IndexStoreConfigureArgs("disabled", folder.Path, 64, null));
            await search2.Store.Idle();
            check(loaded.DiskCopy == IndexDiskCopy.None && bqDs.DiskCopy == IndexDiskCopy.None,
                $"store-copies R1 #68.3: turning saving off resets hot units to DiskCopy.None (sql={loaded.DiskCopy}, bq={bqDs.DiskCopy})");
            var freedWhenOff = search2.EvictBytes(long.MaxValue / 4);
            check(freedWhenOff == 0 && loaded.FullyHot && bqDs.FullyHot,
                $"store-copies R1 #68.3: saving-off hot units are never evicted (freed={freedWhenOff})");
            search2.Store.MarkStale(bqScope, "proj-off", "ds_off");
            await Task.Delay(50);
            check(bqDs.DiskCopy == IndexDiskCopy.None && bqDs.FullyHot,
                $"store-copies R1 #68.3: BigQuery MarkStale with saving OFF does not flip DiskCopy to Gone or evict tiers (copy={bqDs.DiskCopy}, hot={bqDs.FullyHot})");

            c2.Dispose();
            bqConn.Dispose();
            check(search2.Budget.Used == 0 && search2.Pool.Stats.Texts == 0,
                $"store-copies R1 checks drain to zero (Used={search2.Budget.Used})");
        }

        // (d) #68 #8: PredictsDiskRoom sums recently-saved unheld + aged held (>=10 min), and respects unflushed in-memory uses.
        using var folderPredict = new TempFolder();
        {
            var t = new DateTime(2026, 7, 1, 12, 0, 0, DateTimeKind.Utc);
            using var search3 = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search3.Store.Clock = () => t;
            search3.Store.Configure(new IndexStoreConfigureArgs("encrypted", folderPredict.Path, 64, KeyA));
            await search3.Store.WaitAsync(CancellationToken.None);

            var c3 = search3.IndexForChecks("r1-c3", scope);
            var heldUnit = LargeUnit(search3.Budget, search3.Pool, "PredictHeld", 810, payloadChars: 24_000);
            heldUnit.Number = search3.Store.ReadNumber();
            c3.Put(heldUnit);
            await search3.Store.Idle();
            var heldSize = search3.Store.Find(scope, IndexUnitKind.Database, "PredictHeld")!.FileBytes;

            // Advance 11 minutes so heldUnit is aged >= 10 min, then save an unheld unit RECENTLY.
            t = t.AddMinutes(11);
            var cTemp = search3.IndexForChecks("r1-temp", scope);
            var unheldUnit = LargeUnit(search3.Budget, search3.Pool, "PredictUnheld", 811, payloadChars: 24_000);
            unheldUnit.Number = search3.Store.ReadNumber();
            cTemp.Put(unheldUnit);
            await search3.Store.Idle();
            var unheldSize = search3.Store.Find(scope, IndexUnitKind.Database, "PredictUnheld")!.FileBytes;
            cTemp.Dispose(); // now unheldUnit is unheld (recently saved!) while heldUnit is held and unused > 10 min.

            // Need more than unheld alone + free room, but less than unheld + aged held!
            var limit = heldSize + unheldSize + 1024;
            var want = unheldSize + 2048;
            search3.Store.LimitForChecks = limit;
            var canFitSum = search3.Store.PredictsDiskRoom(scope, IndexUnitKind.Database, "PredictTarget", null, want);
            check(canFitSum,
                $"store-copies R1 #68.8: PredictsDiskRoom sums recent unheld ({unheldSize}) + aged held ({heldSize}) to admit {want} under {limit}");

            // Record an unflushed in-memory use on heldUnit (2 s ago): heldUnit is no longer reclaimable, so prediction becomes false!
            c3.Sink!.Used(heldUnit);
            var blockedByMemUse = !search3.Store.PredictsDiskRoom(scope, IndexUnitKind.Database, "PredictTarget", null, want);
            check(blockedByMemUse,
                "store-copies R1 #68.8: PredictsDiskRoom respects unflushed in-memory IndexStore.uses on held units");

            c3.Dispose();
            check(search3.Budget.Used == 0 && search3.Pool.Stats.Texts == 0,
                $"store-copies R1 #68.8 drains to zero (Used={search3.Budget.Used})");
        }

        // (e) #75 #2: Multi-connection Clear marks ALL connections' hot copies Saved via off-gate UnitSaved notice,
        //     and Encrypted -> NoKeyStore triggers OnStoreCleared, sets CurrentEpoch==0, and keeps units unevictable & DiskCopy.None.
        using var folderR2 = new TempFolder();
        {
            using var search4 = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search4.EvictionEnabled = true;
            search4.Store.Configure(new IndexStoreConfigureArgs("encrypted", folderR2.Path, 64, KeyA));
            await search4.Store.WaitAsync(CancellationToken.None);

            var cA = search4.IndexForChecks("r2-cA", scope);
            var cB = search4.IndexForChecks("r2-cB", scope);
            var syncBytes = new SqlSync(true, true, 9, 1_000, Guid.Empty, 3, Enumerable.Repeat((byte)0x33, 32).ToArray(), 0).ToBytes();
            var dbA = IndexCacheCoreChecks.Unit(search4.Budget, search4.Pool, "SharedClearDb", 820);
            dbA.Number = search4.Store.ReadNumber();
            dbA.Sync = syncBytes;
            var dbB = IndexCacheCoreChecks.Unit(search4.Budget, search4.Pool, "SharedClearDb", 820);
            dbB.Number = search4.Store.ReadNumber();
            dbB.Sync = syncBytes;
            cA.Put(dbA);
            cB.Put(dbB);
            await search4.Store.Idle();
            await search4.Store.ClearAsync();
            await search4.Store.Idle();
            check(Until(() => dbA.DiskCopy == IndexDiskCopy.Saved && dbB.DiskCopy == IndexDiskCopy.Saved, 60_000),
                $"store-copies R2 #75.2: Clear re-announces and marks BOTH connections' hot copies Saved (cA={dbA.DiskCopy}/g{dbA.Generation}, cB={dbB.DiskCopy}/g{dbB.Generation})");
            var evA = cA.Evict(dbA, IndexLedgerTier.Definitions, requireEvictable: true);
            var evB = cB.Evict(dbB, IndexLedgerTier.Definitions, requireEvictable: true);
            check(evA.Evicted && evB.Evicted,
                $"store-copies R2 #75.2: both connections' hot copies remain evictable after Clear (evA={evA.Evicted}, evB={evB.Evicted})");

            // Transition Encrypted -> NoKeyStore (mode="noKeyStore" with null key): clears cold units, resets hot copies to None, CurrentEpoch == 0.
            var hotC = search4.IndexForChecks("r2-cC", bqScope);
            var bqHot = BigQueryUnit(search4, "proj-r2-nokey", "ds_nokey", 2);
            bqHot.StaleSeen = search4.Store.StaleSeq;
            hotC.Put(bqHot);
            await search4.Store.Idle();
            search4.Store.Configure(new IndexStoreConfigureArgs("noKeyStore", folderR2.Path, 64, null));
            await search4.Store.Idle();
            check(search4.Store.CurrentEpoch == 0
                && cA.Get("SharedClearDb") is null && cB.Get("SharedClearDb") is null
                && bqHot.DiskCopy == IndexDiskCopy.None && bqHot.FullyHot,
                $"store-copies R2 #75.2: Encrypted->NoKeyStore drops cold units, sets CurrentEpoch==0, and resets hot copies to None (epoch={search4.Store.CurrentEpoch}, bqCopy={bqHot.DiskCopy})");
            var freedNoKey = search4.EvictBytes(long.MaxValue / 4);
            check(freedNoKey == 0 && bqHot.FullyHot,
                $"store-copies R2 #75.2: NoKeyStore hot copies are never evicted (freed={freedNoKey})");
            search4.Store.MarkStale(bqScope, "proj-r2-nokey", "ds_nokey");
            await Task.Delay(50);
            check(bqHot.DiskCopy == IndexDiskCopy.None && bqHot.FullyHot,
                $"store-copies R2 #75.2: MarkStale while NoKeyStore leaves hot copy DiskCopy.None (copy={bqHot.DiskCopy})");
            var partNoKey = await search4.LoadPartAsync("r2-cC", bqHot.Key, IndexLedgerTier.Listing);
            check(partNoKey == PartLoadOutcome.Partial && bqHot.DiskCopy == IndexDiskCopy.None,
                $"store-copies R2 #75.2: LoadPartAsync while NoKeyStore answers Partial without setting Gone (r={partNoKey}, copy={bqHot.DiskCopy})");

            search4.Forget("r2-cA");
            search4.Forget("r2-cB");
            search4.Forget("r2-cC");
            check(search4.Budget.Used == 0 && search4.Pool.Stats.Texts == 0,
                $"store-copies R2 #75.2 drains to zero (Used={search4.Budget.Used})");
        }

        // (f) #75 #3: Hint-row re-offer succeeds even when slot.DroppedAt >= begun (e.g. BigQuery copy with StaleSeen=10 and DroppedAt=1000).
        using var folderHint = new TempFolder();
        {
            var tHint = new DateTime(2026, 8, 1, 12, 0, 0, DateTimeKind.Utc);
            using var search5 = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search5.EvictionEnabled = true;
            search5.Store.Clock = () => tHint;
            search5.Store.Configure(new IndexStoreConfigureArgs("encrypted", folderHint.Path, 64, KeyA));
            await search5.Store.WaitAsync(CancellationToken.None);

            var bqHintConn = search5.IndexForChecks("r2-bq-hint", bqScope);
            var dsHint = BigQueryUnit(search5, "proj-hint", "ds_hint", 2);
            dsHint.StaleSeen = 10;
            bqHintConn.Put(dsHint);
            await search5.Store.Idle();
            var hintSaved = search5.Store.Find(bqScope, IndexUnitKind.Dataset, "proj-hint", "ds_hint")!;
            search5.Store.QueueDamageForTests(hintSaved);
            await search5.Store.Idle();
            search5.Store.SetCopyDroppedAt(dsHint, 1000);
            tHint = tHint.AddMinutes(11);
            var firstHintOffer = search5.ReofferRefused();
            await search5.Store.Idle();
            check(firstHintOffer == 1 && dsHint.DiskCopy == IndexDiskCopy.Saved,
                $"store-copies R2 #75.3: first hint-row re-offer writes dropped_at=1000 (offered={firstHintOffer}, copy={dsHint.DiskCopy})");
            // Damage again (leaves hint row with slot.DroppedAt==1000 > StaleSeen==10), clear copyDropped to 0, re-offer again: MUST succeed!
            search5.Store.QueueDamageForTests(search5.Store.Find(bqScope, IndexUnitKind.Dataset, "proj-hint", "ds_hint")!);
            await search5.Store.Idle();
            search5.Store.SetCopyDroppedAt(dsHint, 0);
            tHint = tHint.AddMinutes(11);
            var secondHintOffer = search5.ReofferRefused();
            await search5.Store.Idle();
            var finalDropped = ReadDroppedAt(folderHint.Path, search5.Store.Find(bqScope, IndexUnitKind.Dataset, "proj-hint", "ds_hint")!.Identity);
            check(secondHintOffer == 1 && dsHint.DiskCopy == IndexDiskCopy.Saved && finalDropped == 1000,
                $"store-copies R2 #75.3: second hint-row re-offer succeeds with slot.DroppedAt>=begun and preserves dropped_at=1000 (offered={secondHintOffer}, copy={dsHint.DiskCopy}, dropped={finalDropped})");

            search5.Forget("r2-bq-hint");
            check(search5.Budget.Used == 0 && search5.Pool.Stats.Texts == 0,
                $"store-copies R2 #75.3 drains to zero (Used={search5.Budget.Used})");
        }

        // (g) Round 3 (#82 #1, #2, #6): Encrypted -> NoKeyStore -> Encrypted keeps hot copies evictable (Saved(0) -> Adopted on cold load),
        //     OnUnitSaved guards newer unsaved copy & empty Sync / mismatched Modules, and back-to-back Saves -> !Saves fires Cleared.
        using var folderR3 = new TempFolder();
        {
            using var search6 = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search6.EvictionEnabled = true;
            search6.Store.Configure(new IndexStoreConfigureArgs("encrypted", folderR3.Path, 64, KeyA));
            await search6.Store.WaitAsync(CancellationToken.None);

            var cOne = search6.IndexForChecks("r3-c1", scope);
            var cTwo = search6.IndexForChecks("r3-c2", scope);
            var syncA = new SqlSync(true, true, 11, 2_000, Guid.Empty, 3, Enumerable.Repeat((byte)0x44, 32).ToArray(), 0).ToBytes();
            var dbOne = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "KeepReopenDb", 830);
            dbOne.Number = search6.Store.ReadNumber();
            dbOne.Sync = syncA;
            var dbTwo = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "KeepReopenDb", 830);
            dbTwo.Number = search6.Store.ReadNumber();
            dbTwo.Sync = syncA;
            cOne.Put(dbOne);
            await search6.Store.Idle();
            cTwo.Put(dbTwo);
            await search6.Store.Idle();
            check(dbOne.DiskCopy == IndexDiskCopy.Saved && dbTwo.DiskCopy == IndexDiskCopy.Saved,
                "store-copies R3 #82.2: both copies start Saved in index-1.db");

            // Encrypted -> NoKeyStore (keeps index-1.db) resets both hot copies to DiskCopy.None.
            search6.Store.Configure(new IndexStoreConfigureArgs("noKeyStore", folderR3.Path, 64, null));
            await search6.Store.Idle();
            check(dbOne.DiskCopy == IndexDiskCopy.None && dbTwo.DiskCopy == IndexDiskCopy.None,
                "store-copies R3 #82.2: NoKeyStore resets hot copies to None while keeping index-1.db");

            // NoKeyStore -> Encrypted reopens the kept index-1.db: announce sees live slot.Generation != null and marks BOTH Saved(0)!
            search6.Store.Configure(new IndexStoreConfigureArgs("encrypted", folderR3.Path, 64, KeyA));
            await search6.Store.WaitAsync(CancellationToken.None);
            await search6.Store.Idle();
            check(Until(() => dbOne.DiskCopy == IndexDiskCopy.Saved && dbTwo.DiskCopy == IndexDiskCopy.Saved, 60_000)
                && dbOne.Generation == 0 && dbTwo.Generation == 0 && dbOne.LastBytes > 0,
                $"store-copies R3 #82.2: reopening kept file marks hot copies Saved(0) so they remain evictable (c1={dbOne.DiskCopy}/g{dbOne.Generation}/b{dbOne.LastBytes}, c2={dbTwo.DiskCopy}/g{dbTwo.Generation})");
            var evReopen = cOne.Evict(dbOne, IndexLedgerTier.Children, requireEvictable: true);
            check(evReopen.Evicted, "store-copies R3 #82.2: reopened Saved(0) copy is evictable");
            var adoptReopen = await search6.LoadPartAsync("r3-c1", "KeepReopenDb", IndexLedgerTier.Children);
            var adoptedReopen = cOne.Get("KeepReopenDb")!;
            check(adoptReopen == PartLoadOutcome.Adopted && adoptedReopen.Generation > 0 && adoptedReopen.IsHot(IndexLedgerTier.Children),
                $"store-copies R3 #82.2: cold part load on Saved(0) adopts kept generation cleanly (outcome={adoptReopen}, gen={adoptedReopen.Generation})");

            // #82 #1: BigQuery copies with same Sync but different DefinitionsLeftOut/Modules (one with defs, one without):
            // Clear re-announces -> secondary copy gets Generation == 0 (NOT source's generation) so definitions aren't silently lost.
            var bqC1 = search6.IndexForChecks("r3-bq1", bqScope);
            var bqC2 = search6.IndexForChecks("r3-bq2", bqScope);
            var bqSync = new BigQuerySync(false, 0, 0, 0, new string('c', 32)).ToBytes();
            var bqEntries = new List<BigQueryEntry>
            {
                new("bqView", "bqViews", null, "v_r3", 1_700_000_000_000L, 1_700_000_000_100L,
                    Detail: new BigQueryDetail(null, 1_700_000_000_100L, "SELECT 1", [new("c", false, "INT64", true, null)]))
            };
            var bqWithDefs = new BigQueryReader(search6.Limits, search6.Pool, null).Read("proj-r3", "ds_defs", bqEntries, children: true, definitions: true)!;
            var bqNoDefs = new BigQueryReader(search6.Limits, search6.Pool, null).Read("proj-r3", "ds_defs", bqEntries, children: true, definitions: false)!;
            bqWithDefs.Sync = bqSync;
            bqNoDefs.Sync = bqSync;
            bqWithDefs.StaleSeen = search6.Store.StaleSeq;
            bqNoDefs.StaleSeen = bqWithDefs.StaleSeen;
            bqNoDefs.SaveWhenHeld = false; // keep bqNoDefs unsaved (not save-lost) while bqWithDefs saves first
            bqC1.Put(bqWithDefs);
            await search6.Store.Idle();
            bqC2.Put(bqNoDefs);
            await search6.Store.Idle();
            await search6.Store.ClearAsync();
            await search6.Store.Idle();
            check(Until(() => bqWithDefs.DiskCopy == IndexDiskCopy.Saved && bqNoDefs.DiskCopy == IndexDiskCopy.Saved, 60_000)
                && bqWithDefs.Generation > 0 && bqNoDefs.Generation == 0,
                $"store-copies R3 #82.1: OnUnitSaved gives Generation=0 when Modules/DefinitionsLeftOut differ (withDefs=g{bqWithDefs.Generation}, noDefs=g{bqNoDefs.Generation})");

            // #82 #1(b): A copy with a newer Number than the announced copy is NOT marked Saved(0) by the older copy's notice.
            var olderUnit = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "NewerGuardDb", 831);
            olderUnit.Number = search6.Store.ReadNumber();
            olderUnit.Sync = syncA;
            var newerUnit = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "NewerGuardDb", 832);
            newerUnit.Number = search6.Store.ReadNumber();
            newerUnit.Sync = syncA;
            newerUnit.SaveWhenHeld = false; // stays DiskCopy.None without queueing its own save
            cOne.Put(olderUnit);
            cTwo.Put(newerUnit);
            await search6.Store.Idle();
            await search6.Store.ClearAsync();
            await search6.Store.Idle();
            check(olderUnit.DiskCopy == IndexDiskCopy.Saved && newerUnit.DiskCopy == IndexDiskCopy.None,
                $"store-copies R3 #82.1b: OnUnitSaved skips copy newer than announced source (older={olderUnit.DiskCopy}, newer={newerUnit.DiskCopy})");

            // #82 #6: Back-to-back Encrypted -> NoKeyStore -> Disabled still clears hot copies to DiskCopy.None.
            search6.Store.Configure(new IndexStoreConfigureArgs("noKeyStore", folderR3.Path, 64, null));
            search6.Store.Configure(new IndexStoreConfigureArgs("disabled", folderR3.Path, 64, null));
            await search6.Store.Idle();
            check(olderUnit.DiskCopy == IndexDiskCopy.None && search6.Store.CurrentEpoch == 0,
                $"store-copies R3 #82.6: back-to-back Saves->!Saves still fires Cleared (copy={olderUnit.DiskCopy}, epoch={search6.Store.CurrentEpoch})");

            // Round 4 (#86 #1 & #86 #4):
            // (1) Re-enable store; announce coalesced behind a queued non-Announced live save propagates NotifySaved so
            //     the secondary connection's hot copy becomes Saved instead of staying pinned at DiskCopy.None.
            search6.Store.Configure(new IndexStoreConfigureArgs("encrypted", folderR3.Path, 64, KeyA));
            await search6.Store.WaitAsync(CancellationToken.None);
            await search6.Store.Idle();

            // Each round starts with an idle store. Wait for the writer to lease this read and
            // hold it until the competing saves are queued, even if the test continuation stalls.
            TaskCompletionSource? releaseWriter = null;
            async Task PauseWriterAsync(DatabaseIndex read, Action queue, string message)
            {
                var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                releaseWriter = resume;
                search6.Store.Saving = _ =>
                {
                    if (!read.Leased(IndexLedgerTier.Names)) return;
                    entered.TrySetResult();
                    resume.Task.GetAwaiter().GetResult();
                };
                queue();
                // A skipped save drains the store without entering the hook. Keep a deadlock watchdog too.
                await Task.WhenAny(entered.Task, search6.Store.Idle()).WaitAsync(TimeSpan.FromMinutes(1));
                check(entered.Task.IsCompletedSuccessfully && search6.Store.IsSaveQueued(read), message);
            }
            void ResumeWriter()
            {
                search6.Store.Saving = null;
                releaseWriter?.TrySetResult();
            }

            try
            {
                var blocking = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "GateBlockerDb", 840);
                blocking.Number = search6.Store.ReadNumber();
                await PauseWriterAsync(blocking, () => cOne.Put(blocking), "store-copies R4 #86.1: writer paused on blocker save");

                // Queue a non-Announced live save on cTwo, then coalesce an Announced save for the same unit on cOne behind it.
                var coalLive = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "CoalesceNotifyDb", 841);
                coalLive.Number = search6.Store.ReadNumber();
                coalLive.Sync = syncA;
                var coalAnn = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "CoalesceNotifyDb", 841);
                coalAnn.Number = coalLive.Number;
                coalAnn.Sync = syncA;
                coalAnn.SaveWhenHeld = false;
                cOne.Put(coalAnn);
                coalAnn.SaveWhenHeld = true;
                cTwo.Put(coalLive); // queues live SaveWork (!Announced)
                cOne.Sink!.Announced(IndexUnitKind.Database, coalAnn); // coalesced behind coalLive -> sets NotifySaved = true!

                // #86 #4: SaveBatch read is visible via IsSaveQueued while queued in batchQueue.
                var batchDs = BigQueryUnit(search6, "proj-r4-batch", "ds_batch_q", 2);
                batchDs.StaleSeen = search6.Store.StaleSeq;
                batchDs.SaveWhenHeld = false;
                bqC1.Put(batchDs);
                search6.Store.SaveBatch(bqScope, [batchDs]);
                check(search6.Store.IsSaveQueued(batchDs),
                    "store-copies R4 #86.4: IsSaveQueued returns true for queued SaveBatch read");

                ResumeWriter();
                await search6.Store.Idle();
                check(!search6.Store.IsSaveQueued(batchDs),
                    "store-copies R4 #86.4: IsSaveQueued returns false once SaveBatch finishes");
                check(Until(() => coalLive.DiskCopy == IndexDiskCopy.Saved && coalAnn.DiskCopy == IndexDiskCopy.Saved, 60_000)
                    && coalAnn.Generation == coalLive.Generation,
                    $"store-copies R4 #86.1: live save with propagated NotifySaved updates coalesced secondary copy (live={coalLive.DiskCopy}/g{coalLive.Generation}, ann={coalAnn.DiskCopy}/g{coalAnn.Generation})");

                // #86 #4: An unnumbered (Number == 0) announce does NOT mark a numbered copy Saved(0).
                var unnumSrc = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "UnnumGuardDb", 842);
                unnumSrc.Number = 0; // unnumbered pre-configure copy
                unnumSrc.Sync = syncA;
                var numberedCopy = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "UnnumGuardDb", 843);
                numberedCopy.Number = search6.Store.ReadNumber();
                numberedCopy.Sync = syncA;
                numberedCopy.SaveWhenHeld = false;
                cOne.Put(unnumSrc);
                cTwo.Put(numberedCopy);
                await search6.Store.Idle();
                await search6.Store.ClearAsync();
                await search6.Store.Idle();
                check(unnumSrc.DiskCopy == IndexDiskCopy.Saved && numberedCopy.DiskCopy == IndexDiskCopy.None,
                    $"store-copies R4 #86.4: unnumbered (0) announce does not mark numbered copy Saved (unnum={unnumSrc.DiskCopy}, numbered={numberedCopy.DiskCopy})");

                // Round 5 (#90 #1):
                // (a) Reverse order: Announced queued FIRST, then displaced in QueueLocked by a live Put -> propagates NotifySaved!
                // (b) !accept fallback: NotifySaved live save loses Accept against an existing live generation -> emits Generation=0 notice!
                var cThree = search6.IndexForChecks("r3-c3", scope);
                var existingNew = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "NotifyFallbackDb", 848);
                var oldLostNum = search6.Store.ReadNumber();
                var midAnnNum = search6.Store.ReadNumber();
                existingNew.Number = search6.Store.ReadNumber();
                existingNew.Sync = syncA;
                cTwo.Put(existingNew);
                await search6.Store.Idle();

                var blocker2 = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "GateBlockerDb2", 844);
                blocker2.Number = search6.Store.ReadNumber();
                await PauseWriterAsync(blocker2, () => cOne.Put(blocker2), "store-copies R5 #90.1: writer paused on second blocker");

                // (a) Queue Announced FIRST on cOne, then displace it with a live Put on cTwo.
                var dispAnn = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "DisplacedAnnDb", 845);
                dispAnn.Number = search6.Store.ReadNumber();
                dispAnn.Sync = syncA;
                dispAnn.SaveWhenHeld = false;
                cOne.Put(dispAnn);
                dispAnn.SaveWhenHeld = true;
                cOne.Sink!.Announced(IndexUnitKind.Database, dispAnn); // queued first (Announced=true)
                var dispLive = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "DisplacedAnnDb", 845);
                dispLive.Number = search6.Store.ReadNumber();
                dispLive.Sync = syncA;
                cTwo.Put(dispLive); // displaces dispAnn in QueueLocked -> must carry NotifySaved=true!

                // (b) Queue older live save (fails Accept against existingNew), coalesce Announced behind it -> !accept emits Generation=0 notice!
                var fallAnn = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "NotifyFallbackDb", 849);
                fallAnn.Number = midAnnNum;
                fallAnn.Sync = syncA;
                fallAnn.SaveWhenHeld = false;
                cOne.Put(fallAnn);
                fallAnn.SaveWhenHeld = true;
                var fallOld = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "NotifyFallbackDb", 850);
                fallOld.Number = oldLostNum;
                fallOld.Sync = syncA;
                cThree.Put(fallOld); // live save that will fail Accept (oldLostNum < existingNew.Number)
                cOne.Sink!.Announced(IndexUnitKind.Database, fallAnn); // coalesced behind fallOld -> sets NotifySaved=true!

                ResumeWriter();
                await search6.Store.Idle();
                check(Until(() => dispLive.DiskCopy == IndexDiskCopy.Saved && dispAnn.DiskCopy == IndexDiskCopy.Saved, 60_000)
                    && dispAnn.Generation == dispLive.Generation,
                    $"store-copies R5 #90.1a: live Put displacing queued Announced propagates NotifySaved (live={dispLive.DiskCopy}/g{dispLive.Generation}, ann={dispAnn.DiskCopy}/g{dispAnn.Generation})");
                check(Until(() => fallAnn.DiskCopy == IndexDiskCopy.Saved, 60_000)
                    && fallAnn.Generation == 0 && search6.Store.IsSaveLost(fallOld),
                    $"store-copies R5 #90.1b: NotifySaved live save losing Accept emits Generation=0 notice for coalesced secondary copy (ann={fallAnn.DiskCopy}/g{fallAnn.Generation}, lost={search6.Store.IsSaveLost(fallOld)})");

                // Round 6 (#94 #1): In-flight Announced save paused inside Saving (currentName == name, already dequeued from pending),
                // then cancelled by a live Put on cTwo -> propagates NotifySaved = true via currentNotifySaved so BOTH end Saved!
                var inFlightAnn = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "InFlightCancelAnnDb", 851);
                inFlightAnn.Number = search6.Store.ReadNumber();
                inFlightAnn.Sync = syncA;
                inFlightAnn.SaveWhenHeld = false;
                cOne.Put(inFlightAnn);
                inFlightAnn.SaveWhenHeld = true;
                await PauseWriterAsync(inFlightAnn, () => cOne.Sink!.Announced(IndexUnitKind.Database, inFlightAnn),
                    "store-copies R6 #94.1: in-flight Announced save paused in Saving");
                var inFlightLive = IndexCacheCoreChecks.Unit(search6.Budget, search6.Pool, "InFlightCancelAnnDb", 851);
                inFlightLive.Number = search6.Store.ReadNumber();
                inFlightLive.Sync = syncA;
                cTwo.Put(inFlightLive); // cancels in-flight Announced and must carry NotifySaved = true!
                ResumeWriter();
                await search6.Store.Idle();
                check(Until(() => inFlightLive.DiskCopy == IndexDiskCopy.Saved && inFlightAnn.DiskCopy == IndexDiskCopy.Saved, 60_000)
                    && inFlightAnn.Generation == inFlightLive.Generation,
                    $"store-copies R6 #94.1: live Put cancelling in-flight Announced propagates NotifySaved (live={inFlightLive.DiskCopy}/g{inFlightLive.Generation}, ann={inFlightAnn.DiskCopy}/g{inFlightAnn.Generation})");

                search6.Forget("r3-c3");
            }
            finally
            {
                ResumeWriter();
            }

            search6.Forget("r3-c1");
            search6.Forget("r3-c2");
            search6.Forget("r3-bq1");
            search6.Forget("r3-bq2");
            check(search6.Budget.Used == 0 && search6.Pool.Stats.Texts == 0,
                $"store-copies R3 checks drain to zero (Used={search6.Budget.Used})");
        }
    }

    // ---- Helpers ----

    private static bool Until(Func<bool> condition, int ms = 60_000) => SpinWait.SpinUntil(condition, ms);

    private static async Task CorruptAsync(IndexDb db)
    {
        try { await db.WriteAsync<bool>(IndexDbWork.Swap, _ => throw new IndexDbException(IndexDbFailure.Damaged, "damaged for check")); }
        catch (IndexDbException) { }
    }

    private static long ReadUsedAt(string folder, byte[] unitId) => ReadUnitLong(folder, "SELECT used_at FROM unit_use WHERE unit = @id", unitId);
    private static long ReadDroppedAt(string folder, byte[] unitId) => ReadUnitLong(folder, "SELECT dropped_at FROM units WHERE id = @id", unitId);

    private static long ReadUnitLong(string folder, string sql, byte[] unitId)
    {
        var dbPath = Directory.GetFiles(folder, "index-*.db").OrderByDescending(p => p, StringComparer.Ordinal).First();
        using var conn = new SqliteConnection($"Data Source={dbPath};Mode=ReadOnly");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("@id", unitId);
        return cmd.ExecuteScalar() is long v ? v : -1L;
    }

    private static DatabaseIndex UnitWithListing(IndexBudget budget, StringPool pool, string database, int salt, int listingBytes) =>
        TaggedUnit(budget, pool, database, "HotOrders_" + salt, salt, payloadChars: 800, listingBytes: listingBytes);

    private static DatabaseIndex LargeUnit(IndexBudget budget, StringPool pool, string database, int salt, int payloadChars) =>
        TaggedUnit(budget, pool, database, "Orders_" + salt, salt, payloadChars);

    private static DatabaseIndex TaggedUnit(IndexBudget budget, StringPool pool, string database, string tableName, int salt, int payloadChars, int listingBytes = 0)
    {
        var rng = new Random(salt * 997 + 13);
        var buf = new char[payloadChars];
        for (var i = 0; i < buf.Length; i++) buf[i] = (char)rng.Next(33, 126);
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        b.Text(tableName);
        var view = "v_" + tableName;
        b.Text(view);
        var tAt = b.Add("table", "Tables", null, "dbo", tableName, null, false);
        var vAt = b.Add("view", "Views", null, "dbo", view, null, false);
        var def = DefinitionText.Hold("CREATE VIEW dbo." + view + " AS SELECT 1 -- " + new string(buf));
        b.Text(def);
        b.SetDefinition(vAt, def, cut: false);
        var details = b.Details;
        var intTypeId = b.Text("int");
        var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
        b.Text("Id");
        var col = b.Add("column", "Columns", null, null, "Id", null, false);
        b.Attach(col, tAt, false);
        details.SetTyped(col, intType, 4, 10, 0, 1, TypedFlags.Identity);
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        var extra = listingBytes > 0 ? new byte[listingBytes] : ReadOnlyMemory<byte>.Empty;
        budget.Force(names + children + definitions + listingBytes);
        return new DatabaseIndex(database, pooled, names + children + definitions + listingBytes, modules: 1, cut: 0, pooled: true)
        {
            Extra = extra,
            ListingCharge = listingBytes
        };
    }

    private static DatabaseIndex BigQueryUnit(ObjectSearchService search, string project, string dataset, int objects)
    {
        var entries = Enumerable.Range(0, objects).Select(i => new BigQueryEntry("bqTable", "bqTables", null, "t_" + i, 1_700_000_000_000L + i, null,
            Detail: new BigQueryDetail(null, 1_700_000_000_000L + i, null, [new("c", false, "STRING", true, null)]))).ToList();
        return new BigQueryReader(search.Limits, search.Pool, null).Read(project, dataset, entries, children: true, definitions: true)!;
    }

    private sealed class TempFolder : IDisposable
    {
        private readonly string root;
        public string Path { get; }

        public TempFolder()
        {
            root = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "varia-store-copies-" + Guid.NewGuid().ToString("N"));
            Path = System.IO.Path.Combine(root, IndexStoreLimits.FolderName);
            Directory.CreateDirectory(Path);
        }

        public void Dispose()
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }
}
