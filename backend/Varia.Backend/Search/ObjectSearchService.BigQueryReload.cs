using System.Globalization;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Search;

/// <summary>What BigQuery builds took from the saved index (the checks read it; never a name).</summary>
/// <param name="Loaded">Datasets loaded from their files and held.</param>
/// <param name="Refused">Files passed over as unreadable: a header or body that does not open (another key, damage, another
/// version's sync bytes), or a file that is not the unit it says.</param>
/// <param name="Budget">Files that did not fit the index's memory (or BigQuery's part of it) and stayed on disk.</param>
/// <param name="Stale">Files left because DDL marked the dataset stale, a newer save or a deletion of it is queued, or the file was
/// written again after it was listed.</param>
/// <param name="Unchanged">Datasets a listing found unchanged: held as loaded (or as read before), the file only marked used.</param>
/// <param name="Pruned">Files deleted because their project's listing no longer names the dataset (and no read of it was held).</param>
/// <param name="Stubs">Datasets loaded as stub-only (past the Names cap) without decrypting or unpacking Names/Children/Definitions.</param>
internal readonly record struct SavedLoadCounts(long Loaded, long Refused, long Budget, long Stale, long Unchanged, long Pruned, long Stubs = 0);

internal sealed partial class ObjectSearchService
{
    private long savedLoaded, savedRefused, savedBudget, savedStale, savedUnchanged, savedPruned, savedStubs;

    /// <summary>Checks: how many loaded reads the connection still remembers as unchecked.</summary>
    internal int SavedEntries(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return 0;
        lock (state.Gate) return state.Saved.Count;
    }

    /// <summary>Checks: called with a saved dataset's project and name just before it is loaded.</summary>
    internal Action<string, string>? SavedLoading { get; set; }

    internal SavedLoadCounts SavedLoads => new(Interlocked.Read(ref savedLoaded), Interlocked.Read(ref savedRefused), Interlocked.Read(ref savedBudget),
        Interlocked.Read(ref savedStale), Interlocked.Read(ref savedUnchanged), Interlocked.Read(ref savedPruned), Interlocked.Read(ref savedStubs));

    /// <summary>
    /// The first full build of a BigQuery connection loads what its principal saved (docs/object-search.md, Saved index) before it
    /// makes any call: every dataset of the billing project and the starred ones, and with AllProjects every other project's,
    /// which wave 2 then keeps or drops as discovery says. Each is held as it loads, so a search finds it at once, and the
    /// build's listings then check it (<see cref="Unchanged"/>). The billing project's datasets load first, then the starred
    /// projects', then the rest, each charged as a read is, under BigQuery's floors; what does not fit stays on disk and is read
    /// as if nothing were saved, and once one discovered dataset does not fit, no other discovered one is tried. A dataset DDL
    /// marked stale, or whose file a newer save or a deletion is queued for, is never loaded. Every failure is a value: the
    /// dataset is read as if nothing were saved. Answers the units listed, by project, so a listing can delete those of datasets
    /// it no longer names that were not loaded.
    /// </summary>
    private Dictionary<string, List<SavedUnit>> LoadSaved(State state, CancellationTokenSource owner, string billing, IReadOnlySet<string> starred, bool allProjects,
        CancellationToken token)
    {
        var byProject = new Dictionary<string, List<SavedUnit>>(StringComparer.Ordinal);
        if (state.Index.Sink?.Scope is not { Provider: IndexProvider.BigQuery } scope) return byProject;
        lock (state.Gate)
        {
            // Loaded once per connection, by the build that is current: one replaced while it loads holds nothing more, and the build
            // that replaced it loads in its place.
            if (state.SavedLoaded || !ReferenceEquals(state.Build, owner)) return byProject;
            // Looked for once a store reads: one not configured yet (main configures it a moment after the backend starts) is
            // looked in by the next full build.
            if (!Store.Configured || Store.Mode is not (IndexStoreMode.Encrypted or IndexStoreMode.ClearText)) return byProject;
        }
        var done = false;
        try
        {
            var units = LoadSaved(state, owner, scope, billing, starred, allProjects, token);
            done = true;
            return units;
        }
        finally
        {
            // A build stopped or replaced while it loaded leaves the rest to the next full build (what landed stays held).
            lock (state.Gate)
            {
                // A build replaced after its last load (that load left on disk) leaves the reload to the build that replaced it.
                if (done && ReferenceEquals(state.Build, owner)) state.SavedLoaded = true;
            }
        }
    }

