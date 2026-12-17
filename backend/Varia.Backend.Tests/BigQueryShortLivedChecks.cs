using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;
using static Varia.Backend.Tests.BigQueryReloadChecks;

namespace Varia.Backend.Tests;

/// <summary>
/// Short-lived BigQuery tables left out of the Search Objects index (docs/object-search.md, BigQuery), offline on the reload
/// fakes: the rule (expiring less than 24 hours after creation, from the listing alone), shard groups that describe only what is
/// kept, a listing digest that rotating temporary tables leave unchanged, one value for pass 1 and the single-unit re-read, the
/// per-dataset count in the status, and details read on their own (hydrate, bigquery.properties) that never add one back; and the
/// ones a query tab on the connection made, which complete by name only, from a memory-only overlay outside units and digests.
/// </summary>
internal static class BigQueryShortLivedChecks
{
    private const long Created = 1_700_000_000_000;
    private const long Hour = 3_600_000;

    public static async Task RunAsync(Action<bool, string> check)
    {
        Rule(check);
        Shards(check);
        Digests(check);
        await Builds(check);
        await DetailsAlone(check);
        await SavedBefore(check);
        Claims(check);
        await Overlay(check);
        await OverlayKinds(check);
    }

    private static TableList.TablesData Listed(string name, string type = "TABLE", long? created = Created, long? expires = null, long? partitionMs = null) => new()
    {
        TableReference = new() { ProjectId = Billing, DatasetId = "ds", TableId = name }, Type = type, CreationTime = created, ExpirationTime = expires,
        TimePartitioning = partitionMs is { } ms ? new() { Type = "DAY", ExpirationMs = ms } : null
    };

    private static BigQueryListing Listing(params TableList.TablesData[] tables) => new([.. tables], [], [], false);

    private static string Names(IEnumerable<BigQueryEntry> entries) => string.Join(",", entries.Select(entry => entry.Name).Order(StringComparer.Ordinal));

    private static void Rule(Action<bool, string> check)
    {
        check(BigQueryEntries.ShortLived(Created, Created + Hour) && BigQueryEntries.ShortLived(Created, Created + 24 * Hour - 1)
            && !BigQueryEntries.ShortLived(Created, Created + 24 * Hour) && !BigQueryEntries.ShortLived(Created, Created + 60 * 24 * Hour)
            && !BigQueryEntries.ShortLived(Created, null) && !BigQueryEntries.ShortLived(null, Created + Hour) && !BigQueryEntries.ShortLived(0, Created + Hour),
            "a table is short-lived when it expires strictly less than 24 hours after it was created, and only when both times are known");
        var listing = Listing(Listed("hour", expires: Created + Hour), Listed("almost_day", expires: Created + 24 * Hour - 1), Listed("v_tmp", "VIEW", expires: Created + Hour),
            Listed("snap_tmp", "SNAPSHOT", expires: Created + Hour), Listed("mv_tmp", "MATERIALIZED_VIEW", expires: Created + Hour), Listed("ext_tmp", "EXTERNAL", expires: Created + Hour),
            Listed("exact_day", expires: Created + 24 * Hour), Listed("sandbox", expires: Created + 60 * 24 * Hour), Listed("forever"), Listed("no_created", created: null, expires: Created + Hour),
            Listed("partitions_expire", partitionMs: Hour));
        var kept = BigQueryEntries.FromListing(listing, skipShortLived: true, out var leftOut);
        check(Names(kept) == "exact_day,forever,no_created,partitions_expire,sandbox" && leftOut == 6,
            $"the listing leaves out short-lived tables of every kind and keeps a day's lifetime, a sandbox's, none, an unknown creation and partition expiration ({Names(kept)}; {leftOut})");
        var all = BigQueryEntries.FromListing(listing, skipShortLived: false, out var noneLeftOut);
        check(all.Count == 11 && noneLeftOut == 0, $"with the setting off the listing keeps every table ({all.Count}; {noneLeftOut})");
    }

    private static void Shards(Action<bool, string> check)
    {
        var listing = Listing(Listed("events_20260101"), Listed("events_20260102"), Listed("events_20260103", expires: Created + Hour),
            Listed("logs_20260101"), Listed("logs_20260102", expires: Created + Hour));
        var entries = BigQueryEntries.FromListing(listing, skipShortLived: true, out var leftOut);
        var events = entries.SingleOrDefault(entry => entry.Name.StartsWith("events_", StringComparison.Ordinal));
        var logs = entries.SingleOrDefault(entry => entry.Name.StartsWith("logs_", StringComparison.Ordinal));
        check(leftOut == 2 && events is { Name: "events_20260102", Shards: { Prefix: "events_", Count: 2, First: "20260101", Last: "20260102" } }
            && logs is { Name: "logs_20260101", Shards: null },
            $"a shard group describes only its kept shards, and one left with a single shard is a plain table ({Names(entries)}; {events?.Shards}; {logs?.Shards})");
    }

