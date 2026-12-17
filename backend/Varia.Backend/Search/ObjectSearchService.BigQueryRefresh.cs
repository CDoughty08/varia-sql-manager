using Google.Apis.Bigquery.v2.Data;

namespace Varia.Backend.Search;

/// <summary>What BigQuery's object refresh did (the checks read it): datasets rewritten because an object's details changed when
/// they were read anyway (Properties, the details pane), the background re-read's gets, and the datasets it rewrote.</summary>
internal readonly record struct BigQueryRefreshCounts(long Refreshed, long SweepGets, long SweepRewrites);

/// <summary>
/// BigQuery's in-place changes (ALTER TABLE, a view's text patched) keep an object's creation time, so a listing never sees them
/// (docs/object-search.md, Freshness). Two things catch them: an object's details read anyway (bigquery.properties) replace what the
/// index holds of it, and a slow background re-read gets each held object's details again, oldest dataset first, at most one call
/// at a time <see cref="SweepPace"/> apart under the principal's limiter, paused while any build or check of the connection runs, and
/// stopped when the connection closes.
/// </summary>
internal sealed partial class ObjectSearchService
{
    /// <summary>How old a dataset's details may get before the background re-read gets them again.</summary>
    internal TimeSpan SweepAfter { get; set; } = TimeSpan.FromHours(4);
    /// <summary>The least time between two of the background re-read's calls (so at most this many an hour: 1,800).</summary>
    internal TimeSpan SweepPace { get; set; } = TimeSpan.FromSeconds(2);
    /// <summary>The longest the background re-read waits before it looks again, when nothing is due.</summary>
    internal TimeSpan SweepIdle { get; set; } = TimeSpan.FromMinutes(10);
    /// <summary>The most objects one pass over a dataset gets; the next pass goes on from there, and the dataset's details count
    /// as re-read once a pass reaches its end.</summary>
    internal int SweepObjects { get; set; } = 1000;
    /// <summary>A pass over a dataset gives up after this many failed gets in a row (and tries the dataset again later), or stops
    /// after this many objects found gone in a row (the dataset, already marked, may be gone). A gone object is no failed get.</summary>
    internal const int SweepFailures = 3;

    private long objectsRefreshed, sweepGets, sweepRewrites, tableReadCalls;
    internal long TableReadCalls => Interlocked.Read(ref tableReadCalls);
    private int sweeps, sweepStarts;
    /// <summary>The background re-reads ever started (the checks read it).</summary>
    internal int SweepStarts => Volatile.Read(ref sweepStarts);
    /// <summary>A check's hook: called as a full build ends, just before it starts the background re-read.</summary>
    internal Action? BeforeSweep { get; set; }
    /// <summary>The background re-reads running (the checks wait for a closed connection's to end).</summary>
    internal int Sweeps => Volatile.Read(ref sweeps);
    internal BigQueryRefreshCounts BigQueryRefreshes => new(Interlocked.Read(ref objectsRefreshed), Interlocked.Read(ref sweepGets), Interlocked.Read(ref sweepRewrites));

    /// <summary>A check's hook: called before each background get (project, dataset, object).</summary>
    internal Func<string, string, string, Task>? SweepGetting { get; set; }

    private sealed partial class State
    {
        /// <summary>The background re-read of a BigQuery connection, while it runs (under Gate).</summary>
        public CancellationTokenSource? Sweep;
        /// <summary>When each held dataset's details were last read whole (UTC ticks, under Gate): a re-list that reused them did not.</summary>
        public readonly Dictionary<string, long> DetailsAt = new(StringComparer.Ordinal);
        /// <summary>Where the background re-read's next pass over each dataset starts (under Gate): the next object to get, and
        /// the index to use when a re-list since has dropped that object. A dataset with more objects than one pass gets is
        /// covered over several passes, and one listed again meanwhile goes on from that object wherever it now is.</summary>
        public readonly Dictionary<string, (int From, (string Kind, string Name)? Next)> SweepFrom = new(StringComparer.Ordinal);
        /// <summary>Multi-page 4 h sweep pass state (starting fetch number and whether any earlier page had a failed get) so datasets
        /// with more than <see cref="SweepObjects"/> objects still clear <c>droppedAt</c> when a full multi-page pass finishes cleanly.</summary>
        public readonly Dictionary<string, (long StartFetch, bool AnyFailed)> SweepPassState = new(StringComparer.Ordinal);
        /// <summary>The connection closed (Forget, under Gate): nothing starts on this state again.</summary>
        public bool Closed;
    }