    private Dictionary<string, List<SavedUnit>> LoadSaved(State state, CancellationTokenSource owner, IndexStoreScope scope, string billing, IReadOnlySet<string> starred,
        bool allProjects, CancellationToken token)
    {
        var byProject = new Dictionary<string, List<SavedUnit>>(StringComparer.Ordinal);
        // Marks made after this are DDL the listed files may predate.
        var since = Store.StaleSeq;
        if (EvictionEnabled)
        {
            LoadSavedTiered(state, owner, scope, billing, starred, allProjects, since, byProject, token);
            return byProject;
        }
        var units = Store.List(scope, out var unreadable, token);
        // Startup's names reservation: each unit's share goes back as its load begins, and what no load took goes at the end.
        using var names = IndexStore.Holding(units);
        Interlocked.Add(ref savedRefused, unreadable);
        int Rank(string project) => project == billing ? 0 : starred.Contains(project) ? 1 : 2;
        var wanted = units.Where(unit => unit is { Kind: IndexUnitKind.Dataset, Dataset: { } dataset } && BqNames.IsProject(unit.Database) && BqNames.IsDataset(dataset)
                && (allProjects || Rank(unit.Database) < 2))
            .OrderBy(unit => Rank(unit.Database)).ThenBy(unit => unit.Database, StringComparer.Ordinal).ThenBy(unit => unit.Dataset, StringComparer.Ordinal).ToList();
        foreach (var unit in wanted)
        {
            if (!byProject.TryGetValue(unit.Database, out var list)) byProject[unit.Database] = list = [];
            list.Add(unit);
        }
        var discoveredFull = false;
        foreach (var unit in wanted)
        {
            token.ThrowIfCancellationRequested();
            var (project, dataset) = (unit.Database, unit.Dataset!);
            var key = project + "\u0001" + dataset;
            var discovered = Rank(project) == 2;
            if (discovered && discoveredFull) { Interlocked.Increment(ref savedBudget); continue; }
            // Another version's sync bytes say nothing this build can check the file with: the dataset is read again.
            if (BigQuerySync.From(unit.Sync) is null) { Interlocked.Increment(ref savedRefused); continue; }
            bool Standing()
            {
                // Under state.Gate. Whole-project marks (D13) refuse nothing and keep stored rows.
                return ReferenceEquals(state.Build, owner) && state.Index.Get(key) is null && !state.Stale.ContainsKey((project, dataset))
                    && Store.Settled(unit, scope, since);
            }
            lock (state.Gate)
            {
                if (!ReferenceEquals(state.Build, owner)) throw new OperationCanceledException(token);
                // Held already (an earlier build loaded it before it stopped): nothing to load, and not stale.
                if (state.Index.Get(key) is not null) continue;
                if (!Standing()) { Interlocked.Increment(ref savedStale); continue; }
            }
            SavedLoading?.Invoke(project, dataset);
            var loaded = Store.Load(unit, state.Index, Limits, pool, discovered: discovered, childrenFallback: true, token: token, applyBigQueryFloors: BigQueryFloorsActive);
            if (loaded.Value is not { } read)
            {
                switch (loaded.Problem)
                {
                    case IndexFileProblem.Cancelled: throw new OperationCanceledException(token);
                    case IndexFileProblem.Budget:
                        Interlocked.Increment(ref savedBudget);
                        // As wave 2 stops reading new discovered datasets once one does not fit: the others would not either.
                        if (discovered) discoveredFull = true;
                        break;
                    // Deleted or saved again since it was listed (DDL, a prune, a newer read): gone, not unreadable.
                    case IndexFileProblem.Io when !Store.Current(unit):
                        Interlocked.Increment(ref savedStale);
                        break;
                    default: Interlocked.Increment(ref savedRefused); break;
                }
                continue;
            }
            // A newer file written since the listing (another connection's save) is not the one its sync bytes describe.
            if (loaded.Header is not { } header || header.ReadAt != unit.Header.ReadAt || header.Objects != unit.Header.Objects)
            {
                state.Index.Abandon(read);
                Interlocked.Increment(ref savedStale);
                continue;
            }
            // The read compares a later listing with what its file says (it is the file's: a load is never saved again).
            read.Sync = unit.Sync;
            // As a read begun now: DDL any connection of the principal marks after this has its listing read the dataset whole.
            read.StaleSeen = since;
            read.BuiltByNumber = unit.Listing;
            read.AppliedNumber = Math.Max(unit.Applied, MaxDetailFetch(read.Facts));
            Store.SetCopyBuiltBy(read, read.BuiltByNumber);
            Store.RaiseCopyApplied(read, read.AppliedNumber);
            read.RefreshStub();
            var held = false;
            lock (state.Gate)
            {
                // DDL that landed while it loaded, or a build that replaced this one, leaves it on disk.
                if (Standing())
                {
                    state.Index.Put(read);
                    var ticks = Utc(read.ReadAt).Ticks;
                    state.Saved[key] = (new WeakReference<DatabaseIndex>(read), unit, ticks);
                    state.SavedOrder.Add((ticks, key));
                    // Its details are as old as the file's read: the background re-read gets them again first.
                    state.DetailsAt[key] = ticks;
                    SavedAtLocked(state);
                    held = true;
                }
            }
            if (held) Interlocked.Increment(ref savedLoaded);
            else
            {
                state.Index.Abandon(read);
                Interlocked.Increment(ref savedStale);
                token.ThrowIfCancellationRequested();
            }
        }
        return byProject;
    }