    private static void Digests(Action<bool, string> check)
    {
        string Digest(BigQueryListing listing, bool skip) => BigQueryEntries.ListingDigest(BigQueryEntries.FromListing(listing, skip, out _), listing.Cut);
        var before = Listing(Listed("orders"), Listed("tmp_a", expires: Created + Hour), Listed("tmp_b", expires: Created + Hour));
        var rotated = Listing(Listed("orders"), Listed("tmp_c", created: Created + Hour, expires: Created + 2 * Hour));
        var allTemp = Listing(Listed("tmp_a", expires: Created + Hour));
        var allTempRotated = Listing(Listed("tmp_d", expires: Created + Hour), Listed("tmp_e", expires: Created + Hour));
        check(Digest(before, true) == Digest(rotated, true) && Digest(allTemp, true) == Digest(allTempRotated, true),
            "temporary tables that come and go leave the listing's digest as it was");
        check(Digest(before, false) != Digest(rotated, false) && Digest(before, true) != Digest(before, false),
            "the digest covers the short-lived tables when the setting keeps them, so changing the setting reads the dataset again");
        // Expiration only decides what is left out: units saved before it was read must keep matching.
        var detail = new BigQueryDetail("TABLE", Created, null, [], Created: Created);
        check(Digest(Listing(Listed("sandbox")), true) == Digest(Listing(Listed("sandbox", expires: Created + 60 * 24 * Hour)), true)
            && BigQueryEntries.DetailsDigest(detail, true) == BigQueryEntries.DetailsDigest(detail with { Expires = Created + 60 * 24 * Hour }, true),
            "a kept table's expiration is in neither the listing digest nor the details digest");
    }

