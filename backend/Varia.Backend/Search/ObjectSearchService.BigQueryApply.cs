using System.Collections.Concurrent;

namespace Varia.Backend.Search;

/// <summary>One pending BigQuery object detail queued for off-request-path <c>Apply</c> and exposed through the lookup overlay
/// (docs/search-index.md, Work that needs a cold part -> Apply and language.hydrate).</summary>
internal sealed record PendingBigQueryObject(
    string Project,
    string Dataset,
    string Kind,
    string Folder,
    string? Subtype,
    string Name,
    long Created,
    long? Modified,
    BigQueryDetail Detail,
    bool IsHydrate,
    long SlotListingAtSnapshot);

internal sealed partial class ObjectSearchService
{
    /// <summary>Coalescing quiet window after the last detail arrives for a dataset (default 2 s).</summary>
    internal TimeSpan ApplyDelay { get; set; } = TimeSpan.FromSeconds(2);
    /// <summary>Maximum coalescing delay from the first detail for a dataset (default 10 s).</summary>
    internal TimeSpan ApplyMaxDelay { get; set; } = TimeSpan.FromSeconds(10);
    /// <summary>Minimum interval between deferred hydrate re-triggers per dataset (default 1 min).</summary>
    internal TimeSpan HydrateRetryEvery { get; set; } = TimeSpan.FromMinutes(1);
    /// <summary>Service-wide pending details bounds (16 MiB held back up front outside the write-queue cap).</summary>
    internal int MaxPendingObjects { get; set; } = 1000;
    internal long MaxPendingBytes { get; set; } = IndexShares.MaxPendingDetailsHoldBack;
    /// <summary>Hydrate's own bound inside the pending details set (200 objects / 2 MiB, oldest first).</summary>
    internal int MaxPendingHydrateObjects { get; set; } = 200;
    internal long MaxPendingHydrateBytes { get; set; } = 2L << 20;

    /// <summary>Check hook: invoked right before a background <c>Apply</c> job runs for a dataset.</summary>
    internal Func<string, string, Task>? BeforeApplyJobForChecks { get; set; }
    /// <summary>Check hook: invoked when a background <c>Apply</c> job finishes (<c>(project, dataset, outcome)</c>).</summary>
    internal Action<string, string, string>? AfterApplyJobForChecks { get; set; }

    private sealed class PendingDetailItem
    {
        public required string Kind;
        public required string Folder;
        public string? Subtype;
        public required string Name;
        public long Created;
        public long? Modified;
        public required BigQueryDetail Detail;
        public long EstimatedBytes;
        public bool IsHydrate;
        public HashSet<string>? HydrateConnectionIds;
        public long Order;
        public bool WaitRelist;
        public bool KeepOnCut;
        public bool WaitMark;
    }

