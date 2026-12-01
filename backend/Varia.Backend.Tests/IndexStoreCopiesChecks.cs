using System.Diagnostics;
using Microsoft.Data.Sqlite;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// T-3a-2 store-copies rules (docs/index-tiering-plan.md, Tiers: Refused for disk space; Storage: Generations, Use and the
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
        check(pushed1.DiskCopy == IndexDiskCopy.Stored && pushed2.DiskCopy == IndexDiskCopy.Stored && kept.DiskCopy == IndexDiskCopy.Stored,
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
            && kept.DiskCopy == IndexDiskCopy.Stored && incoming.DiskCopy == IndexDiskCopy.Stored,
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
        check(hotDb.DiskCopy == IndexDiskCopy.Stored && slimDb.DiskCopy == IndexDiskCopy.Stored && !slimDb.FullyHot,
            "store-copies: HotDb and SlimDb stored before first damaged file");

        await CorruptAsync(search.Store.Db.Db!);
        var replaced1 = Until(() => search.Store.Db.Db is { Number: 1 } && search.Store.Saves);
        await search.Store.Idle();
        var hotFound = search.Store.Find(scope, IndexUnitKind.Database, "HotDb");
        var slimFound = search.Store.Find(scope, IndexUnitKind.Database, "SlimDb");
        check(replaced1 && hotFound is not null && hotDb.DiskCopy == IndexDiskCopy.Stored && hotDb.Generation > hotGenBefore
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
        check(ds1.DiskCopy == IndexDiskCopy.Gone && ds2.DiskCopy == IndexDiskCopy.Gone && dsOther.DiskCopy == IndexDiskCopy.Stored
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
        check(fresh.DiskCopy == IndexDiskCopy.Stored && !search.Store.IsCopyMarked(fresh) && search.Store.Find(scopeA, IndexUnitKind.Dataset, "proj-a", "sales") is not null,
            "store-copies: a new read begun after the mark saves cleanly");

        // Project-level mark notifies every held dataset of that project off-gate.
        var dsAnalytics = BigQueryUnit(search, "proj-a", "analytics", 2);
        dsAnalytics.StaleSeen = search.Store.StaleSeq;
        bq2.Put(dsAnalytics);
        await search.Store.Idle();
        lock (eventsGate) markEvents.Clear();
        search.Store.MarkStale(scopeA, "proj-a", null);
        await search.Store.Idle();
        lock (eventsGate) snapshot = [.. markEvents];
        check(Volatile.Read(ref gateViolations) == 0 && search.Store.IsCopyMarked(fresh) && search.Store.IsCopyMarked(dsAnalytics)
            && snapshot.Any(e => e.Conn == "bq2" && e.Dataset == "analytics"),
            "store-copies: project-level DDL mark notifies all held datasets of the project off-gate");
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
            && hot.DiskCopy == IndexDiskCopy.Stored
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
        check(anchor.DiskCopy == IndexDiskCopy.Stored && search.Store.Find(scope, IndexUnitKind.Database, "AnchorDb") is not null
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
        check(offered == 1 && refusedDb.DiskCopy == IndexDiskCopy.Stored && search.Store.Find(scope, IndexUnitKind.Database, "RefusedDb") is not null,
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
        check(reofferByUnheld == 1 && savedCadence is not null && cadence.DiskCopy == IndexDiskCopy.Stored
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
        check(afterUse == 1 && cadence.DiskCopy == IndexDiskCopy.Stored, "store-copies: once used, unit pushed out after re-offer is re-offered again");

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
        check(afterCadence == 1 && cadence.DiskCopy == IndexDiskCopy.Stored, "store-copies: re-offer allowed once 10 minutes elapse");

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
        pref2.Number = pref1.Number;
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
        // Because pref2 (without droppedAt) was chosen, pref2 is now Stored while pref1 stayed Gone (its save was not picked),
        // and the saved row's dropped_at is 0 (not 42)!
        var rowDroppedAt = ReadDroppedAt(folder.Path, search.Store.Find(scope, IndexUnitKind.Database, "SharedPrefDb")!.Identity);
        check(prefOffered == 1 && pref2.DiskCopy == IndexDiskCopy.Stored && pref1.DiskCopy == IndexDiskCopy.Gone && rowDroppedAt == 0,
            $"store-copies: re-offer prefers the copy without its own droppedAt when several are at the version (pref2={pref2.DiskCopy}, pref1={pref1.DiskCopy}, droppedAt={rowDroppedAt})");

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
        check(pageOffered == 1 && pageUnit.DiskCopy == IndexDiskCopy.Stored,
            "store-copies: page-aware admission allows re-offer once pagesInUse+needed fits");

        c1.Dispose();
        c2.Dispose();
        bqConn.Dispose();
        check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
            $"store-copies: re-offer check drains memory to zero (Used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
    }

    // ---- Helpers ----

    private static bool Until(Func<bool> condition, int ms = 20_000) => SpinWait.SpinUntil(condition, ms);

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