    /// <summary>A table-like object's details read by bigquery.properties: queued off the request path for coalesced <c>Apply</c>
    /// when its digest differs (or <c>droppedAt</c> is set).</summary>
    public BigQueryDetail? TableRead(string connectionId, string project, string dataset, string name, Table table, long detailFetch = 0)
    {
        Interlocked.Increment(ref tableReadCalls);
        var kindInfo = BigQueryEntries.TableKind(table.Type);
        if (kindInfo is null) return null;
        var detail = BigQueryEntries.FromTable(table);
        var fetch = detailFetch > 0 ? detailFetch : Store.NextFetchNumber();
        var stamped = detail with { DetailFetch = fetch, Unconfirmed = false, PutBack = false };
        var entry = new BigQueryEntry(kindInfo.Value.Kind, kindInfo.Value.Folder, stamped.Subtype ?? kindInfo.Value.Subtype, name,
            table.CreationTime ?? 0, stamped.Modified, Detail: stamped);
        ObjectRead(connectionId, project, dataset, entry, LeftOutShortLived(detail));
        return detail;
    }

    /// <summary>A routine's details read by bigquery.properties: queued off the request path for coalesced <c>Apply</c>.</summary>
    public BigQueryDetail RoutineRead(string connectionId, string project, string dataset, string name, Routine routine, long detailFetch = 0)
    {
        var detail = BigQueryEntries.FromRoutine(routine);
        var fetch = detailFetch > 0 ? detailFetch : Store.NextFetchNumber();
        var stamped = detail with { DetailFetch = fetch, Unconfirmed = false, PutBack = false };
        var entry = new BigQueryEntry("bqRoutine", "bqRoutines", stamped.Subtype ?? BigQueryEntries.RoutineSubtype(routine.RoutineType), name,
            routine.CreationTime ?? 0, routine.LastModifiedTime, Detail: stamped);
        ObjectRead(connectionId, project, dataset, entry);
        return detail;
    }

