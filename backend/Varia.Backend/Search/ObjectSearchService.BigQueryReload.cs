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
internal readonly record struct SavedLoadCounts(long Loaded, long Refused, long Budget, long Stale, long Unchanged, long Pruned);

internal sealed partial class ObjectSearchService
{
    private long savedLoaded, savedRefused, savedBudget, savedStale, savedUnchanged, savedPruned;

    /// <summary>Checks: how many loaded reads the connection still remembers as unchecked.</summary>
    internal int SavedEntries(string connectionId)
    {
        if (!states.TryGetValue(connectionId, out var state)) return 0;
        lock (state.Gate) return state.Saved.Count;
    }

    /// <summary>Checks: called with a saved dataset's project and name just before it is loaded.</summary>
    internal Action<string, string>? SavedLoading { get; set; }

    internal SavedLoadCounts SavedLoads => new(Interlocked.Read(ref savedLoaded), Interlocked.Read(ref savedRefused), Interlocked.Read(ref savedBudget),
        Interlocked.Read(ref savedStale), Interlocked.Read(ref savedUnchanged), Interlocked.Read(ref savedPruned));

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
    /// Whether a dataset's listing leaves its held read as it is, decided from hot Names facts or its <see cref="IndexStub"/>
    /// without calling <see cref="BigQueryEntries.Known"/> or loading any cold part (docs/index-tiering-plan.md, Work that needs
    /// a cold part): not forced (DDL, a refresh), matching definitions setting, no dropped details (<c>droppedAt == 0</c>),
    /// matching listing digest, and either <see cref="IndexStub.AllWhole"/> or <see cref="IndexStub.RoomGatedWhole"/> whose
    /// recorded need still exceeds free retry room.
    /// </summary>
    private bool Unchanged(State state, CancellationTokenSource owner, string project, string dataset, DatabaseIndex? earlier, string digest, bool definitions, out bool roomGatedSkip)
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
            bool discovered;
            lock (state.Gate) discovered = state.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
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