    private sealed class ScopeDatasetKeyComparer : IEqualityComparer<(string ScopeHex, string Project, string Dataset)>
    {
        public static readonly ScopeDatasetKeyComparer Instance = new();
        public bool Equals((string ScopeHex, string Project, string Dataset) x, (string ScopeHex, string Project, string Dataset) y) =>
            string.Equals(x.ScopeHex, y.ScopeHex, StringComparison.Ordinal)
            && string.Equals(x.Project, y.Project, StringComparison.Ordinal)
            && string.Equals(x.Dataset, y.Dataset, StringComparison.OrdinalIgnoreCase);
        public int GetHashCode((string ScopeHex, string Project, string Dataset) obj) =>
            HashCode.Combine(
                StringComparer.Ordinal.GetHashCode(obj.ScopeHex),
                StringComparer.Ordinal.GetHashCode(obj.Project),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.Dataset));
    }

    private sealed class ProjectDatasetKeyComparer : IEqualityComparer<(string Project, string Dataset)>
    {
        public static readonly ProjectDatasetKeyComparer Instance = new();
        public bool Equals((string Project, string Dataset) x, (string Project, string Dataset) y) =>
            string.Equals(x.Project, y.Project, StringComparison.Ordinal)
            && string.Equals(x.Dataset, y.Dataset, StringComparison.OrdinalIgnoreCase);
        public int GetHashCode((string Project, string Dataset) obj) =>
            HashCode.Combine(
                StringComparer.Ordinal.GetHashCode(obj.Project),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.Dataset));
    }

    private sealed class PendingDatasetBucket(string scopeHex, IndexStoreScope? scope, string project, string dataset)
    {
        public readonly string ScopeHex = scopeHex;
        public IndexStoreScope? Scope = scope;
        public readonly string Project = project;
        public readonly string Dataset = dataset;
        public readonly Dictionary<(string Kind, string Name), PendingDetailItem> Items = new();
        public long FirstQueuedTicks;
        public long LastQueuedTicks;
        public long LastHydrateRetryTicks;
        public bool Running;
        public bool RescheduleRequested;
        public Timer? Timer;
        public Timer? HydrateRetryTimer;
    }

    private readonly object pendingDetailsGate = new();
    private readonly Dictionary<(string ScopeHex, string Project, string Dataset), PendingDatasetBucket> pendingDatasets = new(ScopeDatasetKeyComparer.Instance);
    private long pendingOrderSeq;
    private int pendingTotalObjects;
    private long pendingTotalBytes;
    private int pendingHydrateObjects;
    private long pendingHydrateBytes;
    private long pendingDroppedCount;
    private readonly ConcurrentDictionary<Task, byte> activeApplyTasks = new();

    internal int PendingDetailsCount { get { lock (pendingDetailsGate) return pendingTotalObjects; } }
    internal long PendingDetailsBytes { get { lock (pendingDetailsGate) return pendingTotalBytes; } }
    internal int PendingHydrateCount { get { lock (pendingDetailsGate) return pendingHydrateObjects; } }
    internal long PendingHydrateBytes { get { lock (pendingDetailsGate) return pendingHydrateBytes; } }
    internal long PendingDetailsDropped => Interlocked.Read(ref pendingDroppedCount);

    /// <summary>Takes the next per-object detail fetch number before calling BigQuery <c>tables.get</c> / <c>routines.get</c>.</summary>
    public long NextDetailFetch() => Store.NextFetchNumber();

    /// <summary>Wires the store coordinator callbacks for <c>Apply</c>, slower-read merges, and commit notices.</summary>
    private void InitializeApplyCoordinator()
    {
        Store.UnitCommitted += OnUnitCommitted;
        Store.DeferMergeBelowApplied = OnDeferMergeBelowApplied;
    }

    /// <summary>Estimates memory weight for a pending <see cref="BigQueryDetail"/> (used for the 16 MiB / 2 MiB bounds).</summary>
    internal static long EstimatePendingDetailBytes(string name, BigQueryDetail detail)
    {
        long bytes = 192 + IndexMemory.StringBytes(name.Length) + (detail.Metadata?.Bytes ?? 0);
        if (detail.Signature is { Length: > 0 } sig) bytes += IndexMemory.StringBytes(sig.Length);
        if (detail.Definition is { Length: > 0 } def) bytes += IndexMemory.StringBytes(def.Length);
        if (detail.Description is { Length: > 0 } desc) bytes += IndexMemory.StringBytes(desc.Length);
        if (detail.Partitioning is { Length: > 0 } part) bytes += IndexMemory.StringBytes(part.Length);
        if (detail.Clustering is { Length: > 0 } clust) bytes += IndexMemory.StringBytes(clust.Length);
        foreach (var col in detail.Columns)
        {
            bytes += 64 + IndexMemory.StringBytes(col.Path.Length) + IndexMemory.StringBytes(col.Type.Length);
            if (col.Description is { Length: > 0 } cd) bytes += IndexMemory.StringBytes(cd.Length);
        }
        return bytes;
    }

    /// <summary>
    /// Newer-wins per-object merge rule (docs/search-index.md, Work that needs a cold part -> Detail fetch numbers):
    /// higher <c>DetailFetch</c> wins; on equal numbers the side with details wins; on equal nonzero numbers <c>Unconfirmed</c>
    /// wins a tie; <c>PutBack</c> sets/keeps both <c>Unconfirmed</c> and <c>PutBack</c> on a tie.
    /// </summary>
    internal static BigQueryDetail? MergeDetailsNewerWins(BigQueryDetail? current, BigQueryDetail? incoming)
    {
        if (current is null) return incoming;
        if (incoming is null) return current;
        if (incoming.DetailFetch > current.DetailFetch) return incoming;
        if (current.DetailFetch > incoming.DetailFetch) return current;
        // Equal DetailFetch: tie-breaking rules.
        var unconfirmed = (incoming.DetailFetch > 0 && (current.Unconfirmed || incoming.Unconfirmed))
            || current.PutBack || incoming.PutBack;
        var putBack = current.PutBack || incoming.PutBack;
        return incoming with { Unconfirmed = unconfirmed || incoming.Unconfirmed, PutBack = putBack };
    }

    /// <summary>Whether <paramref name="incoming"/> beats or ties-over <paramref name="current"/> for overlay display.</summary>
    internal static bool OverlayBeatsHeld(long incomingFetch, bool incomingUnconfirmed, long heldFetch, bool heldDetailed, bool heldUnconfirmed)
    {
        if (!heldDetailed) return true;
        if (incomingFetch > heldFetch) return true;
        if (incomingFetch < heldFetch) return false;
        // Equal fetch numbers: keep overlay when incoming is fresh or tie-breaks.
        return !heldUnconfirmed || incomingUnconfirmed;
    }

    private static string ScopeHexOf(State state) => state.Index.Sink?.Scope.SeedHex ?? "";

    /// <summary>Returns the pending detail overlay for a connection's scope (or null if none exist), for <see cref="BigQueryLookup"/>.</summary>
    private IReadOnlyDictionary<(string Project, string Dataset), IReadOnlyList<PendingBigQueryObject>>? SnapshotPendingOverlay(State state)
    {
        var scope = state.Index.Sink?.Scope;
        var scopeHex = scope?.SeedHex ?? "";
        List<(string Project, string Dataset, List<PendingBigQueryObject> Items)>? found = null;
        lock (pendingDetailsGate)
        {
            if (pendingDatasets.Count == 0) return null;
            foreach (var bucket in pendingDatasets.Values)
            {
                if (!string.Equals(bucket.ScopeHex, scopeHex, StringComparison.Ordinal) || bucket.Items.Count == 0) continue;
                var list = new List<PendingBigQueryObject>(bucket.Items.Count);
                foreach (var item in bucket.Items.Values)
                {
                    list.Add(new PendingBigQueryObject(
                        bucket.Project, bucket.Dataset, item.Kind, item.Folder, item.Subtype, item.Name,
                        item.Created, item.Modified, item.Detail, item.IsHydrate, 0));
                }
                (found ??= []).Add((bucket.Project, bucket.Dataset, list));
            }
        }
        if (found is null) return null;
        // Attach current slot listing sequence outside pendingDetailsGate (strict lock order: never take IndexStore.gate under pendingDetailsGate).
        var result = new Dictionary<(string Project, string Dataset), IReadOnlyList<PendingBigQueryObject>>(found.Count, ProjectDatasetKeyComparer.Instance);
        foreach (var (proj, ds, list) in found)
        {
            var slotListing = Store.GetSlotListing(scope, IndexUnitKind.Dataset, proj, ds);
            var stamped = new List<PendingBigQueryObject>(list.Count);
            foreach (var obj in list) stamped.Add(obj with { SlotListingAtSnapshot = slotListing });
            result[(proj, ds)] = stamped;
        }
        return result;
    }

    private static string CanonicalizeDatasetName(State state, string project, string dataset)
    {
        lock (state.Gate)
        {
            if (state.Closed) return dataset;
            if (state.Index.Get(project + "\u0001" + dataset) is not null) return dataset;
            foreach (var held in state.Index.Databases)
                if (held.Dataset is not null && string.Equals(held.Database, project, StringComparison.Ordinal)
                    && string.Equals(held.Dataset, dataset, StringComparison.OrdinalIgnoreCase))
                    return held.Dataset;
        }
        return dataset;
    }

    /// <summary>Raises own <c>droppedAt</c> and <c>applied</c> on held copies of <paramref name="project"/>.<paramref name="dataset"/>
    /// across connections of the scope when a hydrate detail exits the pending set without being merged into them.</summary>
    private void RaiseOwnDroppedAtAndAppliedOnHeldCopies(IndexStoreScope? scope, string scopeHex, string project, string dataset, long detailFetch)
    {
        if (detailFetch <= 0) return;
        var key = project + "\u0001" + dataset;
        foreach (var state in ConnectionsOfScope(scopeHex))
        {
            DatabaseIndex? held;
            lock (state.Gate) held = state.Closed ? null : state.Index.Get(key);
            if (held is not null && held.AppliedNumber < detailFetch)
            {
                Store.RaiseCopyDroppedAt(held, detailFetch);
                Store.RaiseCopyApplied(held, detailFetch);
            }
        }
        if (scope is not null && !Store.Saves)
            Store.RaiseAppliedInMemory(scope, IndexUnitKind.Dataset, project, dataset, detailFetch);
    }

    /// <summary>Looks up a pending detail for a specific object (checks only: Properties always gets the object).</summary>
    internal BigQueryDetail? TryGetPendingDetail(string connectionId, string project, string dataset, string kind, string name)
    {
        if (!states.TryGetValue(connectionId, out var state)) return null;
        var scopeHex = ScopeHexOf(state);
        lock (pendingDetailsGate)
        {
            if (!pendingDatasets.TryGetValue((scopeHex, project, dataset), out var bucket)) return null;
            return bucket.Items.TryGetValue((kind, name), out var item) ? item.Detail : null;
        }
    }

    /// <summary>Enqueues an object's fresh details into the per-dataset pending set and schedules the coalesced background <c>Apply</c> job.</summary>
    private void EnqueuePendingDetail(State state, string project, string dataset, BigQueryEntry entry, bool isHydrate, string? hydrateConnectionId)
    {
        if (entry.Detail is not { } detail) return;
        dataset = CanonicalizeDatasetName(state, project, dataset);
        var scope = state.Index.Sink?.Scope;
        var scopeHex = scope?.SeedHex ?? "";
        var estBytes = EstimatePendingDetailBytes(entry.Name, detail);
        var nowTicks = UtcNow().Ticks;
        List<(IndexStoreScope? Scope, string ScopeHex, string Project, string Dataset, long MaxFetch, bool WasHydrate)>? dropped = null;
        List<PendingDatasetBucket>? timersToReset = null;

        lock (pendingDetailsGate)
        {
            if (Volatile.Read(ref disposedService) != 0) return;
            var bucketKey = (scopeHex, project, dataset);
            if (!pendingDatasets.TryGetValue(bucketKey, out var bucket))
            {
                bucket = new PendingDatasetBucket(scopeHex, scope, project, dataset);
                pendingDatasets[bucketKey] = bucket;
            }
            else if (bucket.Scope is null && scope is not null)
            {
                bucket.Scope = scope;
            }

            var objKey = (entry.Kind, entry.Name);
            if (bucket.Items.TryGetValue(objKey, out var existing))
            {
                // Newer detail replaces older (preserving hydrate flag and connection IDs if either is hydrate).
                var merged = MergeDetailsNewerWins(existing.Detail, detail) ?? detail;
                if (isHydrate && hydrateConnectionId is not null)
                    (existing.HydrateConnectionIds ??= new(StringComparer.Ordinal)).Add(hydrateConnectionId);
                if (ReferenceEquals(merged, existing.Detail) && (!isHydrate || existing.IsHydrate))
                    return;
                var newIsHydrate = existing.IsHydrate || isHydrate;
                var newBytes = EstimatePendingDetailBytes(entry.Name, merged);
                pendingTotalBytes += newBytes - existing.EstimatedBytes;
                if (existing.IsHydrate) pendingHydrateBytes -= existing.EstimatedBytes;
                else if (newIsHydrate) pendingHydrateObjects++;
                if (newIsHydrate) pendingHydrateBytes += newBytes;

                existing.Detail = merged;
                existing.EstimatedBytes = newBytes;
                existing.IsHydrate = newIsHydrate;
                if (entry.Created != 0) existing.Created = entry.Created;
                if (entry.Modified is not null) existing.Modified = entry.Modified;
                if (entry.Subtype is not null) existing.Subtype = entry.Subtype;
                existing.Order = Interlocked.Increment(ref pendingOrderSeq);
                existing.WaitRelist = false;
                existing.WaitMark = false;
                existing.KeepOnCut = false;
            }
            else
            {
                var item = new PendingDetailItem
                {
                    Kind = entry.Kind,
                    Folder = entry.Folder,
                    Subtype = entry.Subtype,
                    Name = entry.Name,
                    Created = entry.Created,
                    Modified = entry.Modified,
                    Detail = detail,
                    EstimatedBytes = estBytes,
                    IsHydrate = isHydrate,
                    HydrateConnectionIds = isHydrate && hydrateConnectionId is not null ? new HashSet<string>(StringComparer.Ordinal) { hydrateConnectionId } : null,
                    Order = Interlocked.Increment(ref pendingOrderSeq)
                };
                bucket.Items[objKey] = item;
                pendingTotalObjects++;
                pendingTotalBytes += estBytes;
                if (isHydrate)
                {
                    pendingHydrateObjects++;
                    pendingHydrateBytes += estBytes;
                }
            }

            if (bucket.FirstQueuedTicks == 0) bucket.FirstQueuedTicks = nowTicks;
            bucket.LastQueuedTicks = nowTicks;

            // Enforce hydrate's own bound first (200 objects / 2 MiB, oldest first; raises droppedAt, sends NO evicted).
            while (pendingHydrateObjects > MaxPendingHydrateObjects || pendingHydrateBytes > MaxPendingHydrateBytes)
            {
                if (!DropOldestPendingItemLocked(hydrateOnly: true, ref dropped)) break;
            }

            // Enforce service-wide bound (1,000 objects / 16 MiB): drop oldest non-hydrate details first (never dropping hydrate for the service bound).
            while (pendingTotalObjects > MaxPendingObjects || pendingTotalBytes > MaxPendingBytes)
            {
                if (!DropOldestPendingItemLocked(hydrateOnly: false, ref dropped)) break;
            }

            if (pendingDatasets.ContainsKey(bucketKey) && bucket.Items.Count > 0)
                (timersToReset ??= []).Add(bucket);
        }

        // Raise droppedAt outside pendingDetailsGate (strict lock order).
        if (dropped is not null)
        {
            foreach (var d in dropped)
                if (d.MaxFetch > 0)
                {
                    Store.RaiseDroppedAt(d.Scope, IndexUnitKind.Dataset, d.Project, d.Dataset, d.MaxFetch);
                    if (d.WasHydrate) RaiseOwnDroppedAtAndAppliedOnHeldCopies(d.Scope, d.ScopeHex, d.Project, d.Dataset, d.MaxFetch);
                }
        }

        if (timersToReset is not null)
        {
            foreach (var bucket in timersToReset)
                ScheduleApplyBucket(bucket);
        }
    }

    private bool DropOldestPendingItemLocked(bool hydrateOnly, ref List<(IndexStoreScope? Scope, string ScopeHex, string Project, string Dataset, long MaxFetch, bool WasHydrate)>? dropped)
    {
        PendingDatasetBucket? victimBucket = null;
        (string Kind, string Name) victimKey = default;
        PendingDetailItem? victimItem = null;
        long oldestOrder = long.MaxValue;

        foreach (var bucket in pendingDatasets.Values)
        {
            foreach (var (key, item) in bucket.Items)
            {
                if (hydrateOnly != item.IsHydrate) continue;
                if (item.Order < oldestOrder)
                {
                    oldestOrder = item.Order;
                    victimBucket = bucket;
                    victimKey = key;
                    victimItem = item;
                }
            }
        }
        if (victimBucket is null || victimItem is null) return false;
        RemovePendingItemLocked(victimBucket, victimKey, victimItem);
        Interlocked.Increment(ref pendingDroppedCount);
        (dropped ??= []).Add((victimBucket.Scope, victimBucket.ScopeHex, victimBucket.Project, victimBucket.Dataset, victimItem.Detail.DetailFetch, victimItem.IsHydrate));
        return true;
    }

    private void RemovePendingItemLocked(PendingDatasetBucket bucket, (string Kind, string Name) key, PendingDetailItem item)
    {
        if (!bucket.Items.Remove(key)) return;
        pendingTotalObjects = Math.Max(0, pendingTotalObjects - 1);
        pendingTotalBytes = Math.Max(0, pendingTotalBytes - item.EstimatedBytes);
        if (item.IsHydrate)
        {
            pendingHydrateObjects = Math.Max(0, pendingHydrateObjects - 1);
            pendingHydrateBytes = Math.Max(0, pendingHydrateBytes - item.EstimatedBytes);
        }
        if (bucket.Items.Count == 0 && !bucket.Running)
        {
            bucket.Timer?.Dispose();
            bucket.Timer = null;
            bucket.HydrateRetryTimer?.Dispose();
            bucket.HydrateRetryTimer = null;
            pendingDatasets.Remove((bucket.ScopeHex, bucket.Project, bucket.Dataset));
        }
    }

    private void ScheduleApplyBucket(PendingDatasetBucket bucket, bool immediate = false)
    {
        lock (pendingDetailsGate)
        {
            if (Volatile.Read(ref disposedService) != 0 || bucket.Items.Count == 0) return;
            // Do not schedule if every remaining item is parked waiting on Relist, a DDL mark, or kept on a cut unit.
            var hasRunnable = false;
            foreach (var item in bucket.Items.Values)
                if (!item.WaitRelist && !item.WaitMark && !item.KeepOnCut) { hasRunnable = true; break; }
            if (!hasRunnable) return;

            if (bucket.Running)
            {
                bucket.RescheduleRequested = true;
                return;
            }
            TimeSpan due;
            if (immediate || ApplyDelay <= TimeSpan.Zero)
            {
                due = TimeSpan.Zero;
            }
            else
            {
                var now = UtcNow().Ticks;
                var quietTarget = bucket.LastQueuedTicks + ApplyDelay.Ticks;
                var maxTarget = bucket.FirstQueuedTicks + ApplyMaxDelay.Ticks;
                var target = Math.Min(quietTarget, maxTarget);
                due = target <= now ? TimeSpan.Zero : TimeSpan.FromTicks(target - now);
            }
            if (due == TimeSpan.Zero)
            {
                bucket.Timer?.Dispose();
                bucket.Timer = null;
                LaunchApplyBucketLocked(bucket);
            }
            else
            {
                if (bucket.Timer is null)
                    bucket.Timer = new Timer(OnApplyTimer, bucket, due, Timeout.InfiniteTimeSpan);
                else
                {
                    try { bucket.Timer.Change(due, Timeout.InfiniteTimeSpan); }
                    catch (ObjectDisposedException) { bucket.Timer = new Timer(OnApplyTimer, bucket, due, Timeout.InfiniteTimeSpan); }
                }
            }
        }
    }

    private void OnApplyTimer(object? stateObj)
    {
        if (stateObj is not PendingDatasetBucket bucket) return;
        lock (pendingDetailsGate)
        {
            if (Volatile.Read(ref disposedService) != 0 || bucket.Running || bucket.Items.Count == 0) return;
            LaunchApplyBucketLocked(bucket);
        }
    }

    private void LaunchApplyBucketLocked(PendingDatasetBucket bucket)
    {
        bucket.Running = true;
        bucket.RescheduleRequested = false;
        var task = Task.Run(() => RunApplyDatasetAsync(bucket));
        activeApplyTasks[task] = 0;
        _ = task.ContinueWith(t => activeApplyTasks.TryRemove(t, out _), TaskScheduler.Default);
    }

    /// <summary>Schedules a re-trigger for woken runnable items (immediate) or throttled (at most 1/min per dataset) kept hydrate details.</summary>
    private void TriggerDeferredHydrateApply(string scopeHex, string? project = null, string? dataset = null, bool includeAllRunnable = false)
    {
        List<PendingDatasetBucket>? readyNow = null;
        lock (pendingDetailsGate)
        {
            if (Volatile.Read(ref disposedService) != 0 || pendingDatasets.Count == 0) return;
            var now = UtcNow().Ticks;
            foreach (var bucket in pendingDatasets.Values)
            {
                if (!string.Equals(bucket.ScopeHex, scopeHex, StringComparison.Ordinal)) continue;
                if (project is not null && !string.Equals(bucket.Project, project, StringComparison.Ordinal)) continue;
                if (dataset is not null && !string.Equals(bucket.Dataset, dataset, StringComparison.OrdinalIgnoreCase)) continue;
                var hasKeptHydrate = false;
                var hasOtherRunnable = false;
                foreach (var item in bucket.Items.Values)
                {
                    if (item.WaitRelist || item.WaitMark || item.KeepOnCut) continue;
                    if (item.IsHydrate) hasKeptHydrate = true;
                    else if (includeAllRunnable) hasOtherRunnable = true;
                }
                if (!hasKeptHydrate && !hasOtherRunnable) continue;
                if (bucket.Running)
                {
                    bucket.RescheduleRequested = true;
                    continue;
                }
                if (hasOtherRunnable)
                {
                    (readyNow ??= []).Add(bucket);
                    continue;
                }

                var elapsed = now - bucket.LastHydrateRetryTicks;
                if (bucket.LastHydrateRetryTicks == 0 || elapsed >= HydrateRetryEvery.Ticks)
                {
                    bucket.LastHydrateRetryTicks = now;
                    (readyNow ??= []).Add(bucket);
                }
                else
                {
                    var wait = TimeSpan.FromTicks(HydrateRetryEvery.Ticks - elapsed);
                    if (bucket.HydrateRetryTimer is null)
                        bucket.HydrateRetryTimer = new Timer(OnHydrateRetryTimer, bucket, wait, Timeout.InfiniteTimeSpan);
                    else
                    {
                        try { bucket.HydrateRetryTimer.Change(wait, Timeout.InfiniteTimeSpan); }
                        catch (ObjectDisposedException) { bucket.HydrateRetryTimer = new Timer(OnHydrateRetryTimer, bucket, wait, Timeout.InfiniteTimeSpan); }
                    }
                }
            }
        }
        if (readyNow is not null)
            foreach (var b in readyNow) ScheduleApplyBucket(b, immediate: true);
    }

    private void OnHydrateRetryTimer(object? stateObj)
    {
        if (stateObj is not PendingDatasetBucket bucket) return;
        lock (pendingDetailsGate)
        {
            if (Volatile.Read(ref disposedService) != 0 || bucket.Running || bucket.Items.Count == 0) return;
            bucket.LastHydrateRetryTicks = UtcNow().Ticks;
            LaunchApplyBucketLocked(bucket);
        }
    }

    /// <summary>Test &amp; shutdown helper: runs all pending dataset <c>Apply</c> jobs immediately and waits for active jobs to finish.</summary>
    internal async Task FlushPendingApplyAsync(CancellationToken token = default)
    {
        List<PendingDatasetBucket> buckets;
        lock (pendingDetailsGate)
        {
            buckets = [.. pendingDatasets.Values];
            foreach (var b in buckets)
            {
                if (b.Items.Count == 0) continue;
                var hasRunnable = b.Items.Values.Any(item => !item.WaitRelist && !item.WaitMark && !item.KeepOnCut);
                if (!hasRunnable) continue;
                b.Timer?.Dispose();
                b.Timer = null;
                if (!b.Running) LaunchApplyBucketLocked(b);
                else b.RescheduleRequested = true;
            }
        }
        while (true)
        {
            var running = activeApplyTasks.Keys.ToArray();
            if (running.Length == 0) break;
            await Task.WhenAll(running).WaitAsync(token).ConfigureAwait(false);
        }
    }

    /// <summary>Finds all open BigQuery connection states matching <paramref name="scopeHex"/>.</summary>
    private List<State> ConnectionsOfScope(string scopeHex)
    {
        var list = new List<State>();
        foreach (var state in states.Values)
        {
            lock (state.Gate)
            {
                if (state.Closed || !state.BigQuery) continue;
                if (string.Equals(ScopeHexOf(state), scopeHex, StringComparison.Ordinal))
                    list.Add(state);
            }
        }
        return list;
    }

    /// <summary>Waits out any running BigQuery build on connections of <paramref name="scopeHex"/> before running <c>Apply</c>.</summary>
    private async Task WaitOutRunningBuildsAsync(string scopeHex, CancellationToken token)
    {
        while (!token.IsCancellationRequested && Volatile.Read(ref disposedService) == 0)
        {
            Task? pulse = null;
            foreach (var state in ConnectionsOfScope(scopeHex))
            {
                lock (state.Gate)
                {
                    if (!state.Closed && state.Building)
                    {
                        pulse = state.BuildPulse.Task;
                        break;
                    }
                }
            }
            if (pulse is null) return;
            try { await pulse.WaitAsync(TimeSpan.FromMilliseconds(250), token).ConfigureAwait(false); }
            catch (TimeoutException) { }
        }
    }

    /// <summary>
    /// Background coalesced <c>Apply</c> job for one dataset (docs/search-index.md, Work that needs a cold part -> Apply):
    /// waits out running builds, honors DDL marks and <c>ChildrenLeftOut</c>, merges into <c>pendingPass2</c> in memory, or
    /// reserves room and runs under the unit's write turn (up to 3 version-move tries), or merges across connections when no disk
    /// copy exists. Never blocks the request path and never evicts its own unit.
    /// </summary>
    private async Task RunApplyDatasetAsync(PendingDatasetBucket bucket)
    {
        var project = bucket.Project;
        var dataset = bucket.Dataset;
        var key = project + "\u0001" + dataset;
        var token = CancellationToken.None;
        var outcomeLabel = "noop";
        try
        {
            if (Volatile.Read(ref disposedService) != 0) return;
            if (BeforeApplyJobForChecks is { } hook) await hook(project, dataset).ConfigureAwait(false);

            await WaitOutRunningBuildsAsync(bucket.ScopeHex, token).ConfigureAwait(false);
            if (Volatile.Read(ref disposedService) != 0) return;

            var conns = ConnectionsOfScope(bucket.ScopeHex);
            if (conns.Count == 0)
            {
                DropBucketItems(bucket, hydrateToo: false, raiseDroppedAt: true);
                outcomeLabel = "no-connections";
                return;
            }
            var scope = bucket.Scope ?? conns[0].Index.Sink?.Scope;

            // 1. Check DDL mark on the unit slot: drop <= mark (hydrate included, no evicted); > mark waits for listing > mark.
            var lastMark = Store.GetSlotLastMark(scope, IndexUnitKind.Dataset, project, dataset);
            var slotListing = Store.GetSlotListing(scope, IndexUnitKind.Dataset, project, dataset);
            if (lastMark > 0)
            {
                var hasMarkWaiters = false;
                lock (pendingDetailsGate)
                {
                    foreach (var (objKey, item) in bucket.Items.ToList())
                    {
                        if (item.Detail.DetailFetch > 0 && item.Detail.DetailFetch <= lastMark)
                            RemovePendingItemLocked(bucket, objKey, item);
                        else if (slotListing <= lastMark)
                        {
                            item.WaitMark = true;
                            hasMarkWaiters = true;
                        }
                        else
                        {
                            item.WaitMark = false;
                        }
                    }
                }
                if (hasMarkWaiters && !HasRunnableItems(bucket))
                {
                    outcomeLabel = "wait-mark";
                    return;
                }
            }

            // Snapshot runnable pending items.
            var snapshot = SnapshotRunnableItems(bucket);
            if (snapshot.Count == 0) return;

            // 2. Check if any connection holds this dataset as pendingPass2: merge in memory first (pass 2's save carries them).
            var mergedPendingPass2 = false;
            var pendingPass2NoRoom = false;
            foreach (var state in conns)
            {
                DatabaseIndex? pp2 = null;
                bool defs = true;
                lock (state.Gate)
                {
                    if (!state.Closed && state.Index.Get(key) is { PendingPass2: true } heldPp2)
                    {
                        pp2 = state.Index.GetAndPin(key);
                        defs = state.Definitions;
                    }
                }
                if (pp2 is null) continue;
                try
                {
                    if (pp2.FullyHot && !pp2.ChildrenLeftOut)
                    {
                        var (merged, maxFetch, changed, recreated) = BuildMergedDataset(state, pp2, project, dataset, snapshot, defs, slotListing, discovered: false, credit: pp2);
                        if (recreated is { Count: > 0 }) MarkRecreatedHydrates(state, bucket, project, dataset, recreated);
                        if (changed && merged is not null)
                        {
                            merged.Sync = pp2.Sync;
                            merged.StaleSeen = pp2.StaleSeen;
                            merged.PendingPass2 = true;
                            merged.IsPass1 = pp2.IsPass1;
                            merged.SaveWhenHeld = pp2.SaveWhenHeld;
                            merged.BuiltOn = pp2.BuiltOn;
                            merged.BuiltOnVersion = pp2.BuiltOnVersion;
                            merged.ForceSave = pp2.ForceSave;
                            merged.ClearsDroppedAt = pp2.ClearsDroppedAt;
                            merged.BuiltByNumber = pp2.BuiltByNumber;
                            merged.AppliedNumber = Math.Max(pp2.AppliedNumber, maxFetch);
                            merged.QueueBytes = Math.Max(merged.Bytes, pp2.QueueBytes);
                            Store.SetCopyBuiltBy(merged, merged.BuiltByNumber);
                            Store.RaiseCopyApplied(merged, merged.AppliedNumber);
                            // Carry forward any earlier moved details already recorded on pp2 so chained merges never lose them.
                            foreach (var prev in pp2.SnapshotMovedDetails())
                                merged.RecordMovedDetail(prev.Kind, prev.Name, prev.Detail, prev.IsHydrate, prev.HydrateConnectionIds);
                            foreach (var s in snapshot)
                                merged.RecordMovedDetail(s.Kind, s.Name, s.Detail, s.IsHydrate, s.HydrateConnectionIds);
                            merged.RefreshStub();
                            var placed = false;
                            lock (state.Gate)
                            {
                                if (!state.Closed && ReferenceEquals(state.Index.Get(key), pp2))
                                {
                                    // Lock order: state.Gate -> pendingPass2Gate -> coordinator.gate (BigQuery.cs:50).
                                    // Verify pp2 is still pendingPass2 (not already dequeued by FlushPendingPass2) and swap pendingPass2Map atomically.
                                    lock (pendingPass2Gate)
                                    {
                                        if (pp2.PendingPass2)
                                        {
                                            // Also record on pp2 under gate so a concurrent Hold that already pinned pp2 sees the moved details.
                                            foreach (var s in snapshot)
                                                pp2.RecordMovedDetail(s.Kind, s.Name, s.Detail, s.IsHydrate, s.HydrateConnectionIds);
                                            state.Index.Put(merged);
                                            if (pendingPass2Map.TryGetValue((state, key), out var node) && ReferenceEquals(node.Value.Read, pp2))
                                            {
                                                var newBytes = merged.QueueBytes;
                                                var delta = newBytes - node.Value.Bytes;
                                                node.Value = node.Value with { Read = merged, Bytes = newBytes };
                                                if (delta > 0) coordinator.AddPendingPass2(delta);
                                                else if (delta < 0) coordinator.RemovePendingPass2(-delta);
                                            }
                                            placed = true;
                                            mergedPendingPass2 = true;
                                        }
                                    }
                                }
                                if (!placed) state.Index.Abandon(merged);
                            }
                            if (placed) Store.RaiseAppliedInMemory(scope, IndexUnitKind.Dataset, project, dataset, maxFetch);
                        }
                        else if (!changed)
                        {
                            if (merged is not null) state.Index.Abandon(merged);
                            var stillLive = false;
                            lock (state.Gate)
                            {
                                if (!state.Closed && ReferenceEquals(state.Index.Get(key), pp2))
                                {
                                    lock (pendingPass2Gate)
                                    {
                                        if (pp2.PendingPass2)
                                        {
                                            foreach (var s in snapshot)
                                                pp2.RecordMovedDetail(s.Kind, s.Name, s.Detail, s.IsHydrate, s.HydrateConnectionIds);
                                            stillLive = true;
                                            mergedPendingPass2 = true;
                                        }
                                    }
                                }
                            }
                            if (stillLive && maxFetch > 0) Store.RaiseAppliedInMemory(scope, IndexUnitKind.Dataset, project, dataset, maxFetch);
                        }
                        else
                        {
                            // changed && merged is null (memory refused): never claim pp2 carried them or drop/raise applied.
                            pendingPass2NoRoom = true;
                        }
                    }
                }
                finally { state.Index.Unpin(pp2); }
            }
            if (mergedPendingPass2)
            {
                // Non-hydrate items stay carried by pp2; hydrate items stay in overlay until pass 2 commits.
                DropMatchedItems(bucket, snapshot, hydrateToo: false);
                outcomeLabel = "pendingPass2";
                return;
            }
            if (pendingPass2NoRoom)
            {
                Interlocked.Increment(ref rebuildWholeFallbacks);
                RebuildFallbackForChecks?.Invoke(key, "apply-room");
                DropNonHydrateRaisingDroppedAt(bucket, scope, snapshot);
                outcomeLabel = "no-room";
                return;
            }

            // 3. Check ChildrenLeftOut cut unit before reserving anything: non-hydrate dropped (droppedAt), hydrate stays kept in overlay!
            var isCutUnit = false;
            foreach (var state in conns)
            {
                lock (state.Gate)
                {
                    if (!state.Closed && state.Index.Get(key) is { } held && (held.ChildrenLeftOut || held.Stub.ChildrenLeftOut))
                    {
                        isCutUnit = true;
                        break;
                    }
                }
            }
            if (isCutUnit)
            {
                long droppedFetch = 0;
                lock (pendingDetailsGate)
                {
                    foreach (var s in snapshot)
                    {
                        if (!bucket.Items.TryGetValue((s.Kind, s.Name), out var cur)) continue;
                        if (cur.IsHydrate) cur.KeepOnCut = true;
                        else
                        {
                            if (cur.Detail.DetailFetch > droppedFetch) droppedFetch = cur.Detail.DetailFetch;
                            RemovePendingItemLocked(bucket, (s.Kind, s.Name), cur);
                        }
                    }
                }
                if (droppedFetch > 0) Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, project, dataset, droppedFetch);
                outcomeLabel = "cut-unit";
                return;
            }

            // 4. Determine whether a stored generation exists on disk (unconditionally waiting out any in-flight open/replacement).
            await Store.WaitAsync(token).ConfigureAwait(false);
            var savedUnit = Store.Saves && scope is not null
                ? Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background)
                : null;

            if (savedUnit is not null && scope is not null)
            {
                outcomeLabel = await ApplyWithDiskCopyAsync(bucket, scope, conns, project, dataset, key, savedUnit, snapshot, token).ConfigureAwait(false);
            }
            else
            {
                outcomeLabel = ApplyWithoutDiskCopy(bucket, scope, conns, project, dataset, key, snapshot);
            }
        }
        catch (OperationCanceledException)
        {
            outcomeLabel = "cancelled";
        }
        catch
        {
            outcomeLabel = "error";
        }
        finally
        {
            bool reschedule;
            lock (pendingDetailsGate)
            {
                bucket.Running = false;
                reschedule = bucket.RescheduleRequested && bucket.Items.Count > 0;
                bucket.RescheduleRequested = false;
                if (bucket.Items.Count == 0)
                {
                    bucket.Timer?.Dispose();
                    bucket.Timer = null;
                    bucket.HydrateRetryTimer?.Dispose();
                    bucket.HydrateRetryTimer = null;
                    pendingDatasets.Remove((bucket.ScopeHex, bucket.Project, bucket.Dataset));
                }
            }
            AfterApplyJobForChecks?.Invoke(project, dataset, outcomeLabel);
            if (reschedule) ScheduleApplyBucket(bucket);
        }
    }

    private async Task<string> ApplyWithDiskCopyAsync(PendingDatasetBucket bucket, IndexStoreScope scope, List<State> conns,
        string project, string dataset, string key, SavedUnit initialSaved, List<PendingDetailItem> snapshot, CancellationToken token)
    {
        const int MaxTries = 3;
        var savedUnit = initialSaved;
        var fallbackWithoutDisk = false;
        for (var attempt = 0; attempt < MaxTries; attempt++)
        {
            var slotVersion = Store.GetSlotVersion(scope, IndexUnitKind.Dataset, project, dataset);
            // Prefer a connection that actually holds this dataset so multi-connection scopes update the holder rather than polluting conns[0].
            var primaryState = conns[0];
            foreach (var c in conns)
            {
                lock (c.Gate)
                {
                    if (!c.Closed && c.Index.Get(key) is not null) { primaryState = c; break; }
                }
            }
            bool definitions;
            bool discovered;
            DatabaseIndex? pinnedHeld = null;
            lock (primaryState.Gate)
            {
                if (primaryState.Closed) return "closed";
                definitions = primaryState.Definitions;
                discovered = primaryState.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
                pinnedHeld = primaryState.Index.GetAndPin(key);
            }
            try
            {
                // Also pin copies on any other connection of the scope so ReserveAsync never self-evicts our unit.
                var extraPins = new List<(State State, DatabaseIndex Unit)>();
                try
                {
                    foreach (var otherConn in conns)
                    {
                        if (ReferenceEquals(otherConn, primaryState)) continue;
                        if (otherConn.Index.GetAndPin(key) is { } other) extraPins.Add((otherConn, other));
                    }

                    var pendingBytes = snapshot.Sum(item => item.EstimatedBytes);
                    var needCold = pinnedHeld is null || !pinnedHeld.FullyHot || pinnedHeld.Version != slotVersion;
                    var estimate = (needCold
                        ? (pinnedHeld is not null
                            ? EstimateLoadBytes(savedUnit, pinnedHeld.Stub, IndexLedgerTier.Names | IndexLedgerTier.Children | IndexLedgerTier.Definitions, adoptingNewer: true)
                            : Math.Max(savedUnit.Summary.RawBytes.Sum(), savedUnit.Summary.NamesBytes))
                        : 0) + pendingBytes;
                    var reservation = estimate > 0
                        ? await admission.ReserveAsync(estimate, Limits.Shares.HeldBack, IndexAdmissionPriority.Background, TimeSpan.FromSeconds(5), token).ConfigureAwait(false)
                        : IndexReservation.Empty;
                    if (reservation is null)
                    {
                        Interlocked.Increment(ref rebuildWholeFallbacks);
                        RebuildFallbackForChecks?.Invoke(key, "apply-room");
                        DropNonHydrateRaisingDroppedAt(bucket, scope, snapshot);
                        return "no-room";
                    }

                    try
                    {
                        using var turn = await Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, project, dataset, token).ConfigureAwait(false);
                        var versionUnderTurn = Store.GetSlotVersion(scope, IndexUnitKind.Dataset, project, dataset);
                        if (versionUnderTurn != slotVersion)
                        {
                            var refreshed = Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background);
                            if (refreshed is null) { fallbackWithoutDisk = true; break; }
                            savedUnit = refreshed;
                            continue;
                        }

                        var lastMark = Store.GetSlotLastMark(scope, IndexUnitKind.Dataset, project, dataset);
                        var slotListing = Store.GetSlotListing(scope, IndexUnitKind.Dataset, project, dataset);
                        if (lastMark > 0 && slotListing <= lastMark)
                        {
                            DropMarkedAndPark(bucket, snapshot, lastMark);
                            return "wait-mark";
                        }

                        // Pick base copy at slotVersion: prefer a fully hot held copy at current version, else load from savedUnit.
                        DatabaseIndex? baseCopy = null;
                        var loadedTemp = false;
                        if (pinnedHeld is not null && pinnedHeld.FullyHot && pinnedHeld.Version == versionUnderTurn)
                        {
                            baseCopy = pinnedHeld;
                        }
                        else
                        {
                            foreach (var (_, other) in extraPins)
                                if (other.FullyHot && other.Version == versionUnderTurn) { baseCopy = other; break; }
                        }
                        if (baseCopy is null)
                        {
                            var loaded = Store.Load(savedUnit, primaryState.Index, Limits, pool, credit: null, children: true, discovered: discovered,
                                childrenFallback: false, token: token, readerPool: IndexDbPool.Background, reservation: reservation, applyBigQueryFloors: BigQueryFloorsActive);
                            if (loaded.Value is not { } diskCopy)
                            {
                                if (loaded.Problem == IndexFileProblem.Budget)
                                {
                                    Interlocked.Increment(ref rebuildWholeFallbacks);
                                    RebuildFallbackForChecks?.Invoke(key, "apply-room");
                                }
                                DropNonHydrateRaisingDroppedAt(bucket, scope, snapshot);
                                return "load-failed:" + loaded.Problem;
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
                        // Release admission reservation before BuildMergedDataset so BigQueryReader.Read never double-charges pending bytes.
                        reservation.Dispose();

                        try
                        {
                            if (baseCopy.ChildrenLeftOut)
                            {
                                MarkCutUnitKeepHydrate(bucket, scope, snapshot);
                                return "cut-unit";
                            }
                            EnsureNotPartialForRebuild(baseCopy, "ApplyWithDiskCopyAsync");

                            var (built, maxFetch, changed, recreated) = BuildMergedDataset(primaryState, baseCopy, project, dataset, snapshot, definitions, slotListing, discovered, credit: pinnedHeld);
                            if (recreated is { Count: > 0 }) MarkRecreatedHydrates(primaryState, bucket, project, dataset, recreated);
                            if (!changed)
                            {
                                if (built is not null) primaryState.Index.Abandon(built);
                                // Drop superseded non-recreated items.
                                DropMatchedItems(bucket, snapshot, hydrateToo: true, skipRecreated: recreated);
                                return "unchanged";
                            }
                            if (built is null)
                            {
                                Interlocked.Increment(ref rebuildWholeFallbacks);
                                RebuildFallbackForChecks?.Invoke(key, "apply-room");
                                DropNonHydrateRaisingDroppedAt(bucket, scope, snapshot);
                                return "no-room";
                            }

                            built.Sync = baseCopy.Sync;
                            built.StaleSeen = baseCopy.StaleSeen != long.MaxValue ? baseCopy.StaleSeen : baseCopy.BuiltByNumber > 0 ? baseCopy.BuiltByNumber : Store.StaleSeq;
                            built.BuiltOnVersion = versionUnderTurn;
                            built.BuiltByNumber = baseCopy.BuiltByNumber;
                            built.AppliedNumber = Math.Max(baseCopy.AppliedNumber, maxFetch);
                            built.SaveWhenHeld = false; // Saved directly via SaveUnderTurnAsync below.
                            Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                            Store.RaiseCopyApplied(built, built.AppliedNumber);
                            built.RefreshStub();

                            var outcome = await Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built, turn, token).ConfigureAwait(false);
                            switch (outcome)
                            {
                                case ApplySaveOutcome.Committed:
                                {
                                    // Put built on primaryState only when it still holds the exact pinnedHeld copy (never overwriting a concurrent Put when pinnedHeld is null).
                                    var placedPrimary = false;
                                    lock (primaryState.Gate)
                                    {
                                        if (!primaryState.Closed && pinnedHeld is not null && ReferenceEquals(primaryState.Index.Get(key), pinnedHeld))
                                        {
                                            built.SaveWhenHeld = false;
                                            primaryState.Index.Put(built);
                                            primaryState.HydratedOnlyDatasets.Remove((project, dataset));
                                            placedPrimary = true;
                                        }
                                    }
                                    if (!placedPrimary) primaryState.Index.Abandon(built);
                                    DropMatchedItems(bucket, snapshot, hydrateToo: true, skipRecreated: recreated);
                                    Interlocked.Increment(ref objectsRefreshed);
                                    Changed();
                                    return "committed";
                                }
                                case ApplySaveOutcome.FencedByDamage:
                                    primaryState.Index.Abandon(built);
                                    // Reset coalescing timestamps to now so the retry waits for the replacement file & announce instead of spinning immediately.
                                    lock (pendingDetailsGate)
                                    {
                                        var resetNow = UtcNow().Ticks;
                                        bucket.FirstQueuedTicks = resetNow;
                                        bucket.LastQueuedTicks = resetNow;
                                        bucket.RescheduleRequested = true;
                                    }
                                    return "fenced-damage";
                                case ApplySaveOutcome.FencedByClear:
                                    primaryState.Index.Abandon(built);
                                    DropBucketItems(bucket, hydrateToo: true, raiseDroppedAt: false);
                                    return "fenced-clear";
                                case ApplySaveOutcome.Marked:
                                    primaryState.Index.Abandon(built);
                                    DropMarkedAndPark(bucket, snapshot, Store.GetSlotLastMark(scope, IndexUnitKind.Dataset, project, dataset));
                                    return "marked";
                                case ApplySaveOutcome.VersionMoved:
                                    primaryState.Index.Abandon(built);
                                    var nextSaved = Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background);
                                    if (nextSaved is null) { fallbackWithoutDisk = true; break; }
                                    savedUnit = nextSaved;
                                    continue;
                                default: // RefusedDisk
                                    primaryState.Index.Abandon(built);
                                    fallbackWithoutDisk = true;
                                    break;
                            }
                            if (fallbackWithoutDisk) break;
                        }
                        finally
                        {
                            if (loadedTemp) primaryState.Index.Abandon(baseCopy);
                        }
                    }
                    finally
                    {
                        reservation.Dispose();
                    }
                }
                finally
                {
                    foreach (var (otherState, otherUnit) in extraPins) otherState.Index.Unpin(otherUnit);
                }
            }
            finally
            {
                primaryState.Index.Unpin(pinnedHeld);
            }
            if (fallbackWithoutDisk) break;
        }
        if (fallbackWithoutDisk)
            return ApplyWithoutDiskCopy(bucket, scope, conns, project, dataset, key, snapshot);
        // Exhausted 3 version-move tries: non-hydrate dropped (droppedAt), hydrate kept in overlay (no evicted).
        DropNonHydrateRaisingDroppedAt(bucket, scope, snapshot);
        return "exhausted-tries";
    }

    private string ApplyWithoutDiskCopy(PendingDatasetBucket bucket, IndexStoreScope? scope, List<State> conns,
        string project, string dataset, string key, List<PendingDetailItem> snapshot)
    {
        var slotListing = Store.GetSlotListing(scope, IndexUnitKind.Dataset, project, dataset);
        var anyUpdated = false;
        var allHydrateConnectionsUpdated = true;
        var hydratedConns = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in snapshot)
            if (s.IsHydrate && s.HydrateConnectionIds is { Count: > 0 } cids)
                foreach (var cid in cids) hydratedConns.Add(cid);
        var updatedConns = new HashSet<string>(StringComparer.Ordinal);
        long maxFetchAll = 0;
        foreach (var s in snapshot)
            if (s.Detail.DetailFetch > maxFetchAll) maxFetchAll = s.Detail.DetailFetch;

        // Visit each connection ONE AT A TIME (never nest two State.Gates).
        foreach (var state in conns)
        {
            DatabaseIndex? held;
            bool definitions, discovered, canApply;
            lock (state.Gate)
            {
                if (state.Closed || state.Building || state.Saved.ContainsKey(key) || state.Stale.ContainsKey((project, dataset)))
                    continue;
                held = state.Index.GetAndPin(key);
                definitions = state.Definitions;
                discovered = state.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
                canApply = held is not null;
            }
            if (!canApply || held is null) continue;
            try
            {
                if (held.ChildrenLeftOut)
                {
                    MarkCutUnitKeepHydrate(bucket, scope, snapshot);
                    allHydrateConnectionsUpdated = false;
                    continue;
                }
                if (!held.FullyHot)
                {
                    // No disk copy and unit is not fully hot: record copy droppedAt without rebuilding from partial unit.
                    Store.RaiseCopyDroppedAt(held, maxFetchAll);
                    allHydrateConnectionsUpdated = false;
                    continue;
                }
                EnsureNotPartialForRebuild(held, "ApplyWithoutDiskCopy");
                var (built, maxFetch, changed, recreated) = BuildMergedDataset(state, held, project, dataset, snapshot, definitions, slotListing, discovered, credit: held);
                if (recreated is { Count: > 0 }) MarkRecreatedHydrates(state, bucket, project, dataset, recreated);
                if (!changed)
                {
                    if (built is not null) state.Index.Abandon(built);
                    updatedConns.Add(state.Connection);
                    continue;
                }
                if (built is null)
                {
                    Store.RaiseCopyDroppedAt(held, maxFetchAll);
                    Store.RaiseAppliedInMemory(scope, IndexUnitKind.Dataset, project, dataset, maxFetchAll);
                    allHydrateConnectionsUpdated = false;
                    continue;
                }
                var committed = false;
                lock (state.Gate)
                {
                    if (!state.Closed && !state.Building && ReferenceEquals(state.Index.Get(key), held) && !state.Stale.ContainsKey((project, dataset)))
                    {
                        built.Sync = held.Sync;
                        built.StaleSeen = held.StaleSeen;
                        built.BuiltOn = held.VersionCell;
                        built.BuiltByNumber = held.BuiltByNumber;
                        built.AppliedNumber = Math.Max(held.AppliedNumber, maxFetch);
                        built.SaveWhenHeld = held.SaveWhenHeld && Store.Saves;
                        Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                        Store.RaiseCopyApplied(built, built.AppliedNumber);
                        built.RefreshStub();
                        state.Index.Put(built);
                        committed = true;
                    }
                }
                if (committed)
                {
                    anyUpdated = true;
                    updatedConns.Add(state.Connection);
                    if (maxFetch > 0) Store.RaiseAppliedInMemory(scope, IndexUnitKind.Dataset, project, dataset, maxFetch);
                }
                else
                {
                    state.Index.Abandon(built);
                    allHydrateConnectionsUpdated = false;
                }
            }
            finally { state.Index.Unpin(held); }
        }

        foreach (var hc in hydratedConns)
            if (!updatedConns.Contains(hc)) allHydrateConnectionsUpdated = false;

        if (anyUpdated)
        {
            Interlocked.Increment(ref objectsRefreshed);
            Changed();
        }
        DropMatchedItems(bucket, snapshot, hydrateToo: allHydrateConnectionsUpdated);
        return anyUpdated ? "in-memory" : "no-disk-noop";
    }

    private (DatabaseIndex? Built, long MaxFetch, bool Changed, HashSet<(string Kind, string Name)>? Recreated) BuildMergedDataset(
        State state, DatabaseIndex baseCopy, string project, string dataset, List<PendingDetailItem> items, bool definitions, long slotListing, bool discovered, DatabaseIndex? credit)
    {
        var entries = EntriesOf(baseCopy, definitions);
        var byKey = new Dictionary<(string Kind, string Name), int>(entries.Count);
        for (var i = 0; i < entries.Count; i++)
            byKey[(entries[i].Kind, entries[i].Name)] = i;

        var changed = false;
        long maxFetch = 0;
        HashSet<(string Kind, string Name)>? recreated = null;
        var effectiveDroppedAt = Store.GetEffectiveDroppedAt(state.Index.Sink?.Scope, IndexUnitKind.Dataset, baseCopy);

        foreach (var item in items)
        {
            if (item.Detail.DetailFetch > maxFetch) maxFetch = item.Detail.DetailFetch;
            var objKey = (item.Kind, item.Name);
            if (byKey.TryGetValue(objKey, out var at))
            {
                var existing = entries[at];
                // Re-created object check by creation time.
                if (item.Created != 0 && existing.Created != 0 && item.Created != existing.Created)
                {
                    if (item.IsHydrate && item.Created > existing.Created)
                    {
                        (recreated ??= []).Add(objKey);
                    }
                    // Otherwise mismatched creation time is dropped (does not overwrite).
                    continue;
                }
                var merged = MergeDetailsNewerWins(existing.Detail, item.Detail);
                if (merged is null) continue;
                // Check digest when existing is whole, not stale, not unconfirmed, definitions setting matches, and droppedAt == 0.
                if (effectiveDroppedAt == 0 && baseCopy.DefinitionsLeftOut != definitions
                    && existing.Detail is { Carried: false, Stale: false, Unconfirmed: false, PutBack: false } had
                    && merged.Unconfirmed == had.Unconfirmed && merged.PutBack == had.PutBack
                    && BigQueryEntries.DetailsDigest(had, definitions, Limits.DefinitionChars)
                        == BigQueryEntries.DetailsDigest(merged, definitions, Limits.DefinitionChars))
                    continue;
                entries[at] = existing with
                {
                    Detail = merged,
                    Modified = existing.Kind == "bqRoutine" ? merged.Modified ?? existing.Modified : existing.Modified,
                    Unconfirmed = merged.Unconfirmed,
                    PutBack = merged.PutBack
                };
                changed = true;
            }
            else if (slotListing < item.Detail.DetailFetch && !LeftOutShortLived(item.Detail))
            {
                // Object not yet in committed listing, fetched after the listing: add it, unless it is a short-lived table the
                // listing would leave out.
                entries.Add(new BigQueryEntry(item.Kind, item.Folder, item.Subtype, item.Name, item.Created, item.Modified, Detail: item.Detail));
                byKey[objKey] = entries.Count - 1;
                changed = true;
            }
        }

        if (!changed) return (null, maxFetch, false, recreated);

        var detailsFloor = BigQueryDetailsFloor(discovered, baseCopy.Detailed);
        var newDetailsFloor = BigQueryDetailsFloor(discovered, holds: false);
        var heldDetailKeys = baseCopy.Detailed && newDetailsFloor > detailsFloor ? BigQueryEntries.HeldDetailKeys(baseCopy) : null;
        var built = new BigQueryReader(Limits, pool, credit, BigQueryNamesFloor, detailsFloor, newDetailsFloor: newDetailsFloor, heldDetailKeys: heldDetailKeys)
            .Read(project, dataset, entries, children: true, definitions: definitions);
        return (built, maxFetch, true, recreated);
    }

    private void MarkRecreatedHydrates(State state, PendingDatasetBucket bucket, string project, string dataset, HashSet<(string Kind, string Name)> recreated)
    {
        lock (pendingDetailsGate)
        {
            foreach (var objKey in recreated)
                if (bucket.Items.TryGetValue(objKey, out var item)) item.WaitRelist = true;
        }
        MarkRelist(state, project, dataset);
    }

    private bool HasRunnableItems(PendingDatasetBucket bucket)
    {
        lock (pendingDetailsGate)
            return bucket.Items.Values.Any(item => !item.WaitRelist && !item.WaitMark && !item.KeepOnCut);
    }

    private List<PendingDetailItem> SnapshotRunnableItems(PendingDatasetBucket bucket)
    {
        lock (pendingDetailsGate)
            return [.. bucket.Items.Values.Where(item => !item.WaitRelist && !item.WaitMark && !item.KeepOnCut)];
    }

    private void DropMarkedAndPark(PendingDatasetBucket bucket, List<PendingDetailItem> snapshot, long lastMark)
    {
        lock (pendingDetailsGate)
        {
            foreach (var s in snapshot)
            {
                if (!bucket.Items.TryGetValue((s.Kind, s.Name), out var cur)) continue;
                if (cur.Detail.DetailFetch > 0 && cur.Detail.DetailFetch <= lastMark)
                    RemovePendingItemLocked(bucket, (s.Kind, s.Name), cur);
                else
                    cur.WaitMark = true;
            }
        }
    }

    private void MarkCutUnitKeepHydrate(PendingDatasetBucket bucket, IndexStoreScope? scope, List<PendingDetailItem> snapshot)
    {
        long droppedFetch = 0;
        lock (pendingDetailsGate)
        {
            foreach (var s in snapshot)
            {
                if (!bucket.Items.TryGetValue((s.Kind, s.Name), out var cur)) continue;
                if (cur.IsHydrate) cur.KeepOnCut = true;
                else
                {
                    if (cur.Detail.DetailFetch > droppedFetch) droppedFetch = cur.Detail.DetailFetch;
                    RemovePendingItemLocked(bucket, (s.Kind, s.Name), cur);
                }
            }
        }
        if (droppedFetch > 0) Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, bucket.Project, bucket.Dataset, droppedFetch);
    }

    private void DropNonHydrateRaisingDroppedAt(PendingDatasetBucket bucket, IndexStoreScope? scope, List<PendingDetailItem> snapshot)
    {
        long droppedFetch = 0;
        lock (pendingDetailsGate)
        {
            foreach (var s in snapshot)
            {
                if (!bucket.Items.TryGetValue((s.Kind, s.Name), out var cur) || cur.IsHydrate) continue;
                if (cur.Detail.DetailFetch > droppedFetch) droppedFetch = cur.Detail.DetailFetch;
                RemovePendingItemLocked(bucket, (s.Kind, s.Name), cur);
            }
        }
        if (droppedFetch > 0) Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, bucket.Project, bucket.Dataset, droppedFetch);
    }

    private void DropMatchedItems(PendingDatasetBucket bucket, List<PendingDetailItem> snapshot, bool hydrateToo, HashSet<(string Kind, string Name)>? skipRecreated = null)
    {
        lock (pendingDetailsGate)
        {
            foreach (var s in snapshot)
            {
                var key = (s.Kind, s.Name);
                if (skipRecreated is not null && skipRecreated.Contains(key)) continue;
                if (!bucket.Items.TryGetValue(key, out var cur)) continue;
                if (!hydrateToo && cur.IsHydrate) continue;
                // Only drop if no newer detail replaced it while the job ran!
                if (cur.Detail.DetailFetch <= s.Detail.DetailFetch)
                    RemovePendingItemLocked(bucket, key, cur);
            }
        }
    }

    private void DropBucketItems(PendingDatasetBucket bucket, bool hydrateToo, bool raiseDroppedAt)
    {
        long maxFetch = 0;
        IndexStoreScope? scope;
        lock (pendingDetailsGate)
        {
            scope = bucket.Scope;
            foreach (var (key, item) in bucket.Items.ToList())
            {
                if (!hydrateToo && item.IsHydrate) continue;
                if (item.Detail.DetailFetch > maxFetch) maxFetch = item.Detail.DetailFetch;
                RemovePendingItemLocked(bucket, key, item);
            }
        }
        if (raiseDroppedAt && maxFetch > 0)
            Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, bucket.Project, bucket.Dataset, maxFetch);
    }

    /// <summary>Called off-gate when any unit save commits or moves the slot: drops pending details now covered on disk, checks
    /// kept hydrate entries against <c>ChildrenLeftOut</c> cut-read commits, and wakes parked mark/relist/hydrate items.</summary>
    private void OnUnitCommitted(IndexCommitNotice notice)
    {
        if (notice.Kind != IndexUnitKind.Dataset || notice.Dataset is not { } dataset) return;
        var scopeHex = notice.Scope.SeedHex;
        var bucketKey = (scopeHex, notice.Database, dataset);
        var wakeApply = false;
        long cutDroppedAt = 0;
        long hydrateExitDroppedAt = 0;
        List<(string ConnectionId, string Project, string Dataset, string Name)>? evictedHydrates = null;

        // Read slot mark OUTSIDE pendingDetailsGate (strict lock order: never acquire IndexStore.gate under pendingDetailsGate).
        var lastMark = Store.GetSlotLastMark(notice.Scope, IndexUnitKind.Dataset, notice.Database, dataset);
        var read = notice.Read;
        var isCutCommit = read is { ChildrenLeftOut: true };
        var builtBy = read?.BuiltByNumber ?? 0;
        var freshWhole = read is { FreshWholeRead: true };
        var readDefs = read is not null && !read.DefinitionsLeftOut;
        // Lease Names once outside pendingDetailsGate so we read consistent Table/Facts safely even under concurrent eviction.
        using var readLease = read is not null && !read.StubOnly ? read.Lease(IndexLedgerTier.Names) : null;
        var leasedTable = readLease is not null && (readLease.Hot & IndexLedgerTier.Names) != 0 ? readLease.Table : null;
        var leasedFacts = leasedTable is not null ? readLease!.Facts : null;

        lock (pendingDetailsGate)
        {
            if (!pendingDatasets.TryGetValue(bucketKey, out var bucket) || bucket.Items.Count == 0) return;

            foreach (var (objKey, item) in bucket.Items.ToList())
            {
                // Wake WaitMark items once listing rose above mark.
                if (item.WaitMark && notice.ListingSeq > lastMark)
                {
                    item.WaitMark = false;
                    wakeApply = true;
                }
                // Wake WaitRelist items once a listing committed.
                if (item.WaitRelist && notice.ListingSeq > 0)
                {
                    item.WaitRelist = false;
                    wakeApply = true;
                }

                if (isCutCommit)
                {
                    if (!item.IsHydrate)
                    {
                        if (item.Detail.DetailFetch > cutDroppedAt) cutDroppedAt = item.Detail.DetailFetch;
                        RemovePendingItemLocked(bucket, objKey, item);
                        continue;
                    }
                    // Kept hydrate detail on a ChildrenLeftOut cut read: stays if object still exists with matching creation time
                    // (or if missing only because listingSeq <= detailFetch); exits on drop/recreate (emitting evicted) or newer digest mismatch.
                    if (leasedTable is not null)
                    {
                        var foundAt = FindTopLevelEntry(leasedTable, item.Name, item.Kind == "bqRoutine");
                        var fact = foundAt >= 0 ? leasedFacts?.Of(foundAt) : null;
                        if (foundAt < 0)
                        {
                            if (notice.ListingSeq > item.Detail.DetailFetch)
                            {
                                if (item.Detail.DetailFetch > hydrateExitDroppedAt) hydrateExitDroppedAt = item.Detail.DetailFetch;
                                RemovePendingItemLocked(bucket, objKey, item);
                                if (item.HydrateConnectionIds is { Count: > 0 } cids)
                                    foreach (var cid in cids)
                                        (evictedHydrates ??= []).Add((cid, notice.Database, dataset, item.Name));
                            }
                            else item.KeepOnCut = true;
                        }
                        else if (item.Created != 0 && fact is { Created: > 0 } f && f.Created != item.Created)
                        {
                            if (item.Detail.DetailFetch > hydrateExitDroppedAt) hydrateExitDroppedAt = item.Detail.DetailFetch;
                            RemovePendingItemLocked(bucket, objKey, item);
                            if (item.HydrateConnectionIds is { Count: > 0 } cids)
                                foreach (var cid in cids)
                                    (evictedHydrates ??= []).Add((cid, notice.Database, dataset, item.Name));
                        }
                        else if (fact is { Detailed: true, Whole: true, Stale: false, Unconfirmed: false } fw
                            && fw.DetailFetch > item.Detail.DetailFetch
                            && fw.Digest != 0
                            && fw.Digest != BigQueryEntries.DetailsDigest(item.Detail, readDefs, Limits.DefinitionChars))
                        {
                            if (item.Detail.DetailFetch > hydrateExitDroppedAt) hydrateExitDroppedAt = item.Detail.DetailFetch;
                            RemovePendingItemLocked(bucket, objKey, item);
                            if (item.HydrateConnectionIds is { Count: > 0 } cids)
                                foreach (var cid in cids)
                                    (evictedHydrates ??= []).Add((cid, notice.Database, dataset, item.Name));
                        }
                        else
                        {
                            item.KeepOnCut = true;
                        }
                    }
                    continue;
                }

                // Normal (non-cut) commit: clear KeepOnCut so kept hydrate can merge if not already covered.
                if (item.KeepOnCut)
                {
                    item.KeepOnCut = false;
                    wakeApply = true;
                }

                // Dropped once saved: fresh whole read numbered above detailFetch, OR per-object DetailFetch covered on this read,
                // OR object dropped by a listing newer than detailFetch. Never drop unrelated objects via dataset-wide notice.Applied.
                if (freshWhole && builtBy >= item.Detail.DetailFetch)
                {
                    RemovePendingItemLocked(bucket, objKey, item);
                }
                else if (leasedTable is not null && item.Detail.DetailFetch > 0)
                {
                    var foundAt = FindTopLevelEntry(leasedTable, item.Name, item.Kind == "bqRoutine");
                    var fact = foundAt >= 0 ? leasedFacts?.Of(foundAt) : null;
                    if (foundAt >= 0 && fact is { Detailed: true } factVal && factVal.DetailFetch >= item.Detail.DetailFetch)
                    {
                        RemovePendingItemLocked(bucket, objKey, item);
                    }
                    else if (foundAt < 0 && notice.ListingSeq > item.Detail.DetailFetch)
                    {
                        RemovePendingItemLocked(bucket, objKey, item);
                        if (item.IsHydrate && item.HydrateConnectionIds is { Count: > 0 } cids)
                            foreach (var cid in cids)
                                (evictedHydrates ??= []).Add((cid, notice.Database, dataset, item.Name));
                    }
                }
            }
        }

        if (cutDroppedAt > 0)
            Store.RaiseDroppedAt(notice.Scope, IndexUnitKind.Dataset, notice.Database, dataset, cutDroppedAt);
        if (hydrateExitDroppedAt > 0)
        {
            Store.RaiseDroppedAt(notice.Scope, IndexUnitKind.Dataset, notice.Database, dataset, hydrateExitDroppedAt);
            RaiseOwnDroppedAtAndAppliedOnHeldCopies(notice.Scope, scopeHex, notice.Database, dataset, hydrateExitDroppedAt);
        }

        if (evictedHydrates is not null)
        {
            foreach (var group in evictedHydrates.GroupBy(x => x.ConnectionId, StringComparer.Ordinal))
            {
                var targets = group.Select(x => (x.Project, x.Dataset, x.Name)).ToList();
                IndexChanges?.Evicted(group.Key, targets, truncated: false);
                HydratedEvicted?.Invoke(group.Key, targets, false);
            }
        }

        if (wakeApply) TriggerDeferredHydrateApply(scopeHex, notice.Database, dataset, includeAllRunnable: true);
    }

    /// <summary>Called when a BigQuery unit is DDL-marked: drops pending details with <c>detailFetch &lt;= mark</c> (hydrate included, no evicted).</summary>
    internal void OnUnitMarkedPending(IndexStoreScope? scope, string project, string dataset, long markSeq)
    {
        if (markSeq <= 0) return;
        var scopeHex = scope?.SeedHex ?? "";
        lock (pendingDetailsGate)
        {
            if (!pendingDatasets.TryGetValue((scopeHex, project, dataset), out var bucket)) return;
            foreach (var (objKey, item) in bucket.Items.ToList())
                if (item.Detail.DetailFetch > 0 && item.Detail.DetailFetch <= markSeq)
                    RemovePendingItemLocked(bucket, objKey, item);
        }
    }

    /// <summary>Called when the store is cleared: drops pending details immediately without raising <c>droppedAt</c>.</summary>
    internal void ClearPendingDetailsOnStoreClear()
    {
        lock (pendingDetailsGate)
        {
            foreach (var bucket in pendingDatasets.Values)
            {
                bucket.Timer?.Dispose();
                bucket.HydrateRetryTimer?.Dispose();
            }
            pendingDatasets.Clear();
            pendingTotalObjects = 0;
            pendingTotalBytes = 0;
            pendingHydrateObjects = 0;
            pendingHydrateBytes = 0;
        }
    }

    /// <summary>Called from <see cref="Forget"/> when a connection closes: exits kept hydrate entries owned by that connection
    /// (raising <c>droppedAt</c>), and if no other connection remains for its scope, drops remaining non-hydrate entries raising <c>droppedAt</c>.</summary>
    private void CleanupPendingDetailsOnForget(string connectionId, State closedState)
    {
        var scope = closedState.Index.Sink?.Scope;
        var scopeHex = scope?.SeedHex ?? "";
        var hasOtherConnections = ConnectionsOfScope(scopeHex).Count > 0;
        List<(IndexStoreScope? Scope, string ScopeHex, string Project, string Dataset, long MaxFetch, bool WasHydrate)>? raised = null;

        lock (pendingDetailsGate)
        {
            foreach (var bucket in pendingDatasets.Values.ToList())
            {
                if (!string.Equals(bucket.ScopeHex, scopeHex, StringComparison.Ordinal)) continue;
                long maxDrop = 0;
                var hadHydrateExit = false;
                foreach (var (objKey, item) in bucket.Items.ToList())
                {
                    var dropItem = !hasOtherConnections;
                    if (!dropItem && item.IsHydrate && item.HydrateConnectionIds is { } cids && cids.Remove(connectionId))
                        dropItem = cids.Count == 0;
                    if (dropItem)
                    {
                        if (item.Detail.DetailFetch > maxDrop) maxDrop = item.Detail.DetailFetch;
                        if (item.IsHydrate) hadHydrateExit = true;
                        RemovePendingItemLocked(bucket, objKey, item);
                    }
                }
                if (maxDrop > 0) (raised ??= []).Add((bucket.Scope, bucket.ScopeHex, bucket.Project, bucket.Dataset, maxDrop, hadHydrateExit));
            }
        }
        if (raised is not null)
        {
            foreach (var r in raised)
            {
                Store.RaiseDroppedAt(r.Scope, IndexUnitKind.Dataset, r.Project, r.Dataset, r.MaxFetch);
                if (r.WasHydrate) RaiseOwnDroppedAtAndAppliedOnHeldCopies(r.Scope, r.ScopeHex, r.Project, r.Dataset, r.MaxFetch);
            }
        }
    }

    /// <summary>Cancels all pending-details timers during <see cref="Dispose"/>.</summary>
    private void DisposePendingDetails()
    {
        ClearPendingDetailsOnStoreClear();
    }

    /// <summary>
    /// Off-writer-thread handler for <see cref="IndexStore.DeferMergeBelowApplied"/>: when a slower BigQuery save arrives
    /// behind <c>slot.Applied</c>, runs asynchronously with admission reservation and the unit write turn, merges newer
    /// per-object details from disk (or held copy) into <c>slower</c>, saves under turn, and replaces <c>slower</c> on any
    /// connection holding it so its held copy stays current and evictable (zero budget/pool leaks).
    /// </summary>
    private void OnDeferMergeBelowApplied(IndexBelowAppliedNotice notice)
    {
        if (Volatile.Read(ref disposedService) != 0) return;
        var task = Task.Run(async () =>
        {
            try { await MergeBelowAppliedAsync(notice).ConfigureAwait(false); }
            catch (Exception) { }
        });
        activeApplyTasks[task] = 0;
        _ = task.ContinueWith(t => activeApplyTasks.TryRemove(t, out _), TaskScheduler.Default);
    }

    private async Task MergeBelowAppliedAsync(IndexBelowAppliedNotice notice)
    {
        var slower = notice.Slower;
        if (slower.Dataset is not { } dataset || slower.ChildrenLeftOut) return;
        var scope = notice.Scope;
        var project = slower.Database;
        var key = project + "\u0001" + dataset;
        var conns = ConnectionsOfScope(scope.SeedHex);
        if (conns.Count == 0) return;
        var definitions = !slower.DefinitionsLeftOut;

        // Pin slower on any connection still holding it so it cannot be evicted while we read/merge it.
        var pinnedConns = new List<(State State, DatabaseIndex Unit)>();
        try
        {
            foreach (var c in conns)
            {
                lock (c.Gate)
                {
                    if (!c.Closed && ReferenceEquals(c.Index.Get(key), slower) && c.Index.GetAndPin(key) is { } p)
                        pinnedConns.Add((c, p));
                }
            }
            // Abort if no connection still holds slower (already replaced or closed).
            if (pinnedConns.Count == 0) return;
            var primaryState = pinnedConns[0].State;
            bool discovered;
            lock (primaryState.Gate)
            {
                if (primaryState.Closed) return;
                discovered = primaryState.DiscoveredProjects.Contains(project, StringComparer.Ordinal);
            }
            using var slowerLease = slower.Lease();
            if (!slower.FullyHot
                || (slowerLease.Hot & (IndexLedgerTier.Names | IndexLedgerTier.Children)) != (IndexLedgerTier.Names | IndexLedgerTier.Children)
                || slowerLease.Table.ChildrenCold
                || (slower.Tiered && !slower.DefinitionsLeftOut && ((slowerLease.Hot & IndexLedgerTier.Definitions) == 0 || slowerLease.Table.DefinitionsCold)))
                return;

            var currentSaved = Store.Saves ? Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background) : null;
            var estimate = currentSaved is not null
                ? Math.Max(currentSaved.Summary.RawBytes.Sum(), currentSaved.Summary.NamesBytes)
                : slower.Bytes;
            var reservation = estimate > 0
                ? await admission.ReserveAsync(estimate, Limits.Shares.HeldBack, IndexAdmissionPriority.Background, TimeSpan.FromSeconds(5), CancellationToken.None).ConfigureAwait(false)
                : IndexReservation.Empty;
            if (reservation is null)
            {
                Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, project, dataset, Math.Max(notice.SlotApplied, slower.AppliedNumber));
                return;
            }
            try
            {
                using var turn = await Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, project, dataset, CancellationToken.None).ConfigureAwait(false);
                var slotVersion = Store.GetSlotVersion(scope, IndexUnitKind.Dataset, project, dataset);
                var slotListing = Store.GetSlotListing(scope, IndexUnitKind.Dataset, project, dataset);
                var slotApplied = Store.GetSlotApplied(scope, IndexUnitKind.Dataset, project, dataset);
                var lastMark = Store.GetSlotLastMark(scope, IndexUnitKind.Dataset, project, dataset);
                var slowerNumber = slower.StaleSeen != long.MaxValue ? slower.StaleSeen : slower.BuiltByNumber;
                // Never overwrite a newer listing or a DDL mark with a slower/older read (including pre-configure number-0 reads).
                if (slotListing > slowerNumber || (lastMark > 0 && slowerNumber <= lastMark))
                    return;
                currentSaved = Store.Saves ? Store.Find(scope, IndexUnitKind.Dataset, project, dataset, IndexDbPool.Background) : null;
                DatabaseIndex? currentCopy = null;
                var loadedTemp = false;
                if (currentSaved is not null)
                {
                    var loaded = Store.Load(currentSaved, primaryState.Index, Limits, pool, credit: null, children: true, discovered: discovered,
                        childrenFallback: false, token: CancellationToken.None, readerPool: IndexDbPool.Background, reservation: reservation, applyBigQueryFloors: BigQueryFloorsActive);
                    if (loaded.Value is { } diskCopy)
                    {
                        currentCopy = diskCopy;
                        loadedTemp = true;
                    }
                }
                reservation.Dispose();
                if (currentCopy is null || currentCopy.ChildrenLeftOut || !currentCopy.FullyHot)
                {
                    if (loadedTemp && currentCopy is not null) primaryState.Index.Abandon(currentCopy);
                    Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, project, dataset, Math.Max(slotApplied, slower.AppliedNumber));
                    return;
                }

                DatabaseIndex? built = null;
                try
                {
                    EnsureNotPartialForRebuild(currentCopy, "MergeBelowAppliedAsync");
                    EnsureNotPartialForRebuild(slower, "MergeBelowAppliedAsync");
                    var currentKnown = BigQueryEntries.Known(currentCopy, definitions, carry: true);
                    var entries = EntriesOf(slower, definitions);
                    long maxFetch = slower.AppliedNumber;
                    for (var i = 0; i < entries.Count; i++)
                    {
                        var entry = entries[i];
                        if (!currentKnown.TryGetValue(BigQueryEntries.Key(entry), out var cur)) continue;
                        if (cur.Created != 0 && entry.Created != 0 && cur.Created != entry.Created) continue;
                        var merged = MergeDetailsNewerWins(entry.Detail, cur.Detail);
                        if (merged is not null && !ReferenceEquals(merged, entry.Detail))
                        {
                            entries[i] = entry with { Detail = merged, Unconfirmed = merged.Unconfirmed, PutBack = merged.PutBack };
                            if (merged.DetailFetch > maxFetch) maxFetch = merged.DetailFetch;
                        }
                    }
                    built = new BigQueryReader(Limits, pool, slower, BigQueryNamesFloor, BigQueryDetailsFloor(discovered, slower.Detailed))
                        .Read(project, dataset, entries, children: true, definitions: definitions);
                    if (built is null)
                    {
                        Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, project, dataset, Math.Max(slotApplied, maxFetch));
                        return;
                    }
                    built.Sync = slower.Sync;
                    built.StaleSeen = slower.StaleSeen;
                    // Base strictly on slotVersion (never inherit slower.BuiltOn which points at the pre-Apply version and would reject with VersionMoved).
                    built.BuiltOn = null;
                    built.BuiltOnVersion = slotVersion;
                    built.BuiltByNumber = slower.BuiltByNumber;
                    built.AppliedNumber = Math.Max(slotApplied, maxFetch);
                    built.ClearsDroppedAt = slower.ClearsDroppedAt;
                    built.FreshWholeRead = slower.FreshWholeRead;
                    built.PendingPass2 = slower.PendingPass2;
                    built.IsPass1 = slower.IsPass1;
                    built.SaveWhenHeld = false;
                    Store.SetCopyBuiltBy(built, built.BuiltByNumber);
                    Store.RaiseCopyApplied(built, built.AppliedNumber);
                    built.RefreshStub();
                }
                finally
                {
                    if (loadedTemp) primaryState.Index.Abandon(currentCopy);
                }

                var outcome = await Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built, turn, CancellationToken.None).ConfigureAwait(false);
                if (outcome == ApplySaveOutcome.Committed)
                {
                    var placed = false;
                    foreach (var (c, _) in pinnedConns)
                    {
                        lock (c.Gate)
                        {
                            if (!c.Closed && ReferenceEquals(c.Index.Get(key), slower) && !placed)
                            {
                                built.SaveWhenHeld = false;
                                c.Index.Put(built);
                                placed = true;
                            }
                        }
                    }
                    if (!placed) primaryState.Index.Abandon(built);
                }
                else
                {
                    primaryState.Index.Abandon(built);
                    if (outcome != ApplySaveOutcome.FencedByClear)
                        Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, project, dataset, Math.Max(slotApplied, built.AppliedNumber));
                }
            }
            finally
            {
                reservation.Dispose();
            }
        }
        finally
        {
            foreach (var (c, p) in pinnedConns) c.Index.Unpin(p);
        }
    }

    /// <summary>
    /// Pre-read merge for <see cref="Hold"/> (docs/search-index.md, Work that needs a cold part -> Hold):
    /// captures <paramref name="mergeStamp"/> and <paramref name="mergedRef"/> from the currently held copy under
    /// <c>state.Gate</c> and merges newer details from the held copy's hot table/facts, its moved details, and the pending
    /// details set into <paramref name="entries"/> before <see cref="BigQueryReader.Read"/> runs.
    /// </summary>
    private IReadOnlyList<BigQueryEntry> MergePendingIntoHoldEntries(State state, string project, string dataset,
        IReadOnlyList<BigQueryEntry> entries, bool definitions, DatabaseIndex? old, long passMinFetch, out long mergeStamp, out DatabaseIndex? mergedRef)
    {
        var scope = state.Index.Sink?.Scope;
        var scopeHex = scope?.SeedHex ?? "";
        var key = project + "\u0001" + dataset;

        DatabaseIndex? pinnedLive = null;
        DatabaseIndex? live;
        lock (state.Gate)
        {
            if (state.Closed) live = old;
            else
            {
                var cur = state.Index.Get(key);
                if (ReferenceEquals(cur, old)) live = old;
                else
                {
                    pinnedLive = state.Index.GetAndPin(key);
                    live = pinnedLive ?? old;
                }
            }
            mergeStamp = live?.ChangeStamp ?? 0;
            mergedRef = live;
        }
        try
        {
            Dictionary<(string Kind, string Name), BigQueryDetail>? pendingForDs = null;
            lock (pendingDetailsGate)
            {
                if (pendingDatasets.TryGetValue((scopeHex, project, dataset), out var bucket) && bucket.Items.Count > 0)
                {
                    pendingForDs = new Dictionary<(string, string), BigQueryDetail>(bucket.Items.Count);
                    foreach (var (k, v) in bucket.Items)
                        if (!v.WaitRelist && !v.WaitMark) pendingForDs[k] = v.Detail;
                }
            }
            var movedOnLive = live?.SnapshotMovedDetails();
            Dictionary<(string Kind, string Name), (long Created, long? Modified, BigQueryDetail Detail)>? hotLiveKnown = null;
            if (live is { FullyHot: true, ChildrenLeftOut: false, Detailed: true } && passMinFetch > 0)
            {
                using var lease = live.Lease();
                if ((lease.Hot & (IndexLedgerTier.Names | IndexLedgerTier.Children)) == (IndexLedgerTier.Names | IndexLedgerTier.Children)
                    && !lease.Table.ChildrenCold)
                    hotLiveKnown = BigQueryEntries.Known(live, definitions, carry: false);
            }
            if ((pendingForDs is null || pendingForDs.Count == 0)
                && (movedOnLive is null || movedOnLive.Count == 0)
                && (hotLiveKnown is null || hotLiveKnown.Count == 0))
                return entries;

            var copy = entries.ToArray();
            var touched = false;
            Dictionary<(string Kind, string Name), BigQueryDetail>? movedMap = null;
            if (movedOnLive is { Count: > 0 })
            {
                movedMap = new Dictionary<(string, string), BigQueryDetail>(movedOnLive.Count);
                foreach (var (k, n, d, _, _) in movedOnLive) movedMap[(k, n)] = d;
            }

            for (var i = 0; i < copy.Length; i++)
            {
                var entry = copy[i];
                var objKey = (entry.Kind, entry.Name);
                var best = entry.Detail;
                var entryFloor = entry.Detail?.DetailFetch ?? (entry.Unconfirmed ? passMinFetch : 0);
                if (hotLiveKnown is not null && hotLiveKnown.TryGetValue(objKey, out var hotItem)
                    && !hotItem.Detail.Carried && !hotItem.Detail.Stale
                    && hotItem.Detail.DetailFetch > Math.Max(passMinFetch, entryFloor))
                {
                    if (hotItem.Created == 0 || entry.Created == 0 || hotItem.Created == entry.Created)
                        best = MergeDetailsNewerWins(best, hotItem.Detail);
                }
                if (movedMap is not null && movedMap.TryGetValue(objKey, out var movedDetail)
                    && movedDetail.DetailFetch > entryFloor)
                {
                    if (movedDetail.Created == 0 || entry.Created == 0 || movedDetail.Created == entry.Created)
                        best = MergeDetailsNewerWins(best, movedDetail);
                }
                if (pendingForDs is not null && pendingForDs.TryGetValue(objKey, out var pendDetail)
                    && pendDetail.DetailFetch > entryFloor)
                {
                    if (pendDetail.Created == 0 || entry.Created == 0 || pendDetail.Created == entry.Created)
                        best = MergeDetailsNewerWins(best, pendDetail);
                }
                if (!ReferenceEquals(best, entry.Detail) && best is not null)
                {
                    copy[i] = entry with { Detail = best, Unconfirmed = best.Unconfirmed, PutBack = best.PutBack };
                    touched = true;
                }
            }
            return touched ? copy : entries;
        }
        finally
        {
            state.Index.Unpin(pinnedLive);
        }
    }

    /// <summary>
    /// Collects moved details under <c>state.Gate</c> right BEFORE <see cref="Hold"/>'s <c>Put(built)</c>: checks both
    /// <paramref name="live"/> and <paramref name="old"/> when either reference or <c>ChangeStamp</c> changed since
    /// <see cref="MergePendingIntoHoldEntries"/>, raises <c>built.AppliedNumber</c> BEFORE <c>Put</c>, and returns moved
    /// details to re-queue (and hydrated targets to emit <c>evicted</c> for) outside <c>state.Gate</c>.
    /// </summary>
    private List<(string Kind, string Name, BigQueryDetail Detail, bool IsHydrate, string[]? HydrateConnectionIds)>? CollectMovedDetailsBeforeHoldPutLocked(
        DatabaseIndex? live, DatabaseIndex? old, DatabaseIndex? mergedRef, long mergeStamp, DatabaseIndex built)
    {
        var movedSources = new List<DatabaseIndex>(2);
        if (live is not null && (!ReferenceEquals(live, mergedRef) || live.ChangeStamp != mergeStamp))
            movedSources.Add(live);
        if (old is not null && !ReferenceEquals(old, live) && (!ReferenceEquals(old, mergedRef) || old.ChangeStamp != mergeStamp))
            movedSources.Add(old);
        if (movedSources.Count == 0) return null;

        List<(string Kind, string Name, BigQueryDetail Detail, bool IsHydrate, string[]? HydrateConnectionIds)>? requeue = null;
        var seen = new HashSet<(string Kind, string Name)>();
        foreach (var src in movedSources)
        {
            var moved = src.SnapshotMovedDetails();
            foreach (var item in moved)
            {
                if (!seen.Add((item.Kind, item.Name))) continue;
                var foundAt = FindTopLevelEntry(built.Table, item.Name, item.Kind == "bqRoutine");
                var builtFact = foundAt >= 0 ? built.Facts?.Of(foundAt) : null;
                var builtFetch = builtFact?.DetailFetch ?? 0;
                if (item.Detail.DetailFetch > builtFetch)
                {
                    (requeue ??= []).Add(item);
                    if (item.Detail.DetailFetch > built.AppliedNumber)
                        built.AppliedNumber = item.Detail.DetailFetch;
                }
            }
        }
        if (requeue is not null && built.AppliedNumber > 0)
            Store.RaiseCopyApplied(built, built.AppliedNumber);
        return requeue;
    }

    /// <summary>
    /// Post-Put race handler for <see cref="Hold"/> (outside <c>state.Gate</c>): re-queues moved details collected before
    /// <c>Put</c> (preserving <c>isHydrate</c> and checking <c>Created</c>) and emits <c>evicted</c> for hydrated targets
    /// among them so hover can hydrate them again before the re-queued <c>Apply</c> lands (plan: Hold).
    /// </summary>
    private void RequeueMovedDetailsAfterHold(State state, string project, string dataset, DatabaseIndex built,
        List<(string Kind, string Name, BigQueryDetail Detail, bool IsHydrate, string[]? HydrateConnectionIds)> moved)
    {
        List<(string ConnectionId, string Project, string Dataset, string Name)>? evicted = null;
        using var builtLease = built.Lease(IndexLedgerTier.Names);
        var builtTable = (builtLease.Hot & IndexLedgerTier.Names) != 0 ? builtLease.Table : null;
        var builtFacts = builtTable is not null ? builtLease.Facts : null;
        foreach (var (kind, name, detail, isHydrate, hydrateCids) in moved)
        {
            var foundAt = builtTable is not null ? FindTopLevelEntry(builtTable, name, kind == "bqRoutine") : -1;
            var builtFact = foundAt >= 0 ? builtFacts?.Of(foundAt) : null;
            var createdMismatch = foundAt >= 0 && detail.Created != 0 && builtFact is { Created: > 0 } bf && bf.Created != detail.Created;
            if (isHydrate)
            {
                if (hydrateCids is { Length: > 0 })
                    foreach (var cid in hydrateCids) (evicted ??= []).Add((cid, project, dataset, name));
                else
                    (evicted ??= []).Add((state.Connection, project, dataset, name));
            }
            if (createdMismatch) continue;
            var folder = kind == "bqRoutine" ? "bqRoutines" : "bqTables";
            var entry = new BigQueryEntry(kind, folder, detail.Subtype, name, detail.Created, detail.Modified, Detail: detail);
            if (isHydrate && hydrateCids is { Length: > 0 })
            {
                foreach (var cid in hydrateCids)
                    EnqueuePendingDetail(state, project, dataset, entry, isHydrate: true, hydrateConnectionId: cid);
            }
            else
            {
                EnqueuePendingDetail(state, project, dataset, entry, isHydrate: isHydrate, hydrateConnectionId: isHydrate ? state.Connection : null);
            }
        }
        if (evicted is not null)
        {
            foreach (var group in evicted.GroupBy(x => x.ConnectionId, StringComparer.Ordinal))
            {
                var targets = group.Select(x => (x.Project, x.Dataset, x.Name)).ToList();
                IndexChanges?.Evicted(group.Key, targets, truncated: false);
                HydratedEvicted?.Invoke(group.Key, targets, false);
            }
        }
    }
}