    /// <summary>
    /// Two-step tiered BigQuery startup reload (docs/index-tiering-plan.md, Startup): loads ONLY the <c>Names</c> tier up to the
    /// global Names cap (leaving <c>Children</c> and <c>Definitions</c> cold on disk), ordering billing project -&gt; starred projects -&gt;
    /// discovered projects and <c>UsedAt</c> desc when the scope exceeds remaining Names cap room. Units past the fitting prefix stay
    /// stub-only (never decrypted, unpacked, or pooled), eliminating the pre-tiering discovered-dataset reload cliff.
    /// </summary>
    private void LoadSavedTiered(State state, CancellationTokenSource owner, IndexStoreScope scope, string billing, IReadOnlySet<string> starred,
        bool allProjects, long since, Dictionary<string, List<SavedUnit>> byProject, CancellationToken token)
    {
        var units = Store.List(scope, out var unreadable, out var overCap, token, tiered: true);
        using var names = IndexStore.Holding(units);
        Interlocked.Add(ref savedRefused, unreadable);
        int Rank(string project) => project == billing ? 0 : starred.Contains(project) ? 1 : 2;
        var wanted = new List<SavedUnit>();
        foreach (var unit in units)
        {
            if (unit is { Kind: IndexUnitKind.Dataset, Dataset: { } dataset } && BqNames.IsProject(unit.Database) && BqNames.IsDataset(dataset)
                && (allProjects || Rank(unit.Database) < 2))
            {
                wanted.Add(unit);
            }
            else
            {
                unit.Hold?.Release();
            }
        }
        wanted.Sort((a, b) =>
        {
            var cmp = Rank(a.Database).CompareTo(Rank(b.Database));
            if (cmp != 0) return cmp;
            cmp = b.UsedAt.CompareTo(a.UsedAt);
            if (cmp != 0) return cmp;
            cmp = string.CompareOrdinal(a.Database, b.Database);
            return cmp != 0 ? cmp : string.CompareOrdinal(a.Dataset, b.Dataset);
        });
        foreach (var unit in wanted)
        {
            if (!byProject.TryGetValue(unit.Database, out var list)) byProject[unit.Database] = list = [];
            list.Add(unit);
        }

        bool StandingLocked(SavedUnit currentUnit, string key, string project, string dataset) =>
            ReferenceEquals(state.Build, owner) && state.Index.Get(key) is null && !state.Stale.ContainsKey((project, dataset))
            && Store.Settled(currentUnit, scope, since);

        var loadedHotInOrder = new List<DatabaseIndex>();
        void HoldLoaded(SavedUnit currentUnit, DatabaseIndex read, string key, string project, string dataset)
        {
            read.Sync = currentUnit.Sync;
            read.StaleSeen = since;
            read.BuiltByNumber = currentUnit.Listing;
            read.AppliedNumber = Math.Max(currentUnit.Applied, MaxDetailFetch(read.Facts));
            Store.SetCopyBuiltBy(read, read.BuiltByNumber);
            Store.RaiseCopyApplied(read, read.AppliedNumber);
            read.RefreshStub();
            var held = false;
            lock (state.Gate)
            {
                if (StandingLocked(currentUnit, key, project, dataset))
                {
                    state.Index.Put(read);
                    var ticks = Utc(read.ReadAt).Ticks;
                    state.Saved[key] = (new WeakReference<DatabaseIndex>(read), currentUnit, ticks);
                    state.SavedOrder.Add((ticks, key));
                    state.DetailsAt[key] = ticks;
                    SavedAtLocked(state);
                    held = true;
                }
            }
            if (held)
            {
                Interlocked.Increment(ref savedLoaded);
                if (read.StubOnly) Interlocked.Increment(ref savedStubs);
                else loadedHotInOrder.Add(read);
            }
            else
            {
                state.Index.Abandon(read);
                Interlocked.Increment(ref savedStale);
                token.ThrowIfCancellationRequested();
            }
        }

        // Stamp recency in reverse priority order after startup so billing -> starred -> most-recent discovered units
        // hold the newest ledger stamps (if NamesCap ever trims later, lowest-priority datasets evict first).
        void StampPriorityRecency()
        {
            for (var i = loadedHotInOrder.Count - 1; i >= 0; i--)
                ledger.Touch(loadedHotInOrder[i], IndexLedgerTier.Names);
        }

        void LoadAndHoldStub(SavedUnit currentUnit, string key, string project, string dataset)
        {
            currentUnit.Hold?.Release();
            var loadedStub = Store.LoadStub(currentUnit, state.Index);
            if (loadedStub.Value is null && loadedStub.Problem == IndexFileProblem.Budget)
            {
                EvictLowerTiersForStartup(IndexStub.Bytes, token);
                loadedStub = Store.LoadStub(currentUnit, state.Index);
            }
            if (loadedStub.Value is not { } stubRead)
            {
                if (loadedStub.Problem == IndexFileProblem.Cancelled) throw new OperationCanceledException(token);
                if (loadedStub.Problem == IndexFileProblem.Budget) Interlocked.Increment(ref savedBudget);
                else Interlocked.Increment(ref savedRefused);
                return;
            }
            HoldLoaded(currentUnit, stubRead, key, project, dataset);
        }

        void LoadAndHoldNames(SavedUnit currentUnit, string key, string project, string dataset, bool discovered, bool allowReRead = false)
        {
            var cost = IndexUnitCodec.StartupNamesEstimate(currentUnit.Summary);
            var targetFree = cost + (BigQueryFloorsActive ? Limits.BigQueryNamesFloorBytes : 0);
            var loaded = Store.LoadNames(currentUnit, state.Index, Limits, pool, discovered: discovered, token: token, applyBigQueryFloors: BigQueryFloorsActive);
            if (loaded.Value is null && loaded.Problem == IndexFileProblem.Budget)
            {
                EvictLowerTiersForStartup(targetFree, token);
                loaded = Store.LoadNames(currentUnit, state.Index, Limits, pool, discovered: discovered, token: token, applyBigQueryFloors: BigQueryFloorsActive);
                if (loaded.Value is null && loaded.Problem == IndexFileProblem.Budget)
                {
                    LoadAndHoldStub(currentUnit, key, project, dataset);
                    return;
                }
            }
            if (loaded.Value is not { } read)
            {
                switch (loaded.Problem)
                {
                    case IndexFileProblem.Cancelled: throw new OperationCanceledException(token);
                    case IndexFileProblem.Budget: Interlocked.Increment(ref savedBudget); break;
                    case IndexFileProblem.Io when !Store.Current(currentUnit):
                        if (allowReRead && SavedLoading is null)
                        {
                            var fresh = Store.ReReadRow(currentUnit);
                            if (fresh is not null && BigQuerySync.From(fresh.Sync) is not null && Store.Settled(fresh, scope, since))
                            {
                                var freshCost = IndexUnitCodec.StartupNamesEstimate(fresh.Summary);
                                if (freshCost <= namesCap.RemainingRoom)
                                    LoadAndHoldNames(fresh, key, project, dataset, discovered, allowReRead: false);
                                else
                                    LoadAndHoldStub(fresh, key, project, dataset);
                                return;
                            }
                        }
                        Interlocked.Increment(ref savedStale);
                        break;
                    default: Interlocked.Increment(ref savedRefused); break;
                }
                return;
            }
            if (loaded.Header is not { } header || header.ReadAt != currentUnit.Header.ReadAt || header.Objects != currentUnit.Header.Objects)
            {
                state.Index.Abandon(read);
                Interlocked.Increment(ref savedStale);
                return;
            }
            HoldLoaded(currentUnit, read, key, project, dataset);
        }

        if (!overCap)
        {
            // Fast path: Store.List reserved startup room and read inline unit_names for every unit in the scope.
            // Pre-decide the fitting priority prefix using total available room (including all wanted units' reservations)
            // and release non-fitting lower-priority holds upfront so lower-priority datasets never starve higher-priority ones.
            var fastEligible = new List<(SavedUnit Unit, string Key, string Project, string Dataset, bool Discovered)>(wanted.Count);
            foreach (var unit in wanted)
            {
                token.ThrowIfCancellationRequested();
                var (project, dataset) = (unit.Database, unit.Dataset!);
                var key = project + "\u0001" + dataset;
                if (BigQuerySync.From(unit.Sync) is null)
                {
                    unit.Hold?.Release();
                    unit.TakeNamesBlock();
                    Interlocked.Increment(ref savedRefused);
                    continue;
                }
                lock (state.Gate)
                {
                    if (!ReferenceEquals(state.Build, owner)) throw new OperationCanceledException(token);
                    if (state.Index.Get(key) is not null) { unit.Hold?.Release(); unit.TakeNamesBlock(); continue; }
                    if (!StandingLocked(unit, key, project, dataset)) { unit.Hold?.Release(); unit.TakeNamesBlock(); Interlocked.Increment(ref savedStale); continue; }
                }
                fastEligible.Add((unit, key, project, dataset, Rank(project) == 2));
            }
            long totalReserved = 0;
            foreach (var item in fastEligible) totalReserved += item.Unit.Hold?.CapBytes ?? 0;
            var available = namesCap.RemainingRoom + totalReserved;
            var loadFlags = new bool[fastEligible.Count];
            var planPrefixOpen = true;
            for (var i = 0; i < fastEligible.Count; i++)
            {
                var unit = fastEligible[i].Unit;
                var cost = IndexUnitCodec.StartupNamesEstimate(unit.Summary);
                var reservedForUnit = unit.Hold?.CapBytes ?? 0;
                if (planPrefixOpen && cost <= available)
                {
                    available -= cost;
                    loadFlags[i] = true;
                }
                else
                {
                    // A mid-listing replacement with no reservation (reservedForUnit == 0) stays stub-only without
                    // cascading into already-reserved fast-path units.
                    if (reservedForUnit > 0) planPrefixOpen = false;
                    unit.Hold?.Release();
                    unit.TakeNamesBlock();
                }
            }
            var fastRuntimeOpen = true;
            for (var i = 0; i < fastEligible.Count; i++)
            {
                token.ThrowIfCancellationRequested();
                var (unit, key, project, dataset, discovered) = fastEligible[i];
                if (!loadFlags[i])
                {
                    LoadAndHoldStub(unit, key, project, dataset);
                    continue;
                }
                var cost = IndexUnitCodec.StartupNamesEstimate(unit.Summary);
                var reservedForUnit = unit.Hold?.CapBytes ?? 0;
                if (fastRuntimeOpen && cost <= namesCap.RemainingRoom + reservedForUnit)
                {
                    SavedLoading?.Invoke(project, dataset);
                    if (SavedLoading is not null && !Store.Current(unit))
                    {
                        unit.Hold?.Release();
                        unit.TakeNamesBlock();
                        Interlocked.Increment(ref savedStale);
                        continue;
                    }
                    LoadAndHoldNames(unit, key, project, dataset, discovered);
                }
                else
                {
                    if (reservedForUnit > 0) fastRuntimeOpen = false;
                    LoadAndHoldStub(unit, key, project, dataset);
                }
            }
            StampPriorityRecency();
            return;
        }

        // Over-cap path: headers alone were read; filter eligible units, select the fitting prefix in billing -> starred ->
        // discovered, UsedAt desc order, fetch unit_names in batches of 256 (unpacking each batch as it arrives), and hold the
        // tail as stubs without ever reading or decrypting their unit_names.
        var eligible = new List<SavedUnit>(wanted.Count);
        foreach (var unit in wanted)
        {
            token.ThrowIfCancellationRequested();
            var (project, dataset) = (unit.Database, unit.Dataset!);
            var key = project + "\u0001" + dataset;
            if (BigQuerySync.From(unit.Sync) is null)
            {
                Interlocked.Increment(ref savedRefused);
                continue;
            }
            lock (state.Gate)
            {
                if (!ReferenceEquals(state.Build, owner)) throw new OperationCanceledException(token);
                if (state.Index.Get(key) is not null) continue;
                if (!StandingLocked(unit, key, project, dataset)) { Interlocked.Increment(ref savedStale); continue; }
            }
            eligible.Add(unit);
        }
        var stubsCost = (long)eligible.Count * IndexStub.Bytes;
        var remaining = Math.Max(0, namesCap.RemainingRoom - stubsCost);
        var prefix = new List<(SavedUnit Unit, long Cost)>();
        var tail = new List<SavedUnit>();
        var overCapPrefixOpen = true;
        foreach (var unit in eligible)
        {
            var cost = IndexUnitCodec.StartupNamesEstimate(unit.Summary);
            if (overCapPrefixOpen && cost <= remaining)
            {
                remaining -= cost;
                prefix.Add((unit, cost));
            }
            else
            {
                overCapPrefixOpen = false;
                tail.Add(unit);
            }
        }

        const int BatchSize = 256;
        if (prefix.Count > 0) BeforeStartupNamesFetchForChecks?.Invoke(scope);
        var runtimePrefixOpen = true;
        var pendingToHold = eligible.Count;
        for (var start = 0; start < prefix.Count; start += BatchSize)
        {
            token.ThrowIfCancellationRequested();
            var count = Math.Min(BatchSize, prefix.Count - start);
            var batch = new List<SavedUnit>(count);
            HashSet<SavedUnit>? batchDamaged = null;
            if (runtimePrefixOpen)
            {
                for (var i = 0; i < count; i++)
                {
                    var u = prefix[start + i].Unit;
                    if (u.Summary.Blocks[(int)IndexSection.Names] == 1) batch.Add(u);
                }
                if (batch.Count > 0)
                {
                    var (_, dmg) = Store.FetchNamesBlocks(batch, token);
                    if (dmg.Count > 0)
                    {
                        batchDamaged = new HashSet<SavedUnit>(ReferenceEqualityComparer.Instance);
                        foreach (var bi in dmg) batchDamaged.Add(batch[bi]);
                    }
                }
            }

            for (var i = 0; i < count; i++)
            {
                token.ThrowIfCancellationRequested();
                var (unit, cost) = prefix[start + i];
                var (project, dataset) = (unit.Database, unit.Dataset!);
                var key = project + "\u0001" + dataset;
                var discovered = Rank(project) == 2;
                var reservedForRemainingStubs = Math.Max(0, pendingToHold) * IndexStub.Bytes;
                pendingToHold--;
                if (batchDamaged is not null && batchDamaged.Contains(unit))
                {
                    remaining += cost;
                    Interlocked.Increment(ref savedRefused);
                    continue;
                }
                if (!runtimePrefixOpen || cost + reservedForRemainingStubs > namesCap.RemainingRoom)
                {
                    runtimePrefixOpen = false;
                    tail.Add(unit);
                    continue;
                }
                if (unit.Summary.Blocks[(int)IndexSection.Names] == 1 && unit.NamesBlock is null)
                {
                    // Generation was replaced between header listing and unit_names query: re-read the units row.
                    var fresh = Store.ReReadRow(unit);
                    if (fresh is null || BigQuerySync.From(fresh.Sync) is null || !Store.Settled(fresh, scope, since))
                    {
                        remaining += cost;
                        Interlocked.Increment(ref savedStale);
                        continue;
                    }
                    var newCost = IndexUnitCodec.StartupNamesEstimate(fresh.Summary);
                    if (newCost <= remaining + cost && newCost + reservedForRemainingStubs <= namesCap.RemainingRoom)
                    {
                        remaining = remaining + cost - newCost;
                        if (fresh.Summary.Blocks[(int)IndexSection.Names] == 1)
                        {
                            var (_, retryDmg) = Store.FetchNamesBlocks([fresh], token);
                            if (retryDmg.Count > 0)
                            {
                                remaining += newCost;
                                Interlocked.Increment(ref savedRefused);
                                continue;
                            }
                            if (fresh.NamesBlock is null)
                            {
                                remaining += newCost;
                                Interlocked.Increment(ref savedStale);
                                continue;
                            }
                        }
                        SavedLoading?.Invoke(project, dataset);
                        if (SavedLoading is not null && !Store.Current(fresh))
                        {
                            Interlocked.Increment(ref savedStale);
                            continue;
                        }
                        LoadAndHoldNames(fresh, key, project, dataset, discovered, allowReRead: true);
                    }
                    else
                    {
                        remaining += cost;
                        LoadAndHoldStub(fresh, key, project, dataset);
                    }
                    continue;
                }
                SavedLoading?.Invoke(project, dataset);
                if (SavedLoading is not null && !Store.Current(unit))
                {
                    Interlocked.Increment(ref savedStale);
                    continue;
                }
                LoadAndHoldNames(unit, key, project, dataset, discovered, allowReRead: true);
            }
        }

        // Units past the Names cap prefix stay stub-only: never fetch unit_names, decrypt, unpack, or pool.
        foreach (var unit in tail)
        {
            token.ThrowIfCancellationRequested();
            var (project, dataset) = (unit.Database, unit.Dataset!);
            var key = project + "\u0001" + dataset;
            var currentUnit = unit;
            if (!Store.Current(currentUnit))
            {
                var fresh = Store.ReReadRow(currentUnit);
                if (fresh is null || BigQuerySync.From(fresh.Sync) is null || !Store.Settled(fresh, scope, since))
                {
                    Interlocked.Increment(ref savedStale);
                    continue;
                }
                currentUnit = fresh;
            }
            lock (state.Gate)
            {
                if (!ReferenceEquals(state.Build, owner)) throw new OperationCanceledException(token);
                if (state.Index.Get(key) is not null) continue;
                if (!StandingLocked(currentUnit, key, project, dataset)) { Interlocked.Increment(ref savedStale); continue; }
            }
            LoadAndHoldStub(currentUnit, key, project, dataset);
        }
        StampPriorityRecency();
    }