    private static async Task Builds(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", Created), new Item("TABLE", "customers", Created), new Item("TABLE", "tmp_a", Created, Expires: Created + Hour));
        source.Add(Billing, "scratch", new Item("TABLE", "tmp_x", Created, Expires: Created + Hour), new Item("TABLE", "tmp_y", Created, Expires: Created + Hour));
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        var events = new List<object>();
        var first = (await Build(search, source, id, progress: events.Add)).Status;
        await search.Store.Idle();
        var lookup = search.LookupBigQuery(id, Billing);
        var listed = events.OfType<BigQueryIndexProgress>().LastOrDefault(item => item is { Phase: "names", Total: > 0 });
        check(lookup.ProjectState(Billing) == LookupState.Ready && lookup.Dataset(Billing, "scratch") is { State: LookupState.Ready } && listed is { Done: 2, Total: 2 },
            $"a dataset of only temporary tables counts as read whole: its project is not partial and the build's progress counts it ({lookup.ProjectState(Billing)}, {listed?.Done}/{listed?.Total})");
        check(first is { ShortLivedLeftOut: 3, Databases: 2, Indexed: 2, Skipped.Count: 0, NamesOnly: null } && Hits(search, id, "orders") == 1 && Hits(search, id, "tmp_a") == 0
            && Hits(search, id, "tmp_x") == 0 && source.TableCalls == 2 && search.IndexOf(id)?.Get(Billing + "\u0001scratch") is not null && folder.Units.Length == 2,
            $"a build leaves short-lived tables out, gets no details of them, keeps a dataset of only temporary tables as an empty held one, and counts them ({first.ShortLivedLeftOut}, {first.Indexed}, {source.TableCalls}, {folder.Units.Length})");

        // Temporary tables rotate: the listings say the same, so nothing is read or saved again.
        source.Projects[Billing]["sales"] = [.. source.Projects[Billing]["sales"].Where(item => item.Name != "tmp_a"), new Item("TABLE", "tmp_b", Created + Hour, Expires: Created + 2 * Hour)];
        source.Projects[Billing]["scratch"] = [new Item("TABLE", "tmp_z", Created + Hour, Expires: Created + 2 * Hour)];
        source.Reset();
        var saved = search.Store.Counts.Saved;
        var rotated = (await Build(search, source, id)).Status;
        await search.Store.Idle();
        check(rotated.ShortLivedLeftOut == 2 && source.TableCalls == 0 && search.Store.Counts.Saved == saved && Hits(search, id, "tmp_b") == 0,
            $"temporary tables that rotate leave every dataset unchanged: no gets and no save ({rotated.ShortLivedLeftOut}, {source.TableCalls}, {search.Store.Counts.Saved - saved})");

        // A stale-only build lists the datasets it checks: the others keep their counts, and its marks are spent.
        search.MarkStale(id, Billing, "scratch");
        source.Reset();
        var stale = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        await search.Store.Idle();
        check(stale is { ShortLivedLeftOut: 2, Stale: null, Skipped.Count: 0, Indexed: 2 } && search.StaleOf(id).Count == 0 && source.ObjectCalls == 1 && source.TableCalls == 0
            && search.IndexOf(id)?.Get(Billing + "\u0001scratch") is not null,
            $"a stale-only build of a dataset of only temporary tables lists it, spends its mark, keeps it held and keeps the total ({stale.ShortLivedLeftOut}, {stale.Stale}, {source.ObjectCalls})");
        search.MarkProjectStale(id, Billing);
        source.Reset();
        var relisted = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        await search.Store.Idle();
        check(relisted is { ShortLivedLeftOut: 2, Stale: null, StaleMark: null, Skipped.Count: 0, Indexed: 2 } && search.RelistOf(id).Count == 0 && search.StaleProjectsOf(id).Count == 0
            && source.TableCalls == 0 && search.IndexOf(id)?.Get(Billing + "\u0001scratch") is not null,
            $"a project marked whole re-lists its datasets: the one of only temporary tables spends its Relist mark and stays held and empty ({relisted.ShortLivedLeftOut}, {string.Join(",", search.RelistOf(id))}, {source.TableCalls})");

        // The setting is one value for the backend: off keeps them (their digests differ, so the datasets are read again), and a
        // request without it leaves it as it was.
        source.Reset();
        var off = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), SkipShortLived: false), source, CancellationToken.None)).Status;
        await search.Store.Idle();
        check(off.ShortLivedLeftOut is null && Hits(search, id, "tmp_b") == 1 && Hits(search, id, "tmp_z") == 1 && source.TableCalls == 2 && !search.SkipShortLived,
            $"with the setting off a build indexes short-lived tables and reads their details ({off.ShortLivedLeftOut}, {source.TableCalls})");
        await Build(search, source, id);
        check(!search.SkipShortLived && Hits(search, id, "tmp_b") == 1, "a build that does not say leaves the setting as the last one did");
        var on = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), SkipShortLived: true), source, CancellationToken.None)).Status;
        await search.Store.Idle();
        check(on.ShortLivedLeftOut == 2 && Hits(search, id, "tmp_b") == 0 && Hits(search, id, "tmp_z") == 0 && Hits(search, id, "orders") == 1,
            $"turning it on again leaves them out at the next build ({on.ShortLivedLeftOut})");

        // The single-unit re-read (a deleted cold part used) lists the dataset under the same value: the same entries and digest.
        var key = Billing + "\u0001sales";
        var index = search.IndexOf(id)!;
        var unit = index.Get(key)!;
        var digest = BigQuerySync.From(unit.Sync.Span)?.Listing;
        unit.MarkDiskGone(IndexLeftOutCause.DiskLimit);
        unit.SaveWhenHeld = false;
        index.Evict(unit, IndexLedgerTier.Children);
        // One more short-lived table in sales: the digest is the same, so only a re-read that records its count makes the total 3.
        source.Projects[Billing]["sales"] = [.. source.Projects[Billing]["sales"], new Item("TABLE", "tmp_c", Created, Expires: Created + Hour)];
        source.Reset();
        var reread = await search.LoadPartAsync(id, key, IndexLedgerTier.Children);
        var again = index.Get(key);
        var rereadDigest = again is null ? null : BigQuerySync.From(again.Sync.Span)?.Listing;
        check(reread == PartLoadOutcome.Reloaded && source.ObjectCalls == 1 && digest is not null && rereadDigest == digest && Hits(search, id, "tmp_b") == 0 && search.IndexStatus(new ObjectIndexStatusArgs(id), bigQuery: true).Status is { ShortLivedLeftOut: 3 },
            $"the single-unit re-read leaves out what pass 1 did, with the same listing digest, and records the dataset's count ({reread}, {source.ObjectCalls}, {digest}, {rereadDigest})");

        // A dataset that goes drops its count with it, whether its listing says NOT_FOUND or the project no longer lists it.
        var scratch = (Billing, "scratch");
        source.FailObjects = (_, dataset) => dataset == "scratch" ? new RequestException("NOT_FOUND", "Not found.") : null;
        var notFound = (await Build(search, source, id)).Status;
        await search.Store.Idle();
        check(notFound.ShortLivedLeftOut == 2 && !search.ShortLivedLeftOutOf(id).Contains(scratch),
            $"a dataset whose listing says NOT_FOUND drops its short-lived count ({notFound.ShortLivedLeftOut}, {string.Join(",", search.ShortLivedLeftOutOf(id))})");
        source.FailObjects = null;
        await Build(search, source, id);
        var back = search.ShortLivedLeftOutOf(id).Contains(scratch);
        source.Projects[Billing].TryRemove("scratch", out _);
        var unlisted = (await Build(search, source, id)).Status;
        await search.Store.Idle();
        check(back && unlisted.ShortLivedLeftOut == 2 && !search.ShortLivedLeftOutOf(id).Contains(scratch),
            $"a dataset its project no longer lists drops its short-lived count ({back}, {unlisted.ShortLivedLeftOut}, {string.Join(",", search.ShortLivedLeftOutOf(id))})");

        // A project the index stops tracking (here no longer discovered) drops its datasets' counts at the end of the full build.
        var other = ("varia-beta", "temp");
        source.Add(other.Item1, other.Item2, new Item("TABLE", "kept", Created), new Item("TABLE", "tmp_o", Created, Expires: Created + Hour));
        var discovered = (await Build(search, source, id)).Status;
        await search.Store.Idle();
        var counted = search.ShortLivedLeftOutOf(id).Contains(other);
        var untracked = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None)).Status;
        await search.Store.Idle();
        check(counted && discovered.ShortLivedLeftOut == 3 && untracked.ShortLivedLeftOut == 2 && !search.ShortLivedLeftOutOf(id).Contains(other),
            $"a project no longer tracked drops its datasets' short-lived counts ({counted}, {discovered.ShortLivedLeftOut}, {untracked.ShortLivedLeftOut}, {string.Join(",", search.ShortLivedLeftOutOf(id))})");
        search.Forget(id);
    }

    private static async Task DetailsAlone(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", Created), new Item("TABLE", "tmp_h", Created, Expires: Created + Hour));
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();
        var saved = search.Store.Counts.Saved;
        static Table Temporary() => new()
        {
            Type = "TABLE", CreationTime = Created, ExpirationTime = Created + Hour, Schema = new() { Fields = [new TableFieldSchema { Name = "temp_col", Type = "STRING", Mode = "NULLABLE" }] }
        };

        search.TableRead(id, Billing, "sales", "tmp_p", Temporary());
        var hydrated = await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new(Billing, "sales", "tmp_h", "table")]), source, CancellationToken.None);
        var queued = search.PendingDetailsCount;
        await search.FlushPendingApplyAsync();
        await search.Store.Idle();
        check(queued == 0 && hydrated.Outcomes is [{ Status: "hydrated" }] && source.TableCalls == 2 && Hits(search, id, "tmp_p") == 0 && Hits(search, id, "tmp_h") == 0
            && search.Store.Counts.Saved == saved && search.RelistOf(id).Count == 0,
            $"bigquery.properties and hydrate of a short-lived table answer their caller but queue nothing, so nothing is added or saved, and a table the dataset does not hold never marks it ({queued}, {hydrated.Outcomes[0].Status}, {search.RelistOf(id).Count})");

        // Defence in depth: a short-lived table's details queued while the setting was off are not added once it is on.
        search.SkipShortLived = false;
        search.TableRead(id, Billing, "sales", "tmp_q", Temporary());
        var queuedOff = search.PendingDetailsCount;
        search.SkipShortLived = true;
        await search.FlushPendingApplyAsync();
        await search.Store.Idle();
        check(queuedOff == 1 && Hits(search, id, "tmp_q") == 0 && search.Store.Counts.Saved == saved,
            $"Apply never adds an unlisted short-lived table to its dataset ({queuedOff}, {search.Store.Counts.Saved - saved})");
        search.Forget(id);

        // A held table re-created as a short-lived one, hydrated while its details are not read yet (a build stopped in pass 2;
        // one with details answers from the index): nothing is queued, but its dataset is marked to be listed again, which then
        // leaves it out.
        using var heldFolder = new Folder();
        var heldSource = new Source();
        heldSource.Add(Billing, "sales", new Item("TABLE", "orders", Created), new Item("TABLE", "customers", Created));
        using var held = Session(heldFolder);
        var heldId = Guid.NewGuid().ToString();
        using (var stop = new CancellationTokenSource())
        {
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            heldSource.OnTable = async (_, _, _, token) =>
            {
                entered.TrySetResult();
                await Task.Delay(Timeout.Infinite, token);
            };
            var build = Build(held, heldSource, heldId, stop.Token);
            await entered.Task;
            stop.Cancel();
            try { await build; } catch (Exception error) when (error is OperationCanceledException or RequestException) { }
            heldSource.OnTable = null;
        }
        heldSource.Projects[Billing]["sales"] = [new Item("TABLE", "customers", Created), new Item("TABLE", "orders", Created + Hour, Expires: Created + 2 * Hour)];
        var listedBefore = Hits(held, heldId, "orders");
        var replaced = await held.HydrateBigQueryAsync(new LanguageHydrateArgs(heldId, [new(Billing, "sales", "orders", "table")]), heldSource, CancellationToken.None);
        var marked = held.RelistOf(heldId).Contains((Billing, "sales"));
        var queuedReplaced = held.PendingDetailsCount;
        var relisted = (await held.IndexBigQueryAsync(new ObjectIndexArgs(heldId, Guid.NewGuid().ToString(), Stale: true), heldSource, CancellationToken.None)).Status;
        await held.Store.Idle();
        check(listedBefore == 1 && replaced.Outcomes is [{ Status: "hydrated" }] && marked && queuedReplaced == 0 && Hits(held, heldId, "orders") == 0
            && Hits(held, heldId, "customers") == 1 && held.RelistOf(heldId).Count == 0 && relisted.ShortLivedLeftOut == 1,
            $"a hydrate of a held table re-created short-lived marks its dataset, and the next stale-only build leaves it out ({listedBefore}, {replaced.Outcomes[0].Status}, {marked}, {queuedReplaced}, {relisted.ShortLivedLeftOut})");

        // A held table altered to expire within a day of its creation, read by Properties: its schema and creation are as indexed
        // and expiration is in no digest, so its details match the held ones. Nothing is queued, but its dataset is marked to be
        // listed again, as a hydrate's is.
        heldSource.Projects[Billing]["sales"] = [new Item("TABLE", "customers", Created, Expires: Created + Hour), new Item("TABLE", "orders", Created + Hour, Expires: Created + 2 * Hour)];
        held.TableRead(heldId, Billing, "sales", "customers", await heldSource.TableAsync(heldId, Billing, "sales", "customers", CancellationToken.None));
        var propertiesMarked = held.RelistOf(heldId).Contains((Billing, "sales"));
        var propertiesQueued = held.PendingDetailsCount;
        var listedAgain = (await held.IndexBigQueryAsync(new ObjectIndexArgs(heldId, Guid.NewGuid().ToString(), Stale: true), heldSource, CancellationToken.None)).Status;
        await held.Store.Idle();
        check(propertiesMarked && propertiesQueued == 0 && Hits(held, heldId, "customers") == 0 && held.RelistOf(heldId).Count == 0 && listedAgain.ShortLivedLeftOut == 2,
            $"a Properties read of a held table now short-lived marks its dataset, and the next stale-only build leaves it out ({propertiesMarked}, {propertiesQueued}, {listedAgain.ShortLivedLeftOut})");
        held.Forget(heldId);
    }

    /// <summary>A dataset saved before the setting existed, with no short-lived table, keeps its digest: the next build gets nothing,
    /// and a sandbox table whose saved details were read without its expiration (as tables.get was asked then) still matches them.</summary>
    private static async Task SavedBefore(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "sandbox", Created));
        using (var first = Session(folder))
        {
            await first.IndexBigQueryAsync(new ObjectIndexArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), SkipShortLived: false), source, CancellationToken.None);
            await first.Store.Idle();
        }
        source.Projects[Billing]["sales"] = [.. source.Projects[Billing]["sales"].Where(item => item.Name != "sandbox"), new Item("TABLE", "sandbox", Created, Expires: Created + 60 * 24 * Hour)];
        source.Reset();
        using var next = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(next, source, id);
        await next.Store.Idle();
        check(source.TableCalls == 0 && source.RoutineCalls == 0 && next.Store.Counts.Saved == 0,
            $"a saved dataset with no short-lived table stays unchanged with the setting on ({source.TableCalls}, {next.Store.Counts.Saved})");
        // A properties read now carries the expiration; Apply compares it with the saved details by digest and saves nothing.
        next.TableRead(id, Billing, "sales", "sandbox", await source.TableAsync(id, Billing, "sales", "sandbox", CancellationToken.None));
        await next.FlushPendingApplyAsync();
        await next.Store.Idle();
        check(next.Store.Counts.Saved == 0 && Hits(next, id, "sandbox") == 1,
            $"a saved table read again with its expiration matches its saved details, so its dataset is not saved again ({next.Store.Counts.Saved})");
        next.Forget(id);
    }

    private static DateTime At(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime;

    private static string Overlaid(ObjectSearchService search, string id) =>
        string.Join(",", search.ShortLivedOverlayOf(id).SelectMany(pair => pair.Value.Select(table => pair.Key.Dataset + "." + table.Name)).Order(StringComparer.Ordinal));

    /// <summary>The table names completion lists in a dataset of the billing project.</summary>
    private static async Task<List<LanguageLookupItem>> Completion(ObjectSearchService search, string id, string dataset, string? prefix = null) =>
        (await search.LookupBigQueryAsync(new LanguageLookupArgs(id, [new([Billing, dataset], prefix)]), Billing, TimeSpan.FromSeconds(5), CancellationToken.None)).Answers[0].Items;

    /// <summary>Claims are kept per connection, apart from its index: capped with the oldest going first, aged out after a day and
    /// five minutes, given up by a DROP, and gone when the connection closes.</summary>
    private static void Claims(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost());
        var now = At(Created);
        search.UtcNow = () => now;
        var id = Guid.NewGuid().ToString();
        for (var at = 0; at <= ObjectSearchService.MaxShortLivedClaims; at++) search.ClaimTable(id, Billing, "ds", "t" + at, dropped: false);
        var claims = search.ClaimsOf(id);
        check(claims.Count == ObjectSearchService.MaxShortLivedClaims && !claims.Contains((Billing, "ds", "t0")) && claims.Contains((Billing, "ds", "t1"))
            && claims.Contains((Billing, "ds", "t" + ObjectSearchService.MaxShortLivedClaims)),
            $"a connection keeps {ObjectSearchService.MaxShortLivedClaims} claims, the oldest going first ({claims.Count})");
        search.ClaimTable(id, Billing, "ds", "t1", dropped: true);
        check(!search.ClaimsOf(id).Contains((Billing, "ds", "t1")) && search.ClaimsOf(Guid.NewGuid().ToString()).Count == 0,
            "a DROP gives its table's claim up, and another connection has none");
        now += TimeSpan.FromMinutes(1);
        search.ClaimTable(id, Billing, "ds", "later", dropped: false);
        now = At(Created) + ObjectSearchService.ShortLivedClaimLifetime - TimeSpan.FromSeconds(1);
        var before = search.ClaimsOf(id).Count;
        now = At(Created) + ObjectSearchService.ShortLivedClaimLifetime;
        var aged = search.ClaimsOf(id);
        check(before == ObjectSearchService.MaxShortLivedClaims && aged.SetEquals([(Billing, "ds", "later")]),
            $"a claim ages out a day and five minutes after it was made ({before}, {aged.Count})");
        search.Forget(id);
        check(search.ClaimsOf(id).Count == 0, "a connection that closes, even one never indexed, drops its claims");
    }

    /// <summary>A claimed short-lived view, snapshot, materialized view or external table completes with the kind and subtype its
    /// listing gave, not as a plain table.</summary>
    private static async Task OverlayKinds(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = new Source();
        source.Add(Billing, "kinds", new Item("VIEW", "v_tmp", Created, Expires: Created + Hour), new Item("SNAPSHOT", "snap_tmp", Created, Expires: Created + Hour),
            new Item("MATERIALIZED_VIEW", "mv_tmp", Created, Expires: Created + Hour), new Item("EXTERNAL", "ext_tmp", Created, Expires: Created + Hour));
        using var search = Session(folder);
        search.UtcNow = () => At(Created + 10 * 60_000);
        var id = Guid.NewGuid().ToString();
        foreach (var name in new[] { "v_tmp", "snap_tmp", "mv_tmp", "ext_tmp" }) search.ClaimTable(id, Billing, "kinds", name, dropped: false);
        await Build(search, source, id);
        await search.Store.Idle();
        var kinds = string.Join(",", (await Completion(search, id, "kinds")).Select(item => $"{item.Name}:{item.Kind}:{item.Subtype}:{item.Partial}"));
        check(kinds == "ext_tmp:bqExternalTable::True,mv_tmp:bqMaterializedView::True,snap_tmp:bqTable:snapshot:True,v_tmp:bqView::True",
            $"a claimed short-lived view, snapshot, materialized view and external table complete with their own kind and subtype ({kinds})");
        search.Forget(id);
    }

    /// <summary>The overlay: the claimed short-lived tables a listing left out, filled the same way by pass 1 and the single-unit
    /// re-read, kept by a cut listing, and outside every unit, digest and save; completion lists its names after the index's.</summary>
    private static async Task Overlay(Action<bool, string> check)
    {
        static Source World()
        {
            var source = new Source();
            // tmp_b is listed before tmp_a, so completion's name order is not just the listing's.
            source.Add(Billing, "sales", new Item("TABLE", "orders", Created), new Item("TABLE", "tmp_b", Created, Expires: Created + 2 * Hour), new Item("TABLE", "tmp_a", Created, Expires: Created + Hour));
            return source;
        }
        using var folder = new Folder();
        using var twinFolder = new Folder();
        var source = World();
        var twinSource = World();
        using var search = Session(folder);
        using var twin = Session(twinFolder);
        var now = At(Created + 10 * 60_000);
        search.UtcNow = () => now;
        twin.UtcNow = () => now;
        var id = Guid.NewGuid().ToString();
        var twinId = Guid.NewGuid().ToString();

        // A claim made before the connection's first build reaches the overlay at that build.
        search.ClaimTable(id, Billing, "sales", "tmp_a", dropped: false);
        var status = (await Build(search, source, id)).Status;
        await Build(twin, twinSource, twinId);
        await search.Store.Idle();
        await twin.Store.Idle();
        var key = Billing + "\u0001sales";
        static string? Sync(ObjectSearchService service, string connection, string unit) => service.IndexOf(connection)?.Get(unit) is { } held ? Convert.ToHexString(held.Sync.Span) : null;
        check(Overlaid(search, id) == "sales.tmp_a" && Overlaid(twin, twinId) == "" && status.ShortLivedLeftOut == 2 && Hits(search, id, "tmp_a") == 0,
            $"a claim made before the first build reaches the overlay at that build, and the table stays out of Search Objects and the count ({Overlaid(search, id)}, {status.ShortLivedLeftOut})");
        var names = (await Completion(search, id, "sales")).Select(item => item.Name + (item.Partial == true ? "?" : "")).ToList();
        var prefixed = (await Completion(search, id, "sales", "tmp")).Select(item => item.Name).ToList();
        check(names.SequenceEqual(["orders", "tmp_a?"]) && prefixed.SequenceEqual(["tmp_a"]),
            $"completion lists the overlay's names after the dataset's, names only, and by prefix ({string.Join(",", names)}; {string.Join(",", prefixed)})");

        // A forced re-list adds a table claimed since; the unit, its digest, its Sync and the saves match a twin without claims.
        search.ClaimTable(id, Billing, "sales", "tmp_b", dropped: false);
        twin.ClaimTable(twinId, Billing, "other", "tmp_b", dropped: false);
        var (savedBefore, twinSavedBefore) = (search.Store.Counts.Saved, twin.Store.Counts.Saved);
        search.MarkStale(id, Billing, "sales");
        twin.MarkStale(twinId, Billing, "sales");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        await twin.IndexBigQueryAsync(new ObjectIndexArgs(twinId, Guid.NewGuid().ToString(), Stale: true), twinSource, CancellationToken.None);
        await search.Store.Idle();
        await twin.Store.Idle();
        check(Overlaid(search, id) == "sales.tmp_a,sales.tmp_b" && Hits(search, id, "tmp_b") == 0 && Sync(search, id, key) is { } sync && sync == Sync(twin, twinId, key)
            && search.Store.Counts.Saved - savedBefore == twin.Store.Counts.Saved - twinSavedBefore,
            $"a forced re-list fills the overlay while the unit, its digest and Sync, and its saves are as without claims ({Overlaid(search, id)}, {Sync(search, id, key)}, {Sync(twin, twinId, key)})");
        var byName = (await Completion(search, id, "sales")).Select(item => item.Name).ToList();
        var exact = (await search.LookupBigQueryAsync(new LanguageLookupArgs(id, [new([Billing, "sales"], "tmp_a", Exact: true)]), Billing, TimeSpan.FromSeconds(5), CancellationToken.None)).Answers[0].Items;
        var ord = (await Completion(search, id, "sales", "ord")).Select(item => item.Name).ToList();
        check(byName.SequenceEqual(["orders", "tmp_a", "tmp_b"]) && exact.Count == 0 && ord.SequenceEqual(["orders"]),
            $"completion lists the overlay's names by name and by prefix, and an exact lookup (hover, definition) finds none of them ({string.Join(",", byName)}; {exact.Count}; {string.Join(",", ord)})");

        // A table read since the listing (queued, not yet added) by a claimed name is listed once, from what was read.
        twin.ApplyDelay = twin.ApplyMaxDelay = TimeSpan.FromMinutes(10);
        twin.ClaimTable(twinId, Billing, "sales", "tmp_a", dropped: false);
        twin.MarkStale(twinId, Billing, "sales");
        await twin.IndexBigQueryAsync(new ObjectIndexArgs(twinId, Guid.NewGuid().ToString(), Stale: true), twinSource, CancellationToken.None);
        twin.TableRead(twinId, Billing, "sales", "tmp_a", new() { Type = "TABLE", CreationTime = Created + Hour, Schema = new() { Fields = [new TableFieldSchema { Name = "a", Type = "STRING", Mode = "NULLABLE" }] } });
        var read = (await Completion(twin, twinId, "sales")).Select(item => item.Name + (item.Partial == true ? "?" : "")).ToList();
        check(Overlaid(twin, twinId) == "sales.tmp_a" && twin.PendingDetailsCount == 1 && read.SequenceEqual(["orders", "tmp_a"]),
            $"a queued read of a claimed name is listed once, with its details ({string.Join(",", read)})");

        // A second connection of the same principal sees nothing of the first one's.
        var second = Guid.NewGuid().ToString();
        await Build(search, source, second);
        await search.Store.Idle();
        check(Overlaid(search, second) == "" && (await Completion(search, second, "sales")).Select(item => item.Name).SequenceEqual(["orders"]),
            "another connection of the same principal neither holds nor completes the first one's claimed tables");
        search.Forget(second);

        // The single-unit re-read fills the overlay as pass 1 did (turning the setting off and on again empties it first).
        var listed = Overlaid(search, id);
        search.SkipShortLived = false;
        var off = Overlaid(search, id);
        search.SkipShortLived = true;
        var unit = search.IndexOf(id)!.Get(key)!;
        unit.MarkDiskGone(IndexLeftOutCause.DiskLimit);
        unit.SaveWhenHeld = false;
        search.IndexOf(id)!.Evict(unit, IndexLedgerTier.Children);
        var reread = await search.LoadPartAsync(id, key, IndexLedgerTier.Children);
        check(off == "" && reread == PartLoadOutcome.Reloaded && Overlaid(search, id) == listed,
            $"the setting turned off empties the overlay, and the single-unit re-read fills it as pass 1 did ({off}, {reread}, {Overlaid(search, id)})");

        // A cut listing keeps what it may not have reached; an uncut one that no longer names a table drops it.
        source.Projects[Billing]["sales"] = [.. source.Projects[Billing]["sales"].Where(item => item.Name != "tmp_b")];
        source.CutObjects = (_, dataset) => dataset == "sales";
        search.MarkStale(id, Billing, "sales");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        var cut = Overlaid(search, id);
        source.CutObjects = null;
        search.MarkStale(id, Billing, "sales");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        await search.Store.Idle();
        check(cut == "sales.tmp_a,sales.tmp_b" && Overlaid(search, id) == "sales.tmp_a",
            $"a cut listing never drops an overlay table, and an uncut one that no longer names it does ({cut}, {Overlaid(search, id)})");

        // A table the index holds by the same name wins (here re-created to last while a cut listing kept the overlay's).
        source.Projects[Billing]["sales"] = [new Item("TABLE", "orders", Created), new Item("TABLE", "tmp_a", Created + Hour / 2)];
        source.CutObjects = (_, dataset) => dataset == "sales";
        search.MarkStale(id, Billing, "sales");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        await search.Store.Idle();
        var same = (await Completion(search, id, "sales")).Where(item => item.Name == "tmp_a").ToList();
        check(Overlaid(search, id) == "sales.tmp_a" && same.Count == 1 && Hits(search, id, "tmp_a") == 1,
            $"a table the dataset holds by an overlay table's name is listed once, from the index ({Overlaid(search, id)}, {same.Count})");
        source.CutObjects = null;

        // A claim given up, or the table's expiration passed, takes it out where the overlay is read.
        source.Projects[Billing]["sales"] = [new Item("TABLE", "orders", Created), new Item("TABLE", "tmp_a", Created, Expires: Created + Hour), new Item("TABLE", "tmp_b", Created, Expires: Created + 2 * Hour)];
        search.MarkStale(id, Billing, "sales");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        var both = Overlaid(search, id);
        search.ClaimTable(id, Billing, "sales", "tmp_b", dropped: true);
        var dropped = Overlaid(search, id);
        search.ClaimTable(id, Billing, "sales", "tmp_b", dropped: false);
        search.MarkStale(id, Billing, "sales");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        now = At(Created + Hour);
        var expired = Overlaid(search, id);
        check(both == "sales.tmp_a,sales.tmp_b" && dropped == "sales.tmp_a" && expired == "sales.tmp_b"
            && (await Completion(search, id, "sales", "tmp")).Count == 1,
            $"a dropped claim and a table at its expiration leave the overlay and completion ({both}; {dropped}; {expired})");
        search.Forget(id);
        check(Overlaid(search, id) == "" && search.ClaimsOf(id).Count == 0, "a connection that closes drops its overlay and claims");

        // A claim made since the last build, of a dataset whose listing digest is unchanged: the next build takes the unchanged
        // path, reading and saving nothing, and fills the overlay all the same.
        now = At(Created + 10 * 60_000);
        var late = Guid.NewGuid().ToString();
        await Build(search, source, late);
        await search.Store.Idle();
        search.ClaimTable(late, Billing, "sales", "tmp_a", dropped: false);
        source.Reset();
        var (savedLate, unchangedLate) = (search.Store.Counts.Saved, search.SavedLoads.Unchanged);
        await Build(search, source, late);
        await search.Store.Idle();
        check(Overlaid(search, late) == "sales.tmp_a" && search.SavedLoads.Unchanged > unchangedLate && search.Store.Counts.Saved == savedLate && source.TableCalls == 0,
            $"a dataset found unchanged still fills the overlay ({Overlaid(search, late)}, {search.SavedLoads.Unchanged - unchangedLate}, {search.Store.Counts.Saved - savedLate}, {source.TableCalls})");

        // A build that sends the setting it already has keeps the other datasets' overlays.
        source.Add(Billing, "scratch", new Item("TABLE", "tmp_s", Created, Expires: Created + Hour));
        source.Add(Billing, "gone", new Item("TABLE", "tmp_g", Created, Expires: Created + Hour));
        source.Add("varia-beta", "temp", new Item("TABLE", "tmp_o", Created, Expires: Created + Hour));
        search.ClaimTable(late, Billing, "scratch", "tmp_s", dropped: false);
        search.ClaimTable(late, Billing, "gone", "tmp_g", dropped: false);
        search.ClaimTable(late, "varia-beta", "temp", "tmp_o", dropped: false);
        await Build(search, source, late);
        var spread = Overlaid(search, late);
        search.MarkStale(late, Billing, "scratch");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(late, Guid.NewGuid().ToString(), Stale: true, SkipShortLived: true), source, CancellationToken.None);
        check(spread == "gone.tmp_g,sales.tmp_a,scratch.tmp_s,temp.tmp_o" && Overlaid(search, late) == spread,
            $"a stale-only build that sends the setting unchanged keeps every dataset's overlay ({spread}; {Overlaid(search, late)})");

        // A dataset whose listing says NOT_FOUND, one its project no longer lists, and a project no longer tracked leave the overlay.
        source.FailObjects = (_, dataset) => dataset == "scratch" ? new RequestException("NOT_FOUND", "Not found.") : null;
        await Build(search, source, late);
        var notFound = Overlaid(search, late);
        source.FailObjects = null;
        source.Projects[Billing].TryRemove("gone", out _);
        await Build(search, source, late);
        var unlisted = Overlaid(search, late);
        await search.IndexBigQueryAsync(new ObjectIndexArgs(late, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
        await search.Store.Idle();
        check(notFound == "gone.tmp_g,sales.tmp_a,temp.tmp_o" && unlisted == "sales.tmp_a,scratch.tmp_s,temp.tmp_o" && Overlaid(search, late) == "sales.tmp_a,scratch.tmp_s",
            $"a gone dataset or an untracked project leaves the overlay ({notFound}; {unlisted}; {Overlaid(search, late)})");
        search.Forget(late);

        // The claim cap bounds the overlay, across datasets too: claims made after one dataset's listing evict the oldest, which
        // leave that dataset's overlay when the next listing sets another's.
        var many = new Source();
        const int Each = 200;
        many.Add(Billing, "bulk", [.. Enumerable.Range(0, Each).Select(at => new Item("TABLE", "tmp_" + at, Created, Expires: Created + Hour))]);
        many.Add(Billing, "more", [.. Enumerable.Range(0, Each).Select(at => new Item("TABLE", "tmp_" + at, Created, Expires: Created + Hour))]);
        var full = Guid.NewGuid().ToString();
        now = At(Created + 10 * 60_000);
        for (var at = 0; at < Each; at++) search.ClaimTable(full, Billing, "bulk", "tmp_" + at, dropped: false);
        await Build(search, many, full);
        await search.Store.Idle();
        var first = search.ShortLivedOverlayOf(full).Values.Sum(tables => tables.Count);
        for (var at = 0; at < Each; at++) search.ClaimTable(full, Billing, "more", "tmp_" + at, dropped: false);
        search.MarkStale(full, Billing, "more");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(full, Guid.NewGuid().ToString(), Stale: true), many, CancellationToken.None);
        await search.Store.Idle();
        var stored = search.ShortLivedOverlayHeldForTests(full);
        var overlay = search.ShortLivedOverlayOf(full);
        var held = overlay.SelectMany(pair => pair.Value.Select(table => (pair.Key.Project, pair.Key.Dataset, table.Name))).ToHashSet();
        var bulk = overlay.TryGetValue((Billing, "bulk"), out var kept) ? kept.Count : 0;
        check(first == Each && stored == ObjectSearchService.MaxShortLivedClaims && held.Count == ObjectSearchService.MaxShortLivedClaims && held.SetEquals(search.ClaimsOf(full))
            && bulk == ObjectSearchService.MaxShortLivedClaims - Each,
            $"a connection's overlay holds only its claims, at most {ObjectSearchService.MaxShortLivedClaims} tables across datasets ({first}, {stored}, {held.Count}, {bulk})");
        search.Forget(full);
    }
}