    private void ObjectRead(string connectionId, string project, string dataset, BigQueryEntry entry, bool shortLived = false)
    {
        if (entry.Detail is not { } detail || !states.TryGetValue(connectionId, out var state)) return;
        var key = project + "\u0001" + dataset;
        DatabaseIndex? held;
        bool definitions;
        IndexStoreScope? scope;
        lock (state.Gate)
        {
            if (state.Closed || !state.BigQuery) return;
            if (state.Saved.ContainsKey(key) || state.Stale.ContainsKey((project, dataset))) return;
            held = state.Index.Get(key);
            definitions = state.Definitions;
            scope = state.Index.Sink?.Scope;
        }
        // If held copy has hot Names, is non-cut, has droppedAt == 0, and digest matches -> drop immediately without scheduling Apply!
        var found = false;
        if (held is not null && !held.StubOnly && !held.ChildrenLeftOut
            && Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, held) == 0)
        {
            using var lease = held.Lease(IndexLedgerTier.Names);
            if ((lease.Hot & IndexLedgerTier.Names) != 0 && lease.Facts is { } facts)
            {
                var foundAt = FindTopLevelEntry(lease.Table, entry.Name, entry.Kind == "bqRoutine");
                found = foundAt >= 0;
                if (!shortLived && foundAt >= 0 && facts.Of(foundAt) is { } fact)
                {
                    var digest = BigQueryEntries.DetailsDigest(detail, definitions, Limits.DefinitionChars);
                    if (BigQueryEntries.DigestUnchanged(held, fact, digest, definitions)
                        && (entry.Created == 0 || fact.Created == 0 || entry.Created == fact.Created))
                        return;
                }
            }
        }
        // A short-lived table's details answer Properties but are never queued: its dataset's listing leaves it out. One the
        // dataset holds by that name is listed again, as a hydrate's is (MergeHydratedEntry).
        if (shortLived)
        {
            if (found) MarkRelist(state, project, dataset);
            return;
        }
        EnqueuePendingDetail(state, project, dataset, entry, isHydrate: false, hydrateConnectionId: null);
    }

    /// <summary>A held dataset read's entries as pass 1 would list them, each with the details the read holds (carried as they were
    /// when not whole), so a read built from them again holds the same.</summary>
    internal static List<BigQueryEntry> EntriesOf(DatabaseIndex read, bool definitions)
    {
        var entries = new List<BigQueryEntry>();
        if (read.Facts is not { } facts) return entries;
        var known = BigQueryEntries.Known(read, definitions, carry: true);
        var table = read.Table;
        for (var at = 0; at < table.Count; at++)
        {
            if (table.Parent(at) >= 0 || table.Kind(at) == "bqDataset" || facts.Of(at) is not { } fact) continue;
            var kind = table.Kind(at);
            var shards = facts.Shards(at);
            // A clone's subtype is its details'; the listing names it a table.
            var subtype = table.Subtype(at) == "clone" ? null : table.Subtype(at);
            var detail = known.TryGetValue(BigQueryEntries.Key(kind, table.Name(at), shards), out var had) ? had.Detail : null;
            entries.Add(new(kind, table.Folder(at), subtype, table.Name(at), fact.Created, fact.Listed, shards, detail,
                Unconfirmed: fact.Unconfirmed, PutBack: fact.PutBack));
        }
        return entries;
    }

    /// <summary>Whether two details say the same of an object, leaving out its size and last change, which move with its data. Of the
    /// subtype only whether it is a clone counts: that is all a held read keeps of it (a routine's kind is its listing's).</summary>
    internal static bool SameDetails(BigQueryDetail had, BigQueryDetail now, bool definitions) =>
        (had.Subtype == "clone") == (now.Subtype == "clone") && (!definitions || had.Definition == now.Definition) && had.Partitioning == now.Partitioning && had.Clustering == now.Clustering
        && had.Signature == now.Signature && had.ColumnsCut == now.ColumnsCut && had.RequirePartitionFilter == now.RequirePartitionFilter && Equals(had.Metadata, now.Metadata)
        && had.Columns.SequenceEqual(now.Columns);

    /// <summary>Starts a BigQuery connection's background re-read once, after a full build ran its course.</summary>
    private void StartSweep(string connectionId, State state, IBigQueryIndexSource source)
    {
        CancellationTokenSource sweep;
        CancellationToken stop;
        lock (state.Gate)
        {
            if (state.Sweep is not null || state.Closed) return;
            state.Sweep = sweep = new CancellationTokenSource();
            stop = sweep.Token;
        }
        Interlocked.Increment(ref sweepStarts);
        Interlocked.Increment(ref sweeps);
        _ = Task.Run(() => SweepAsync(connectionId, state, source, sweep, stop));
    }

    /// <summary>Stops a connection's background re-read (its connection closed, or the backend stops).</summary>
    private static void StopSweep(State state)
    {
        CancellationTokenSource? sweep;
        lock (state.Gate) { sweep = state.Sweep; state.Sweep = null; }
        if (sweep is null) return;
        // Cancel only; SweepAsync owns disposal in its finally block once nothing uses its token.
        try { sweep.Cancel(); } catch (ObjectDisposedException) { }
    }

    /// <summary>The background re-read (see the class): until the connection closes, picks the held dataset whose details are
    /// oldest, and when they are older than <see cref="SweepAfter"/> gets its objects' details again one at a time, then holds what
    /// changed (<see cref="Apply"/>). A dataset is dropped from a pass when a build or check starts, and tried again after it.</summary>
    private async Task SweepAsync(string connectionId, State state, IBigQueryIndexSource source, CancellationTokenSource sweep, CancellationToken stop)
    {
        try
        {
            while (!stop.IsCancellationRequested)
            {
                var (key, wait) = NextSweep(state);
                if (key is null)
                {
                    await Task.Delay(wait, stop);
                    continue;
                }
                await SweepDatasetAsync(connectionId, state, source, key, stop);
                await Task.Delay(SweepPace, stop);
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (RequestException error) when (error.Code == "NOT_CONNECTED") { }
        finally
        {
            lock (state.Gate) { if (ReferenceEquals(state.Sweep, sweep)) state.Sweep = null; }
            sweep.Dispose();
            Interlocked.Decrement(ref sweeps);
        }
    }

    /// <summary>The held dataset whose details are oldest when it is due, else how long to wait before looking again.</summary>
    private (string? Key, TimeSpan Wait) NextSweep(State state)
    {
        var now = UtcNow().Ticks;
        lock (state.Gate)
        {
            if (state.Building) return (null, SweepPace);
            string? oldest = null;
            long oldestAt = long.MaxValue;
            foreach (var read in state.Index.Databases)
            {
                if (read is not { Dataset: not null, ChildrenLeftOut: false } || read.HydratedOnly || state.Saved.ContainsKey(read.Key)) continue;
                if (!read.Detailed && read.Stub.AllWhole) continue;
                // A dataset first seen here was read (details and all) no earlier than its read: its clock starts then.
                if (!state.DetailsAt.TryGetValue(read.Key, out var at)) state.DetailsAt[read.Key] = at = Utc(read.ReadAt).Ticks;
                if (at < oldestAt) (oldest, oldestAt) = (read.Key, at);
            }
            if (oldest is null) return (null, SweepIdle);
            var due = oldestAt + SweepAfter.Ticks - now;
            return due <= 0 ? (oldest, TimeSpan.Zero) : (null, TimeSpan.FromTicks(Math.Min(due, SweepIdle.Ticks)));
        }
    }

    /// <summary>Test seam: runs one 4 h background re-read pass on a single dataset immediately without waiting on <see cref="SweepAfter"/>.</summary>
    internal Task SweepDatasetForTestsAsync(string connectionId, string project, string dataset, IBigQueryIndexSource source, CancellationToken stop)
    {
        if (!states.TryGetValue(connectionId, out var state)) return Task.CompletedTask;
        return SweepDatasetAsync(connectionId, state, source, project + "\u0001" + dataset, stop);
    }

    private readonly record struct SweepTarget(string Kind, string Name, BigQueryObjectFacts Fact);

    private async Task SweepDatasetAsync(string connectionId, State state, IBigQueryIndexSource source, string key, CancellationToken stop)
    {
        var cut = key.IndexOf('\u0001', StringComparison.Ordinal);
        var (project, dataset) = (key[..cut], key[(cut + 1)..]);
        DatabaseIndex? held;
        bool definitions;
        (int From, (string Kind, string Name)? Next) resume;
        IndexStoreScope? scope;
        lock (state.Gate)
        {
            held = state.Index.Get(key);
            definitions = state.Definitions;
            resume = state.SweepFrom.GetValueOrDefault(key);
            scope = state.Index.Sink?.Scope;
        }
        if (held is null || held.ChildrenLeftOut || held.HydratedOnly) return;

        // If Names are cold (stub-only), load ONLY Names so we inspect Names and facts without loading cold Children/Definitions.
        if (held.StubOnly)
        {
            var namesOutcome = await LoadPartAsync(connectionId, key, IndexLedgerTier.Names,
                IndexDbPool.Background, IndexAdmissionPriority.Background,
                reserveTimeout: TimeSpan.FromSeconds(5), token: stop, allowDeletedReload: false).ConfigureAwait(false);
            held = state.Index.Get(key);
            if (namesOutcome is not (PartLoadOutcome.Attached or PartLoadOutcome.Adopted) || held is null || held.StubOnly) return;
        }

        // Choose objects to get from hot Names and facts ONLY (never calling EntriesOf or Known upfront).
        var targets = new List<SweepTarget>();
        using (var lease = held.Lease(IndexLedgerTier.Names))
        {
            if ((lease.Hot & IndexLedgerTier.Names) == 0 || lease.Facts is not { } facts) return;
            var table = lease.Table;
            for (var at = 0; at < table.NamesCount; at++)
            {
                if (table.Parent(at) >= 0) continue;
                var kind = table.Kind(at);
                if (kind is "bqDataset" or "bqModel") continue;
                if (facts.Of(at) is not { } fact) continue;
                // Get detailed objects plus Unconfirmed, PutBack, and TextLeftOut objects (no room gate in 4 h pass).
                if (!fact.Detailed && !fact.Unconfirmed && !fact.PutBack && !fact.TextLeftOut) continue;
                targets.Add(new SweepTarget(kind, table.Name(at), fact));
            }
        }
        // A re-list between passes may have moved the next object (objects before it gone or added): go on from it where it now is.
        var from = resume.From;
        if (resume.Next is { } next && targets.FindIndex(target => (target.Kind, target.Name) == next) is var moved and >= 0) from = moved;
        if (from >= targets.Count) from = 0;
        var objects = targets.Skip(from).Take(SweepObjects).ToList();
        var end = from + objects.Count >= targets.Count;
        var effectiveDroppedAt = Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, held);

        var fresh = new Dictionary<(string Kind, string Name), BigQueryDetail>();
        HashSet<(string Kind, string Name)>? failedObjects = null;
        HashSet<(string Kind, string Name)>? goneObjects = null;
        var failures = 0;
        var goneRun = 0;
        var anyFailed = false;
        var anyChanged = false;
        var complete = true;
        var answeredCount = 0;
        long passBuiltBy = 0;
        long maxFetch = 0;

        foreach (var target in objects)
        {
            lock (state.Gate)
                if (state.Building || !ReferenceEquals(state.Index.Get(key), held)) { complete = false; break; }
            if (SweepGetting is { } hook) await hook(project, dataset, target.Name);
            var detailFetch = Store.NextFetchNumber();
            if (passBuiltBy == 0) passBuiltBy = detailFetch;
            if (detailFetch > maxFetch) maxFetch = detailFetch;
            try
            {
                Interlocked.Increment(ref sweepGets);
                var fetched = target.Kind == "bqRoutine"
                    ? BigQueryEntries.FromRoutine(await source.RoutineAsync(connectionId, project, dataset, target.Name, stop))
                    : BigQueryEntries.FromTable(await source.TableAsync(connectionId, project, dataset, target.Name, stop));
                var stamped = fetched with { DetailFetch = detailFetch, Unconfirmed = false, PutBack = false };
                fresh[(target.Kind, target.Name)] = stamped;

                var digest = BigQueryEntries.DetailsDigest(stamped, definitions, Limits.DefinitionChars);
                var unchanged = effectiveDroppedAt == 0
                    && !target.Fact.Unconfirmed && !target.Fact.PutBack && !target.Fact.TextLeftOut
                    && BigQueryEntries.DigestUnchanged(held, target.Fact, digest, definitions);
                if (!unchanged) anyChanged = true;
                failures = 0;
                goneRun = 0;
                answeredCount++;
            }
            catch (Exception error) when (!stop.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
            {
                anyFailed = true;
                // An object gone (dropped meanwhile) means the listing is out of date: the dataset is due, and its next search re-lists it.
                if (source.Map(error, project, null, stop) is RequestException { Code: "NOT_FOUND" })
                {
                    lock (state.Gate)
                        // A dataset already marked (Stale, Relist, StaleProjects) is not marked Due as well.
                        if (!state.Due.ContainsKey(key) && !state.Stale.ContainsKey((project, dataset))
                            && !state.Relist.ContainsKey((project, dataset)) && !state.StaleProjects.ContainsKey(project))
                            state.Due[key] = ++state.StaleMarks;
                    // A gone object neither counts toward giving up nor breaks a run of failed gets; a run of gone objects (the
                    // dataset itself may be gone) ends the pass quietly, as the dataset is already marked. It still sets anyFailed
                    // above: the held unit keeps its out-of-date entry until the re-list, so the pass is not whole.
                    (goneObjects ??= []).Add((target.Kind, target.Name));
                    if (++goneRun >= SweepFailures) break;
                }
                else
                {
                    // Failed non-NOT_FOUND get marks the object Unconfirmed so no digest match passes it.
                    (failedObjects ??= []).Add((target.Kind, target.Name));
                    if (!target.Fact.Unconfirmed) anyChanged = true;
                    goneRun = 0;
                    if (++failures >= SweepFailures) break;
                }
            }
            if (SweepPace > TimeSpan.Zero) await Task.Delay(SweepPace, stop);
        }

        var reachedEnd = end && answeredCount == objects.Count && !anyFailed;
        long effectivePassBuiltBy = passBuiltBy;
        bool fullPass;
        lock (state.Gate)
        {
            if (from == 0)
            {
                if (reachedEnd && complete)
                {
                    state.SweepPassState.Remove(key);
                    fullPass = true;
                }
                else
                {
                    if (complete) state.SweepPassState[key] = (passBuiltBy, anyFailed);
                    fullPass = false;
                }
            }
            else if (state.SweepPassState.TryGetValue(key, out var prior))
            {
                var combinedFailed = prior.AnyFailed || anyFailed;
                effectivePassBuiltBy = prior.StartFetch > 0 ? prior.StartFetch : passBuiltBy;
                if (reachedEnd && complete && !combinedFailed)
                {
                    state.SweepPassState.Remove(key);
                    fullPass = true;
                }
                else
                {
                    if (complete)
                    {
                        if (end) state.SweepPassState.Remove(key);
                        else state.SweepPassState[key] = (effectivePassBuiltBy, combinedFailed);
                    }
                    fullPass = false;
                }
            }
            else
            {
                fullPass = false;
            }
        }
        var clearsDropped = fullPass && effectiveDroppedAt > 0;
        if ((fresh.Count > 0 || failedObjects is { Count: > 0 }) && (anyChanged || clearsDropped))
        {
            if (await ApplySweepPassDirectlyAsync(connectionId, state, scope, project, dataset, key, fresh, failedObjects, definitions, effectivePassBuiltBy, maxFetch, fullPass, stop).ConfigureAwait(false))
                Interlocked.Increment(ref sweepRewrites);
        }

        // A pass cut short by a build is tried again after it; one that failed waits for its next turn, like a whole one. A pass
        // that did not reach the dataset's end leaves its details' age as it was, so the next pass goes on soon.
        if (complete)
            lock (state.Gate)
            {
                if (end) { state.SweepFrom.Remove(key); state.SweepPassState.Remove(key); state.DetailsAt[key] = UtcNow().Ticks; }
                // The next pass starts at the first object after the answered and gone ones that this pass did not find gone (failed
                // gets come behind, so the index alone can land on a gone one). Should a re-list drop that object too, it has most
                // likely dropped the gone ones as well, so the index kept for that case counts only the answered objects.
                else
                {
                    var at = from + Math.Max(answeredCount + (goneObjects?.Count ?? 0), 1);
                    while (at < targets.Count && goneObjects?.Contains((targets[at].Kind, targets[at].Name)) == true) at++;
                    state.SweepFrom[key] = (from + Math.Max(answeredCount, 1), at < targets.Count ? (targets[at].Kind, targets[at].Name) : null);
                }
            }
    }

    /// <summary>
    /// Applies a 4 h background re-read pass directly under the unit's write turn (NEVER through the bounded <c>Apply</c> queue),
    /// reserving room before taking the turn, verifying the base copy matches the slot's current version (loading from disk when
    /// stale or cold), and raising <c>droppedAt</c> on any failed commit so changes are never silently lost.
    /// </summary>
    private async Task<bool> ApplySweepPassDirectlyAsync(string connectionId, State state, IndexStoreScope? scope, string project, string dataset,
        string key, Dictionary<(string Kind, string Name), BigQueryDetail> fresh, HashSet<(string Kind, string Name)>? failedObjects,
        bool definitions, long passBuiltBy, long maxFetch, bool fullPass, CancellationToken stop)
    {
        bool discovered;
        lock (state.Gate)
        {
            if (state.Closed || state.Building || state.Saved.ContainsKey(key) || state.Stale.ContainsKey((project, dataset)))
                return false;
            discovered = state.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
        }

        static bool MergeSweepEntries(List<BigQueryEntry> entries, Dictionary<(string Kind, string Name), BigQueryDetail> freshMap, HashSet<(string Kind, string Name)>? failedSet)
        {
            var changed = false;
            for (var at = 0; at < entries.Count; at++)
            {
                var entry = entries[at];
                if (freshMap.TryGetValue((entry.Kind, entry.Name), out var detail))
                {
                    if (detail.Created != 0 && entry.Created != 0 && detail.Created != entry.Created) continue;
                    var merged = MergeDetailsNewerWins(entry.Detail, detail);
                    if (merged is null) continue;
                    entries[at] = entry with
                    {
                        Detail = merged,
                        Modified = entry.Kind == "bqRoutine" ? merged.Modified ?? entry.Modified : entry.Modified,
                        Unconfirmed = merged.Unconfirmed,
                        PutBack = merged.PutBack
                    };
                    changed = true;
                }
                else if (failedSet is not null && failedSet.Contains((entry.Kind, entry.Name)))
                {
                    entries[at] = entry with
                    {
                        Detail = entry.Detail is { } d ? d with { Unconfirmed = true } : null,
                        Unconfirmed = true
                    };
                    changed = true;
                }
            }
            return changed;
        }

        void RaiseSweepDropped()
        {
            if (maxFetch > 0) Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, project, dataset, maxFetch);
        }

        var savedUnit = Store.Saves && scope is not null
            ? Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background)
            : null;
        var fallbackInMemory = savedUnit is null || scope is null;

        if (!fallbackInMemory && scope is not null && savedUnit is not null)
        {
            const int MaxTries = 3;
            for (var attempt = 0; attempt < MaxTries; attempt++)
            {
                var slotVersion = Store.GetSlotVersion(scope, IndexUnitKind.Dataset, project, dataset);
                // Only pin a held copy BEFORE ReserveAsync when it is already hot at slotVersion (never pin a stale/cold copy across ReserveAsync so admission can evict it).
                DatabaseIndex? pinned = null;
                lock (state.Gate)
                {
                    if (!state.Closed && state.Index.Get(key) is { FullyHot: true, ChildrenLeftOut: false } cur && cur.Version == slotVersion)
                        pinned = state.Index.GetAndPin(key);
                }
                try
                {
                    var needCold = pinned is null || !pinned.FullyHot || pinned.Version != slotVersion;
                    long freshBytes = 0;
                    foreach (var d in fresh.Values) freshBytes += EstimatePendingDetailBytes("", d);
                    long estimate = freshBytes;
                    if (needCold)
                    {
                        var diskEst = Math.Max(savedUnit.Summary.RawBytes.Sum(), savedUnit.Summary.NamesBytes);
                        // Account for both the temporary diskCopy load AND the rebuilt copy's structural charge while diskCopy is alive.
                        estimate += diskEst + Math.Max(savedUnit.Summary.MemoryBytes, savedUnit.Summary.NamesBytes);
                    }
                    var reservation = estimate > 0
                        ? await admission.ReserveAsync(estimate, Limits.Shares.HeldBack, IndexAdmissionPriority.Background, TimeSpan.FromSeconds(5), stop).ConfigureAwait(false)
                        : IndexReservation.Empty;
                    if (reservation is null)
                    {
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RebuildFallbackForChecks?.Invoke(key, "sweep-room");
                        RaiseSweepDropped();
                        return false;
                    }
                    try
                    {
                        using var turn = await Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, project, dataset, stop).ConfigureAwait(false);
                        var versionUnderTurn = Store.GetSlotVersion(scope, IndexUnitKind.Dataset, project, dataset);
                        if (versionUnderTurn != slotVersion)
                        {
                            var refreshed = Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background);
                            if (refreshed is null) { fallbackInMemory = true; break; }
                            savedUnit = refreshed;
                            continue;
                        }
                        // Pin any currently held copy now (after ReserveAsync) so Build gets its credit and commit checks identity cleanly.
                        if (pinned is null)
                        {
                            lock (state.Gate)
                                if (!state.Closed) pinned = state.Index.GetAndPin(key);
                        }
                        DatabaseIndex? baseCopy = null;
                        var loadedTemp = false;
                        if (pinned is not null && pinned.FullyHot && !pinned.ChildrenLeftOut && pinned.Version == versionUnderTurn)
                        {
                            baseCopy = pinned;
                        }
                        else
                        {
                            var loaded = Store.Load(savedUnit, state.Index, Limits, pool, credit: null, children: true, discovered: discovered,
                                childrenFallback: false, token: stop, readerPool: IndexDbPool.Background, reservation: reservation, applyBigQueryFloors: BigQueryFloorsActive);
                            if (loaded.Value is not { } diskCopy)
                            {
                                if (loaded.Problem == IndexFileProblem.Budget)
                                {
                                    Interlocked.Increment(ref rebuildWholeFallbacks);
                                    RebuildFallbackForChecks?.Invoke(key, "sweep-room");
                                }
                                RaiseSweepDropped();
                                return false;
                            }
                            diskCopy.Sync = savedUnit.Sync;
                            diskCopy.StaleSeen = savedUnit.Listing > 0 ? savedUnit.Listing : Store.StaleSeq;
                            diskCopy.BuiltByNumber = savedUnit.Listing;
                            diskCopy.AppliedNumber = Math.Max(savedUnit.Applied, MaxDetailFetch(diskCopy.Facts));
                            diskCopy.SaveWhenHeld = false;
                            diskCopy.RefreshStub();
                            baseCopy = diskCopy;
                            loadedTemp = true;
                        }
                        // Release remaining reservation bytes before BigQueryReader.Read so they return to free budget for the build.
                        reservation.Dispose();

                        try
                        {
                            if (baseCopy.ChildrenLeftOut) { RaiseSweepDropped(); return false; }
                            EnsureNotPartialForRebuild(baseCopy, "ApplySweepPassDirectlyAsync");
                            var entries = EntriesOf(baseCopy, definitions);
                            if (!MergeSweepEntries(entries, fresh, failedObjects) && !fullPass) return false;

                            var detailsFloor = BigQueryDetailsFloor(discovered, baseCopy.Detailed);
                            var newDetailsFloor = BigQueryDetailsFloor(discovered, holds: false);
                            var heldDetailKeys = baseCopy.Detailed && newDetailsFloor > detailsFloor ? BigQueryEntries.HeldDetailKeys(baseCopy) : null;
                            var built = new BigQueryReader(Limits, pool, pinned, BigQueryNamesFloor, detailsFloor, newDetailsFloor: newDetailsFloor, heldDetailKeys: heldDetailKeys)
                                .Read(project, dataset, entries, children: true, definitions: definitions);
                            if (built is null)
                            {
                                Interlocked.Increment(ref rebuildWholeFallbacks);
                                RebuildFallbackForChecks?.Invoke(key, "sweep-room");
                                RaiseSweepDropped();
                                return false;
                            }

                            built.Sync = baseCopy.Sync;
                            built.StaleSeen = baseCopy.StaleSeen != long.MaxValue ? baseCopy.StaleSeen : baseCopy.BuiltByNumber > 0 ? baseCopy.BuiltByNumber : Store.StaleSeq;
                            built.BuiltOnVersion = versionUnderTurn;
                            built.BuiltByNumber = passBuiltBy > 0 ? passBuiltBy : baseCopy.BuiltByNumber;
                            built.AppliedNumber = Math.Max(baseCopy.AppliedNumber, Math.Max(maxFetch, MaxDetailFetch(built.Facts)));
                            built.ClearsDroppedAt = fullPass;
                            built.SaveWhenHeld = false;
                            Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                            Store.RaiseCopyApplied(built, built.AppliedNumber);
                            built.RefreshStub();
                            built.FreshWholeRead = fullPass && built.LeftOut == 0 && built.Stub.AllWhole;

                            var outcome = await Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built, turn, stop).ConfigureAwait(false);
                            if (outcome == ApplySaveOutcome.Committed)
                            {
                                var placed = false;
                                lock (state.Gate)
                                {
                                    if (!state.Closed && !state.Building && pinned is not null && ReferenceEquals(state.Index.Get(key), pinned))
                                    {
                                        built.SaveWhenHeld = false;
                                        state.Index.Put(built);
                                        placed = true;
                                    }
                                }
                                if (!placed) state.Index.Abandon(built);
                                Changed();
                                return true;
                            }
                            state.Index.Abandon(built);
                            if (outcome == ApplySaveOutcome.VersionMoved)
                            {
                                var nextSaved = Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background);
                                if (nextSaved is null) { fallbackInMemory = true; break; }
                                savedUnit = nextSaved;
                                continue;
                            }
                            if (outcome == ApplySaveOutcome.RefusedDisk)
                            {
                                fallbackInMemory = true;
                                break;
                            }
                            if (outcome != ApplySaveOutcome.FencedByClear)
                                RaiseSweepDropped();
                            return false;
                        }
                        finally
                        {
                            if (loadedTemp) state.Index.Abandon(baseCopy);
                        }
                    }
                    finally
                    {
                        reservation.Dispose();
                    }
                }
                finally
                {
                    state.Index.Unpin(pinned);
                }
            }
            if (!fallbackInMemory)
            {
                RaiseSweepDropped();
                return false;
            }
        }

        // No disk copy / store off / refused disk: apply directly in memory after loading any cold parts.
        var hot = await EnsureAllPartsHotForRebuildAsync(connectionId, state, key, needListing: false, stop).ConfigureAwait(false);
        if (!hot.Ready || hot.Unit is null)
        {
            RaiseSweepDropped();
            return false;
        }
        var held = state.Index.GetAndPin(key);
        try
        {
            if (held is null || !held.FullyHot || held.ChildrenLeftOut) { RaiseSweepDropped(); return false; }
            EnsureNotPartialForRebuild(held, "ApplySweepPassDirectlyNoDisk");
            var entries = EntriesOf(held, definitions);
            if (!MergeSweepEntries(entries, fresh, failedObjects) && !fullPass) return false;
            var detailsFloor = BigQueryDetailsFloor(discovered, held.Detailed);
            var newDetailsFloor = BigQueryDetailsFloor(discovered, holds: false);
            var heldDetailKeys = held.Detailed && newDetailsFloor > detailsFloor ? BigQueryEntries.HeldDetailKeys(held) : null;
            var built = new BigQueryReader(Limits, pool, held, BigQueryNamesFloor, detailsFloor, newDetailsFloor: newDetailsFloor, heldDetailKeys: heldDetailKeys)
                .Read(project, dataset, entries, children: true, definitions: definitions);
            if (built is null)
            {
                RaiseSweepDropped();
                return false;
            }
            lock (state.Gate)
            {
                if (!state.Closed && !state.Building && ReferenceEquals(state.Index.Get(key), held) && !state.Stale.ContainsKey((project, dataset)))
                {
                    built.Sync = held.Sync;
                    built.StaleSeen = held.StaleSeen;
                    built.BuiltOn = held.VersionCell;
                    built.BuiltByNumber = passBuiltBy > 0 ? passBuiltBy : held.BuiltByNumber;
                    built.AppliedNumber = Math.Max(held.AppliedNumber, Math.Max(maxFetch, MaxDetailFetch(built.Facts)));
                    built.ClearsDroppedAt = fullPass;
                    Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                    Store.RaiseCopyApplied(built, built.AppliedNumber);
                    built.RefreshStub();
                    built.FreshWholeRead = fullPass && built.LeftOut == 0 && built.Stub.AllWhole;
                    state.Index.Put(built);
                    return true;
                }
            }
            state.Index.Abandon(built);
            RaiseSweepDropped();
            return false;
        }
        finally { state.Index.Unpin(held); }
    }
}