    /// <summary>
    /// Whether a dataset's listing leaves its held read as it is, decided from hot Names facts or its <see cref="IndexStub"/>
    /// without calling <see cref="BigQueryEntries.Known"/> or loading any cold part (docs/index-tiering-plan.md, Work that needs
    /// a cold part): not forced (DDL, a refresh), matching definitions setting, no dropped details (<c>droppedAt == 0</c>),
    /// matching listing digest, and either <see cref="IndexStub.AllWhole"/> or <see cref="IndexStub.RoomGatedWhole"/> whose
    /// recorded need still exceeds free retry room.
    /// </summary>
    private bool Unchanged(State state, CancellationTokenSource owner, string project, string dataset, DatabaseIndex? earlier, string digest, bool definitions, bool discovered, out bool roomGatedSkip)
    {
        roomGatedSkip = false;
        if (earlier is null || earlier.FailedPart || earlier.HydratedOnly || earlier.DefinitionsLeftOut == definitions) return false;
        var scope = state.Index.Sink?.Scope;
        if (Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, earlier) > 0) return false;
        if (BigQuerySync.From(earlier.Sync.Span) is not { } sync || sync.Listing != digest || sync.Pending != 0 || sync.Failed != 0) return false;

        var stub = earlier.Stub;
        if (stub.AllWhole && sync.LeftOut == 0 && !earlier.ChildrenLeftOut)
        {
            // Whole and unchanged.
        }
        else if (stub.RoomGatedWhole)
        {
            var needed = Math.Max(earlier.NeededBytes, stub.NeededBytes);
            var floor = BigQueryDetailsFloor(discovered, earlier.Detailed);
            if (earlier.LeftOut > 0) floor = Math.Max(floor, Limits.NamesReserveBytes);
            if (needed <= 0 || (needed <= Limits.MemoryBytes / 2 && FreeRetryRoomBytes(floor, earlier) > needed))
                return false;
            roomGatedSkip = true;
        }
        else
        {
            return false;
        }

        var key = project + "\u0001" + dataset;
        SavedUnit? unit = null;
        if (Store.Saves && scope is not null)
        {
            lock (state.Gate) unit = state.Saved.TryGetValue(key, out var saved) && saved.Read.TryGetTarget(out var loaded) && ReferenceEquals(loaded, earlier) ? saved.Unit : null;
            // A read this session made: its file, if it is the one that read wrote.
            unit ??= Store.Find(scope, IndexUnitKind.Dataset, project, dataset) is { } found && BigQuerySync.From(found.Sync) == sync ? found : null;
            if (unit is null)
            {
                if (!roomGatedSkip) return false;
            }
            else if (!Store.MarkUsed(unit))
            {
                return false;
            }
        }
        lock (state.Gate)
        {
            if (!ReferenceEquals(state.Build, owner) || !ReferenceEquals(state.Index.Get(key), earlier)) return false;
            if (state.Saved.Remove(key, out var checkedRead))
            {
                state.SavedOrder.Remove((checkedRead.Ticks, key));
                SavedAtLocked(state);
            }
        }
        if (unit is not null) Interlocked.Increment(ref savedUnchanged);
        ledger.Touch(earlier, IndexLedgerTier.Names);
        return true;
    }

    /// <summary>Deletes the files of a project's datasets its listing no longer names that were listed at load and were not held
    /// as the listing landed (<paramref name="held"/>: a held one's file goes as its read is dropped).</summary>
    private void PruneSaved(State state, Dictionary<string, List<SavedUnit>>? saved, string project, HashSet<string> names, IReadOnlySet<string> held)
    {
        if (saved is null || !saved.TryGetValue(project, out var units)) return;
        foreach (var unit in units)
        {
            if (names.Contains(unit.Dataset!) || held.Contains(unit.Dataset!) || state.Index.Get(project + "\u0001" + unit.Dataset) is not null) continue;
            Store.Delete(unit);
            Interlocked.Increment(ref savedPruned);
        }
        saved.Remove(project);
    }

    /// <summary>Under state.Gate: answers when the oldest loaded read still held was read, which the status and the build's progress
    /// say while it has not been checked. Only the oldest entries are looked at: those no longer held (replaced by a new read, or
    /// dropped) are forgotten as they come up, so a build with thousands of loaded datasets pays little per hold.</summary>
    private static DateTime? SavedAtLocked(State state)
    {
        DateTime? oldest = null;
        while (state.SavedOrder.Count > 0)
        {
            var (ticks, key) = state.SavedOrder.Min;
            var entry = state.Saved.TryGetValue(key, out var saved) && saved.Ticks == ticks;
            if (entry && saved.Read.TryGetTarget(out var read) && ReferenceEquals(state.Index.Get(key), read))
            {
                oldest = new DateTime(ticks, DateTimeKind.Utc);
                break;
            }
            state.SavedOrder.Remove((ticks, key));
            if (entry) state.Saved.Remove(key);
        }
        state.SavedAt = oldest;
        state.SavedAtText = SavedAtText(oldest);
        return oldest;
    }

    private static DateTime Utc(DateTime at) => at.Kind == DateTimeKind.Local ? at.ToUniversalTime() : DateTime.SpecifyKind(at, DateTimeKind.Utc);

    /// <summary>The status's and the progress's savedAt: UTC to the second, the same text whatever the culture.</summary>
    internal static string? SavedAtText(DateTime? at) => at?.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);
}
