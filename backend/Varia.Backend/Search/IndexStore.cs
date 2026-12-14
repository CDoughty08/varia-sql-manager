using System.Buffers.Binary;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;

namespace Varia.Backend.Search;

/// <summary>How the store stands. Only the first two save anything.</summary>
internal enum IndexStoreMode
{
    /// <summary>Blocks are AES-256-GCM under subkeys of the key main holds as safeStorage ciphertext.</summary>
    Encrypted,
    /// <summary>The system has no key store and the user chose to keep the index unencrypted.</summary>
    ClearText,
    /// <summary>Saving is turned off in Options: nothing is saved and what was saved is removed.</summary>
    Disabled,
    /// <summary>The system has no key store and the user did not choose clear text: nothing is saved.</summary>
    NoKeyStore,
    /// <summary>The folder cannot be used (it could not be made, or it is a link): nothing is saved or deleted.</summary>
    Unavailable
}

/// <summary>One saved unit as its sealed header describes it, without its blocks: what a connection learns of its saved index
/// before it loads any of it. <paramref name="Sync"/> is the builder's own bytes (<see cref="DatabaseIndex.Sync"/>); empty when
/// the read that was saved set none, which for a SQL Server unit means nothing says how to check it against the server.</summary>
internal sealed record SavedUnit(IndexUnitKind Kind, string Database, string? Dataset, IndexFileHeader Header, byte[] Sync, long FileBytes, DateTime UsedAt)
{
    /// <summary>The unit id in hex: the store's own key for it.</summary>
    internal string Name { get; init; } = "";
    /// <summary>The unit id (an HMAC under the names key).</summary>
    internal byte[] Identity { get; init; } = [];
    internal byte[] ScopeId { get; init; } = [];
    internal long Epoch { get; init; }
    internal long Generation { get; init; }
    internal long Listing { get; init; }
    internal long Applied { get; init; }
    internal byte[] Salt { get; init; } = [];
    internal IndexUnitSummary Summary { get; init; } = new();
    private byte[]? namesBlock;
    /// <summary>The Names block startup read with the row (one-block Names only), sealed and charged to <see cref="Hold"/>; null when
    /// the load reads it. Handed over once: the load takes it (<see cref="TakeNamesBlock"/>), and a reservation given back drops
    /// it, so no ciphertext outlives its charge (the unit itself stays listed and remembered).</summary>
    internal byte[]? NamesBlock { get => Volatile.Read(ref namesBlock); init => namesBlock = value; }
    internal byte[]? TakeNamesBlock() => Interlocked.Exchange(ref namesBlock, null);
    internal void SetNamesBlock(byte[]? block) => Volatile.Write(ref namesBlock, block);
    private IndexStore.NamesHold? hold;
    /// <summary>The share of startup's names reservation this unit holds until its load begins.</summary>
    internal IndexStore.NamesHold? Hold { get => Volatile.Read(ref hold); init => hold = value; }
    internal void SetHold(IndexStore.NamesHold? next) => Volatile.Write(ref hold, next);
}

/// <summary>What the store's work has come to (the checks read it): never a name or a path.</summary>
internal readonly record struct IndexStoreCounts(long Saved, long Failed, long Deleted, long Skipped, long Sweeps, long Refused = 0, long Damaged = 0,
    long PushedOut = 0, long Expired = 0, long Vacuums = 0);

/// <summary>Off-gate notice that a held unit's disk copy is gone (pushed out by the sweep, a block failing authentication, or
/// a damaged file): delivered after the store's gate is released so the service can map it to held copies without lock inversion.</summary>
internal readonly record struct IndexDiskGoneNotice(IndexStoreScope Scope, IndexUnitKind Kind, string Database, string? Dataset, long MaxGeneration, IndexLeftOutCause Cause);

/// <summary>Off-gate notice that a BigQuery DDL mark landed on a dataset (or whole project when <paramref name="Dataset"/> is
/// null): delivered after both the caller's <c>State.Gate</c> and the store's gate are released.</summary>
internal readonly record struct IndexMarkNotice(IndexStoreScope Scope, string Project, string? Dataset, long Mark);

/// <summary>Off-gate notice that an announced or re-offered save committed for a unit (or an announce found a live generation
/// already on disk): delivered after the store's gate is released with commit-time metadata so secondary connections holding
/// hot copies of the same unit update their <see cref="IndexDiskCopy"/> without reading <see cref="Source"/> off-gate.</summary>
internal readonly record struct IndexUnitSavedNotice(long Epoch, IndexStoreScope Scope, IndexUnitKind Kind, string Database, string? Dataset,
    DatabaseIndex? Source, long Generation, int Version, int KeyGen, long StoredBytes, long SourceNumber,
    int NamesCount, int Count, int Modules, int Cut, bool Detailed, bool ChildrenLeftOut, bool DefinitionsLeftOut, byte[] Sync);

/// <summary>
/// The Search Objects index on disk (docs/object-search.md, Saved index): one SQLite database (<see cref="IndexDb"/>) in the folder
/// main names under the user-data directory, held by one backend at a time (<see cref="IndexDbHost"/>, D18). Main configures it
/// each time a backend starts (explorer.indexStore.configure, which only main sends): the folder, the key, the disk limit, and
/// whether anything is saved at all.
/// <para><b>Units and generations.</b> Each unit (a database's, a server's, Agent's or a BigQuery dataset's read, or the shared
/// resource set) has one <c>units</c> row keyed by an HMAC of its scope and names, and at most one current generation: a
/// number from the backend's counter with its own salt, whose sections (<see cref="IndexUnitCodec"/>) are sealed blocks in
/// <c>unit_names</c>, <c>unit_child_names</c> and <c>parts</c> (<see cref="IndexStoreKeys"/>). A save writes a new generation's
/// blocks in batches, then one swap statement makes it current only while the row still holds the generation the unit's
/// slot expected; the old generation's blocks are deleted afterwards in batches. The in-memory epoch fences every batch and
/// swap: a Clear, a key reset, a mode change or a damaged file ends the epoch, and its writes abandon.</para>
/// <para><b>The unit coordinator.</b> One writing thread saves one unit at a time, below normal priority, so each unit has one
/// write turn. Its slot holds the current generation, the listing number, <c>applied</c>, the last DDL mark's number,
/// <c>droppedAt</c> and the slot's version, seeded from the row. What it accepts is in <see cref="Accept"/>. A save the disk
/// refuses (past the limit, or Names above startup's bound) still moves the slot: the row becomes a hint row (no generation,
/// no blocks) with the numbers and the flag, so an older generation is never left to load.</para>
/// <para><b>Whole units.</b> Until tiers arrive (T-3a-2), callers save and load whole units: <see cref="Load"/> reads a
/// generation's blocks through reader slices and decodes the unit as the read that made it.</para>
/// Nothing here logs: no name, path, key or content leaves through anything but the database itself.
/// </summary>
internal sealed partial class IndexStore : IDisposable
{
    private sealed record Open(string Folder, IndexStoreMode Mode, IndexStoreKeys? Keys, byte[] Key, long LimitBytes, long Epoch)
    {
        public bool Saves => Keys is not null;
        /// <summary>Cause that closed this epoch (recorded on the closing <see cref="Open"/> in <see cref="EndEpochLocked"/>; never mutated by later epochs).</summary>
        public IndexEpochCause EndCause { get; set; }
    }

    /// <summary>Tracks one queued save (or batch) in <see cref="QueuedWriteBytes"/> and invokes its completion callback
    /// (such as releasing the read-alone slot) exactly once when the write finishes, is refused, skipped, replaced, or dropped.</summary>
    private sealed class SaveTracker(IndexStore store, long queueBytes, Action? onComplete)
    {
        private int done;
        public long QueueBytes { get; } = queueBytes;
        public void Complete()
        {
            if (Interlocked.Exchange(ref done, 1) != 0) return;
            if (QueueBytes > 0) Interlocked.Add(ref store.queuedWriteBytes, -QueueBytes);
            onComplete?.Invoke();
            if (QueueBytes > 0) store.WriteQueueChanged?.Invoke();
        }
    }

    private abstract record Work(long Epoch);
    /// <summary>A unit's save. <paramref name="TouchFirst"/>: a shared set this store saved already, which is only marked used,
    /// and saved again when its row has no generation. <paramref name="Number"/> is the read's number (0: taken before the
    /// store was configured), <paramref name="BuiltOn"/> the slot version of the copy it was built on (-1: none).
    /// <paramref name="Extra"/> is streamed directly without copying (K22).
    /// <paramref name="ForceSave"/>: Ctrl+Shift+R or a DDL mark's one read, which retries a flagged unit.
    /// <paramref name="Reoffer"/>: a re-offer (T-3a-2), which preserves recorded <c>used_at</c> and never pushes out held units.
    /// <paramref name="Announced"/>: a fully hot unit announced to a new file (Clear, key reset, mode change, first damaged-file replacement).</summary>
    private sealed record SaveWork(long Epoch, string Name, IndexUnitKind Kind, DatabaseIndex? Read, ResourceSet? Set, byte[] UnitId, byte[] ScopeId, byte[] Sync, ReadOnlyMemory<byte> Extra,
        IndexStoreScope? Scope, long Number, int BuiltOn, bool TouchFirst = false, SaveTracker? Tracker = null, bool ForceSave = false, bool Reoffer = false, bool Announced = false, bool NotifySaved = false,
        UnitWriteTurn? ExternalTurn = null, TaskCompletionSource<ApplySaveOutcome>? Outcome = null) : Work(Epoch);
    /// <summary>A batch of BigQuery pass-1 datasets flushed together with shared block and swap transactions (D14).</summary>
    private sealed record BatchSaveWork(long Epoch, IReadOnlyList<SaveWork> Items, SaveTracker? Tracker = null) : Work(Epoch);
    /// <summary>A whole-store mark after <c>laterOverflow</c> (more marks/drops arrived while store-less than remembered).</summary>
    private sealed record MarkStoreWork(long Epoch, long Mark, int Attempt = 0) : Work(Epoch);
    /// <summary>A unit gone from its source (or a listed unit that no longer matches it): its row and use go.</summary>
    private sealed record DeleteWork(long Epoch, string Name, byte[] UnitId, long Number) : Work(Epoch);
    /// <summary>A DDL mark: the unit's row becomes a hint row carrying the mark's number. <paramref name="Attempt"/> counts the
    /// times its write failed; <paramref name="Carried"/>: a slot's mark carried into a new file (Slots across a new file).</summary>
    private sealed record MarkWork(long Epoch, string Name, byte[] UnitId, byte[] ScopeId, long Mark, int Attempt = 0, bool Carried = false) : Work(Epoch);
    /// <summary>A generation found damaged (a block or header failing authentication, or a clear figure its header contradicts).</summary>
    private sealed record DamageWork(long Epoch, string Name, byte[] UnitId, byte[] ScopeId, long Generation) : Work(Epoch);
    /// <summary>A store just opened: the orphan pass below the counter's value at open, the 30-day removal, the legacy files, the tally.</summary>
    private sealed record OpenWork(long Epoch, long Below) : Work(Epoch);
    private sealed record UseWork(long Epoch) : Work(Epoch);
    /// <summary>Disk limit grew: clear the <c>too_large</c> flag on every row (never <c>names_too_large</c>).</summary>
    private sealed record ClearTooLargeWork(long Epoch) : Work(Epoch);
    /// <summary>An explicit 30-day expiry sweep (for tests).</summary>
    private sealed record SweepWork(long Epoch) : Work(Epoch);

    /// <summary>A unit's slot (Generations): seeded from its row, moved by every save, mark and drop the coordinator takes. A slot
    /// outlives its file (Slots across a new file): an ended epoch keeps its numbers and version, sets it to no generation and no
    /// blocks, and leaves it to be seeded again from the next file's row, taking the higher of each number.</summary>
    private sealed class Slot
    {
        public bool Row;
        public long? Generation;
        public bool HasBlocks;
        public long StoredBytes;
        public long LastBytes;
        public bool TooLarge, NamesTooLarge;
        public long Listing, Applied, LastMark, DroppedAt;
        public int Version;
        /// <summary>Whether a save or sweep currently holds this unit's write turn.</summary>
        public bool TurnHeld;
        /// <summary>Active pins (a save in flight, a sweep transaction) that keep the slot from being trimmed.</summary>
        public int PinCount;
        /// <summary>Seeded from the current file's row; false for a slot carried from an ended epoch, or a mark's placeholder.</summary>
        public bool Seeded;
        /// <summary>The version when the slot last crossed to a new file: versions made before count as none for a number-0 read.</summary>
        public int VersionAt;
        /// <summary>The mark the row held when the slot was seeded (a carried mark the row already holds is not written again).</summary>
        public long SeededMark;
        /// <summary>Unlike DroppedAt, this records only real source deletions, including a queued deletion at damage.</summary>
        public long SourceDroppedAt;
        /// <summary>Only a carried mark written first in an empty slot can receive its matching saved copy.</summary>
        public long CarriedHint;
        /// <summary>A mark-only version has no saved copy to restore if the file changes again.</summary>
        public int LastMarkVersion = -1;
        public bool CanFillCarriedHint => Row && Generation is null && CarriedHint > 0 && LastMark == CarriedHint
            && Listing > LastMark && Listing > SourceDroppedAt && Version == VersionAt + 1;
        /// <summary>The unit's scope id, once a mark has named it (a carried mark's hint row needs it).</summary>
        public byte[]? ScopeId;
        /// <summary>When this unit was last re-offered (ticks from <see cref="Clock"/>; 0: never re-offered in this epoch).</summary>
        public long LastReofferTicks;
        /// <summary>Whether the current stored generation was written by a re-offer: if pushed out, not re-offered again until used.</summary>
        public bool SavedByReoffer;
        /// <summary>Pushed out after a re-offer saved it: suppressed from further re-offers until a use arrives.</summary>
        public bool PushedOutAfterReoffer;
    }

    /// <summary>Per-copy interlocked state held off <see cref="DatabaseIndex"/> (Generations, The unit coordinator): the copy's own
    /// <c>droppedAt</c>, whether its save lost, whether a BigQuery DDL mark marked it, and which store key epoch its version came from.</summary>
    private sealed class CopyMeta
    {
        public long DroppedAt;
        public long BuiltBy;
        public long Applied;
        public int SaveLost;
        public int Marked;
        public int KeyGen;
    }

    private readonly record struct HeldKey(string ScopeHex, IndexUnitKind Kind, string Database, string? Dataset, ResourceKey? Resource);

    /// <summary>A generation's blocks waiting to be deleted, and what they store.</summary>
    private sealed record Pending(byte[] UnitId, long Generation, long Bytes);

    /// <summary>Startup's names reservation for one unit, given back once its load begins (or by <see cref="ReleaseNames"/>).</summary>
    internal sealed class NamesHold(IndexBudget budget, long bytes, IndexNamesCapTracker? namesCap = null, long? capBytes = null)
    {
        private long left = bytes;
        private long capLeft = namesCap is not null ? (capBytes ?? bytes) : 0;
        public long Bytes => Interlocked.Read(ref left);
        public long CapBytes => Interlocked.Read(ref capLeft);
        internal IndexBudget Budget => budget;
        internal long TakeBudgetBytes() => Interlocked.Exchange(ref left, 0);
        internal void ReleaseCap()
        {
            var cap = Interlocked.Exchange(ref capLeft, 0);
            if (cap > 0) namesCap?.ReleaseStartup(cap);
        }
        public void Release()
        {
            var budgetBytes = Interlocked.Exchange(ref left, 0);
            if (budgetBytes > 0) budget.Release(budgetBytes);
            ReleaseCap();
        }
    }

    /// <summary>The most a unit's Names may hold (half the memory limit's maximum): a save above it is refused with names_too_large.</summary>
    public const long DefaultNamesBound = (long)ObjectIndexLimits.MaxMemoryMiB * 1024 * 1024 / 2;
    /// <summary><see cref="DefaultNamesBound"/>; the checks lower it to meet the refusal without 8 GiB of names.</summary>
    internal long NamesBound { get; set; } = DefaultNamesBound;
    /// <summary>How many sealed bytes one block batch writes in one transaction.</summary>
    internal const int BatchBytes = 4 * 1024 * 1024;
    /// <summary>How many rows a deferred delete removes from each table per transaction.</summary>
    internal const int DeleteRows = 256;
    /// <summary>How often the use times are written (one batch of upserts).</summary>
    internal static TimeSpan UseEvery { get; } = TimeSpan.FromSeconds(30);
    /// <summary>Unheld units unused for this long are removed outright (with their <c>unit_use</c> rows).</summary>
    internal static TimeSpan UnusedAfter { get; } = TimeSpan.FromDays(IndexStoreLimits.UnusedDays);
    /// <summary>Held units used within this window are never pushed out for disk space.</summary>
    internal static TimeSpan HeldGrace { get; } = TimeSpan.FromMinutes(10);
    /// <summary>How many sweep passes admission runs when page-in-use fragmentation requires another pass after deferred deletes finish.</summary>
    private const int MaxSweepPasses = 4;
    /// <summary>How many times a mark whose write failed (or a project mark whose read failed) is queued again before the store is
    /// given up for the session, as for a failed counter reservation, so a mark is never lost.</summary>
    internal const int MarkAttempts = 3;
    /// <summary>The most a sealed block read back may hold: a framed payload is at most 5 bytes over its raw bytes, plus the larger
    /// seal overhead (the clear hash). A longer blob is damage, refused before it is loaded.</summary>
    internal const long MostSealedBlock = IndexUnitCodec.MaxBlockBytes + 5 + IndexStoreKeys.HashBytes;
    /// <summary>The same for a Names block, whose stream is cut at <see cref="IndexUnitCodec.NamesBlockBytes"/>.</summary>
    internal const long MostSealedNamesBlock = IndexUnitCodec.NamesBlockBytes + 5 + IndexStoreKeys.HashBytes;
    /// <summary>The most a sealed header may hold: the version and summary (its length is 16 bits), the unit's two names and the
    /// builder's sync bytes, and the seal.</summary>
    internal const long MostSealedHeader = 3 + ushort.MaxValue + 6 + 4L * IndexFileLimits.NameChars + IndexStoreLimits.SyncBytes + IndexStoreKeys.HashBytes;
    /// <summary>The most a row's clear <c>stored_bytes</c> counts for (the largest disk limit): a damaged or crafted figure never
    /// skews the tally or admission.</summary>
    internal const long MostStoredBytes = (long)IndexStoreLimits.MaxDiskMiB * 1024 * 1024;
    /// <summary>A unit's id and a scope's: HMAC-SHA256. A longer blob is damage, refused before it is loaded.</summary>
    internal const int IdBytes = 32;

    private readonly object gate = new();
    /// <summary>Taken around every call into the host that a configuration, a Clear or damage makes (outside the gate: an open or
    /// a close can take a second), so they reach it in the order they were decided, and one a newer configuration superseded is dropped.</summary>
    private readonly object hostTurn = new();
    /// <summary>Counts configurations and Clears; each host call checks, inside the host turn, that it is still the latest.</summary>
    private long configs;
    /// <summary>The key the slots' unit ids were made under: under another key they name no unit.</summary>
    private byte[] slotsKey = [];
    private int keyGen;
    private readonly ConditionalWeakTable<DatabaseIndex, CopyMeta> copyMeta = [];
    private readonly Queue<object> noticeQueue = new();
    private bool noticeRunning;
    private TaskCompletionSource noticeIdle = Completed();
    private readonly Dictionary<string, Work> pending = new(StringComparer.Ordinal);
    private readonly Queue<string> order = new();
    private readonly Queue<string> deletions = new();
    private readonly Queue<BatchSaveWork> batchQueue = new();
    /// <summary>Refcounted unit names present in <see cref="batchQueue"/> (guarded by <see cref="gate"/> so <see cref="TrimSlotsLocked"/> and <see cref="Settled"/> see queued batches).</summary>
    private readonly Dictionary<string, int> queuedBatchNames = new(StringComparer.Ordinal);
    /// <summary>Refcounted reads present in <see cref="batchQueue"/> (guarded by <see cref="gate"/> so <see cref="IsSaveQueued"/> sees queued batches).</summary>
    private readonly Dictionary<DatabaseIndex, int> queuedBatchReads = new(ReferenceEqualityComparer.Instance);
    /// <summary>Unit names in the currently executing <see cref="BatchSaveWork"/> (guarded by <see cref="gate"/>).</summary>
    private HashSet<string>? currentBatchNames;
    /// <summary>Reads in the currently executing <see cref="BatchSaveWork"/> (guarded by <see cref="gate"/>).</summary>
    private HashSet<DatabaseIndex>? currentBatchReads;
    private readonly Queue<Work> controls = new();
    private readonly CancellationTokenSource lifetime = new();
    private readonly ConditionalWeakTable<ResourceSet, object> savedSets = [];
    private readonly Dictionary<object, string> queuedSaves = new(ReferenceEqualityComparer.Instance);
    private readonly Dictionary<string, long> staleMarks = new(StringComparer.Ordinal);
    private long staleFloor;
    internal const int MaxStaleMarks = 4096;
    private readonly List<LaterDrop> later = [];
    private bool laterOverflow;
    private sealed record LaterDrop(IndexStoreScope Scope, IndexUnitKind Kind, string Database, string? Dataset, bool Project, long Mark);
    private readonly Dictionary<string, Slot> slots = new(StringComparer.Ordinal);
    private readonly Dictionary<HeldKey, (IndexStoreScope Scope, int Count)> heldUnits = [];
    private readonly Dictionary<string, (bool TooLarge, bool NamesTooLarge)> flagged = new(StringComparer.Ordinal);
    private readonly Queue<Pending> deferred = new();
    private readonly Dictionary<string, (byte[] UnitId, long Ticks)> uses = new(StringComparer.Ordinal);
    private bool useQueued;
    /// <summary>Monotonic count of disk-limit increases; <c>clearTooLargeVersion &gt; clearedTooLargeVersion</c> means rows may
    /// still hold <c>too_large</c> from before the latest growth, so the next clear or refusal transaction clears them first.</summary>
    private long clearTooLargeVersion;
    private long clearedTooLargeVersion;
    /// <summary>Each listing's units that hold a names reservation not yet given back: when the epoch ends or the store stops each
    /// gives back its share and drops its sealed Names block with it, so no ciphertext outlives its charge.</summary>
    private readonly HashSet<List<SavedUnit>> holds = new(ReferenceEqualityComparer.Instance);
    private Open? open;
    /// <summary>The database the current epoch writes to and reads from: set as the host opens it for the epoch, cleared as the
    /// epoch ends. Until the replacement opens, nothing of the new epoch is queued, read or written (the old file is about to be
    /// deleted or moved aside), and nothing of an ended epoch passes its fence.</summary>
    private IndexDb? epochDb;
    /// <summary>Set once the epoch has its database (<see cref="DbOpened"/>), made anew as an epoch ends: the host's own open
    /// settles a moment before the store takes the database, and <see cref="WaitAsync"/> waits for the store.</summary>
    private TaskCompletionSource epochOpened = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private long epochs;
    /// <summary>The most slots kept (the checks lower it): past it idle slots go, as the coordinator drops a slot nothing holds.</summary>
    internal int MaxSlots { get; set; } = 16_384;
    /// <summary>What dropped slots leave behind: a version above every version they reached (a new slot starts there, so no copy of
    /// a dropped one passes as built on it), and the highest droppedAt of a dropped slot whose row was deleted (a slot seeded with
    /// no row counts it, so a read begun before that drop is never saved).</summary>
    private int versionFloor;
    private long droppedFloor;
    /// <summary>Successful swaps, and the lowest generation a swap not yet committed can have (startup reads again what moved).</summary>
    private long swaps;
    private long? writingFrom;
    /// <summary>A swap's transaction may have committed and not yet been counted in <see cref="swaps"/> (a listing then reads again).</summary>
    private bool swapping;
    private string? currentName;
    private DatabaseIndex? currentRead;
    private bool currentNotifySaved;
    private MarkStoreWork? runningStoreMark;
    private Work? runningUrgent;
    private CancellationTokenSource? currentStop;
    private Thread? worker;
    private TaskCompletionSource idle = Completed();
    private bool disposed;
    private bool legacyDone;
    /// <summary>The configuration count of a Clear whose reopen announces nothing (-1: none), from the Clear's end of the epoch to the
    /// end of its own host call: any file opened under it in that window (a damage replacement or an open already in flight, which the
    /// Clear's host call then replaces) is quiet too, so nothing is announced into the cleared store. An open for a newer configuration
    /// (a key, a mode, saving turned on again) that came in meanwhile still announces.</summary>
    private long quietOpen = -1;
    /// <summary>The configuration count of a key reset or mode change whose reopen is handled by <see cref="Cleared"/> once
    /// the host call settles, so <see cref="DbOpened"/> does not announce a second time before cold units are dropped (-1: none).</summary>
    private long resetOpen = -1;
    private int files;
    private long bytes, pendingBytes, inFlightBytes, pagesInUse, fileBytes, freelistPages;
    private bool vacuumPending;
    private long changes;
    private long saved, failed, deleted, skipped, sweeps, refused, damaged, pushedOut, expired, vacuums;
    private long queuedWriteBytes;
    private long pass1BatchedSaves, pass1BatchTransactions, datasetsWrittenTwice;
    private long limitForChecks = long.MaxValue;
    private Timer? useTimer;

    private static TaskCompletionSource Completed()
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        done.SetResult();
        return done;
    }

    public IndexStore()
    {
        Db = new(new IndexCounter());
        Db.Opened = DbOpened;
    }

    /// <summary>Called, outside the store's own lock, when a store opens (its first configuration, another key, saving turned on
    /// again, a damaged file replaced, or the lock taken after a wait): whoever holds reads announces them again, so a read
    /// held before the store opened is saved now rather than at its next build. A Clear's reopen announces nothing.</summary>
    internal Action? Opened { get; set; }
    /// <summary>Called, outside the store's gate and host turn, after a Clear, a key reset, a mode change, or turning saving off
    /// finishes (D6): the service drops units that had a cold part or were past the names cap, announces remaining fully hot units
    /// once when saving is on, and raises <c>invalidated</c> for every connection with an index.</summary>
    internal Action? Cleared { get; set; }
    /// <summary>Delivered off the store's gate whenever a held unit's disk copy becomes gone (pushed out by the sweep, a damaged
    /// block hint row, a damaged file, or a refusal replacing an older stored generation).</summary>
    internal Action<IndexDiskGoneNotice>? DiskCopyGone { get; set; }
    /// <summary>Delivered off both the caller's <c>State.Gate</c> and the store's gate whenever a BigQuery DDL mark lands on a
    /// dataset (or project) held by a connection.</summary>
    internal Action<IndexMarkNotice>? UnitMarked { get; set; }
    /// <summary>Notified (off the store's gate) when a refusal or push-out occurs so the service can arm its periodic re-offer timer.</summary>
    internal Action? RefusedOrPushed { get; set; }
    /// <summary>Minimum interval between re-offer attempts per unit (10 minutes; tests move <see cref="Clock"/> or shorten this).</summary>
    internal TimeSpan ReofferEvery { get; set; } = TimeSpan.FromMinutes(10);
    /// <summary>Whether the current thread currently holds the store's gate (checks assert notices never run while true).</summary>
    internal bool HoldsGate => Monitor.IsEntered(gate);

    /// <summary>Per-copy <c>droppedAt</c> (Tiers, Refused for disk space: Which copy): re-offers prefer a copy whose own
    /// <c>droppedAt</c> is unset when several are at the slot's version.</summary>
    internal void SetCopyDroppedAt(DatabaseIndex read, long droppedAt) => Interlocked.Exchange(ref MetaOf(read).DroppedAt, Math.Max(0, droppedAt));
    internal long CopyDroppedAt(DatabaseIndex read) => copyMeta.TryGetValue(read, out var meta) ? Interlocked.Read(ref meta.DroppedAt) : 0;
    /// <summary>Marks <paramref name="read"/> as refused because its save lost (never re-offered or announced).</summary>
    internal void MarkSaveLost(DatabaseIndex read) => Volatile.Write(ref MetaOf(read).SaveLost, 1);
    internal bool IsSaveLost(DatabaseIndex read) => copyMeta.TryGetValue(read, out var meta) && Volatile.Read(ref meta.SaveLost) != 0;
    /// <summary>Marks <paramref name="read"/> as invalidated by a BigQuery DDL mark (never re-offered or saved again without a new read).</summary>
    internal void MarkCopyMarked(DatabaseIndex read) => Volatile.Write(ref MetaOf(read).Marked, 1);
    internal bool IsCopyMarked(DatabaseIndex read) => copyMeta.TryGetValue(read, out var meta) && Volatile.Read(ref meta.Marked) != 0;
    private CopyMeta MetaOf(DatabaseIndex read) => copyMeta.GetOrCreateValue(read);
    internal void SetCopyKeyGen(DatabaseIndex read, int gen) => Volatile.Write(ref MetaOf(read).KeyGen, gen);
    private int CopyKeyGen(DatabaseIndex read) => copyMeta.TryGetValue(read, out var meta) ? Volatile.Read(ref meta.KeyGen) : 0;
    private int CurrentKeyGen() => Volatile.Read(ref keyGen);

    /// <summary>Enqueues an off-gate notice (disk copy gone or BigQuery DDL mark) to run on a serialized thread-pool drainer,
    /// guaranteeing delivery never executes under <c>State.Gate</c>, <c>ConnectionIndex.gate</c>, <c>DatabaseIndex.gate</c>, or
    /// <see cref="IndexStore"/>'s gate.</summary>
    private void EnqueueNotice(object notice)
    {
        var start = false;
        lock (gate)
        {
            if (disposed) return;
            noticeQueue.Enqueue(notice);
            if (!noticeRunning)
            {
                noticeRunning = true;
                noticeIdle = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                start = true;
            }
        }
        if (start) _ = Task.Run(DrainNotices);
    }

    private void EnqueueNotices(List<object>? notices)
    {
        if (notices is null || notices.Count == 0) return;
        var start = false;
        lock (gate)
        {
            if (disposed) return;
            foreach (var notice in notices) noticeQueue.Enqueue(notice);
            if (!noticeRunning)
            {
                noticeRunning = true;
                noticeIdle = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                start = true;
            }
        }
        if (start) _ = Task.Run(DrainNotices);
    }

    private void DrainNotices()
    {
        while (true)
        {
            object? next;
            TaskCompletionSource? done = null;
            lock (gate)
            {
                if (disposed)
                {
                    noticeQueue.Clear();
                    noticeRunning = false;
                    done = noticeIdle;
                    next = null;
                }
                else if (noticeQueue.TryDequeue(out next)) { }
                else
                {
                    noticeRunning = false;
                    done = noticeIdle;
                    next = null;
                }
            }
            if (done is not null)
            {
                done.TrySetResult();
                return;
            }
            try
            {
                if (next is IndexDiskGoneNotice gone) DiskCopyGone?.Invoke(gone);
                else if (next is IndexMarkNotice marked) UnitMarked?.Invoke(marked);
                else if (next is IndexUnitSavedNotice savedUnit) UnitSaved?.Invoke(savedUnit);
                else if (next is IndexCommitNotice committed) UnitCommitted?.Invoke(committed);
                else if (next is IndexBelowAppliedNotice below) DeferMergeBelowApplied?.Invoke(below);
            }
            catch (Exception) { /* a notice handler failure must not stall subsequent notices or Idle */ }
        }
    }
    /// <summary>Called outside the store's gate when an announced or re-offered save commits so other connections holding copies
    /// of the same unit update their disk-copy state.</summary>
    internal Action<IndexUnitSavedNotice>? UnitSaved { get; set; }

    /// <summary>The SQLite store's lifetime (lock and database, D16 and D18), with the backend's one counter.</summary>
    internal IndexDbHost Db { get; }
    /// <summary>The index budget startup's names reservation is taken from; none: startup reads headers alone.</summary>
    internal IndexBudget? Budget { get; set; }
    /// <summary>The names cap tracker startup checks before reserving a scope's names on the fast path.</summary>
    internal IndexNamesCapTracker? NamesCap { get; set; }
    /// <summary>Memory held by queued and in-flight non-read-alone saves (counted against the write-queue cap).</summary>
    internal long QueuedWriteBytes => Math.Max(0, Interlocked.Read(ref queuedWriteBytes));
    /// <summary>Called outside the store's lock when <see cref="QueuedWriteBytes"/> drops (wakes waiting build readers).</summary>
    internal Action? WriteQueueChanged { get; set; }
    /// <summary>Pass-1 datasets committed via shared batch transactions, and how many batch swap transactions ran (D14).</summary>
    internal (long BatchedSaves, long BatchTransactions) BatchCounts => (Interlocked.Read(ref pass1BatchedSaves), Interlocked.Read(ref pass1BatchTransactions));
    /// <summary>How many BigQuery datasets committed a pass-1 save and then a pass-2 save in the same build (D14).</summary>
    internal long DatasetsWrittenTwice => Interlocked.Read(ref datasetsWrittenTwice);
    /// <summary>A check's hook: called on the writing thread as a save is about to write, with the unit's name.</summary>
    internal Action<string>? Saving { get; set; }
    /// <summary>A check's hook: called on the writing thread once a swap's transaction has committed, before it is counted.</summary>
    internal Action<string>? Swapped { get; set; }
    /// <summary>A check's hook: called on the writing thread once a save's blocks and header are sealed, just before its swap is queued.</summary>
    internal Action<string>? Committing { get; set; }
    /// <summary>A check's hook: called on the writing thread as a slot is about to be seeded from its row, with the unit's name.</summary>
    internal Action<string>? Seeding { get; set; }
    /// <summary>A check's hook: called on the writing thread as a DDL mark is about to write, with the unit's name.</summary>
    internal Action<string>? Marking { get; set; }
    /// <summary>Test seam: queues a <see cref="DamageWork"/> item for <paramref name="unit"/> on the active open epoch.</summary>
    internal void QueueDamageForTests(SavedUnit unit)
    {
        lock (gate)
        {
            if (open is { Saves: true } at)
                Queue(at, unit.Name, new DamageWork(at.Epoch, unit.Name, unit.Identity, unit.ScopeId, unit.Generation));
        }
    }

    /// <summary>A check's lower disk limit, so a refusal is met without writing the least limit's 64 MiB. Growing it clears <c>too_large</c>.</summary>
    internal long LimitForChecks
    {
        get => Volatile.Read(ref limitForChecks);
        set
        {
            lock (gate)
            {
                var before = limitForChecks;
                limitForChecks = value;
                if (value > before && before < long.MaxValue && open is { Saves: true } at) ClearTooLargeLocked(at.Epoch);
            }
        }
    }
    /// <summary>A check's hook: called inside a sweep's transaction just before it commits (for injecting failures or inspecting held turns).</summary>
    internal Action? Sweeping { get; set; }
    /// <summary>A check's hook: called on the writing thread as an <c>incremental_vacuum</c> step is about to run.</summary>
    internal Action? Vacuuming { get; set; }
    /// <summary>A check's stand-in for whether SQLite's native library loaded (the status reads noEngine when it did not).</summary>
    internal bool? EngineForChecks { get; set; }
    /// <summary>A check's stand-in for a folder that can't be used at configure (an I/O error, a link put in its place).</summary>
    internal bool FolderFails { get; set; }
    /// <summary>A check's hook: called on the writing thread as a deferred delete step is about to write.</summary>
    internal Action? Deleting { get; set; }
    /// <summary>A check's hook: called as a Clear's host call is about to begin (after the Clear left the gate).</summary>
    internal Action? Clearing { get; set; }
    /// <summary>A check's hook: called in a damaged file's host turn after it ended the epoch, just before it replaces the file.</summary>
    internal Action? Replacing { get; set; }
    /// <summary>A check's hook: called in a configuration's host turn just before its host call, with whether it replaces the store.</summary>
    internal Action<bool>? Applying { get; set; }
    /// <summary>A check's hook: called as a build or lookup begins to wait for the store (<see cref="WaitAsync"/>).</summary>
    internal Action? WaitingForStore { get; set; }
    /// <summary>A check's hook: called with each sealed block's length as it is handed to authentication.</summary>
    internal Action<int>? BlockOpening { get; set; }
    /// <summary>Checks: called when a unit's block is opened with <c>(unitName, section, blockNumber)</c>.</summary>
    internal Action<string, IndexSection, int>? UnitBlockOpening { get; set; }
    /// <summary>The time saves and uses are stamped with (the checks move it).</summary>
    internal Func<DateTime> Clock { get; set; } = () => DateTime.UtcNow;

    public long Changes => Interlocked.Read(ref changes);
    internal IndexStoreCounts Counts => new(Interlocked.Read(ref saved), Interlocked.Read(ref failed), Interlocked.Read(ref deleted), Interlocked.Read(ref skipped),
        Interlocked.Read(ref sweeps), Interlocked.Read(ref refused), Interlocked.Read(ref damaged), Interlocked.Read(ref pushedOut), Interlocked.Read(ref expired), Interlocked.Read(ref vacuums));
    /// <summary>What the disk limit counts beside the current generations: blocks written by saves in flight, and blocks waiting for deletion.</summary>
    internal (long InFlight, long PendingDelete) Admission { get { lock (gate) return (inFlightBytes, pendingBytes); } }
    /// <summary>Current held unit count in memory (for the checks).</summary>
    internal int HeldCount { get { lock (gate) return heldUnits.Count; } }

    /// <summary>The store as the Memory panel shows it; null until main has configured it. A saving mode reads heldElsewhere while
    /// another process holds the store, damaged once the store is given up for the session (a second damaged file, a counter
    /// reservation or a mark that failed its retries, a close past its limit: saving is off until a restart), and noEngine
    /// when SQLite's native library did not load (Linux below glibc 2.34): store-less, with nothing counted.</summary>
    public IndexStoreStatus? Status
    {
        get
        {
            Open? at;
            int count;
            long total, pages, file;
            bool reset;
            lock (gate) (at, count, total, pages, file, reset) = (open, files, bytes, pagesInUse, fileBytes, keyReset);
            if (at is null) return null;
            var mode = ModeName(at.Mode);
            if (at.Saves)
            {
                if (!(EngineForChecks ?? IndexDbNative.Ready)) return new("noEngine", 0, 0, at.LimitBytes);
                mode = Db.State switch
                {
                    // Only a lock another process holds: this host's own replacement (Replacing) reads as the mode it saves in.
                    IndexDbHostState.Waiting or IndexDbHostState.HeldElsewhere => "heldElsewhere",
                    // Given up is the second damaged file's state in all but its cause (Damage): off until a restart.
                    IndexDbHostState.Damaged or IndexDbHostState.GivenUp => "damaged",
                    IndexDbHostState.Unavailable or IndexDbHostState.Refused or IndexDbHostState.Incompatible => "unavailable",
                    _ => mode
                };
            }
            var saving = mode is "encrypted" or "clearText";
            return new(mode, count, total, at.LimitBytes, reset && at.Mode == IndexStoreMode.Encrypted ? true : null,
                saving ? pages : null, saving ? file : null);
        }
    }

    private bool keyReset;

    /// <summary>The saved indexes were reset this run: main made a new key because the old one could no longer be read, so
    /// what was saved under it no longer opens (the store starts over in a new file). The index line and the Memory panel say so.</summary>
    public bool KeyReset { get { lock (gate) return keyReset && open is { Mode: IndexStoreMode.Encrypted }; } }

    internal IndexStoreMode? Mode { get { lock (gate) return open?.Mode; } }
    /// <summary>Whether the store saves and reads now (encrypted, or clear text by choice, with the database open).</summary>
    public bool Saves => Active() is not null;
    /// <summary>Pinned SQLite native memory outside the index budget while the store's database is open, else 0.</summary>
    public long NativeMemoryBytes => Saves ? IndexDb.PinnedNativeMemoryBytes : 0;
    public bool Configured { get { lock (gate) return open is not null && !disposed; } }
    internal bool Stopped { get { lock (gate) return disposed; } }

    private static string ModeName(IndexStoreMode mode) => mode switch
    {
        IndexStoreMode.Encrypted => "encrypted",
        IndexStoreMode.ClearText => "clearText",
        IndexStoreMode.Disabled => "disabled",
        IndexStoreMode.NoKeyStore => "noKeyStore",
        _ => "unavailable"
    };

    // ---- Configuration ----

    private static RequestException Invalid(string what) => new("INVALID_PARAMS", "Invalid index store request: " + what);

    /// <summary>explorer.indexStore.configure. Every value is checked before anything is touched: the mode is one of four; the
    /// folder is a full path of at most <see cref="IndexStoreLimits.FolderChars"/> whose last part is
    /// <see cref="IndexStoreLimits.FolderName"/>; the key is 32 bytes in base64, given exactly when the mode saves; the limit is
    /// within its bounds. The same folder, mode and key again only applies the limit. Anything else ends the epoch: queued
    /// saves are dropped, and the host opens the store under the new key and mode (a file made under another starts over in
    /// a new file), closes it keeping an encrypted file (no key store), or deletes it (saving off, a clear-text file under no
    /// key store).</summary>
    public IndexStoreStatus Configure(IndexStoreConfigureArgs args)
    {
        var mode = args.Mode switch
        {
            "encrypted" => IndexStoreMode.Encrypted,
            "clearText" => IndexStoreMode.ClearText,
            "disabled" => IndexStoreMode.Disabled,
            "noKeyStore" => IndexStoreMode.NoKeyStore,
            _ => throw Invalid("mode.")
        };
        var folder = CheckFolder(args.Folder);
        var legacyFolder = args.LegacyFolder is not null ? CheckFolder(args.LegacyFolder) : null;
        if (args.LimitMiB is not (>= IndexStoreLimits.MinDiskMiB and <= IndexStoreLimits.MaxDiskMiB)) throw Invalid("limitMiB.");
        var saves = mode is IndexStoreMode.Encrypted or IndexStoreMode.ClearText;
        if (saves != args.Key is not null) throw Invalid("key.");
        if (args.KeyReset is { } reset && (!reset || mode != IndexStoreMode.Encrypted)) throw Invalid("keyReset.");
        byte[] key = [];
        if (args.Key is { } text)
        {
            key = new byte[32];
            if (text.Length != IndexStoreLimits.KeyChars || !Convert.TryFromBase64String(text, key, out var written) || written != key.Length) throw Invalid("key.");
        }
        var limit = args.LimitMiB.Value * 1024L * 1024;
        if (!Prepare(folder) || FolderFails) mode = IndexStoreMode.Unavailable;
        if (legacyFolder is not null) CleanupLegacyFolder(legacyFolder, folder);
        Open? before, next, same = null;
        long mine;
        var isReset = false;
        List<SaveTracker>? ended = null;
        lock (gate)
        {
            if (disposed) return new(ModeName(IndexStoreMode.Unavailable), 0, 0, limit);
            if (keyReset != (args.KeyReset == true))
            {
                keyReset = args.KeyReset == true;
                Interlocked.Increment(ref changes);
            }
            before = open;
            mine = configs;
            if (open is { } current && current.Mode == mode && current.Folder == folder && CryptographicOperations.FixedTimeEquals(current.Key, key))
            {
                if (current.LimitBytes != limit) Interlocked.Increment(ref changes);
                open = same = current with { LimitBytes = limit };
                if (saves && limit > current.LimitBytes) ClearTooLargeLocked(current.Epoch);
                next = null;
            }
            else
            {
                ended = EndEpochLocked(IndexEpochCause.Configure);
                // Slots are keyed by unit ids made under the names key: under another key they name no unit, so they go.
                if (saves && mode != IndexStoreMode.Unavailable && !CryptographicOperations.FixedTimeEquals(slotsKey, key))
                {
                    slots.Clear();
                    slotsKey = key;
                    Interlocked.Increment(ref keyGen);
                }
                var keys = saves && mode != IndexStoreMode.Unavailable ? IndexStoreKeys.From(key, mode == IndexStoreMode.Encrypted) : null;
                open = next = new(folder, mode, keys, key, limit, epochs);
                (files, bytes) = (0, 0);
                mine = ++configs;
                // Any transition away from a saving mode/key (key reset, mode change, or turning saving off via Disabled,
                // NoKeyStore, or Unavailable) starts over as Clear does (D6). Carry forward resetOpen >= 0 so back-to-back
                // superseding Saves -> !Saves calls (e.g. Encrypted -> NoKeyStore -> Disabled) never drop Cleared.
                isReset = before is { Saves: true } || resetOpen >= 0;
                if (isReset) resetOpen = mine;
                Interlocked.Increment(ref changes);
            }
        }
        CompleteTrackers(ended);
        if (next is not null)
        {
            Apply(before, next, mine);
            var fireReset = false;
            lock (gate)
            {
                if (resetOpen == mine) resetOpen = -1;
                fireReset = isReset && !disposed && configs == mine;
            }
            if (fireReset) Cleared?.Invoke();
        }
        else if (same is { Saves: true }) TryLockAgain(same, mine);
        return Status!;
    }

    /// <summary>The same configuration again while another process holds the store: the lock is tried now, as at each configure
    /// (D18), rather than at the next 30 s retry.</summary>
    private void TryLockAgain(Open at, long mine)
    {
        if (Db.State is not (IndexDbHostState.Waiting or IndexDbHostState.HeldElsewhere)) return;
        lock (hostTurn)
        {
            lock (gate)
                if (disposed || configs != mine) return;
            Db.Configure(at.Folder, Options(at));
        }
    }

    /// <summary>Ends the epoch (under the gate): nothing queued is written, the write in progress stops, and the names reservations
    /// go. The slots stay, at no generation and no blocks, keeping their numbers and versions (Slots across a new file). Project
    /// marks queued are remembered for the next saving epoch; a unit's queued deletion or mark makes that epoch's open mark every
    /// row (its name stands only under the key it was made under).</summary>
    private List<SaveTracker> EndEpochLocked(IndexEpochCause cause = IndexEpochCause.Configure)
    {
        if (open is not null) open.EndCause = cause;
        lastEpochCause = cause;
        var fenceOutcome = cause == IndexEpochCause.Damage ? ApplySaveOutcome.FencedByDamage : ApplySaveOutcome.FencedByClear;
        var complete = new List<SaveTracker>();
        foreach (var work in pending.Values)
        {
            if (work is DeleteWork or MarkWork) laterOverflow = true;
            else if (work is SaveWork sw)
            {
                sw.Outcome?.TrySetResult(fenceOutcome);
                if (sw.Tracker is { } tracker) complete.Add(tracker);
            }
        }
        foreach (var deferredSaves in deferredTurnSaves.Values)
        {
            foreach (var sw in deferredSaves)
            {
                sw.Outcome?.TrySetResult(fenceOutcome);
                if (sw.Tracker is { } tracker) complete.Add(tracker);
            }
        }
        deferredTurnSaves.Clear();
        while (batchQueue.TryDequeue(out var batch))
            if (batch.Tracker is { } tracker) complete.Add(tracker);
        queuedBatchNames.Clear();
        queuedBatchReads.Clear();
        foreach (var work in controls)
            if (work is MarkStoreWork or MarkWork) laterOverflow = true;
        pending.Clear();
        order.Clear();
        deletions.Clear();
        queuedSaves.Clear();
        currentNotifySaved = false;
        controls.Clear();
        savedSets.Clear();
        foreach (var slot in slots.Values)
        {
            (slot.Row, slot.Generation, slot.HasBlocks, slot.StoredBytes, slot.LastBytes, slot.TooLarge, slot.NamesTooLarge, slot.TurnHeld, slot.PinCount, slot.Seeded, slot.VersionAt) =
                (false, null, false, 0, 0, false, false, false, 0, false, slot.Version);
            slot.CarriedHint = 0;
            (slot.LastReofferTicks, slot.SavedByReoffer, slot.PushedOutAfterReoffer) = (0, false, false);
        }
        flagged.Clear();
        clearedTooLargeVersion = clearTooLargeVersion;
        deferred.Clear();
        uses.Clear();
        useQueued = false;
        (pendingBytes, inFlightBytes, pagesInUse, fileBytes, freelistPages) = (0, 0, 0, 0, 0);
        vacuumPending = false;
        foreach (var list in holds) ReleaseNames(list);
        holds.Clear();
        try { currentStop?.Cancel(); } catch (ObjectDisposedException) { }
        epochDb = null;
        if (epochOpened.Task.IsCompleted) epochOpened = new(TaskCreationOptions.RunContinuationsAsynchronously);
        epochs++;
        return complete;
    }

    private static void CompleteTrackers(List<SaveTracker>? trackers)
    {
        if (trackers is null) return;
        foreach (var tracker in trackers) tracker.Complete();
    }

    private static IndexDbOptions Options(Open at) => at.Mode switch
    {
        IndexStoreMode.Encrypted or IndexStoreMode.ClearText when at.Keys is { } keys => new()
        {
            Mode = keys.Encrypted ? IndexDb.EncryptedMode : IndexDb.ClearTextMode,
            KeyCheckFor = keys.KeyCheck,
            Purpose = IndexDbPurpose.Open
        },
        IndexStoreMode.NoKeyStore => new() { Purpose = IndexDbPurpose.DeleteClearText },
        _ => new() { Purpose = IndexDbPurpose.DeleteAll }
    };

    /// <summary>Puts the host in step with a new configuration, outside the gate (an open or a close can take a second), in its
    /// turn: a configuration a newer one superseded meanwhile does nothing, the newer one's call being the latest word.</summary>
    private void Apply(Open? before, Open next, long mine)
    {
        lock (hostTurn)
        {
            lock (gate)
                if (disposed || configs != mine) return;
            if (next.Mode == IndexStoreMode.Unavailable)
            {
                // Nothing is saved or deleted: an open store closes keeping its file and lets go of the lock, so the next configure
                // that can use the folder opens the same file again rather than replacing it. The host takes the release whatever
                // it is doing: an open in flight closes what it opens, and a lock retry stops, so no store opens later under the
                // earlier options (which the next configure would then delete as a mode change).
                Db.Replace(new IndexDbOptions { Purpose = IndexDbPurpose.Release }, IndexDbClose.Keep);
                return;
            }
            var options = Options(next);
            // No key store keeps an encrypted file, which opens again once the key store is back; anything else that ends a saving
            // epoch deletes the file: its freed pages may hold old content. A store given up opens nothing, and only deletes.
            var how = next.Mode == IndexStoreMode.NoKeyStore && before is { Mode: IndexStoreMode.Encrypted } ? IndexDbClose.Keep : IndexDbClose.Delete;
            var replace = Db.Db is not null || Db.Terminal;
            Applying?.Invoke(replace);
            if (replace) Db.Replace(options, how);
            else
            {
                Db.Configure(next.Folder, options);
                // The lock retry's open can settle between the check above and the configure, which then leaves that store, made
                // under the earlier options, as it is: it is replaced here, in the same turn, as it would have been above.
                if (Db.Db is { } made && !OpenedFor(next, made)) Db.Replace(options, how);
            }
        }
    }

    /// <summary>The host's open: wires damage, queues the open's own work and what was remembered, then announces (outside the gate).</summary>
    private void DbOpened(IndexDb db)
    {
        bool announce;
        List<SaveTracker>? ended = null;
        lock (gate)
        {
            if (disposed || open is not { Saves: true } at) return;
            // An open the host has already replaced, or one made under an earlier configuration (the lock retry's callback runs
            // outside the host turn, so a Clear or a new key can come between its open and this): never the epoch's. The host
            // turn that replaces it runs this again with its own file.
            if (!ReferenceEquals(Db.Db, db) || !OpenedFor(at, db)) return;
            // Another file under the same epoch (no path opens one so today): what the epoch did belongs to the other file, so
            // it ends, and the slots are seeded again from this one.
            if (epochDb is not null && !ReferenceEquals(epochDb, db))
            {
                ended = EndEpochLocked(IndexEpochCause.Configure);
                open = at = at with { Epoch = epochs, EndCause = IndexEpochCause.None };
                (files, bytes) = (0, 0);
            }
            epochDb = db;
            lastEpochCause = IndexEpochCause.None;
            NormalizeStorelessCoordsLocked();
            epochOpened.TrySetResult();
            db.Damaged = () => _ = Task.Run(() => DamagedFile(db));
            db.Truncated = () => RefreshFileSize(at, db);
            Control(new OpenWork(at.Epoch, Db.Counter.Value));
            DropRemembered(at);
            announce = quietOpen != configs && !(resetOpen == configs && Cleared is not null);
        }
        CompleteTrackers(ended);
        if (announce) Opened?.Invoke();
    }

    /// <summary>Whether <paramref name="db"/> opened under <paramref name="at"/>'s mode and key (its <c>meta</c> says so).
    /// A store-less configuration has none.</summary>
    private static bool OpenedFor(Open at, IndexDb db) =>
        at.Keys is { } keys && db.Mode == (keys.Encrypted ? IndexDb.EncryptedMode : IndexDb.ClearTextMode) && CryptographicOperations.FixedTimeEquals(db.KeyCheck, keys.KeyCheck(db.StoreId));

    /// <summary>A damaged file mid-session: the epoch ends and the host moves the file aside and makes the next one (once a
    /// session; a second gives the store up). Held copies in the damaged file are notified off-gate as <c>MarkDiskGone(Damage)</c>;
    /// hot copies stay as they are and nothing is rebuilt: the first replacement's reopen announces fully hot copies once.</summary>
    private void DamagedFile(IndexDb db)
    {
        // In the host turn, so no configuration or Clear reaches the host between the check that the damaged store is still the
        // open one and its replacement: a store replaced meanwhile is never moved aside.
        lock (hostTurn)
        {
            Open at;
            List<SaveTracker> ended;
            List<object>? goneNotices = null;
            lock (gate)
            {
                if (disposed || open is not { Saves: true } current || !ReferenceEquals(Db.Db, db) || !ReferenceEquals(epochDb, db)) return;
                var maxGen = Db.Counter.Value;
                if (DiskCopyGone is not null && heldUnits.Count > 0)
                {
                    goneNotices = new List<object>(heldUnits.Count);
                    foreach (var (key, value) in heldUnits)
                        if (key.Kind != IndexUnitKind.Resource)
                            goneNotices.Add(new IndexDiskGoneNotice(value.Scope, key.Kind, key.Database, key.Dataset, maxGen, IndexLeftOutCause.Damage));
                }
                ended = EndEpochLocked(IndexEpochCause.Damage);
                open = at = current with { Epoch = epochs, EndCause = IndexEpochCause.None };
                (files, bytes) = (0, 0);
                Interlocked.Increment(ref damaged);
            }
            CompleteTrackers(ended);
            EnqueueNotices(goneNotices);
            Replacing?.Invoke();
            Db.Replace(Options(at), IndexDbClose.MoveAside);
        }
        Interlocked.Increment(ref changes);
    }

    internal static string CheckFolder(string? folder)
    {
        if (folder is not { Length: > 0 and <= IndexStoreLimits.FolderChars } || folder.Contains('\0')) throw Invalid("folder.");
        try
        {
            if (!Path.IsPathFullyQualified(folder) || Path.GetFullPath(folder) != folder || Path.GetFileName(folder) != IndexStoreLimits.FolderName) throw Invalid("folder.");
        }
        catch (Exception error) when (error is ArgumentException or NotSupportedException or PathTooLongException or System.Security.SecurityException) { throw Invalid("folder."); }
        return folder;
    }

    private static bool Prepare(string folder)
    {
        try
        {
            if (!Directory.Exists(folder))
            {
                if (OperatingSystem.IsWindows()) Directory.CreateDirectory(folder);
                else Directory.CreateDirectory(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }
            return RealFolder(folder);
        }
        catch (Exception error) when (IsIo(error)) { return false; }
    }

    internal static bool RealFolder(string folder)
    {
        try
        {
            var info = new DirectoryInfo(folder);
            return info.Exists && (info.Attributes & FileAttributes.ReparsePoint) == 0 && info.LinkTarget is null;
        }
        catch (Exception error) when (IsIo(error)) { return false; }
    }

    internal enum LegacyCleanupOutcome { SameFolder, Absent, Skipped, Locked, Partial, Removed }

    private static bool SameFolder(string left, string right) =>
        string.Equals(left, right, OperatingSystem.IsLinux() ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Safely removes a legacy <c>userData/SearchIndex</c> folder on first run after the default store moved to the
    /// per-machine OS cache root. Holds a real cross-platform <see cref="IndexDbLock"/> (<see cref="FileShare.None"/> on
    /// Windows, advisory <c>flock</c> on Linux and macOS) across the entire deletion so another process's active store is
    /// never touched with zero TOCTOU race. Never follows symlinks/reparse points and never deletes unknown files or subdirs.
    /// </summary>
    internal static LegacyCleanupOutcome CleanupLegacyFolder(string legacyFolder, string activeFolder)
    {
        if (SameFolder(legacyFolder, activeFolder)) return LegacyCleanupOutcome.SameFolder;
        try
        {
            var info = new DirectoryInfo(legacyFolder);
            if ((info.Attributes != (FileAttributes)(-1) && (info.Attributes & FileAttributes.ReparsePoint) != 0) || info.LinkTarget is not null)
                return LegacyCleanupOutcome.Skipped;
            if (!info.Exists) return LegacyCleanupOutcome.Absent;
            if (!RealFolder(legacyFolder)) return LegacyCleanupOutcome.Skipped;

            var lockPath = Path.Combine(legacyFolder, IndexDbLock.FileName);
            if (!IndexDbFiles.Plain(lockPath)) return LegacyCleanupOutcome.Skipped;
            var hadLockBefore = File.Exists(lockPath);

            using var legacyLock = new IndexDbLock(legacyFolder);
            if (!legacyLock.TryAcquire()) return legacyLock.State == IndexDbLockState.Refused ? LegacyCleanupOutcome.Skipped : LegacyCleanupOutcome.Locked;

            var hasForeign = false;
            var anyFailed = false;
            try
            {
                if (!RealFolder(legacyFolder)) return LegacyCleanupOutcome.Skipped;
                var listing = new EnumerationOptions { AttributesToSkip = 0, IgnoreInaccessible = true, RecurseSubdirectories = false, MatchType = MatchType.Simple };
                var databases = new List<string>();
                var sidecars = new List<string>();
                var legacyDev = new List<string>();
                foreach (var entryPath in Directory.EnumerateFileSystemEntries(legacyFolder, "*", listing))
                {
                    var name = Path.GetFileName(entryPath);
                    if (string.Equals(name, IndexDbLock.FileName, StringComparison.Ordinal)) continue;
                    if (!IndexDbFiles.Plain(entryPath)) { hasForeign = true; continue; }
                    if (IndexDbFiles.TryParse(name, out _, out var isDb))
                    {
                        if (isDb) databases.Add(name);
                        else sidecars.Add(name);
                    }
                    else if (IndexDbFiles.IsDamagedFile(name, out var isDamagedDb))
                    {
                        if (isDamagedDb) databases.Add(name);
                        else sidecars.Add(name);
                    }
                    else if (IndexDbFiles.IsLegacyFile(name))
                    {
                        legacyDev.Add(name);
                    }
                    else
                    {
                        hasForeign = true;
                    }
                }

                // Delete database files before their sidecars so a busy database keeps its -wal/-shm intact.
                var blockedDbs = new HashSet<string>(StringComparer.Ordinal);
                foreach (var name in databases)
                {
                    var path = Path.Combine(legacyFolder, name);
                    if (!IndexDbFiles.Plain(path)) { hasForeign = true; continue; }
                    try { File.Delete(path); }
                    catch (Exception error) when (IsIo(error)) { blockedDbs.Add(name); anyFailed = true; }
                }
                foreach (var name in sidecars)
                {
                    var ownerDb = name.EndsWith("-wal", StringComparison.Ordinal) || name.EndsWith("-shm", StringComparison.Ordinal)
                        ? name[..^4] : name.EndsWith("-journal", StringComparison.Ordinal) ? name[..^8] : name;
                    if (blockedDbs.Contains(ownerDb)) continue;
                    var path = Path.Combine(legacyFolder, name);
                    if (!IndexDbFiles.Plain(path)) { hasForeign = true; continue; }
                    try { File.Delete(path); }
                    catch (Exception error) when (IsIo(error)) { anyFailed = true; }
                }
                foreach (var name in legacyDev)
                {
                    var path = Path.Combine(legacyFolder, name);
                    if (!IndexDbFiles.Plain(path)) { hasForeign = true; continue; }
                    try { File.Delete(path); }
                    catch (Exception error) when (IsIo(error)) { anyFailed = true; }
                }
            }
            finally
            {
                legacyLock.Release();
            }

            if (hasForeign || anyFailed)
            {
                if (!hadLockBefore && IndexDbFiles.Plain(lockPath) && File.Exists(lockPath))
                {
                    try { File.Delete(lockPath); } catch (Exception error) when (IsIo(error)) { }
                }
                return LegacyCleanupOutcome.Partial;
            }

            if (IndexDbFiles.Plain(lockPath) && File.Exists(lockPath))
            {
                try { File.Delete(lockPath); }
                catch (Exception error) when (IsIo(error)) { return LegacyCleanupOutcome.Partial; }
            }
            try { Directory.Delete(legacyFolder, recursive: false); }
            catch (Exception error) when (IsIo(error)) { return LegacyCleanupOutcome.Partial; }
            return LegacyCleanupOutcome.Removed;
        }
        catch (Exception error) when (IsIo(error))
        {
            return LegacyCleanupOutcome.Skipped;
        }
    }

    private static bool IsIo(Exception error) =>
        error is IOException or UnauthorizedAccessException or NotSupportedException or ArgumentException or System.Security.SecurityException;

    // ---- Numbers ----

    /// <summary>A read's number as it begins (the counter's next): saves compare reads by it, the higher wins.</summary>
    public long ReadNumber() => Db.Counter.Next();

    /// <summary>A number as the coordinator counts it: one taken before the current store adopted the counter is 0.</summary>
    private long Counted(long number) => number <= 0 || number == long.MaxValue || number <= Db.Counter.AdoptedAt ? 0 : number;

    /// <summary>
    /// What a read's number says about when it began, against a slot's last mark and <c>droppedAt</c> (Slots across a new file):
    /// the number as taken, when it is one (<paramref name="counted"/> otherwise: 0, begun before anything). Marks and drops hold
    /// the session's own numbers as taken, and carry them into a new file, where every earlier read counts as 0 for the other
    /// rules; compared as taken, a read begun after a carried mark or drop still passes it, and one begun before still does not.
    /// A mark or drop a row kept from an earlier session came before every read of this one, so passing it is never wrong; and a
    /// number taken before the store was configured is below every number taken after (the counter adopts the file's ceiling).
    /// </summary>
    /// <summary>Whether a copy was begun before the store was configured (never numbered and not loaded from disk).</summary>
    private static bool IsPreConfigureNumberZero(DatabaseIndex copy, IndexUnitKind kind)
    {
        if (copy.Loaded) return false;
        var raw = kind == IndexUnitKind.Dataset ? copy.StaleSeen : copy.Number;
        return raw <= 0 || raw == long.MaxValue;
    }

    private static long Begun(long raw, long counted) => raw > 0 && raw != long.MaxValue ? raw : counted;

    // ---- The queue ----

    public IndexStoreSink? Sink(IndexStoreScope? scope) => scope is null ? null : new(this, scope);

    /// <summary>The store as configured, when it saves and the epoch's database is the open one; else null.</summary>
    private Open? Active() => Current()?.At;

    /// <summary>The store as configured and the database its epoch reads and writes, when it saves and that database is the
    /// host's open one; else null (store-less, or between an epoch's end and its replacement's open). A host given up for the
    /// session (a mark or counter reservation that failed its retries) is store-less too, though its database is still open: a
    /// mark it could not write must not leave the generation it marks loadable.</summary>
    private (Open At, IndexDb Db)? Current()
    {
        lock (gate) return CurrentLocked();
    }

    private (Open At, IndexDb Db)? CurrentLocked() =>
        open is { Saves: true } at && !disposed && epochDb is { } db && ReferenceEquals(Db.Db, db) && !Db.Terminal ? (at, db) : null;

    private static (byte[] ScopeId, byte[] UnitId) Ids(Open at, IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset)
    {
        var scopeId = IndexStoreNames.ScopeId(at.Keys!.Names, scope);
        return (scopeId, IndexStoreNames.UnitId(at.Keys.Names, scopeId, kind, database, dataset));
    }

    private static (byte[] ScopeId, byte[] UnitId) Ids(Open at, ResourceKey key)
    {
        var scopeId = IndexStoreNames.ScopeId(at.Keys!.Names, IndexStoreScope.Resource);
        return (scopeId, IndexStoreNames.UnitId(at.Keys.Names, scopeId, key));
    }

    private static string NameOf(byte[] unitId) => Convert.ToHexStringLower(unitId);

    /// <summary>Queues <paramref name="read"/>'s save as a unit of <paramref name="scope"/>, in place of any save or deletion
    /// queued for the same unit. A read whose own sync state is past <see cref="IndexStoreLimits.SyncBytes"/> is not saved.
    /// <paramref name="onComplete"/> (if given) fires once when the write finishes, is refused, skipped, replaced, or dropped.</summary>
    public void Save(IndexStoreScope scope, IndexUnitKind kind, DatabaseIndex read, Action? onComplete = null, bool readAlone = false, bool reoffer = false, bool announced = false,
        TaskCompletionSource<ApplySaveOutcome>? outcome = null)
    {
        if (kind == IndexUnitKind.Resource || read.Sync.Length > IndexStoreLimits.SyncBytes || Active() is not { } at
            || read.Database.Length > IndexFileLimits.NameChars || read.Dataset is { Length: > IndexFileLimits.NameChars }
            || IsCopyMarked(read))
        {
            outcome?.TrySetResult(IsCopyMarked(read) ? ApplySaveOutcome.Marked : ApplySaveOutcome.Skipped);
            onComplete?.Invoke();
            return;
        }
        var (scopeId, unitId) = Ids(at, scope, kind, read.Database, read.Dataset);
        // A BigQuery read's number is its stale count as it began (StaleSeen), which pass 2 carries from pass 1.
        var number = kind == IndexUnitKind.Dataset ? read.StaleSeen : read.Number;
        var name = NameOf(unitId);
        // Read-alone saves count against their own bound until their slot is released, never in the write-queue cap (D4).
        var queueBytes = readAlone ? 0 : Math.Max(0, read.QueueBytes > 0 ? read.QueueBytes : read.Bytes);
        var tracker = queueBytes > 0 || onComplete is not null ? new SaveTracker(this, queueBytes, onComplete) : null;
        if (queueBytes > 0) Interlocked.Add(ref queuedWriteBytes, queueBytes);
        Queue(at, name, new SaveWork(at.Epoch, name, kind, read, null, unitId, scopeId, IndexStoreNames.Sync(read.Database, read.Dataset, read.Sync.Span), read.Extra, scope,
            number, read.BuiltOnVersion, Tracker: tracker, ForceSave: read.ForceSave, Reoffer: reoffer, Announced: announced, Outcome: outcome));
    }

    /// <summary>Queues a batch of BigQuery pass-1 datasets (up to 100) to flush with shared block and swap transactions (D14).
    /// Datasets whose turn is taken or that the disk refuses are handled alone. <paramref name="onComplete"/> fires once the
    /// whole batch has finished or been abandoned.</summary>
    public void SaveBatch(IndexStoreScope scope, IReadOnlyList<DatabaseIndex> reads, Action? onComplete = null)
    {
        if (reads.Count == 0 || scope.Provider != IndexProvider.BigQuery || Active() is not { } at)
        {
            onComplete?.Invoke();
            return;
        }
        var items = new List<SaveWork>(reads.Count);
        long totalQueueBytes = 0;
        foreach (var read in reads)
        {
            if (read.Dataset is null || read.Sync.Length > IndexStoreLimits.SyncBytes || read.Database.Length > IndexFileLimits.NameChars || read.Dataset.Length > IndexFileLimits.NameChars)
                continue;
            var (scopeId, unitId) = Ids(at, scope, IndexUnitKind.Dataset, read.Database, read.Dataset);
            var name = NameOf(unitId);
            items.Add(new SaveWork(at.Epoch, name, IndexUnitKind.Dataset, read, null, unitId, scopeId, IndexStoreNames.Sync(read.Database, read.Dataset, read.Sync.Span), read.Extra, scope,
                read.StaleSeen, read.BuiltOnVersion, ForceSave: read.ForceSave));
            totalQueueBytes += Math.Max(0, read.QueueBytes > 0 ? read.QueueBytes : read.Bytes);
        }
        if (items.Count == 0)
        {
            onComplete?.Invoke();
            return;
        }
        var tracker = totalQueueBytes > 0 || onComplete is not null ? new SaveTracker(this, totalQueueBytes, onComplete) : null;
        if (totalQueueBytes > 0) Interlocked.Add(ref queuedWriteBytes, totalQueueBytes);
        bool accepted;
        lock (gate)
        {
            accepted = !disposed && open is not null && open.Epoch == at.Epoch;
            if (accepted)
            {
                batchQueue.Enqueue(new BatchSaveWork(at.Epoch, items, tracker));
                foreach (var item in items)
                {
                    queuedBatchNames[item.Name] = queuedBatchNames.TryGetValue(item.Name, out var count) ? count + 1 : 1;
                    if (item.Read is { } batchRead)
                        queuedBatchReads[batchRead] = queuedBatchReads.TryGetValue(batchRead, out var rCount) ? rCount + 1 : 1;
                }
                Wake();
            }
        }
        if (!accepted) tracker?.Complete();
    }

    internal void Hold(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset)
    {
        if (kind == IndexUnitKind.Resource) return;
        var key = new HeldKey(Convert.ToHexStringLower(scope.Seed), kind, database, dataset, null);
        lock (gate)
            heldUnits[key] = heldUnits.TryGetValue(key, out var existing) ? (scope, existing.Count + 1) : (scope, 1);
    }

    internal void Unhold(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset)
    {
        if (kind == IndexUnitKind.Resource) return;
        var key = new HeldKey(Convert.ToHexStringLower(scope.Seed), kind, database, dataset, null);
        lock (gate)
        {
            if (!heldUnits.TryGetValue(key, out var existing)) return;
            if (existing.Count <= 1) heldUnits.Remove(key);
            else heldUnits[key] = (existing.Scope, existing.Count - 1);
        }
    }

    internal void HoldResource(ResourceKey resource)
    {
        var key = new HeldKey("", IndexUnitKind.Resource, "", null, resource);
        lock (gate)
            heldUnits[key] = heldUnits.TryGetValue(key, out var existing) ? (existing.Scope, existing.Count + 1) : (IndexStoreScope.Resource, 1);
    }

    internal void UnholdResource(ResourceKey resource)
    {
        var key = new HeldKey("", IndexUnitKind.Resource, "", null, resource);
        lock (gate)
        {
            if (!heldUnits.TryGetValue(key, out var existing)) return;
            if (existing.Count <= 1) heldUnits.Remove(key);
            else heldUnits[key] = (existing.Scope, existing.Count - 1);
        }
    }

    private (List<(byte[] Id, string Name)> Entries, HashSet<string> Names, Dictionary<string, List<(IndexStoreScope Scope, HeldKey Key)>> ByName) HeldUnitIds(Open at)
    {
        List<(HeldKey Key, IndexStoreScope Scope)> snapshot;
        lock (gate) snapshot = [.. heldUnits.Select(pair => (pair.Key, pair.Value.Scope))];
        var entries = new List<(byte[] Id, string Name)>(snapshot.Count);
        var names = new HashSet<string>(snapshot.Count, StringComparer.Ordinal);
        var byName = new Dictionary<string, List<(IndexStoreScope Scope, HeldKey Key)>>(snapshot.Count, StringComparer.Ordinal);
        if (snapshot.Count == 0 || at.Keys is not { } keys) return (entries, names, byName);
        var scopeIds = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        byte[]? resourceScopeId = null;
        foreach (var (key, scope) in snapshot)
        {
            byte[] unitId;
            if (key.Kind == IndexUnitKind.Resource && key.Resource is { } res)
            {
                resourceScopeId ??= IndexStoreNames.ScopeId(keys.Names, IndexStoreScope.Resource);
                unitId = IndexStoreNames.UnitId(keys.Names, resourceScopeId, res);
            }
            else
            {
                if (!scopeIds.TryGetValue(key.ScopeHex, out var scopeId))
                    scopeIds[key.ScopeHex] = scopeId = IndexStoreNames.ScopeId(keys.Names, scope);
                unitId = IndexStoreNames.UnitId(keys.Names, scopeId, key.Kind, key.Database, key.Dataset);
            }
            var name = NameOf(unitId);
            if (names.Add(name)) entries.Add((unitId, name));
            if (key.Kind != IndexUnitKind.Resource)
            {
                if (!byName.TryGetValue(name, out var list)) byName[name] = list = new List<(IndexStoreScope, HeldKey)>(1);
                list.Add((scope, key));
            }
        }
        return (entries, names, byName);
    }

    private void NotifyDiskCopyGone(Open at, string name, long maxGeneration, IndexLeftOutCause cause)
    {
        if (DiskCopyGone is null) return;
        var (_, _, byName) = HeldUnitIds(at);
        if (!byName.TryGetValue(name, out var entries) || entries.Count == 0) return;
        var notices = new List<object>(entries.Count);
        foreach (var (scope, key) in entries)
            notices.Add(new IndexDiskGoneNotice(scope, key.Kind, key.Database, key.Dataset, maxGeneration, cause));
        EnqueueNotices(notices);
    }

    private bool HasHeldDatasetLocked(IndexStoreScope scope, string project, string? dataset)
    {
        var scopeHex = Convert.ToHexStringLower(scope.Seed);
        if (dataset is not null)
            return heldUnits.ContainsKey(new HeldKey(scopeHex, IndexUnitKind.Dataset, project, dataset, null));
        foreach (var key in heldUnits.Keys)
            if (key.Kind == IndexUnitKind.Dataset && key.ScopeHex == scopeHex && key.Database == project) return true;
        return false;
    }

    /// <summary>Marks a unit used now (batched into <c>unit_use</c> at most every 30 s): for search hits and lookups.</summary>
    public void MarkUsed(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset = null)
    {
        if (kind == IndexUnitKind.Resource || Current() is not var (at, _)) return;
        var (_, unitId) = Ids(at, scope, kind, database, dataset);
        Used(at, NameOf(unitId), unitId);
    }

    /// <summary>Marks a shared resource set used now.</summary>
    public void MarkResourceUsed(ResourceKey key)
    {
        if (Current() is not var (at, _)) return;
        var (_, unitId) = Ids(at, key);
        Used(at, NameOf(unitId), unitId);
    }

    /// <summary>Whether the unit currently carries <c>too_large</c> or <c>names_too_large</c> on disk.</summary>
    public bool IsFlagged(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset = null)
    {
        if (kind == IndexUnitKind.Resource) return false;
        Open? at;
        lock (gate)
        {
            if (flagged.Count == 0 || CurrentLocked() is not { } cur) return false;
            at = cur.At;
        }
        var (_, unitId) = Ids(at, scope, kind, database, dataset);
        var name = NameOf(unitId);
        lock (gate) return open?.Epoch == at.Epoch && flagged.ContainsKey(name);
    }

    private void SetFlaggedLocked(string name, bool tooLarge, bool namesTooLarge)
    {
        if (tooLarge || namesTooLarge) flagged[name] = (tooLarge, namesTooLarge);
        else flagged.Remove(name);
    }

    /// <summary>The disk limit grew: <c>too_large</c> clears in memory now and on every row by a writer item. Until that clear
    /// commits (or a refusal transaction runs it ahead of recording a new <c>too_large</c>), the version stays ahead so an open or
    /// in-flight save clears old flags first and never has a new-limit flag wiped afterwards.</summary>
    private void ClearTooLargeLocked(long epoch)
    {
        clearTooLargeVersion++;
        ClearTooLargeInMemoryLocked();
        if (CurrentLocked() is { At: var at } && at.Epoch == epoch) Control(new ClearTooLargeWork(epoch));
    }

    /// <summary>Queues a 30-day expiry sweep now (for the checks).</summary>
    internal void TriggerSweep()
    {
        lock (gate)
            if (!disposed && open is { Saves: true } at) Control(new SweepWork(at.Epoch));
    }

    /// <summary>Takes a unit's write turn and pins its slot until disposed (for the checks).</summary>
    internal IDisposable? TryTakeTurnForChecks(string name)
    {
        lock (gate)
        {
            var slot = SlotLocked(name);
            if (slot.TurnHeld) return null;
            slot.TurnHeld = true;
            slot.PinCount++;
            return new TurnRelease(this, slot);
        }
    }

    private sealed class TurnRelease(IndexStore store, Slot slot) : IDisposable
    {
        private int released;
        public void Dispose()
        {
            if (Interlocked.Exchange(ref released, 1) != 0) return;
            lock (store.gate)
            {
                slot.TurnHeld = false;
                slot.PinCount = Math.Max(0, slot.PinCount - 1);
            }
        }
    }

    /// <summary>A number for a BigQuery read as it begins (<see cref="DatabaseIndex.StaleSeen"/>): DDL marks take numbers from the
    /// same counter, so a read begun before a mark has a lower number.</summary>
    public long StaleSeq => Db.Counter.Next();

    private static string StaleKey(IndexStoreScope scope, string project, string? dataset) => Convert.ToHexString(scope.Seed) + "\n" + project + "\n" + dataset;

    /// <summary>DDL changed a BigQuery dataset: its queued save goes, its row becomes a hint row carrying the mark's number, and
    /// no read of it begun before now is saved by any connection of the principal. Whole-project marks (D13, <paramref name="dataset"/>
    /// null) keep stored rows and cold parts and refuse nothing.</summary>
    public void MarkStale(IndexStoreScope scope, string project, string? dataset)
    {
        if (scope.Provider != IndexProvider.BigQuery || dataset is null) return;
        var mark = Db.Counter.Next();
        List<SaveTracker>? dropped = null;
        IndexMarkNotice? notice = null;
        lock (gate)
        {
            if (staleMarks.Count >= MaxStaleMarks && !staleMarks.ContainsKey(StaleKey(scope, project, dataset)))
            {
                staleMarks.Clear();
                staleFloor = mark;
            }
            staleMarks[StaleKey(scope, project, dataset)] = mark;
            foreach (var (name, work) in pending.Where(pair => pair.Value is SaveWork { Read: { } read, Scope: { } of } && Stale(of, read)).ToList())
                if (Unqueue(name, work, ApplySaveOutcome.Marked) is { } tracker) (dropped ??= []).Add(tracker);
            if (disposed) goto Done;
            if (UnitMarked is not null && HasHeldDatasetLocked(scope, project, dataset))
                notice = new IndexMarkNotice(scope, project, dataset, mark);
            // Store-less, or between an epoch's end and its new file's open: remembered, and written as that file opens.
            if (CurrentLocked()?.At is not { } at)
            {
                Remember(new(scope, IndexUnitKind.Dataset, project, dataset, Project: false, mark));
                goto Done;
            }
            var (scopeId, unitId) = Ids(at, scope, IndexUnitKind.Dataset, project, dataset);
            var unitName = NameOf(unitId);
            // The mark's number goes into the slot at once (a placeholder until a writer item seeds it), so a new file made
            // before its hint row is written still gets it.
            var slot = SlotLocked(unitName);
            slot.LastMark = Math.Max(slot.LastMark, mark);
            slot.ScopeId ??= scopeId;
            if (QueueLocked(at, unitName, new MarkWork(at.Epoch, unitName, unitId, scopeId, mark)) is { } replaced) (dropped ??= []).Add(replaced);
            TrimSlotsLocked();
        }
        Done:
        CompleteTrackers(dropped);
        if (notice is { } m) EnqueueNotice(m);
    }

    public bool MarkedSince(IndexStoreScope scope, DatabaseIndex read)
    {
        lock (gate) return Stale(scope, read);
    }

    private bool Stale(IndexStoreScope scope, DatabaseIndex read)
    {
        if (scope.Provider != IndexProvider.BigQuery || read.Dataset is not { } dataset || read.StaleSeen == long.MaxValue) return false;
        if (read.StaleSeen < staleFloor) return true;
        return staleMarks.TryGetValue(StaleKey(scope, read.Database, dataset), out var mark) && mark > read.StaleSeen;
    }

    public void Released(DatabaseIndex read)
    {
        SaveTracker? dropped = null;
        IndexUnitSavedNotice? notice = null;
        lock (gate)
            if (queuedSaves.TryGetValue(read, out var name) && pending.TryGetValue(name, out var work))
            {
                dropped = Unqueue(name, work);
                if (work is SaveWork sw && (sw.Announced || sw.Reoffer || sw.NotifySaved)
                    && sw.Scope is { } scope && UnitSaved is not null
                    && !disposed && open is { Saves: true } at && at.Epoch == sw.Epoch && epochDb is not null
                    && slots.TryGetValue(name, out var slot) && slot.Generation is not null)
                {
                    notice = new IndexUnitSavedNotice(at.Epoch, scope, sw.Kind, read.Database, read.Dataset,
                        Source: null, Generation: 0, Version: -1, KeyGen: 0, slot.StoredBytes, slot.Listing,
                        NamesCount: 0, Count: 0, Modules: 0, Cut: 0, Detailed: false, ChildrenLeftOut: false, DefinitionsLeftOut: false,
                        Sync: []);
                }
            }
        dropped?.Complete();
        if (notice is { } n) EnqueueNotice(n);
    }

    public void ReleasedResource(ResourceSet set)
    {
        SaveTracker? dropped = null;
        lock (gate)
            if (queuedSaves.TryGetValue(set, out var name) && pending.TryGetValue(name, out var work)) dropped = Unqueue(name, work);
        dropped?.Complete();
    }

    private SaveTracker? Unqueue(string name, Work work, ApplySaveOutcome reason = ApplySaveOutcome.Skipped)
    {
        pending.Remove(name);
        if (work is SaveWork save)
        {
            if ((save.Read ?? (object?)save.Set) is { } holder) queuedSaves.Remove(holder);
            save.Outcome?.TrySetResult(reason);
            return save.Tracker;
        }
        return null;
    }

    /// <summary>Queues the shared resource set's save, once per set: a set already saved by this store is only marked used.</summary>
    public void SaveResource(ResourceSet set)
    {
        if (Active() is not { } at) return;
        var (scopeId, unitId) = Ids(at, set.Key);
        var name = NameOf(unitId);
        // A set has no source to be raced by: each save takes a fresh number.
        Queue(at, name, new SaveWork(at.Epoch, name, IndexUnitKind.Resource, null, set, unitId, scopeId, IndexStoreNames.Sync("", null, []), ReadOnlyMemory<byte>.Empty, null, Db.Counter.Next(), -1,
            TouchFirst: savedSets.TryGetValue(set, out _)));
    }

    /// <summary>Queues the deletion of a unit's row, in place of any save queued for it, and stops one being written: the unit
    /// is gone from its source. Reads begun before now are not saved for it (the slot's droppedAt).</summary>
    public void Drop(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset)
    {
        if (kind == IndexUnitKind.Resource) return;
        var number = Db.Counter.Next();
        lock (gate)
        {
            if (disposed) return;
            if (CurrentLocked()?.At is not { } at)
            {
                // A whole-store mark on overflow visits only existing rows. A replacement can
                // still be empty when that happens, before the carried hint reaches the writer.
                if (open is { Saves: true } opening
                    && slots.TryGetValue(NameOf(Ids(opening, scope, kind, database, dataset).UnitId), out var carried))
                    carried.SourceDroppedAt = Math.Max(carried.SourceDroppedAt, number);
                Remember(new(scope, kind, database, dataset, Project: false, 0));
                return;
            }
            var (_, unitId) = Ids(at, scope, kind, database, dataset);
            var name = NameOf(unitId);
            // The drop's number goes into the slot at once, as a mark's does (a placeholder until a writer item seeds it): a read
            // begun before it is refused even if its save comes before the deletion is written, or a new file is made first.
            var slot = SlotLocked(name);
            slot.DroppedAt = Math.Max(slot.DroppedAt, number);
            var replaced = QueueLocked(at, name, new DeleteWork(at.Epoch, name, unitId, number));
            TrimSlotsLocked();
            if (replaced is not null) _ = Task.Run(replaced.Complete);
        }
    }

    private void Remember(LaterDrop drop)
    {
        if (disposed || open is { Mode: IndexStoreMode.Disabled }) return;
        if (later.Count >= MaxStaleMarks) laterOverflow = true;
        else later.Add(drop);
    }

    /// <summary>Queues what was remembered while the store did not save (under the gate, as a store opens). Past the bound, or
    /// with a deletion of an ended epoch, every row of the store is marked instead (a whole-store mark: reads begun before go).</summary>
    private void DropRemembered(Open at)
    {
        // Slots carried from an ended epoch keep their marks: the file gets a hint row for each (one the row already holds, the
        // same file opened again, writes nothing), so a read begun before a mark is never saved into a new file.
        foreach (var (name, slot) in slots)
            if (!slot.Seeded && slot.LastMark > 0 && slot.ScopeId is { } scopeId)
                QueueLocked(at, name, new MarkWork(at.Epoch, name, Convert.FromHexString(name), scopeId, slot.LastMark, Carried: true));
        if (laterOverflow)
        {
            Control(new MarkStoreWork(at.Epoch, Db.Counter.Next()));
            laterOverflow = false;
            later.Clear();
            return;
        }
        foreach (var drop in later)
        {
            var (scopeId, unitId) = Ids(at, drop.Scope, drop.Kind, drop.Database, drop.Dataset);
            var name = NameOf(unitId);
            QueueLocked(at, name, drop.Mark > 0 ? new MarkWork(at.Epoch, name, unitId, scopeId, drop.Mark) : new DeleteWork(at.Epoch, name, unitId, Db.Counter.Next()));
        }
        later.Clear();
    }

    private void Queue(Open at, string name, Work work)
    {
        SaveTracker? dropped;
        lock (gate) dropped = QueueLocked(at, name, work);
        dropped?.Complete();
    }

    private bool PreferQueuedSave(SaveWork queued, SaveWork announcement)
    {
        if (!queued.Announced) return true;
        var listing = Begun(queued.Number, 0);
        var incoming = Begun(announcement.Number, 0);
        if (listing != incoming) return listing > incoming;
        if (listing == 0 || queued.Kind != IndexUnitKind.Dataset || queued.Read is not { } held
            || announcement.Read is not { } next || IsSaveLost(held) || IsCopyMarked(held)) return false;

        if (IsSaveLost(next)) return true;
        var heldVersion = held.Version;
        var nextVersion = next.Version;
        if (heldVersion >= 0 && CopyKeyGen(held) != CurrentKeyGen()) return false;
        if (nextVersion >= 0 && CopyKeyGen(next) != CurrentKeyGen()) return true;
        if (heldVersion >= 0 && nextVersion >= 0) return heldVersion > nextVersion;
        if (heldVersion < 0 && nextVersion < 0) return false;

        // Only a saved version can fill a carried hint. Otherwise an unsaved second pass wins over
        // its base, but loses to a later saved version. Connections can have distinct version cells.
        if (Counted(listing) == 0 && slots.TryGetValue(queued.Name, out var slot) && slot.LastMark > 0)
            return heldVersion >= 0;
        var child = heldVersion < 0 ? held : next;
        var basis = child.BuiltOn is { Value: >= 0 and var version } ? version : child.BuiltOnVersion;
        if (basis < 0) return false;
        return heldVersion >= 0 ? heldVersion > basis : basis >= nextVersion;
    }

    private SaveTracker? QueueLocked(Open at, string name, Work work)
    {
        if (disposed || open is null || open.Epoch != at.Epoch)
        {
            if (work is SaveWork sFence)
                sFence.Outcome?.TrySetResult(disposed ? ApplySaveOutcome.FencedByClear
                    : (at.EndCause == IndexEpochCause.Damage ? ApplySaveOutcome.FencedByDamage : ApplySaveOutcome.FencedByClear));
            return work is SaveWork s0 ? s0.Tracker : null;
        }
        if (work is SaveWork { Read: { } read, Scope: { } scope } s1 && Stale(scope, read))
        {
            s1.Outcome?.TrySetResult(ApplySaveOutcome.Marked);
            return s1.Tracker;
        }
        var queued = pending.TryGetValue(name, out var earlier);
        if (work is SaveWork { TouchFirst: true } s2 && (queued || currentName == name))
        {
            s2.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
            return s2.Tracker;
        }
        // Damage found by a read never displaces what is queued for the unit: a save or deletion of it supersedes the damage.
        if (work is DamageWork && queued) return null;
        // Nor does a save begun before the queued deletion (or with no number to tell): the deletion still has to be written, and
        // the coordinator would refuse the save once it had been.
        if (earlier is DeleteWork deletion && work is SaveWork older && Begun(older.Number, 0) <= deletion.Number)
        {
            Interlocked.Increment(ref skipped);
            older.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
            return older.Tracker;
        }
        // A normal save must never displace, cancel, or race ahead of an ExternalTurn holder (which may still be loading/building
        // before calling SaveUnderTurnAsync): defer any non-turn save whenever ExternalTurnHeld is true or an ExternalTurn save is queued.
        if (work is SaveWork { ExternalTurn: null, Scope: { } ntScope, Read: { } ntRead } nonTurn)
        {
            var ntKey = CoordKeyOf(ntScope, nonTurn.Kind, ntRead.Database, ntRead.Dataset);
            if ((earlier is SaveWork { ExternalTurn: not null })
                || (unitCoords.TryGetValue(ntKey, out var ntCoord) && ntCoord.ExternalTurnHeld))
            {
                if (!deferredTurnSaves.TryGetValue(ntKey, out var dList))
                    deferredTurnSaves[ntKey] = dList = [];
                dList.Add(nonTurn);
                return null;
            }
        }
        // An announcement never displaces a queued live save or a newer held copy.
        // Propagate NotifySaved onto a queued live save so secondary copies whose announce was coalesced behind it still receive
        // IndexUnitSavedNotice when that live save commits (or loses Accept to an existing live generation).
        if (work is SaveWork { Announced: true } ann && earlier is SaveWork existing && PreferQueuedSave(existing, ann))
        {
            if (!existing.Announced && !existing.NotifySaved) pending[name] = existing with { NotifySaved = true };
            Interlocked.Increment(ref skipped);
            ann.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
            return ann.Tracker;
        }
        // When replacing a queued save or cancelling an in-flight save that carried Announced, Reoffer, or NotifySaved,
        // preserve NotifySaved on the replacement so secondary copies whose announce/re-offer was displaced or cancelled
        // still receive IndexUnitSavedNotice.
        if (((earlier is SaveWork earlierSave && (earlierSave.Announced || earlierSave.Reoffer || earlierSave.NotifySaved))
                || (currentName == name && currentNotifySaved))
            && work is SaveWork replacingSave && !replacingSave.Announced && !replacingSave.NotifySaved)
            work = replacingSave with { NotifySaved = true };
        SaveTracker? replaced = null;
        if (queued)
        {
            // When SaveUnderTurnAsync queues an ExternalTurn save and a normal SaveWork already sat in pending[name],
            // defer the normal save into deferredTurnSaves (preserving its holder/tracker for ReleaseUnitTurn) instead of dropping it.
            if (work is SaveWork { ExternalTurn: not null, Scope: { } etScope, Read: { } etRead }
                && earlier is SaveWork { ExternalTurn: null } displaced)
            {
                if ((displaced.Read ?? (object?)displaced.Set) is { } dHolder) queuedSaves.Remove(dHolder);
                var etKey = CoordKeyOf(etScope, displaced.Kind, etRead.Database, etRead.Dataset);
                if (!deferredTurnSaves.TryGetValue(etKey, out var dList))
                    deferredTurnSaves[etKey] = dList = [];
                dList.Add(displaced);
            }
            else
            {
                // An announcement can still fail the version check. Keep the carried mark ahead of it
                // so even a rejected copy leaves the replacement file with its DDL fence.
                if (earlier is MarkWork { Carried: true } carried && work is SaveWork { Announced: true }) Control(carried);
                replaced = Unqueue(name, earlier!, work is MarkWork ? ApplySaveOutcome.Marked : ApplySaveOutcome.VersionMoved);
            }
        }
        else order.Enqueue(name);
        if (work is DeleteWork or MarkWork or DamageWork) deletions.Enqueue(name);
        if (work is DeleteWork drop)
        {
            uses.Remove(name);
            if (slots.TryGetValue(name, out var slot)) slot.SourceDroppedAt = Math.Max(slot.SourceDroppedAt, drop.Number);
        }
        pending[name] = work;
        if (work is SaveWork save && (save.Read ?? (object?)save.Set) is { } holder) queuedSaves[holder] = name;
        // The unit being written is no longer the one to keep: stop it, and this entry takes its place
        // (except DamageWork, Announced, and ExternalTurn saves, which let an in-flight write finish cleanly).
        if (currentName == name && work is not DamageWork && work is not SaveWork { Announced: true } && work is not SaveWork { ExternalTurn: not null })
            try { currentStop?.Cancel(); } catch (ObjectDisposedException) { }
        Wake();
        return replaced;
    }

    private void Control(Work work)
    {
        controls.Enqueue(work);
        Wake();
    }

    private void Wake()
    {
        if (disposed) return;
        useTimer ??= new Timer(_ => UseTick(), null, UseEvery, UseEvery);
        if (worker is not null) return;
        idle = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        worker = new Thread(Run) { IsBackground = true, Name = "Index store", Priority = ThreadPriority.BelowNormal };
        worker.Start();
    }

    private void UseTick()
    {
        lock (gate)
            if (!disposed && open is { Saves: true } at && uses.Count > 0 && !useQueued)
            {
                useQueued = true;
                Control(new UseWork(at.Epoch));
            }
    }

    /// <summary>Writes the use times now rather than at the next tick (the checks and the benches).</summary>
    internal void FlushUses() => UseTick();

    /// <summary>Completes when nothing is queued, nothing is being written, and every off-gate notice has been delivered.</summary>
    internal Task Idle()
    {
        Task writerTask, noticesTask;
        lock (gate) (writerTask, noticesTask) = (idle.Task, noticeIdle.Task);
        return writerTask.IsCompletedSuccessfully && noticesTask.IsCompletedSuccessfully ? Task.CompletedTask : IdleAsync();
    }

    private async Task IdleAsync()
    {
        while (true)
        {
            Task writerTask, noticesTask;
            lock (gate) (writerTask, noticesTask) = (idle.Task, noticeIdle.Task);
            if (writerTask.IsCompletedSuccessfully && noticesTask.IsCompletedSuccessfully) return;
            await Task.WhenAll(writerTask, noticesTask).ConfigureAwait(false);
        }
    }

    private void Run()
    {
        while (true)
        {
            Work? work = null;
            Open? at;
            IndexDb? db;
            Pending? deleting = null;
            var vacuuming = false;
            CancellationTokenSource? stop = null;
            List<SaveTracker>? droppedOnTake = null;
            TaskCompletionSource? doneIdle = null;
            lock (gate)
            {
                // Only the epoch's own database: an item taken before the replacement opened writes nothing (its epoch has ended).
                (at, db) = CurrentLocked() is { } current ? (current.At, current.Db) : (open, null);
                if (!disposed && !controls.TryDequeue(out work))
                {
                    // A save that replaced a queued deletion or mark is taken from the deletions queue: either way the store lets
                    // go of its read as it takes it (a dropped read held here is memory the budget no longer counts, and a later
                    // Released of it would withdraw a newer save of the unit).
                    while (work is null && deletions.TryDequeue(out var urgent))
                        if (pending.Remove(urgent, out work)) work = Taken(work, ref droppedOnTake);
                    if (work is null && batchQueue.TryDequeue(out var batch))
                    {
                        work = batch;
                        var activeNames = new HashSet<string>(batch.Items.Count, StringComparer.Ordinal);
                        var activeReads = new HashSet<DatabaseIndex>(batch.Items.Count, ReferenceEqualityComparer.Instance);
                        foreach (var item in batch.Items)
                        {
                            activeNames.Add(item.Name);
                            if (queuedBatchNames.TryGetValue(item.Name, out var c))
                            {
                                if (c <= 1) queuedBatchNames.Remove(item.Name);
                                else queuedBatchNames[item.Name] = c - 1;
                            }
                            if (item.Read is { } batchRead)
                            {
                                activeReads.Add(batchRead);
                                if (queuedBatchReads.TryGetValue(batchRead, out var rc))
                                {
                                    if (rc <= 1) queuedBatchReads.Remove(batchRead);
                                    else queuedBatchReads[batchRead] = rc - 1;
                                }
                            }
                        }
                        currentBatchNames = activeNames;
                        currentBatchReads = activeReads;
                    }
                    while (work is null && order.TryDequeue(out var name))
                        if (pending.Remove(name, out work)) work = Taken(work, ref droppedOnTake);
                    if (work is null && !deferred.TryDequeue(out deleting) && vacuumPending && db is not null && at is { Saves: true })
                    {
                        vacuumPending = false;
                        vacuuming = true;
                    }
                }
                if (work is null && deleting is null && !vacuuming)
                {
                    worker = null;
                    doneIdle = idle;
                }
                else
                {
                    stop = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                    currentStop = stop;
                    currentName = work switch { SaveWork s => s.Name, DeleteWork d => d.Name, MarkWork m => m.Name, DamageWork h => h.Name, _ => null };
                    currentRead = work is SaveWork sr ? sr.Read : null;
                    currentNotifySaved = work is SaveWork sn && (sn.Announced || sn.Reoffer || sn.NotifySaved);
                    if (work is DeleteWork or MarkWork or DamageWork) runningUrgent = work;
                    if (work is MarkStoreWork storeMark) runningStoreMark = storeMark;
                }
            }
            CompleteTrackers(droppedOnTake);
            if (doneIdle is not null || stop is null)
            {
                doneIdle?.TrySetResult();
                return;
            }
            var deferredSave = false;
            try
            {
                if (db is not null && at is not null && at.Saves)
                {
                    if (deleting is not null) DeleteStep(at, db, deleting, requeueOnMore: true);
                    else if (vacuuming) VacuumStep(at, db);
                    else if (work!.Epoch == at.Epoch)
                        switch (work)
                        {
                            case OpenWork opened: Opening(at, db, opened); break;
                            case ClearTooLargeWork: ClearTooLarge(at, db); break;
                            case SweepWork: SweepPass(at, db, spacePass: false, more: 0, incoming: null, token: stop.Token); break;
                            case UseWork: WriteUses(at, db); break;
                            case SaveWork save: deferredSave = Write(at, db, save, stop.Token); break;
                            case BatchSaveWork batch: WriteBatch(at, db, batch, stop.Token); break;
                            case DeleteWork delete: Remove(at, db, delete); break;
                            case MarkWork mark: MarkUnit(at, db, mark.Name, mark.UnitId, mark.ScopeId, mark.Mark, mark.Attempt, mark.Carried); break;
                            case DamageWork hurt: Damage(at, db, hurt); break;
                            case MarkStoreWork storeMark: MarkStore(at, db, storeMark, stop.Token); break;
                            case DroppedAtWork dropAt: WriteDroppedAt(at, db, dropAt); break;
                        }
                }
            }
            // A closed or replaced store, an abandoned epoch, a stop: not failures.
            catch (OperationCanceledException)
            {
                if (work is SaveWork sw)
                    sw.Outcome?.TrySetResult(OutcomeForCanceled(at, sw));
            }
            catch (IndexDbException error) when (error.Failure is IndexDbFailure.Closed or IndexDbFailure.Interrupted)
            {
                if (work is SaveWork sw)
                    sw.Outcome?.TrySetResult(OutcomeForCanceled(at, sw));
            }
            catch (Exception)
            {
                if (work is SaveWork sw) sw.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                Interlocked.Increment(ref failed);
            }
            finally
            {
                lock (gate) (currentName, currentRead, currentNotifySaved, currentBatchNames, currentBatchReads, currentStop, runningStoreMark, runningUrgent) = (null, null, false, null, null, null, null, null);
                stop.Dispose();
                if (!deferredSave && work is SaveWork finishedSave)
                {
                    finishedSave.Outcome?.TrySetResult(OutcomeForCanceled(at, finishedSave));
                    finishedSave.Tracker?.Complete();
                }
                else if (work is BatchSaveWork { Tracker: { } batchTracker }) batchTracker.Complete();
            }
        }
    }

    private ApplySaveOutcome OutcomeForCanceled(Open? at, SaveWork sw)
    {
        lock (gate)
        {
            if (disposed) return ApplySaveOutcome.FencedByClear;
            if (at is null || open?.Epoch != at.Epoch)
                return (at?.EndCause ?? lastEpochCause) == IndexEpochCause.Damage ? ApplySaveOutcome.FencedByDamage : ApplySaveOutcome.FencedByClear;
            if (sw is { Read: { } read, Scope: { } scope } && Stale(scope, read))
                return ApplySaveOutcome.Marked;
            if (pending.TryGetValue(sw.Name, out var next))
                return next is MarkWork ? ApplySaveOutcome.Marked : ApplySaveOutcome.VersionMoved;
            return ApplySaveOutcome.Skipped;
        }
    }

    /// <summary>A queued item as the writer takes it (under the gate): a save's read is no longer the store's to hold, and a save
    /// a DDL mark has made stale since it was queued is dropped.</summary>
    private Work? Taken(Work? work, ref List<SaveTracker>? dropped)
    {
        if (work is not SaveWork save) return work;
        if ((save.Read ?? (object?)save.Set) is { } holder) queuedSaves.Remove(holder);
        if (save is { Read: { } read, Scope: { } scope } && Stale(scope, read))
        {
            save.Outcome?.TrySetResult(ApplySaveOutcome.Marked);
            if (save.Tracker is { } tracker) (dropped ??= []).Add(tracker);
            return null;
        }
        return work;
    }

    /// <summary>Reads the store holds for queued saves (for the checks).</summary>
    internal int QueuedReads { get { lock (gate) return queuedSaves.Count; } }

    /// <summary>True when <paramref name="read"/> currently has a queued or in-flight save (single or batched) in this store.</summary>
    internal bool IsSaveQueued(DatabaseIndex read)
    {
        lock (gate)
            return queuedSaves.ContainsKey(read) || ReferenceEquals(currentRead, read)
                || queuedBatchReads.ContainsKey(read) || (currentBatchReads is not null && currentBatchReads.Contains(read));
    }

    /// <summary>Throws when the epoch <paramref name="at"/> belongs to has ended (inside every writer item, before it writes). An
    /// epoch writes only to its own database (<see cref="epochDb"/>, cleared as it ends), so passing the fence also says the
    /// database written to is the one the epoch's slots describe.</summary>
    private void Fence(Open at)
    {
        lock (gate)
            if (disposed || open?.Epoch != at.Epoch || epochDb is null) throw new OperationCanceledException();
    }

    // ---- Slots ----

    /// <summary>The unit's slot, made (at the version floor) when it has none. Under the gate.</summary>
    private Slot SlotLocked(string name)
    {
        if (!slots.TryGetValue(name, out var slot)) slots[name] = slot = new Slot { Version = versionFloor, VersionAt = versionFloor };
        return slot;
    }

    /// <summary>Slots in the table now (for the checks).</summary>
    internal int SlotCount { get { lock (gate) return slots.Count; } }

    /// <summary>
    /// Past <see cref="MaxSlots"/>, idle slots go (under the gate), down to three quarters of it: the plan's coordinator keeps a slot
    /// only while something holds the unit or a read or write of it is in flight. A slot seeded from the current file's row loses
    /// nothing the row does not hold, but for its version and, once its row was deleted, its droppedAt, which fold into floors
    /// (<see cref="versionFloor"/>, <see cref="droppedFloor"/>). Kept: <paramref name="keep"/>, the unit being written, a unit with
    /// work queued, every slot not yet seeded, and each carried hint that can still receive its saved version.
    /// </summary>
    private void TrimSlotsLocked(string? keep = null)
    {
        if (slots.Count <= MaxSlots) return;
        var busy = new HashSet<string>(controls.Select(work => work switch { MarkWork mark => mark.Name, DamageWork hurt => hurt.Name, _ => null }).OfType<string>(), StringComparer.Ordinal);
        var target = MaxSlots * 3 / 4;
        foreach (var (name, slot) in slots.ToList())
        {
            if (slots.Count <= target) break;
            if (!slot.Seeded || slot.CanFillCarriedHint || slot.PinCount > 0 || slot.TurnHeld || name == keep || name == currentName || pending.ContainsKey(name) || busy.Contains(name)
                || queuedBatchNames.ContainsKey(name) || (currentBatchNames is not null && currentBatchNames.Contains(name))) continue;
            versionFloor = Math.Max(versionFloor, slot.Version + 1);
            if (!slot.Row && slot.DroppedAt > 0) Interlocked.Exchange(ref droppedFloor, Math.Max(droppedFloor, slot.DroppedAt));
            slots.Remove(name);
        }
    }

    private Slot SlotFor(Open at, IndexDb db, string name, byte[] unitId, byte[]? scopeId = null)
    {
        lock (gate)
            if (slots.TryGetValue(name, out var known) && known.Seeded) return known;
        Seeding?.Invoke(name);
        var row = db.Read(IndexDbPool.Background, slice =>
        {
            using var command = slice.Command(IndexDbSql.SelectUnit);
            command.Parameters.AddWithValue("@id", unitId);
            BindBounds(command);
            using var reader = command.ExecuteReader();
            var seeded = new Slot();
            if (!reader.Read()) return seeded;
            seeded.Row = true;
            seeded.Generation = reader.IsDBNull(0) ? null : reader.GetInt64(0);
            seeded.HasBlocks = seeded.Generation is not null;
            seeded.StoredBytes = Math.Clamp(reader.GetInt64(3), 0, MostStoredBytes);
            seeded.LastBytes = Math.Clamp(reader.GetInt64(4), 0, MostStoredBytes);
            seeded.TooLarge = reader.GetInt64(6) != 0;
            seeded.NamesTooLarge = reader.GetInt64(7) != 0;
            (seeded.Listing, seeded.Applied, seeded.LastMark, seeded.DroppedAt) = (reader.GetInt64(8), reader.GetInt64(9), reader.GetInt64(10), reader.GetInt64(11));
            return seeded;
        });
        lock (gate)
        {
            Fence(at);
            var slot = SlotLocked(name);
            TrimSlotsLocked(keep: name);
            if (slot.Seeded) return slot;
            // A slot carried from an ended epoch, or a mark's placeholder: the row's generation, and the higher of each number.
            (slot.Row, slot.Generation, slot.HasBlocks, slot.StoredBytes, slot.LastBytes, slot.TooLarge, slot.NamesTooLarge) =
                (row.Row, row.Generation, row.HasBlocks, row.StoredBytes, row.LastBytes, row.TooLarge, row.NamesTooLarge);
            SetFlaggedLocked(name, slot.TooLarge, slot.NamesTooLarge);
            slot.Listing = Math.Max(slot.Listing, row.Listing);
            slot.Applied = Math.Max(slot.Applied, row.Applied);
            slot.LastMark = Math.Max(slot.LastMark, row.LastMark);
            slot.DroppedAt = Math.Max(slot.DroppedAt, row.DroppedAt);
            slot.SeededMark = row.LastMark;
            slot.CarriedHint = 0;
            slot.ScopeId ??= scopeId;
            slot.Seeded = true;
            return slot;
        }
    }

    /// <summary>
    /// The coordinator's rule for a save (whole units; docs/search-index.md, Generations):
    /// <list type="number">
    /// <item>a number at or below the slot's last mark or its droppedAt is dropped: DDL or the source moved after the read began
    /// (<paramref name="begun"/>, the number as taken, compared here: <see cref="Begun"/>);</item>
    /// <item>a number-0 read (taken before the store adopted the counter) is saved only where the unit has no row, no mark it is
    /// not known to have begun after, and no version made in this file (<paramref name="versionHere"/>; InsertFirst, which a row
    /// made meanwhile refuses);</item>
    /// <item>a read built on the slot's current version, with <c>applied</c> at or below its number, is accepted (pass 2 on its
    /// pass 1, an announce of the copy the store holds);</item>
    /// <item>a whole read whose number is above both the listing and <c>applied</c> is accepted;</item>
    /// <item>otherwise a SQL Server save is not saved (its copy stays in memory); a BigQuery one is accepted when its number is
    /// above the listing.</item>
    /// </list>
    /// </summary>
    internal static (bool Accept, bool InsertOnly) Accept(bool row, long listing, long applied, long lastMark, long droppedAt, int version, long number, int builtOn, bool bigQuery,
        int? versionHere = null, long? begun = null)
    {
        var taken = begun ?? number;
        if (lastMark > 0 && taken <= lastMark || droppedAt > 0 && taken <= droppedAt) return (false, false);
        // Versions made before the slot crossed to this file were made before the counter adopted it: they count as none. A mark
        // stands against a number-0 read unless the read is known to have begun after it (above, by its number as taken).
        if (number == 0) return (!row && (lastMark == 0 || taken > 0) && (versionHere ?? version) == 0, true);
        if (builtOn >= 0 && builtOn == version && applied <= number) return (true, false);
        if (number > listing && number > applied) return (true, false);
        return (bigQuery && number > listing, false);
    }

    // A unit with no row may be one whose dropped slot went (TrimSlotsLocked): the drops that went count for it, but only against a
    // read begun at or before the highest of them. The floor, like the slot's own last mark and droppedAt, holds the session's own
    // numbers, so all three are compared with the read's number as taken (Begun), not as counted: across a new file every earlier
    // read counts as 0, and a number carried from the old file would otherwise refuse each of them, never only those begun before
    // the mark or drop (an unknown number counts as begun before).
    private (bool Accept, bool InsertOnly) Accept(Slot slot, long number, long raw, int builtOn, bool bigQuery, bool fillHint = false)
    {
        var floor = Interlocked.Read(ref droppedFloor);
        var begun = Begun(raw, number);
        // The carried hint is empty only for first-write admission. It is still a real row whose
        // DroppedAt describes evicted details. CanFillCarriedHint checks source deletions separately.
        var row = slot.Row && !fillHint;
        var dropped = slot.Row ? 0 : (floor == 0 || begun > floor ? slot.DroppedAt : Math.Max(slot.DroppedAt, floor));
        var result = Accept(row, slot.Listing, slot.Applied, slot.LastMark, dropped, slot.Version, number, builtOn, bigQuery, fillHint ? 0 : slot.Version - slot.VersionAt, begun);
        return (result.Accept, result.InsertOnly && !fillHint);
    }

    // ---- Writing ----

    /// <summary>A batch the disk limit refused; <see cref="Needed"/> is what the unit had reached with it (a lower bound of its size).</summary>
    private sealed class Refusal(long needed, bool tooLarge, bool refusedInTx = false, bool staleSkip = false) : Exception
    {
        public long Needed { get; } = needed;
        public bool TooLarge { get; } = tooLarge;
        public bool RefusedInTx { get; } = refusedInTx;
        public bool StaleSkip { get; } = staleSkip;
    }

    private readonly record struct AdmitContext(SaveWork Work, Slot Slot, long Number, bool InsertOnly, long? Expected);
    private readonly record struct AdmitOutcome(bool Admitted, bool RefusedInTx, bool TooLarge, bool StaleSkip = false);
    private readonly record struct SweepRow(string Name, byte[] UnitId, long? Generation, long StoredBytes, long LastBytes, long Listing, long Applied, long LastMark, long DroppedAt);

    /// <summary>The database file's size on disk (<c>index-&lt;n&gt;.db</c> alone: the <c>-wal</c> file is outside the limit, and
    /// the idle checkpoint truncates it).</summary>
    private static long MeasureFileBytes(IndexDb db, long fallback)
    {
        try
        {
            var main = new FileInfo(db.Path);
            return main.Exists && main.Length > 0 ? main.Length : fallback;
        }
        catch (Exception error) when (IsIo(error)) { return fallback; }
    }

    private void UpdateSpace(Open at, IndexDb db, long pageCount, long freelistCount, bool measureFile)
    {
        var inUse = Math.Max(0, pageCount - freelistCount) * db.PageSize;
        var file = measureFile ? MeasureFileBytes(db, pageCount * db.PageSize) : -1L;
        var changed = false;
        lock (gate)
        {
            if (open?.Epoch != at.Epoch) return;
            if (pagesInUse != inUse) { pagesInUse = inUse; changed = true; }
            freelistPages = Math.Max(0, freelistCount);
            if (file >= 0 && fileBytes != file) { fileBytes = file; changed = true; }
        }
        if (changed) Interlocked.Increment(ref changes);
    }

    private void RefreshFileSize(Open at, IndexDb db)
    {
        try
        {
            var (pageCount, freelistCount) = db.Read(IndexDbPool.Background, slice => slice.PageStats());
            UpdateSpace(at, db, pageCount, freelistCount, measureFile: true);
        }
        catch (Exception error) when (Abandoned(error) || error is IndexDbException || IsIo(error)) { }
    }

    /// <summary>Clears <c>too_large</c> on every row when a limit growth has not yet cleared them, then (once committed) in memory.
    /// If a refusal transaction already cleared rows for the latest growth ahead of writing a new-limit flag, this is a no-op.</summary>
    private void ClearTooLarge(Open at, IndexDb db)
    {
        long target;
        lock (gate)
        {
            Fence(at);
            if (clearTooLargeVersion <= clearedTooLargeVersion) return;
            target = clearTooLargeVersion;
        }
        db.WriteAsync(IndexDbWork.Mark, writer =>
        {
            Fence(at);
            return writer.Transaction(() =>
            {
                using var command = writer.Command(IndexDbSql.ClearTooLarge);
                return command.ExecuteNonQuery();
            });
        }).GetAwaiter().GetResult();
        lock (gate)
        {
            if (open?.Epoch != at.Epoch) return;
            if (target > clearedTooLargeVersion) clearedTooLargeVersion = target;
            ClearTooLargeInMemoryLocked();
        }
    }

    private void ClearTooLargeInMemoryLocked()
    {
        foreach (var slot in slots.Values) slot.TooLarge = false;
        foreach (var (name, flags) in flagged.ToList())
            if (flags.NamesTooLarge) flagged[name] = (false, true);
            else flagged.Remove(name);
    }

    /// <summary>The disk limit's one test (Size), shared by admission and the sweep so they never disagree: the payload (stored
    /// bytes less those a sweep removed, plus writes in flight and blocks waiting for deletion) and, when pages are enforced, the
    /// pages in use less what the sweep removed, each with the new bytes.</summary>
    internal static bool Fits(long limit, long stored, long pending, long inFlight, long pages, bool enforcePages, long removed, long more) =>
        Math.Max(0, stored - removed) + pending + inFlight + more <= limit
        && (!enforcePages || Math.Max(0, pages - removed) + more <= limit);

    /// <summary>Whether pages in use are held to the limit too: only a limit that holds the schema's own pages (16) is compared with
    /// them, so the checks' tiny limits test the payload alone. Every limit Options allows (64 MiB up) is.</summary>
    private static bool EnforcesPages(long limit, IndexDb db) => limit >= db.PageSize * 16L;

    /// <summary>Whether <paramref name="more"/> sealed bytes fit the disk limit. Blocks already waiting for deletion are deleted
    /// first (bounded steps) and pages measured again; only then does the sweep run, which makes room (its blocks deleted the
    /// same way before the next try) or refuses the save in its own transaction.</summary>
    private AdmitOutcome Admit(Open at, IndexDb db, long more, long unitBytesBefore, AdmitContext incoming, CancellationToken token)
    {
        var totalUnitSoFar = unitBytesBefore + more;
        bool TryTake()
        {
            lock (gate)
            {
                Fence(at);
                var limit = Math.Min(open!.LimitBytes, LimitForChecks);
                if (!Fits(limit, bytes, pendingBytes, inFlightBytes, pagesInUse, EnforcesPages(limit, db), 0, more)) return false;
                inFlightBytes += more;
                return true;
            }
        }
        var admitted = new AdmitOutcome(Admitted: true, RefusedInTx: false, TooLarge: false);
        for (var pass = 0; ; pass++)
        {
            token.ThrowIfCancellationRequested();
            if (TryTake()) return admitted;
            if (DrainDeferred(at, db, token) && TryTake()) return admitted;
            if (pass >= MaxSweepPasses) break;
            var (refusedInTx, tooLarge, madeRoom, staleSkip) = SweepPass(at, db, spacePass: true, more, totalUnitSoFar, incoming, countSweep: true, token);
            if (refusedInTx) return new(Admitted: false, RefusedInTx: true, TooLarge: tooLarge, StaleSkip: staleSkip);
            if (!madeRoom)
            {
                if (TryTake()) return admitted;
                break;
            }
        }
        lock (gate)
        {
            Fence(at);
            return new(Admitted: false, RefusedInTx: false, TooLarge: totalUnitSoFar > Math.Min(open!.LimitBytes, LimitForChecks));
        }
    }

    /// <summary>Fast-path admission for batched pass-1 saves: takes room only if it already fits payload and pages without sweeping;
    /// otherwise the caller drains deferred deletes and falls back to single-unit <see cref="Write"/>, which runs <see cref="SweepPass"/>.</summary>
    private bool TryAdmitFast(Open at, IndexDb db, long more)
    {
        lock (gate)
        {
            Fence(at);
            var limit = Math.Min(open!.LimitBytes, LimitForChecks);
            if (!Fits(limit, bytes, pendingBytes, inFlightBytes, pagesInUse, EnforcesPages(limit, db), 0, more)) return false;
            inFlightBytes += more;
            return true;
        }
    }

    /// <summary>Deletes every block waiting for deletion now, in the deferred path's bounded steps (each its own short transaction),
    /// so admission measures what is left rather than refusing for blocks about to go. True when it deleted anything.</summary>
    private bool DrainDeferred(Open at, IndexDb db, CancellationToken token)
    {
        var any = false;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            Pending? next;
            lock (gate)
            {
                Fence(at);
                if (!deferred.TryDequeue(out next)) return any;
            }
            any = true;
            try
            {
                while (DeleteStep(at, db, next, requeueOnMore: false)) token.ThrowIfCancellationRequested();
            }
            catch (Exception error) when (Abandoned(error))
            {
                // Still counted as pending: back in the queue for the writer's own deferred path (an ended epoch resets it all).
                lock (gate)
                    if (!disposed && open?.Epoch == at.Epoch) deferred.Enqueue(next);
                throw;
            }
            catch (Exception)
            {
                // The step stopped counting these blocks (DeleteStep); the next open's orphan pass deletes them.
                Interlocked.Increment(ref failed);
                return any;
            }
        }
    }

    /// <summary>
    /// Runs one disk cache sweep in a single short transaction on the writer thread (D3):
    /// <list type="number">
    /// <item>unheld units unused for 30 days (live and hint rows, by the later of <c>used_at</c> and <c>saved_at</c>): removed outright with their <c>unit_use</c> rows;</item>
    /// <item>unheld live units, least recently used first (pushed out to hint rows);</item>
    /// <item>held live units unused for 10 minutes, least recently used first (pushed out to hint rows; skipped for re-offers).</item>
    /// </list>
    /// For every unit the sweep would expire or push out, it try-takes the unit's write turn and pins its slot until the transaction ends,
    /// updating slots only after commit. When <paramref name="spacePass"/> cannot make room, it refuses the incoming save in the same transaction.
    /// </summary>
    private (bool RefusedInTx, bool TooLarge, bool MadeRoom, bool StaleSkip) SweepPass(Open at, IndexDb db, bool spacePass, long more, long totalUnitSoFar = 0, AdmitContext? incoming = null,
        bool countSweep = true, CancellationToken token = default)
    {
        token.ThrowIfCancellationRequested();
        if (spacePass) WriteUses(at, db);
        var (heldEntries, heldNames, heldByName) = HeldUnitIds(at);
        var now = Clock().Ticks;
        var expiredCutoff = now - UnusedAfter.Ticks;
        var heldCutoff = now - HeldGrace.Ticks;
        var pinned = new List<Slot>();
        // Slots TryPin made for units that had none: a placeholder the sweep does not then change is dropped again once unpinned,
        // so sweeping over thousands of rows never leaves a slot a unit (unseeded slots are never trimmed).
        var created = new List<(string Name, Slot Slot)>();
        var actuallyExpired = new List<SweepRow>();
        var actuallyPushed = new List<SweepRow>();
        var refusedInTx = false;
        var incomingTooLarge = false;
        var incomingHintWrote = false;
        var incomingListing = 0L;
        var incomingApplied = 0L;
        var incomingDroppedAt = 0L;
        var incomingStaleSkip = false;
        var clearTarget = 0L;
        long postPages = 0, postFreelist = 0;

        bool TryPin(string name, out Slot? slot)
        {
            lock (gate)
            {
                Fence(at);
                var made = !slots.ContainsKey(name);
                var s = SlotLocked(name);
                if (made) created.Add((name, s));
                if (s.TurnHeld) { slot = null; return false; }
                s.TurnHeld = true;
                s.PinCount++;
                pinned.Add(s);
                slot = s;
                return true;
            }
        }

        var committed = false;
        long? incomingOldGen = null;
        try
        {
            db.WriteAsync(IndexDbWork.Sweep, writer =>
            {
                Fence(at);
                return writer.Transaction(() =>
                {
                    using (var create = writer.Command(IndexDbSql.CreateHeldTemp)) create.ExecuteNonQuery();
                    using (var clear = writer.Command(IndexDbSql.ClearHeldTemp)) clear.ExecuteNonQuery();
                    if (heldEntries.Count > 0)
                    {
                        using var insert = writer.Command(IndexDbSql.InsertHeldTemp);
                        var pUnit = insert.Parameters.Add("@unit", SqliteType.Blob);
                        foreach (var (id, _) in heldEntries)
                        {
                            pUnit.Value = id;
                            insert.ExecuteNonQuery();
                        }
                    }

                    // Snapshot recent in-memory uses that arrived since WriteUses, and current counts under gate.
                    Dictionary<string, long> recentUses;
                    long limit, curBytes, curPending, curInFlight;
                    lock (gate)
                    {
                        Fence(at);
                        limit = Math.Min(open!.LimitBytes, LimitForChecks);
                        (curBytes, curPending, curInFlight) = (bytes, pendingBytes, inFlightBytes);
                        recentUses = uses.Count == 0 ? [] : uses.ToDictionary(pair => pair.Key, pair => pair.Value.Ticks, StringComparer.Ordinal);
                        if (clearTooLargeVersion > clearedTooLargeVersion) clearTarget = clearTooLargeVersion;
                    }
                    // If the disk limit grew while this write was already running, clear old too_large rows first inside this
                    // transaction so a new-limit refusal written below is preserved and the queued ClearTooLargeWork becomes a no-op.
                    if (clearTarget > 0)
                    {
                        using var clearFlags = writer.Command(IndexDbSql.ClearTooLarge);
                        clearFlags.ExecuteNonQuery();
                    }
                    var (pageCount, freelistCount) = writer.PageStats();
                    var pagesNow = Math.Max(0, pageCount - freelistCount) * db.PageSize;
                    var enforcePages = EnforcesPages(limit, db);

                    bool Fits(long removed) => IndexStore.Fits(limit, curBytes, curPending, curInFlight, pagesNow, enforcePages, removed, more);

                    var removedBytes = 0L;
                    var seenNames = new HashSet<string>(StringComparer.Ordinal);

                    // Pass (a): unheld units unused for 30 days (live and hint rows) — removed outright with their unit_use rows.
                    var expiredCandidates = new List<SweepRow>();
                    using (var cmd = writer.Command(IndexDbSql.SweepExpired))
                    {
                        cmd.Parameters.AddWithValue("@cutoff", expiredCutoff);
                        cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                        cmd.Parameters.AddWithValue("@mostId", (long)IdBytes);
                        using var reader = cmd.ExecuteReader();
                        while (reader.Read())
                        {
                            var unitId = Blob(reader, 0);
                            if (unitId is null) continue;
                            var name = NameOf(unitId);
                            if (heldNames.Contains(name)) continue;
                            if (recentUses.TryGetValue(name, out var memTicks) && memTicks > expiredCutoff) continue;
                            long? gen = reader.IsDBNull(1) ? null : reader.GetFieldType(1) == typeof(long) ? reader.GetInt64(1) : null;
                            if (!reader.IsDBNull(1) && gen is null) continue;
                            var stored = Math.Clamp(reader.GetInt64(2), 0, MostStoredBytes);
                            expiredCandidates.Add(new(name, unitId, gen, stored, stored, reader.GetInt64(3), reader.GetInt64(4), reader.GetInt64(5), reader.GetInt64(6)));
                        }
                    }
                    foreach (var row in expiredCandidates)
                    {
                        if (!TryPin(row.Name, out _)) continue;
                        seenNames.Add(row.Name);
                        using var delUnit = writer.Command(IndexDbSql.DeleteUnitIf);
                        delUnit.Parameters.AddWithValue("@id", row.UnitId);
                        delUnit.Parameters.AddWithValue("@replaced", row.Generation is { } g ? g : DBNull.Value);
                        if (delUnit.ExecuteNonQuery() != 1) continue;
                        using var delUse = writer.Command(IndexDbSql.DeleteUse);
                        delUse.Parameters.AddWithValue("@id", row.UnitId);
                        delUse.ExecuteNonQuery();
                        actuallyExpired.Add(row);
                        if (row.Generation is not null) removedBytes += row.StoredBytes;
                    }
                    // The open's (or an explicit) sweep also drops use rows no unit row has left (an earlier build's unguarded upsert).
                    if (!spacePass)
                        using (var orphans = writer.Command(IndexDbSql.DeleteOrphanUses)) orphans.ExecuteNonQuery();

                    // Pass (b) & (c): only when admitting a save and it still doesn't fit.
                    if (spacePass && incoming is { } inc && !Fits(removedBytes))
                    {
                        // Payload-only feasibility (with all stored bytes gone): even when sparse B-tree pages exceed curBytes,
                        // evicting all live units collapses those pages once DrainDeferred deletes their blocks.
                        var canEverFitPayload = curPending + curInFlight + more <= limit && totalUnitSoFar <= limit;
                        var pushCandidates = new List<SweepRow>();
                        var plannedRemoved = removedBytes;

                        if (canEverFitPayload)
                        {
                            // Pass (b): unheld live units, least recently used first.
                            using (var cmd = writer.Command(IndexDbSql.SweepUnheld))
                            {
                                cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                                cmd.Parameters.AddWithValue("@mostId", (long)IdBytes);
                                using var reader = cmd.ExecuteReader();
                                while (!Fits(plannedRemoved) && reader.Read())
                                {
                                    var unitId = Blob(reader, 0);
                                    if (unitId is null) continue;
                                    var name = NameOf(unitId);
                                    if (seenNames.Contains(name) || heldNames.Contains(name)) continue;
                                    if (!TryPin(name, out _)) continue;
                                    seenNames.Add(name);
                                    var gen = reader.GetInt64(1);
                                    var stored = Math.Clamp(reader.GetInt64(2), 0, MostStoredBytes);
                                    var last = Math.Clamp(reader.GetInt64(3), 0, MostStoredBytes);
                                    pushCandidates.Add(new(name, unitId, gen, stored, Math.Max(last, stored), reader.GetInt64(4), reader.GetInt64(5), reader.GetInt64(6), reader.GetInt64(7)));
                                    plannedRemoved += stored;
                                }
                            }

                            // Pass (c): held live units unused for 10 minutes, least recently used first (never for re-offers).
                            if (!Fits(plannedRemoved) && !inc.Work.Reoffer)
                            {
                                using var cmd = writer.Command(IndexDbSql.SweepHeld);
                                cmd.Parameters.AddWithValue("@cutoff", heldCutoff);
                                cmd.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                                cmd.Parameters.AddWithValue("@mostId", (long)IdBytes);
                                using var reader = cmd.ExecuteReader();
                                while (!Fits(plannedRemoved) && reader.Read())
                                {
                                    var unitId = Blob(reader, 0);
                                    if (unitId is null) continue;
                                    var name = NameOf(unitId);
                                    if (seenNames.Contains(name)) continue;
                                    if (recentUses.TryGetValue(name, out var memTicks) && memTicks > heldCutoff) continue;
                                    if (!TryPin(name, out _)) continue;
                                    seenNames.Add(name);
                                    var gen = reader.GetInt64(1);
                                    var stored = Math.Clamp(reader.GetInt64(2), 0, MostStoredBytes);
                                    var last = Math.Clamp(reader.GetInt64(3), 0, MostStoredBytes);
                                    pushCandidates.Add(new(name, unitId, gen, stored, Math.Max(last, stored), reader.GetInt64(4), reader.GetInt64(5), reader.GetInt64(6), reader.GetInt64(7)));
                                    plannedRemoved += stored;
                                }
                            }
                        }

                        var allLiveCleared = curBytes > 0 && plannedRemoved >= curBytes;
                        if (canEverFitPayload && (Fits(plannedRemoved) || allLiveCleared))
                        {
                            foreach (var row in pushCandidates)
                            {
                                using var push = writer.Command(IndexDbSql.PushOutUnit);
                                push.Parameters.AddWithValue("@id", row.UnitId);
                                push.Parameters.AddWithValue("@replaced", row.Generation!.Value);
                                push.Parameters.AddWithValue("@now", now);
                                if (push.ExecuteNonQuery() == 1) actuallyPushed.Add(row);
                            }
                        }
                        else
                        {
                            // Refuse the incoming save in this same transaction, leaving a hint row (never evicting live units for nothing).
                            refusedInTx = true;
                            incomingTooLarge = totalUnitSoFar > limit;
                            long mark, droppedAt;
                            lock (gate)
                            {
                                Fence(at);
                                if (inc.Slot.LastMark > 0 && Begun(inc.Work.Number, inc.Number) <= inc.Slot.LastMark
                                    || inc.Work is { Read: { } held, Scope: { } of } && Stale(of, held))
                                {
                                    incomingStaleSkip = true;
                                    mark = inc.Slot.LastMark;
                                    droppedAt = inc.Slot.DroppedAt;
                                }
                                else
                                {
                                    incomingListing = Math.Max(inc.Slot.Listing, inc.Number);
                                    incomingApplied = Math.Max(inc.Slot.Applied, Math.Max(inc.Number, inc.Work.Read is { } rr ? CopyApplied(rr) : 0L));
                                    mark = inc.Slot.LastMark;
                                    droppedAt = inc.Work.Kind == IndexUnitKind.Dataset && inc.Work.Read is { } dr0
                                        ? (dr0.ClearsDroppedAt && Math.Max(dr0.BuiltByNumber, CopyBuiltBy(dr0)) > inc.Slot.DroppedAt
                                            ? (CopyDroppedAt(dr0) >= Math.Max(dr0.BuiltByNumber, CopyBuiltBy(dr0)) ? CopyDroppedAt(dr0) : 0L)
                                            : Math.Max(inc.Slot.DroppedAt, CopyDroppedAt(dr0)))
                                        : inc.Slot.DroppedAt;
                                    incomingDroppedAt = droppedAt;
                                }
                            }
                            if (!incomingStaleSkip)
                            {
                                using var hint = writer.Command(inc.InsertOnly ? IndexDbSql.HintFirst : IndexDbSql.Hint);
                                var p = hint.Parameters;
                                p.AddWithValue("@id", inc.Work.UnitId);
                                p.AddWithValue("@scope", inc.Work.ScopeId);
                                p.AddWithValue("@lastBytes", totalUnitSoFar);
                                p.AddWithValue("@now", now);
                                p.AddWithValue("@tooLarge", incomingTooLarge ? 1L : 0L);
                                p.AddWithValue("@namesTooLarge", 0L);
                                p.AddWithValue("@listing", incomingListing);
                                p.AddWithValue("@applied", incomingApplied);
                                p.AddWithValue("@mark", mark);
                                p.AddWithValue("@droppedAt", droppedAt);
                                if (!inc.InsertOnly) p.AddWithValue("@replaced", inc.Expected is { } r ? r : DBNull.Value);
                                incomingHintWrote = hint.ExecuteNonQuery() == 1;
                            }
                        }
                    }

                    Sweeping?.Invoke();
                    using (var clear = writer.Command(IndexDbSql.ClearHeldTemp)) clear.ExecuteNonQuery();
                    (postPages, postFreelist) = writer.PageStats();
                    var touched = actuallyExpired.Count + actuallyPushed.Count + (incomingHintWrote ? 1 : 0);
                    if (touched > 0) writer.Wrote(touched * 256L);
                    return true;
                });
            }).GetAwaiter().GetResult();
            committed = true;
            if (refusedInTx && incomingHintWrote && !incomingStaleSkip
                && incoming is { Work: { Kind: IndexUnitKind.Dataset, Read: { } dr } incWork })
                incomingDroppedAt = ClearDroppedAtOnPass(incWork.Scope, incWork.Kind, dr.Database, dr.Dataset, dr, persistIfOpen: false);
        }
        finally
        {
            // Slots move only once the transaction committed, and under the same lock that gives the turns and pins back, so no
            // other thread sees a pinned unit's slot half moved, nor one trimmed between its unpin and its update.
            lock (gate)
            {
                if (committed && open?.Epoch == at.Epoch) ApplySweepLocked();
                foreach (var s in pinned)
                {
                    s.TurnHeld = false;
                    s.PinCount = Math.Max(0, s.PinCount - 1);
                }
                foreach (var (name, s) in created)
                    if (!s.Seeded && s.PinCount == 0 && !s.TurnHeld && s.LastMark == 0 && s.DroppedAt == 0 && s.ScopeId is null
                        && slots.TryGetValue(name, out var current) && ReferenceEquals(current, s))
                        slots.Remove(name);
                if (committed) TrimSlotsLocked();
            }
        }

        // Under the gate, after commit: the slots, counts and flags move, and what the sweep removed waits for the deferred path
        // (admission deletes it before its next try).
        void ApplySweepLocked()
        {
            if (clearTarget > 0)
            {
                if (clearTarget > clearedTooLargeVersion) clearedTooLargeVersion = clearTarget;
                ClearTooLargeInMemoryLocked();
            }
            foreach (var row in actuallyExpired)
            {
                var s = SlotLocked(row.Name);
                var stored = s.Seeded && s.Generation is not null ? s.StoredBytes : row.StoredBytes;
                if (row.Generation is { } gen)
                {
                    Defer(new Pending(row.UnitId, gen, stored));
                    files = Math.Max(0, files - 1);
                    bytes = Math.Max(0, bytes - stored);
                }
                // The row's state is known exactly now (gone), so the slot counts as seeded from this file and can be trimmed.
                (s.Row, s.Generation, s.HasBlocks, s.StoredBytes, s.LastBytes, s.TooLarge, s.NamesTooLarge) = (false, null, false, 0, 0, false, false);
                s.Listing = Math.Max(s.Listing, row.Listing);
                s.Applied = Math.Max(s.Applied, row.Applied);
                s.LastMark = Math.Max(s.LastMark, row.LastMark);
                s.DroppedAt = Math.Max(s.DroppedAt, row.DroppedAt);
                s.SeededMark = row.LastMark;
                s.Seeded = true;
                s.Version++;
                flagged.Remove(row.Name);
                uses.Remove(row.Name);
            }
            foreach (var row in actuallyPushed)
            {
                var s = SlotLocked(row.Name);
                var stored = s.Seeded && s.Generation is not null ? s.StoredBytes : row.StoredBytes;
                Defer(new Pending(row.UnitId, row.Generation!.Value, stored));
                files = Math.Max(0, files - 1);
                bytes = Math.Max(0, bytes - stored);
                // A hint row now, its numbers and flags as the row keeps them; version does not move on a push-out so held copies stay at it.
                (s.Row, s.Generation, s.HasBlocks, s.StoredBytes) = (true, null, false, 0);
                s.LastBytes = Math.Max(s.LastBytes, row.LastBytes);
                s.Listing = Math.Max(s.Listing, row.Listing);
                s.Applied = Math.Max(s.Applied, row.Applied);
                s.LastMark = Math.Max(s.LastMark, row.LastMark);
                s.DroppedAt = Math.Max(s.DroppedAt, row.DroppedAt);
                s.SeededMark = row.LastMark;
                s.Seeded = true;
                if (s.SavedByReoffer)
                {
                    s.PushedOutAfterReoffer = true;
                    s.SavedByReoffer = false;
                }
            }
            if (refusedInTx && incoming is { } inc)
            {
                if (incomingStaleSkip)
                {
                    inc.Work.Outcome?.TrySetResult(ApplySaveOutcome.Marked);
                }
                else if (incomingHintWrote)
                {
                    if (inc.Slot.Generation is { } old)
                    {
                        incomingOldGen = old;
                        Defer(new Pending(inc.Work.UnitId, old, inc.Slot.StoredBytes));
                        files = Math.Max(0, files - 1);
                        bytes = Math.Max(0, bytes - inc.Slot.StoredBytes);
                    }
                    inc.Slot.Row = true;
                    inc.Slot.Generation = null;
                    inc.Slot.HasBlocks = false;
                    inc.Slot.StoredBytes = 0;
                    inc.Slot.LastBytes = totalUnitSoFar;
                    if (incomingTooLarge) inc.Slot.TooLarge = true;
                    inc.Slot.Listing = incomingListing;
                    inc.Slot.Applied = incomingApplied;
                    inc.Slot.DroppedAt = incomingDroppedAt;
                    inc.Slot.Version++;
                    inc.Slot.SavedByReoffer = false;
                    SetFlaggedLocked(inc.Work.Name, inc.Slot.TooLarge, inc.Slot.NamesTooLarge);
                    if (inc.Work.Read is { } read)
                    {
                        read.Version = inc.Slot.Version;
                        SetCopyKeyGen(read, keyGen);
                        if (totalUnitSoFar > 0) read.LastBytes = totalUnitSoFar;
                        read.MarkDiskGone(incomingTooLarge ? IndexLeftOutCause.DiskLimit : IndexLeftOutCause.DiskSpace);
                        if (inc.Work.Scope is { } coordScope && unitCoords.TryGetValue(CoordKeyOf(coordScope, inc.Work.Kind, read.Database, read.Dataset), out var incCoord))
                        {
                            lock (incCoord.Lock)
                            {
                                incCoord.Version = inc.Slot.Version;
                                incCoord.Listing = Math.Max(incCoord.Listing, inc.Slot.Listing);
                                incCoord.Applied = Math.Max(incCoord.Applied, inc.Slot.Applied);
                                incCoord.DroppedAt = inc.Slot.DroppedAt;
                            }
                        }
                        if (inc.Work.Scope is { } commitScope && UnitCommitted is not null)
                            EnqueueNotice(new IndexCommitNotice(commitScope, inc.Work.Kind, read.Database, read.Dataset, -1, inc.Slot.Version, inc.Slot.Listing, inc.Slot.Applied, Refused: true, read));
                    }
                    inc.Work.Outcome?.TrySetResult(ApplySaveOutcome.RefusedDisk);
                }
                else
                {
                    inc.Slot.Seeded = false;
                    inc.Work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
                }
            }
        }

        if (committed)
        {
            if (actuallyExpired.Count > 0) Interlocked.Add(ref expired, actuallyExpired.Count);
            if (actuallyPushed.Count > 0) Interlocked.Add(ref pushedOut, actuallyPushed.Count);
            if (actuallyExpired.Count > 0 || actuallyPushed.Count > 0 || incomingHintWrote) Interlocked.Increment(ref changes);
            if (DiskCopyGone is not null && (actuallyPushed.Count > 0 || incomingOldGen is not null))
            {
                List<object>? notices = null;
                foreach (var row in actuallyPushed)
                {
                    if (!heldByName.TryGetValue(row.Name, out var entries)) continue;
                    notices ??= [];
                    foreach (var (scope, key) in entries)
                        notices.Add(new IndexDiskGoneNotice(scope, key.Kind, key.Database, key.Dataset, row.Generation!.Value, IndexLeftOutCause.DiskSpace));
                }
                if (incomingOldGen is { } oldGen && incoming is { Work: { Scope: { } incScope, Read: { } incRead } incWork })
                {
                    notices ??= [];
                    notices.Add(new IndexDiskGoneNotice(incScope, incWork.Kind, incRead.Database, incRead.Dataset, oldGen,
                        incomingTooLarge ? IndexLeftOutCause.DiskLimit : IndexLeftOutCause.DiskSpace));
                }
                EnqueueNotices(notices);
            }
            if (actuallyPushed.Count > 0 || (refusedInTx && incomingHintWrote)) RefusedOrPushed?.Invoke();
        }
        if (countSweep) Interlocked.Increment(ref sweeps);
        UpdateSpace(at, db, postPages, postFreelist, measureFile: true);
        return (refusedInTx, incomingTooLarge, actuallyExpired.Count > 0 || actuallyPushed.Count > 0, incomingStaleSkip);
    }

    /// <summary>
    /// Seals a unit's blocks and writes them in batches. A names section of one block goes inline into <c>unit_names</c>, where
    /// startup's scope batch reads it with the header; the count is known only once the encoder is done, so the first names
    /// block waits here until a second one arrives (then both are parts) or the encode ends (<see cref="Finish"/>).
    /// </summary>
    private sealed class BlockSink(IndexStore store, IndexDb db, Open at, byte[] unitId, byte[] scopeId, long generation, IndexStoreKeys.Generation seal,
        AdmitContext incoming, CancellationToken token) : IIndexBlockSink
    {
        private readonly List<(IndexSection Section, int Number, byte[] Block, bool Inline)> batch = [];
        private long batchBytes;
        private byte[]? firstName;
        public long Bytes { get; private set; }

        public void Block(IndexSection section, int number, ReadOnlySpan<byte> payload)
        {
            token.ThrowIfCancellationRequested();
            var sealedBlock = seal.SealBlock(section, number, payload);
            if (section == IndexSection.Names && number == 0)
            {
                firstName = sealedBlock;
                return;
            }
            if (section == IndexSection.Names && firstName is { } held)
            {
                firstName = null;
                Add(IndexSection.Names, 0, held, inline: false);
            }
            Add(section, number, sealedBlock, inline: false);
        }

        private void Add(IndexSection section, int number, byte[] sealedBlock, bool inline)
        {
            batch.Add((section, number, sealedBlock, inline));
            batchBytes += sealedBlock.Length;
            if (batchBytes >= BatchBytes) Flush();
        }

        /// <summary>The encode is done: a lone names block goes inline, and the last batch is written.</summary>
        public void Finish()
        {
            if (firstName is { } lone)
            {
                firstName = null;
                Add(IndexSection.Names, 0, lone, inline: true);
            }
            Flush();
        }

        public void Flush()
        {
            if (batch.Count == 0) return;
            var outcome = store.Admit(at, db, batchBytes, Bytes, incoming, token);
            if (!outcome.Admitted) throw new Refusal(Bytes + batchBytes, outcome.TooLarge, outcome.RefusedInTx, outcome.StaleSkip);
            var rows = batch.ToArray();
            var size = batchBytes;
            batch.Clear();
            batchBytes = 0;
            // Counted as written from here: a batch that fails part way leaves at most these blocks, which the orphan path deletes.
            Bytes += size;
            var (pageCount, freelistCount) = db.WriteAsync(IndexDbWork.Blocks, writer =>
            {
                store.Fence(at);
                return writer.Transaction(() =>
                {
                    foreach (var (section, number, block, inline) in rows)
                    {
                        var text = section == IndexSection.ChildNames ? IndexDbSql.InsertChildNames : inline ? IndexDbSql.InsertNamesBlock : IndexDbSql.InsertPart;
                        using var command = writer.Command(text);
                        command.Parameters.AddWithValue("@unit", unitId);
                        command.Parameters.AddWithValue("@generation", generation);
                        command.Parameters.AddWithValue("@block", block);
                        if (text == IndexDbSql.InsertChildNames) command.Parameters.AddWithValue("@scope", scopeId);
                        if (text != IndexDbSql.InsertNamesBlock) command.Parameters.AddWithValue("@number", (long)number);
                        if (text == IndexDbSql.InsertPart) command.Parameters.AddWithValue("@section", (long)section);
                        command.ExecuteNonQuery();
                    }
                    writer.Wrote(size);
                    return writer.PageStats();
                });
            }).GetAwaiter().GetResult();
            store.UpdateSpace(at, db, pageCount, freelistCount, measureFile: false);
        }
    }

    /// <summary>The sealed header: a version byte, the summary's length and bytes, then the sync bytes (database, dataset, own).</summary>
    internal static byte[] HeaderPayload(IndexUnitSummary summary, byte[] sync)
    {
        var summaryBytes = summary.ToBytes();
        var payload = new byte[1 + 2 + summaryBytes.Length + sync.Length];
        payload[0] = 1;
        BinaryPrimitives.WriteUInt16LittleEndian(payload.AsSpan(1), (ushort)summaryBytes.Length);
        summaryBytes.CopyTo(payload, 3);
        sync.CopyTo(payload, 3 + summaryBytes.Length);
        return payload;
    }

    internal static (IndexUnitSummary Summary, byte[] Sync)? ReadHeaderPayload(byte[] payload)
    {
        if (payload.Length < 3 || payload[0] != 1) return null;
        var length = BinaryPrimitives.ReadUInt16LittleEndian(payload.AsSpan(1));
        if (payload.Length < 3 + length) return null;
        return IndexUnitSummary.From(payload.AsSpan(3, length)) is { } summary ? (summary, payload[(3 + length)..]) : null;
    }

    private bool Write(Open at, IndexDb db, SaveWork work, CancellationToken token)
    {
        var coord = work.Scope is { } ws && work.Read is { } wr
            ? GetOrAddCoord(CoordKeyOf(ws, work.Kind, wr.Database, wr.Dataset))
            : null;
        if (coord is not null && work.ExternalTurn is null)
        {
            lock (gate)
            {
                if (coord.ExternalTurnHeld)
                {
                    if (!deferredTurnSaves.TryGetValue(coord.Key, out var list))
                        deferredTurnSaves[coord.Key] = list = [];
                    list.Add(work);
                    return true;
                }
            }
        }
        var slot = SlotFor(at, db, work.Name, work.UnitId);
        if (coord is not null)
        {
            lock (coord.Lock)
            {
                if (coord.DroppedAt > slot.DroppedAt) slot.DroppedAt = coord.DroppedAt;
                else if (slot.Row && slot.DroppedAt > coord.DroppedAt) coord.DroppedAt = slot.DroppedAt;
                if (coord.Applied > slot.Applied) slot.Applied = coord.Applied;
                else if (slot.Applied > coord.Applied) coord.Applied = slot.Applied;
                if (slot.Listing > coord.Listing) coord.Listing = slot.Listing;
                if (slot.Version > coord.Version) coord.Version = slot.Version;
            }
        }
        if (work.TouchFirst && slot.Generation is not null)
        {
            Used(at, work.Name, work.UnitId);
            work.Outcome?.TrySetResult(ApplySaveOutcome.Committed);
            return false;
        }
        if (work.Read is { } marked && IsCopyMarked(marked))
        {
            Interlocked.Increment(ref skipped);
            work.Outcome?.TrySetResult(ApplySaveOutcome.Marked);
            return false;
        }
        // A flagged unit (too_large or names_too_large) is not written again except by Ctrl+Shift+R or a DDL mark's one read.
        if ((slot.TooLarge || slot.NamesTooLarge) && !work.ForceSave)
        {
            Interlocked.Increment(ref skipped);
            work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
            return false;
        }
        var number = Counted(work.Number);
        // Slower BigQuery read below slot.Applied (with listing >= slot.Listing; stale listings < slot.Listing are left to Accept to reject):
        // never overwrite newer applied details on disk with stale data; hand off to an off-writer-thread merge job.
        if (work.Kind == IndexUnitKind.Dataset && work.Read is { } bqRead && work.Scope is { } bqScope
            && work.ExternalTurn is null && !work.Reoffer && !work.Announced && !bqRead.FreshWholeRead
            && slot.Generation is not null && number >= slot.Listing
            && slot.Applied > Math.Max(number, Math.Max(CopyApplied(bqRead), bqRead.BuiltOnApplied)))
        {
            Interlocked.Increment(ref skipped);
            work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
            if (DeferMergeBelowApplied is not null)
                EnqueueNotice(new IndexBelowAppliedNotice(bqScope, bqRead, slot.Applied));
            return false;
        }
            // Persisting the old mark can finish before the service re-announces the held dataset.
            // Only the exact version saved after that mark can fill this otherwise empty slot.
            var fillHint = work.Kind == IndexUnitKind.Dataset && number == 0 && slot.CanFillCarriedHint
                && work.Number == slot.Listing
                && work.Read is { Version: >= 0 } copy && copy.Version == slot.VersionAt && CopyKeyGen(copy) == CurrentKeyGen() && !IsSaveLost(copy);
            if (work.Announced)
            {
                IndexUnitSavedNotice? existingNotice = null;
                var hasLiveGen = false;
                lock (gate)
                {
                    if (disposed || open?.Epoch != at.Epoch || epochDb is null) return false;
                    if (slot.Generation is not null)
                    {
                        hasLiveGen = true;
                        // An announce finding a live generation already on disk (e.g. Encrypted -> NoKeyStore/Unavailable -> Encrypted
                        // reopening the kept file, or another connection's Put committing first) marks the hot copy Saved(0) under gate
                        // (epoch-fenced against Clear/Configure(!Saves)) and notifies secondary copies off-gate.
                        if (work.Read is { } annRead && annRead.FullyHot && !annRead.HydratedOnly && !annRead.PendingPass2
                            && !IsSaveLost(annRead) && !IsCopyMarked(annRead))
                        {
                            if (annRead.DiskCopy != IndexDiskCopy.Saved)
                            {
                                annRead.MarkStored(0);
                                if (slot.StoredBytes > 0) annRead.LastBytes = slot.StoredBytes;
                            }
                            if (work.Scope is { } annScope && UnitSaved is not null)
                            {
                                var rawNum = work.Kind == IndexUnitKind.Dataset
                                    ? (annRead.StaleSeen == long.MaxValue ? 0 : annRead.StaleSeen)
                                    : annRead.Number;
                                existingNotice = new IndexUnitSavedNotice(at.Epoch, annScope, work.Kind, annRead.Database, annRead.Dataset,
                                    annRead, Generation: 0, Version: -1, KeyGen: 0, slot.StoredBytes,
                                    Math.Max(slot.Listing, rawNum),
                                    NamesCount: 0, Count: 0, Modules: 0, Cut: 0, Detailed: false, ChildrenLeftOut: false, DefinitionsLeftOut: false,
                                    Sync: []);
                            }
                        }
                    }
                }
                if (hasLiveGen)
                {
                    if (existingNotice is { } en) EnqueueNotice(en);
                    else NotifyExistingGeneration(at, work, slot);
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                    return false;
                }
                if (work.Read is { } ann && (IsSaveLost(ann) || !fillHint && ann.Version >= 0 && CopyKeyGen(ann) == CurrentKeyGen() && ann.Version != slot.Version))
                {
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
                    return false;
                }
            }
            bool accept, insertOnly;
            if (work.Reoffer)
            {
                if (slot.Generation is not null || slot.PushedOutAfterReoffer
                    || work.Read is not { } reofferRead || reofferRead.PendingPass2 || !reofferRead.FullyHot
                    || IsPreConfigureNumberZero(reofferRead, work.Kind)
                    || IsSaveLost(reofferRead) || reofferRead.Version < 0
                    || CopyKeyGen(reofferRead) != CurrentKeyGen() || reofferRead.Version != slot.Version)
                {
                    if (work.NotifySaved) NotifyExistingGeneration(at, work, slot);
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                    return false;
                }
                var floor = Interlocked.Read(ref droppedFloor);
                var begun = Begun(work.Number, number);
                var effectiveNumber = Math.Max(number, slot.Listing);
                // On a hint row (slot.Row == true) at copy.Version == slot.Version, slot.DroppedAt carries BigQuery dropped-detail
                // metadata rather than a source deletion (which deletes the row and bumps slot.Version). Reject on droppedAt only
                // when !slot.Row; otherwise allow the re-offer and carry Math.Max(slot.DroppedAt, copyDropped) into Swapping.
                var deletedDropped = !slot.Row ? Math.Max(slot.DroppedAt, floor > 0 && begun <= floor ? floor : 0) : 0;
                if (slot.LastMark > 0 && begun <= slot.LastMark || deletedDropped > 0 && begun <= deletedDropped || slot.Applied > effectiveNumber)
                {
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                    return false;
                }
                number = effectiveNumber;
                (accept, insertOnly) = (true, !slot.Row);
            }
            else if (work.ExternalTurn is not null && work.Read is { } applyRead)
            {
                // Apply / 4 h job under unit write turn: replaces a current generation at BuiltOnVersion.
                var begun = Begun(work.Number, number);
                var builtOn = applyRead.BuiltOn is { Value: >= 0 and var based } ? based : work.BuiltOn;
                if (slot.LastMark > 0 && begun <= slot.LastMark)
                {
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Marked);
                    return false;
                }
                if (builtOn >= 0 && builtOn != slot.Version)
                {
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
                    return false;
                }
                if (!slot.Row || slot.Generation is null)
                {
                    // Apply and hydrate only replace a generation, never bringing back a unit whose row is gone.
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                    return false;
                }
                number = Math.Max(number, slot.Listing);
                (accept, insertOnly) = (true, false);
            }
            else
            {
                // Read now, on the writer, after any save of the base read before it: the base's version is set by then.
                var builtOn = work.Read?.BuiltOn is { Value: >= 0 and var based } ? based : work.BuiltOn;
                (accept, insertOnly) = Accept(slot, number, work.Number, builtOn, work.Kind == IndexUnitKind.Dataset, fillHint);
            }
            if (!accept)
            {
                if (!work.Announced && !work.Reoffer && work.Read is { } lost) MarkSaveLost(lost);
                if (work.NotifySaved) NotifyExistingGeneration(at, work, slot);
                Interlocked.Increment(ref skipped);
                work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
                return false;
            }
            lock (gate)
            {
                Fence(at);
                if (slot.TurnHeld)
                {
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                    return false;
                }
                slot.TurnHeld = true;
                slot.PinCount++;
            }
            // The write leases what it encodes (Tiers are immutable and leased), released when the write ends, outside the store's gate.
            using var lease = work.Read?.Lease();
            try
            {
                // A slimmed copy (a tier evicted before the lease was taken) is never saved: it would save the unit without that part
                // (In place, never through Put). Checking the lease rather than the unit after Saving lets an in-progress write finish
                // cleanly if the connection disconnects while it writes.
                if (work.Read is { } leased && (lease is null || lease.Table.ChildrenCold || lease.Table.DefinitionsCold
                    || (lease.Hot & IndexLedgerTier.Names) == 0
                    || leased.Tiered && (lease.Hot & (IndexLedgerTier.Children | IndexLedgerTier.Definitions)) != (IndexLedgerTier.Children | IndexLedgerTier.Definitions)))
                {
                    if (work.NotifySaved) NotifyExistingGeneration(at, work, slot);
                    Interlocked.Increment(ref skipped);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped);
                    return false;
                }
                Saving?.Invoke(work.Name);
                var factsForSave = work.Read is not null ? SanitizeFactsForSave(lease!.Facts, lease.Table) : null;
                var unit = work.Set is { } set ? IndexUnit.Of(set, set.ReadAt) : IndexUnit.Of(work.Read!, work.Kind, lease!.Table, factsForSave);
                var plan = IndexUnitCodec.Prepare(unit, work.Extra.Length);
                var expected = slot.Generation;
                // Past startup's bound: refused with a flag of its own, so startup never meets a figure above it.
                if (plan.Summary.NamesBytes > NamesBound)
                {
                    Refuse(at, db, work, slot, number, insertOnly, tooLarge: false, namesTooLarge: true, lastBytes: 0);
                    return false;
                }
                // From here until the swap, startup knows a row may yet move to a generation this high (a listing reads such rows again).
                lock (gate) writingFrom = Db.Counter.Value + 1;
                try
                {
                    Swapping(at, db, work, slot, unit, plan, number, insertOnly, expected, token);
                }
                finally
                {
                    lock (gate) (writingFrom, swapping) = (null, false);
                }
            }
            finally
            {
                lock (gate)
                {
                    slot.TurnHeld = false;
                    slot.PinCount = Math.Max(0, slot.PinCount - 1);
                }
            }
            return false;
    }

    /// <summary>Epoch-fenced off-gate <c>Generation = 0</c> notice emitted when a <see cref="SaveWork.NotifySaved"/> save
    /// exits early while a live generation already exists in <paramref name="slot"/>, so secondary copies whose announce was
    /// coalesced behind it still transition to <see cref="IndexDiskCopy.Saved"/>.</summary>
    private void NotifyExistingGeneration(Open at, SaveWork work, Slot slot)
    {
        if (work.Scope is not { } scope || work.Read is not { } read || UnitSaved is null) return;
        IndexUnitSavedNotice? notice = null;
        lock (gate)
        {
            if (!disposed && open?.Epoch == at.Epoch && epochDb is not null && slot.Generation is not null)
                notice = new IndexUnitSavedNotice(at.Epoch, scope, work.Kind, read.Database, read.Dataset,
                    Source: null, Generation: 0, Version: -1, KeyGen: 0, slot.StoredBytes, slot.Listing,
                    NamesCount: 0, Count: 0, Modules: 0, Cut: 0, Detailed: false, ChildrenLeftOut: false, DefinitionsLeftOut: false,
                    Sync: []);
        }
        if (notice is { } n) EnqueueNotice(n);
    }

    private void Swapping(Open at, IndexDb db, SaveWork work, Slot slot, IndexUnit unit, IndexUnitCodec.Plan plan, long number, bool insertOnly, long? expected, CancellationToken token)
    {
        var (ok, generation) = Db.Counter.NextGenerationAsync(token).GetAwaiter().GetResult();
        if (!ok) { Interlocked.Increment(ref failed); work.Outcome?.TrySetResult(ApplySaveOutcome.Skipped); return; }
        var salt = IndexStoreKeys.NewSalt();
        var seal = at.Keys!.For(db.StoreId, work.UnitId, generation, salt);
        var incoming = new AdmitContext(work, slot, number, insertOnly, expected);
        var sink = new BlockSink(this, db, at, work.UnitId, work.ScopeId, generation, seal, incoming, token);
        IndexUnitSummary summary;
        try
        {
            summary = IndexUnitCodec.Encode(unit, plan, work.Extra.Span, sink, token);
            sink.Finish();
        }
        catch (Exception error)
        {
            Settle(at, sink.Bytes, sink.Bytes > 0 ? new Pending(work.UnitId, generation, sink.Bytes) : null);
            if (error is Refusal refusal)
            {
                if (refusal.RefusedInTx)
                {
                    if (!refusal.StaleSkip) Interlocked.Increment(ref refused);
                    work.Outcome?.TrySetResult(ApplySaveOutcome.RefusedDisk);
                }
                else Refuse(at, db, work, slot, number, insertOnly, tooLarge: refusal.TooLarge, namesTooLarge: false, lastBytes: refusal.Needed);
                return;
            }
            throw;
        }
        var header = seal.SealHeader(HeaderPayload(summary, work.Sync));
        var stored = sink.Bytes + header.Length;
        // The header counts against the disk limit as the blocks do: a save whose blocks just fit is still refused for it.
        AdmitOutcome admitted;
        try { admitted = Admit(at, db, header.Length, sink.Bytes, incoming, token); }
        catch (Exception)
        {
            Settle(at, sink.Bytes, new Pending(work.UnitId, generation, sink.Bytes));
            throw;
        }
        if (!admitted.Admitted)
        {
            Settle(at, sink.Bytes, new Pending(work.UnitId, generation, sink.Bytes));
            if (admitted.RefusedInTx)
            {
                if (!admitted.StaleSkip) Interlocked.Increment(ref refused);
                work.Outcome?.TrySetResult(ApplySaveOutcome.RefusedDisk);
            }
            else Refuse(at, db, work, slot, number, insertOnly, tooLarge: admitted.TooLarge, namesTooLarge: false, lastBytes: stored);
            return;
        }
        Committing?.Invoke(work.Name);
        var now = Clock().Ticks;
        var saveApplied = Math.Max(slot.Applied, Math.Max(number, work.Read is { } ar ? CopyApplied(ar) : 0L));
        var writeDroppedAt = work.Kind == IndexUnitKind.Dataset && work.Read is { } dropRead
            ? (dropRead.ClearsDroppedAt && Math.Max(dropRead.BuiltByNumber, CopyBuiltBy(dropRead)) > slot.DroppedAt
                ? (CopyDroppedAt(dropRead) >= Math.Max(dropRead.BuiltByNumber, CopyBuiltBy(dropRead)) ? CopyDroppedAt(dropRead) : 0L)
                : Math.Max(slot.DroppedAt, CopyDroppedAt(dropRead)))
            : (work.Reoffer && work.Read is { } rr0 ? Math.Max(slot.DroppedAt, CopyDroppedAt(rr0)) : 0L);
        long changed, pageCount, freelistCount;
        // From here until it is counted, the row may have moved already: a listing that ends meanwhile reads again.
        lock (gate) swapping = true;
        try
        {
            (changed, pageCount, freelistCount) = db.WriteAsync(IndexDbWork.Swap, writer =>
            {
                Fence(at);
                return writer.Transaction(() =>
                {
                    long mark;
                    lock (gate)
                    {
                        // Checked again at the commit (Generations): a DDL mark of the unit or its project that came after the
                        // encode (while the swap waited in the writer's queue, or as the header was sealed) drops the save.
                        // Marks are recorded under the gate, so one that lands after this check is written by its own item,
                        // which follows on this thread and replaces the generation this swap makes.
                        if (disposed || open?.Epoch != at.Epoch || epochDb is null) throw new OperationCanceledException();
                        var begun = Begun(work.Number, number);
                        if (slot.LastMark > 0 && begun <= slot.LastMark || work is { Read: { } held, Scope: { } of } && Stale(of, held)) return (-1L, 0L, 0L);
                        if (slot.SourceDroppedAt > 0 && begun <= slot.SourceDroppedAt) return (0L, 0L, 0L);
                        mark = slot.LastMark;
                    }
                    using var command = writer.Command(insertOnly ? IndexDbSql.InsertFirst : IndexDbSql.Swap);
                    var p = command.Parameters;
                    p.AddWithValue("@id", work.UnitId);
                    p.AddWithValue("@scope", work.ScopeId);
                    p.AddWithValue("@generation", generation);
                    p.AddWithValue("@salt", salt);
                    p.AddWithValue("@header", header);
                    p.AddWithValue("@stored", stored);
                    p.AddWithValue("@namesBytes", Math.Max(0, Math.Min(summary.NamesBytes, NamesBound)));
                    p.AddWithValue("@now", now);
                    p.AddWithValue("@listing", Math.Max(slot.Listing, number));
                    p.AddWithValue("@applied", saveApplied);
                    p.AddWithValue("@mark", mark);
                    p.AddWithValue("@droppedAt", writeDroppedAt);
                    if (!insertOnly) p.AddWithValue("@expected", expected is { } e ? e : DBNull.Value);
                    var rows = command.ExecuteNonQuery();
                    if (rows == 1 && !work.Reoffer)
                    {
                        using var use = writer.Command(IndexDbSql.Used);
                        use.Parameters.AddWithValue("@unit", work.UnitId);
                        use.Parameters.AddWithValue("@at", now);
                        use.ExecuteNonQuery();
                    }
                    writer.Wrote(header.Length + 256);
                    var (pages, free) = writer.PageStats();
                    return ((long)rows, pages, free);
                });
            }).GetAwaiter().GetResult();
        }
        catch (Exception)
        {
            Settle(at, stored, new Pending(work.UnitId, generation, sink.Bytes));
            throw;
        }
        if (changed == -1)
        {
            // Marked since the encode: the new blocks go, and the slot stays as it was (its mark's own item writes the hint row).
            Settle(at, stored, new Pending(work.UnitId, generation, sink.Bytes));
            Interlocked.Increment(ref skipped);
            work.Outcome?.TrySetResult(ApplySaveOutcome.Marked);
            return;
        }
        if (changed != 1)
        {
            // A source drop or a changed row invalidated the swap. Discard its blocks and seed the slot again.
            Settle(at, stored, new Pending(work.UnitId, generation, sink.Bytes));
            if (!work.Announced && !work.Reoffer && work.Read is { } lost) MarkSaveLost(lost);
            lock (gate) slot.Seeded = false;
            Interlocked.Increment(ref skipped);
            work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
            return;
        }
        Swapped?.Invoke(work.Name);
        if (work.Kind == IndexUnitKind.Dataset && work.Read is { } committedRead)
            writeDroppedAt = ClearDroppedAtOnPass(work.Scope, work.Kind, committedRead.Database, committedRead.Dataset, committedRead);
        IndexUnitSavedNotice? savedNotice = null;
        IndexCommitNotice? commitNotice = null;
        lock (gate)
        {
            inFlightBytes = Math.Max(0, inFlightBytes - stored);
            swaps++;
            swapping = false;
            if (disposed)
            {
                work.Outcome?.TrySetResult(ApplySaveOutcome.FencedByClear);
                return;
            }
            if (open?.Epoch != at.Epoch)
            {
                work.Outcome?.TrySetResult(at.EndCause == IndexEpochCause.Damage ? ApplySaveOutcome.FencedByDamage : ApplySaveOutcome.FencedByClear);
                return;
            }
            if (slot.HasBlocks && expected is { } old) Defer(new Pending(work.UnitId, old, slot.StoredBytes));
            if (slot.Generation is null) files++;
            bytes += stored - (slot.Generation is null ? 0 : slot.StoredBytes);
            slot.Row = true;
            slot.Generation = generation;
            slot.HasBlocks = true;
            slot.StoredBytes = stored;
            slot.LastBytes = stored;
            slot.TooLarge = false;
            slot.NamesTooLarge = false;
            flagged.Remove(work.Name);
            slot.Listing = Math.Max(slot.Listing, number);
            slot.Applied = Math.Max(slot.Applied, saveApplied);
            slot.Version++;
            slot.DroppedAt = writeDroppedAt;
            slot.SavedByReoffer = work.Reoffer;
            slot.PushedOutAfterReoffer = false;
            if (work.Read is { } read)
            {
                read.Version = slot.Version;
                SetCopyKeyGen(read, keyGen);
                read.MarkStored(generation);
                read.LastBytes = stored;
                if (work.Scope is { } coordScope && unitCoords.TryGetValue(CoordKeyOf(coordScope, work.Kind, read.Database, read.Dataset), out var coord))
                {
                    lock (coord.Lock)
                    {
                        coord.Version = slot.Version;
                        coord.Listing = Math.Max(coord.Listing, slot.Listing);
                        coord.Applied = Math.Max(coord.Applied, slot.Applied);
                        coord.DroppedAt = slot.DroppedAt;
                    }
                }
                if (read.IsPass1) read.VersionCell.Pass1Saved = true;
                else if (work.Kind == IndexUnitKind.Dataset && read.BuiltOn is { Pass1Saved: true }) Interlocked.Increment(ref datasetsWrittenTwice);
                if (work.Scope is { } commitScope && UnitCommitted is not null)
                    commitNotice = new IndexCommitNotice(commitScope, work.Kind, read.Database, read.Dataset, generation, slot.Version, slot.Listing, slot.Applied, Refused: false, read);
                if ((work.Announced || work.Reoffer || work.NotifySaved) && work.Scope is { } sc && UnitSaved is not null)
                {
                    var rawNum = work.Kind == IndexUnitKind.Dataset
                        ? (read.StaleSeen == long.MaxValue ? 0 : read.StaleSeen)
                        : read.Number;
                    savedNotice = new IndexUnitSavedNotice(at.Epoch, sc, work.Kind, read.Database, read.Dataset, read,
                        generation, slot.Version, keyGen, stored,
                        Math.Max(slot.Listing, rawNum),
                        unit.Table.NamesCount, unit.Table.Count, read.Modules, read.Cut, read.Detailed,
                        read.ChildrenLeftOut, read.DefinitionsLeftOut, read.Sync.ToArray());
                }
            }
            if (work.Set is { } savedSet) savedSets.AddOrUpdate(savedSet, savedSet);
            if (!work.Reoffer) uses.Remove(work.Name);
        }
        if (savedNotice is { } sn) EnqueueNotice(sn);
        if (commitNotice is { } cn) EnqueueNotice(cn);
        work.Outcome?.TrySetResult(ApplySaveOutcome.Committed);
        UpdateSpace(at, db, pageCount, freelistCount, measureFile: true);
        Interlocked.Increment(ref saved);
        Interlocked.Increment(ref changes);
    }

    private sealed class BatchEntry(SaveWork work, Slot slot, IndexUnit unit, IndexUnitCodec.Plan plan, long number, bool insertOnly, long? expected)
    {
        public SaveWork Work { get; } = work;
        public Slot Slot { get; } = slot;
        public IndexUnit Unit { get; } = unit;
        public IndexUnitCodec.Plan Plan { get; } = plan;
        public long Number { get; } = number;
        public bool InsertOnly { get; } = insertOnly;
        public long? Expected { get; } = expected;
        public long Generation;
        public byte[] Salt = [];
        public IndexStoreKeys.Generation? Seal;
        public IndexUnitSummary? Summary;
        public byte[]? Header;
        public long FlushedBytes;
        public long BufferedBytes;
        public bool HeaderAdmitted;
    }

    /// <summary>Accumulates sealed blocks across up to 100 pass-1 datasets and writes them in shared <see cref="BatchBytes"/>
    /// transactions (D14). Each entry tracks its flushed and buffered bytes so a disk-limit refusal settles only written blocks
    /// and hands refused/remaining entries off to be saved individually.</summary>
    private sealed class BatchBlockSink(IndexStore store, IndexDb db, Open at, CancellationToken token) : IIndexBlockSink
    {
        private readonly List<(BatchEntry Owner, IndexSection Section, int Number, byte[] Block, bool Inline)> batch = [];
        private long batchBytes;
        private BatchEntry? current;
        private byte[]? firstName;

        public void BeginUnit(BatchEntry entry)
        {
            current = entry;
            firstName = null;
        }

        public void Block(IndexSection section, int number, ReadOnlySpan<byte> payload)
        {
            token.ThrowIfCancellationRequested();
            var owner = current!;
            var sealedBlock = owner.Seal!.SealBlock(section, number, payload);
            if (section == IndexSection.Names && number == 0)
            {
                firstName = sealedBlock;
                return;
            }
            if (section == IndexSection.Names && firstName is { } held)
            {
                firstName = null;
                Add(owner, IndexSection.Names, 0, held, inline: false);
            }
            Add(owner, section, number, sealedBlock, inline: false);
        }

        public void EndUnit()
        {
            if (firstName is { } lone)
            {
                firstName = null;
                Add(current!, IndexSection.Names, 0, lone, inline: true);
            }
            current = null;
        }

        private void Add(BatchEntry owner, IndexSection section, int number, byte[] sealedBlock, bool inline)
        {
            batch.Add((owner, section, number, sealedBlock, inline));
            owner.BufferedBytes += sealedBlock.Length;
            batchBytes += sealedBlock.Length;
            if (batchBytes >= BatchBytes) Flush();
        }

        public void ClearUnflushed()
        {
            foreach (var (owner, _, _, _, _) in batch) owner.BufferedBytes = 0;
            batch.Clear();
            batchBytes = 0;
            firstName = null;
            current = null;
        }

        public void Flush()
        {
            if (batch.Count == 0) return;
            if (!store.TryAdmitFast(at, db, batchBytes)) throw new Refusal(batchBytes, tooLarge: false);
            var rows = batch.ToArray();
            var size = batchBytes;
            batch.Clear();
            batchBytes = 0;
            foreach (var (owner, _, _, block, _) in rows)
            {
                owner.FlushedBytes += block.Length;
                owner.BufferedBytes = Math.Max(0, owner.BufferedBytes - block.Length);
            }
            db.WriteAsync(IndexDbWork.Blocks, writer =>
            {
                store.Fence(at);
                return writer.Transaction(() =>
                {
                    foreach (var (owner, section, number, block, inline) in rows)
                    {
                        var text = section == IndexSection.ChildNames ? IndexDbSql.InsertChildNames : inline ? IndexDbSql.InsertNamesBlock : IndexDbSql.InsertPart;
                        using var command = writer.Command(text);
                        command.Parameters.AddWithValue("@unit", owner.Work.UnitId);
                        command.Parameters.AddWithValue("@generation", owner.Generation);
                        command.Parameters.AddWithValue("@block", block);
                        if (text == IndexDbSql.InsertChildNames) command.Parameters.AddWithValue("@scope", owner.Work.ScopeId);
                        if (text != IndexDbSql.InsertNamesBlock) command.Parameters.AddWithValue("@number", (long)number);
                        if (text == IndexDbSql.InsertPart) command.Parameters.AddWithValue("@section", (long)section);
                        command.ExecuteNonQuery();
                    }
                    writer.Wrote(size);
                    return true;
                });
            }).GetAwaiter().GetResult();
        }
    }

    /// <summary>Writes a batch of BigQuery pass-1 datasets using shared block transactions and one shared swap transaction (D14).
    /// Any dataset the disk refuses or whose turn is taken is handled alone through <see cref="Write"/>.</summary>
    private void WriteBatch(Open at, IndexDb db, BatchSaveWork batch, CancellationToken token)
    {
        var ready = new List<BatchEntry>(batch.Items.Count);
        var alone = new List<SaveWork>();
        var leases = new List<IndexTierLease>(batch.Items.Count);
        var seenNames = new HashSet<string>(StringComparer.Ordinal);
        var needDrainOrphans = false;
        try
        {
            foreach (var item in batch.Items)
            {
                token.ThrowIfCancellationRequested();
                Fence(at);
                bool skip;
                lock (gate)
                    skip = (pending.TryGetValue(item.Name, out var queuedWork) && queuedWork is not DamageWork)
                        || item is { Read: { } r, Scope: { } s } && (Stale(s, r) || IsCopyMarked(r));
                if (skip) { Interlocked.Increment(ref skipped); continue; }
                if (!seenNames.Add(item.Name)) { alone.Add(item); continue; }
                var slot = SlotFor(at, db, item.Name, item.UnitId);
                if ((slot.TooLarge || slot.NamesTooLarge) && !item.ForceSave) { Interlocked.Increment(ref skipped); continue; }
                bool deferAlone;
                lock (gate)
                {
                    if (item.Read is { } rSync && unitCoords.TryGetValue(CoordKeyOf(item.Scope, item.Kind, rSync.Database, rSync.Dataset), out var syncCoord))
                    {
                        lock (syncCoord.Lock)
                        {
                            if (syncCoord.DroppedAt > slot.DroppedAt) slot.DroppedAt = syncCoord.DroppedAt;
                            if (syncCoord.Applied > slot.Applied) slot.Applied = syncCoord.Applied;
                        }
                    }
                    if (item.Read is { } rDrop)
                    {
                        var copyDrop = CopyDroppedAt(rDrop);
                        if (copyDrop > slot.DroppedAt) slot.DroppedAt = copyDrop;
                    }
                    var itemNumber = Counted(item.Number);
                    deferAlone = (item.Read is { } rCheck && (
                        (unitCoords.TryGetValue(CoordKeyOf(item.Scope, item.Kind, rCheck.Database, rCheck.Dataset), out var coord) && coord.ExternalTurnHeld)
                        || (slot.Generation is not null && itemNumber >= slot.Listing && slot.Applied > Math.Max(itemNumber, Math.Max(CopyApplied(rCheck), rCheck.BuiltOnApplied)))));
                }
                if (deferAlone) { alone.Add(item); continue; }
                var number = Counted(item.Number);
                var builtOn = item.Read?.BuiltOn is { Value: >= 0 and var based } ? based : item.BuiltOn;
                var (accept, insertOnly) = Accept(slot, number, item.Number, builtOn, bigQuery: true);
                if (!accept)
                {
                    if (item.Read is { } lost) MarkSaveLost(lost);
                    Interlocked.Increment(ref skipped);
                    continue;
                }
                // Lease before checking hotness and encoding (Tiers are immutable and leased), released in finally outside IndexStore.gate.
                var lease = item.Read?.Lease();
                if (lease is not null) leases.Add(lease);
                if (item.Read is { } leased && (lease is null || lease.Table.ChildrenCold || lease.Table.DefinitionsCold
                    || (lease.Hot & IndexLedgerTier.Names) == 0
                    || leased.Tiered && (lease.Hot & (IndexLedgerTier.Children | IndexLedgerTier.Definitions)) != (IndexLedgerTier.Children | IndexLedgerTier.Definitions)))
                {
                    Interlocked.Increment(ref skipped);
                    continue;
                }
                var sanitizedFacts = SanitizeFactsForSave(lease!.Facts, lease.Table);
                var unit = IndexUnit.Of(item.Read!, item.Kind, lease.Table, sanitizedFacts);
                var plan = IndexUnitCodec.Prepare(unit, item.Extra.Length);
                if (plan.Summary.NamesBytes > NamesBound) { alone.Add(item); continue; }
                bool tookTurn;
                lock (gate)
                {
                    Fence(at);
                    tookTurn = !slot.TurnHeld;
                    if (tookTurn)
                    {
                        slot.TurnHeld = true;
                        slot.PinCount++;
                    }
                }
                if (!tookTurn) { alone.Add(item); continue; }
                ready.Add(new BatchEntry(item, slot, unit, plan, number, insertOnly, slot.Generation));
            }

            if (ready.Count > 0)
            {
                lock (gate) writingFrom = Db.Counter.Value + 1;
                var sink = new BatchBlockSink(this, db, at, token);
                var encoded = new List<BatchEntry>(ready.Count);
                BatchEntry? current = null;
                var failedIndex = 0;
                var refused = false;
                try
                {
                    for (var i = 0; i < ready.Count; i++)
                    {
                        failedIndex = i;
                        var entry = ready[i];
                        current = entry;
                        var (ok, generation) = Db.Counter.NextGenerationAsync(token).GetAwaiter().GetResult();
                        if (!ok) { Interlocked.Increment(ref failed); alone.Add(entry.Work); current = null; continue; }
                        entry.Generation = generation;
                        entry.Salt = IndexStoreKeys.NewSalt();
                        entry.Seal = at.Keys!.For(db.StoreId, entry.Work.UnitId, generation, entry.Salt);
                        Saving?.Invoke(entry.Work.Name);
                        sink.BeginUnit(entry);
                        entry.Summary = IndexUnitCodec.Encode(entry.Unit, entry.Plan, entry.Work.Extra.Span, sink, token);
                        sink.EndUnit();
                        encoded.Add(entry);
                        current = null;
                    }
                    if (encoded.Count > 0) sink.Flush();
                }
                catch (Refusal)
                {
                    sink.ClearUnflushed();
                    // Settle every flushed block and drain orphans before retrying alone so pendingBytes cannot starve retries.
                    foreach (var prior in encoded)
                        if (prior.FlushedBytes > 0) { Settle(at, prior.FlushedBytes, new Pending(prior.Work.UnitId, prior.Generation, prior.FlushedBytes)); needDrainOrphans = true; }
                    if (current is { FlushedBytes: > 0 }) { Settle(at, current.FlushedBytes, new Pending(current.Work.UnitId, current.Generation, current.FlushedBytes)); needDrainOrphans = true; }
                    foreach (var prior in encoded) alone.Add(prior.Work);
                    if (current is not null)
                        for (var rest = failedIndex; rest < ready.Count; rest++) alone.Add(ready[rest].Work);
                    encoded.Clear();
                    refused = true;
                }
                catch
                {
                    sink.ClearUnflushed();
                    foreach (var prior in encoded)
                        if (prior.FlushedBytes > 0) Settle(at, prior.FlushedBytes, new Pending(prior.Work.UnitId, prior.Generation, prior.FlushedBytes));
                    if (current is { FlushedBytes: > 0 }) Settle(at, current.FlushedBytes, new Pending(current.Work.UnitId, current.Generation, current.FlushedBytes));
                    throw;
                }

                // Admit headers and commit all ready swaps in ONE shared transaction.
                var swapReady = new List<BatchEntry>(encoded.Count);
                if (!refused)
                {
                    for (var i = 0; i < encoded.Count; i++)
                    {
                        var entry = encoded[i];
                        entry.Header = entry.Seal!.SealHeader(HeaderPayload(entry.Summary!, entry.Work.Sync));
                        bool admitted;
                        try { admitted = TryAdmitFast(at, db, entry.Header.Length); }
                        catch
                        {
                            foreach (var prior in swapReady)
                                Settle(at, prior.FlushedBytes + prior.Header!.Length, prior.FlushedBytes > 0 ? new Pending(prior.Work.UnitId, prior.Generation, prior.FlushedBytes) : null);
                            for (var rest = i; rest < encoded.Count; rest++)
                            {
                                var rem = encoded[rest];
                                if (rem.FlushedBytes > 0) Settle(at, rem.FlushedBytes, new Pending(rem.Work.UnitId, rem.Generation, rem.FlushedBytes));
                            }
                            throw;
                        }
                        if (!admitted)
                        {
                            Settle(at, entry.FlushedBytes, entry.FlushedBytes > 0 ? new Pending(entry.Work.UnitId, entry.Generation, entry.FlushedBytes) : null);
                            if (entry.FlushedBytes > 0) needDrainOrphans = true;
                            alone.Add(entry.Work);
                            continue;
                        }
                        entry.HeaderAdmitted = true;
                        swapReady.Add(entry);
                    }
                }

                if (swapReady.Count > 0)
                {
                    var now = Clock().Ticks;
                    var results = new long[swapReady.Count];
                    long pageCount, freelistCount;
                    lock (gate) swapping = true;
                    try
                    {
                        (pageCount, freelistCount) = db.WriteAsync(IndexDbWork.Swap, writer =>
                        {
                            Fence(at);
                            return writer.Transaction(() =>
                            {
                                long wrote = 0;
                                for (var i = 0; i < swapReady.Count; i++)
                                {
                                    var entry = swapReady[i];
                                    long mark;
                                    lock (gate)
                                    {
                                        if (disposed || open?.Epoch != at.Epoch || epochDb is null) throw new OperationCanceledException();
                                        if (entry.Slot.LastMark > 0 && Begun(entry.Work.Number, entry.Number) <= entry.Slot.LastMark
                                            || entry.Work is { Read: { } held, Scope: { } of } && Stale(of, held))
                                        {
                                            results[i] = -1;
                                            continue;
                                        }
                                        mark = entry.Slot.LastMark;
                                    }
                                    var stored = entry.FlushedBytes + entry.Header!.Length;
                                    var entryApplied = Math.Max(entry.Slot.Applied, Math.Max(entry.Number, entry.Work.Read is { } rr ? CopyApplied(rr) : 0L));
                                    var entryDroppedAt = Math.Max(entry.Slot.DroppedAt, entry.Work.Read is { } dr ? CopyDroppedAt(dr) : 0L);
                                    using var command = writer.Command(entry.InsertOnly ? IndexDbSql.InsertFirst : IndexDbSql.Swap);
                                    var p = command.Parameters;
                                    p.AddWithValue("@id", entry.Work.UnitId);
                                    p.AddWithValue("@scope", entry.Work.ScopeId);
                                    p.AddWithValue("@generation", entry.Generation);
                                    p.AddWithValue("@salt", entry.Salt);
                                    p.AddWithValue("@header", entry.Header);
                                    p.AddWithValue("@stored", stored);
                                    p.AddWithValue("@namesBytes", Math.Max(0, Math.Min(entry.Summary!.NamesBytes, NamesBound)));
                                    p.AddWithValue("@now", now);
                                    p.AddWithValue("@listing", Math.Max(entry.Slot.Listing, entry.Number));
                                    p.AddWithValue("@applied", entryApplied);
                                    p.AddWithValue("@mark", mark);
                                    p.AddWithValue("@droppedAt", entryDroppedAt);
                                    if (!entry.InsertOnly) p.AddWithValue("@expected", entry.Expected is { } e ? e : DBNull.Value);
                                    var rows = command.ExecuteNonQuery();
                                    if (rows == 1)
                                    {
                                        using var use = writer.Command(IndexDbSql.Used);
                                        use.Parameters.AddWithValue("@unit", entry.Work.UnitId);
                                        use.Parameters.AddWithValue("@at", now);
                                        use.ExecuteNonQuery();
                                        wrote += entry.Header.Length + 256;
                                    }
                                    results[i] = rows;
                                }
                                if (wrote > 0) writer.Wrote(wrote);
                                return writer.PageStats();
                            });
                        }).GetAwaiter().GetResult();
                    }
                    catch
                    {
                        foreach (var entry in swapReady)
                            Settle(at, entry.FlushedBytes + entry.Header!.Length, entry.FlushedBytes > 0 ? new Pending(entry.Work.UnitId, entry.Generation, entry.FlushedBytes) : null);
                        throw;
                    }

                    var committed = 0;
                    List<object>? batchCommits = null;
                    lock (gate)
                    {
                        swapping = false;
                        for (var i = 0; i < swapReady.Count; i++)
                        {
                            var entry = swapReady[i];
                            var stored = entry.FlushedBytes + entry.Header!.Length;
                            inFlightBytes = Math.Max(0, inFlightBytes - stored);
                            if (results[i] == 1)
                            {
                                swaps++;
                                if (open?.Epoch != at.Epoch) continue;
                                if (entry.Slot.HasBlocks && entry.Expected is { } old) { Defer(new Pending(entry.Work.UnitId, old, entry.Slot.StoredBytes)); needDrainOrphans = true; }
                                if (entry.Slot.Generation is null) files++;
                                bytes += stored - (entry.Slot.Generation is null ? 0 : entry.Slot.StoredBytes);
                                entry.Slot.Row = true;
                                entry.Slot.Generation = entry.Generation;
                                entry.Slot.HasBlocks = true;
                                entry.Slot.StoredBytes = stored;
                                entry.Slot.LastBytes = stored;
                                entry.Slot.TooLarge = false;
                                entry.Slot.NamesTooLarge = false;
                                flagged.Remove(entry.Work.Name);
                                entry.Slot.Listing = Math.Max(entry.Slot.Listing, entry.Number);
                                entry.Slot.Applied = Math.Max(entry.Slot.Applied, Math.Max(entry.Number, entry.Work.Read is { } rr ? CopyApplied(rr) : 0L));
                                entry.Slot.Version++;
                                if (entry.Work.Read is { } drCopy) entry.Slot.DroppedAt = Math.Max(entry.Slot.DroppedAt, CopyDroppedAt(drCopy));
                                entry.Slot.SavedByReoffer = false;
                                entry.Slot.PushedOutAfterReoffer = false;
                                if (entry.Work.Read is { } read)
                                {
                                    var coordKey = CoordKeyOf(entry.Work.Scope, entry.Work.Kind, read.Database, read.Dataset);
                                    if (!unitCoords.TryGetValue(coordKey, out var coord))
                                        unitCoords[coordKey] = coord = new UnitCoord(coordKey);
                                    lock (coord.Lock)
                                    {
                                        coord.Version = entry.Slot.Version;
                                        coord.Listing = entry.Slot.Listing;
                                        coord.Applied = entry.Slot.Applied;
                                        coord.DroppedAt = Math.Max(coord.DroppedAt, entry.Slot.DroppedAt);
                                        coord.LastMark = entry.Slot.LastMark;
                                        coord.HasDiskCopy = true;
                                    }
                                    read.Version = entry.Slot.Version;
                                    SetCopyKeyGen(read, keyGen);
                                    read.MarkStored(entry.Generation);
                                    read.LastBytes = stored;
                                    if (read.IsPass1) read.VersionCell.Pass1Saved = true;
                                    if (entry.Work.Scope is { } bScope && UnitCommitted is not null)
                                    {
                                        var commit = new IndexCommitNotice(
                                            bScope, entry.Work.Kind, read.Database, read.Dataset,
                                            entry.Generation, entry.Slot.Version, entry.Slot.Listing, entry.Slot.Applied,
                                            Refused: false, read);
                                        (batchCommits ??= []).Add(commit);
                                    }
                                }
                                uses.Remove(entry.Work.Name);
                                committed++;
                            }
                            else
                            {
                                if (entry.FlushedBytes > 0 && open?.Epoch == at.Epoch) { Defer(new Pending(entry.Work.UnitId, entry.Generation, entry.FlushedBytes)); needDrainOrphans = true; }
                                if (results[i] == 0)
                                {
                                    entry.Slot.Seeded = false;
                                    alone.Add(entry.Work);
                                }
                                else Interlocked.Increment(ref skipped);
                            }
                        }
                    }
                    if (batchCommits is not null) EnqueueNotices(batchCommits);
                    if (committed > 0)
                    {
                        UpdateSpace(at, db, pageCount, freelistCount, measureFile: true);
                        Interlocked.Add(ref saved, committed);
                        Interlocked.Add(ref pass1BatchedSaves, committed);
                        Interlocked.Increment(ref pass1BatchTransactions);
                        Interlocked.Increment(ref changes);
                    }
                }
            }
        }
        finally
        {
            lock (gate)
            {
                (writingFrom, swapping) = (null, false);
                foreach (var entry in ready)
                {
                    entry.Slot.TurnHeld = false;
                    entry.Slot.PinCount = Math.Max(0, entry.Slot.PinCount - 1);
                }
            }
            // Leases are disposed strictly outside IndexStore.gate (last lease exit reaches StringPool's gate).
            foreach (var lease in leases) lease.Dispose();
        }

        // Synchronously reclaim any orphaned or replaced blocks before retrying alone, so pendingBytes cannot starve retries.
        bool hasPending;
        lock (gate) hasPending = pendingBytes > 0;
        if (alone.Count > 0 && (needDrainOrphans || hasPending)) DrainDeferred(at, db, token);

        // Handle any dataset the disk refused, whose NamesBytes exceeded the bound, or whose turn was taken, alone.
        foreach (var item in alone)
        {
            token.ThrowIfCancellationRequested();
            bool skip;
            lock (gate)
                skip = (pending.TryGetValue(item.Name, out var queuedWork) && queuedWork is not DamageWork)
                    || item is { Read: { } r, Scope: { } s } && Stale(s, r);
            if (skip) { Interlocked.Increment(ref skipped); continue; }
            Write(at, db, item, token);
        }
    }

    /// <summary>What a save that did not swap leaves: its in-flight bytes go, and its blocks (if any) wait for deletion.</summary>
    private void Settle(Open at, long written, Pending? orphan)
    {
        lock (gate)
        {
            inFlightBytes = Math.Max(0, inFlightBytes - written);
            if (orphan is not null && open?.Epoch == at.Epoch) Defer(orphan);
        }
    }

    private void Defer(Pending blocks)
    {
        deferred.Enqueue(blocks);
        pendingBytes += blocks.Bytes;
        Wake();
    }

    /// <summary>A save the disk refused: the row becomes a hint row with the flag and the save's numbers (the slot moves), and the
    /// generation it held, if any, is deleted. The unit stays whole in memory. A number-0 read leaves a hint only where the unit has no row.</summary>
    private void Refuse(Open at, IndexDb db, SaveWork work, Slot slot, long number, bool insertOnly, bool tooLarge, bool namesTooLarge, long lastBytes)
    {
        var oldGen = slot.Generation;
        var listing = Math.Max(slot.Listing, number);
        var applied = Math.Max(slot.Applied, Math.Max(number, work.Read is { } rr ? CopyApplied(rr) : 0L));
        var hintDropped = work.Kind == IndexUnitKind.Dataset && work.Read is { } dr0
            ? (dr0.ClearsDroppedAt && Math.Max(dr0.BuiltByNumber, CopyBuiltBy(dr0)) > slot.DroppedAt
                ? (CopyDroppedAt(dr0) >= Math.Max(dr0.BuiltByNumber, CopyBuiltBy(dr0)) ? CopyDroppedAt(dr0) : 0L)
                : Math.Max(slot.DroppedAt, CopyDroppedAt(dr0)))
            : slot.DroppedAt;
        var (wrote, effectiveTooLarge) = HintRow(at, db, work.Name, work.UnitId, work.ScopeId, slot, lastBytes, tooLarge, namesTooLarge, listing, applied, slot.LastMark, insertOnly, work, number, effectiveDroppedAt: hintDropped);
        var cause = namesTooLarge ? IndexLeftOutCause.NamesBound : effectiveTooLarge ? IndexLeftOutCause.DiskLimit : IndexLeftOutCause.DiskSpace;
        if (wrote)
        {
            var writeDropped = work.Kind == IndexUnitKind.Dataset && work.Read is { } dr
                ? ClearDroppedAtOnPass(work.Scope, work.Kind, dr.Database, dr.Dataset, dr, persistIfOpen: true)
                : hintDropped;
            IndexCommitNotice? commitNotice = null;
            lock (gate)
                if (open?.Epoch == at.Epoch)
                {
                    slot.Listing = listing;
                    slot.Applied = applied;
                    slot.DroppedAt = writeDropped;
                    slot.LastBytes = lastBytes;
                    if (effectiveTooLarge) slot.TooLarge = true;
                    if (namesTooLarge) slot.NamesTooLarge = true;
                    SetFlaggedLocked(work.Name, slot.TooLarge, slot.NamesTooLarge);
                    slot.Version++;
                    slot.SavedByReoffer = false;
                    if (work.Read is { } read)
                    {
                        read.Version = slot.Version;
                        SetCopyKeyGen(read, keyGen);
                        if (lastBytes > 0) read.LastBytes = lastBytes;
                        if (work.Scope is { } coordScope && unitCoords.TryGetValue(CoordKeyOf(coordScope, work.Kind, read.Database, read.Dataset), out var coord))
                        {
                            lock (coord.Lock)
                            {
                                coord.Version = slot.Version;
                                coord.Listing = Math.Max(coord.Listing, slot.Listing);
                                coord.Applied = Math.Max(coord.Applied, slot.Applied);
                                coord.DroppedAt = slot.DroppedAt;
                            }
                        }
                        if (work.Scope is { } commitScope && UnitCommitted is not null)
                            commitNotice = new IndexCommitNotice(commitScope, work.Kind, read.Database, read.Dataset, -1, slot.Version, slot.Listing, slot.Applied, Refused: true, read);
                    }
                }
            // Its disk copy is gone: what it holds stays hot, all evictable, and an evicted part says why (Tiers, Refused for disk space).
            work.Read?.MarkDiskGone(cause);
            if (oldGen is { } og && work.Scope is { } sc && work.Read is { } r)
                EnqueueNotice(new IndexDiskGoneNotice(sc, work.Kind, r.Database, r.Dataset, og, cause));
            if (commitNotice is { } cn) EnqueueNotice(cn);
            RefusedOrPushed?.Invoke();
            work.Outcome?.TrySetResult(ApplySaveOutcome.RefusedDisk);
        }
        else
        {
            if (!work.Announced && !work.Reoffer && work.Read is { } lost) MarkSaveLost(lost);
            work.Outcome?.TrySetResult(ApplySaveOutcome.VersionMoved);
        }
        Interlocked.Increment(ref refused);
    }

    /// <summary>Writes a hint row in place of the slot's generation (a refusal or damage), and defers that generation's blocks.</summary>
    private (bool Wrote, bool EffectiveTooLarge) HintRow(Open at, IndexDb db, string name, byte[] unitId, byte[] scopeId, Slot slot, long lastBytes, bool tooLarge, bool namesTooLarge, long listing, long applied, long mark,
        bool insertOnly = false, SaveWork? save = null, long number = 0, long? effectiveDroppedAt = null)
    {
        var replaced = slot.Generation;
        var now = Clock().Ticks;
        var (rows, pageCount, freelistCount, clearTarget, effectiveTooLarge) = db.WriteAsync(IndexDbWork.Mark, writer =>
        {
            Fence(at);
            return writer.Transaction(() =>
            {
                long currentMark = mark;
                var pendingClear = 0L;
                var flagTooLarge = tooLarge;
                if (save is not null)
                    lock (gate)
                    {
                        Fence(at);
                        if (slot.LastMark > 0 && Begun(save.Number, number) <= slot.LastMark || save is { Read: { } held, Scope: { } of } && Stale(of, held))
                            return (-1, 0L, 0L, 0L, false);
                        currentMark = Math.Max(mark, slot.LastMark);
                        if (clearTooLargeVersion > clearedTooLargeVersion)
                        {
                            pendingClear = clearTooLargeVersion;
                            if (flagTooLarge) flagTooLarge = lastBytes > Math.Min(open!.LimitBytes, LimitForChecks);
                        }
                    }
                if (pendingClear > 0)
                {
                    using var clearFlags = writer.Command(IndexDbSql.ClearTooLarge);
                    clearFlags.ExecuteNonQuery();
                }
                using var command = writer.Command(insertOnly ? IndexDbSql.HintFirst : IndexDbSql.Hint);
                var p = command.Parameters;
                p.AddWithValue("@id", unitId);
                p.AddWithValue("@scope", scopeId);
                p.AddWithValue("@lastBytes", lastBytes);
                p.AddWithValue("@now", now);
                p.AddWithValue("@tooLarge", flagTooLarge ? 1L : 0L);
                p.AddWithValue("@namesTooLarge", namesTooLarge ? 1L : 0L);
                p.AddWithValue("@listing", listing);
                p.AddWithValue("@applied", applied);
                p.AddWithValue("@mark", currentMark);
                p.AddWithValue("@droppedAt", effectiveDroppedAt ?? slot.DroppedAt);
                if (!insertOnly) p.AddWithValue("@replaced", replaced is { } r ? r : DBNull.Value);
                var changed = command.ExecuteNonQuery();
                var (pages, free) = writer.PageStats();
                return (changed, pages, free, pendingClear, flagTooLarge);
            });
        }).GetAwaiter().GetResult();
        if (clearTarget > 0)
            lock (gate)
                if (open?.Epoch == at.Epoch)
                {
                    if (clearTarget > clearedTooLargeVersion) clearedTooLargeVersion = clearTarget;
                    ClearTooLargeInMemoryLocked();
                }
        if (rows == -1) return (false, effectiveTooLarge);
        ToHint(at, slot, unitId, rows == 1);
        if (rows == 1) UpdateSpace(at, db, pageCount, freelistCount, measureFile: true);
        return (rows == 1, effectiveTooLarge);
    }

    /// <summary>The slot after a hint row replaced its generation (or after the belt refused one: seeded again).</summary>
    private void ToHint(Open at, Slot slot, byte[] unitId, bool wrote)
    {
        lock (gate)
        {
            if (open?.Epoch != at.Epoch) return;
            if (!wrote)
            {
                // The row did not hold what the slot expected: seeded again from it, keeping the slot's numbers.
                slot.Seeded = false;
                return;
            }
            if (slot.Generation is { } old)
            {
                Defer(new Pending(unitId, old, slot.StoredBytes));
                files = Math.Max(0, files - 1);
                bytes = Math.Max(0, bytes - slot.StoredBytes);
            }
            slot.Row = true;
            slot.Generation = null;
            slot.HasBlocks = false;
            slot.StoredBytes = 0;
        }
        Interlocked.Increment(ref changes);
    }

    private void MarkUnit(Open at, IndexDb db, string name, byte[] unitId, byte[] scopeId, long mark, int attempt = 0, bool carried = false)
    {
        Slot slot;
        int rows;
        // The slot's seed is a read that can fail as the write can (busy, I/O, a full disk): either is queued again, so a failed
        // seed never drops the mark, nor ends a project mark's loop over its datasets.
        try
        {
            slot = SlotFor(at, db, name, unitId, scopeId);
            // A mark carried into a file whose row already holds it (the same file opened again) has nothing to write.
            if (carried && slot.SeededMark >= mark) return;
            // The mark's number is in the slot at once, before its write: a save that commits meanwhile carries it into the row,
            // and a write that fails leaves it there for the next try (or for the next file).
            lock (gate)
            {
                slot.LastMark = Math.Max(slot.LastMark, mark);
                slot.ScopeId ??= scopeId;
            }
            var replaced = slot.Generation;
            Marking?.Invoke(name);
            var now = Clock().Ticks;
            rows = db.WriteAsync(IndexDbWork.Mark, writer =>
            {
                Fence(at);
                return writer.Transaction(() =>
                {
                    using var command = writer.Command(IndexDbSql.Mark);
                    var p = command.Parameters;
                    p.AddWithValue("@id", unitId);
                    p.AddWithValue("@scope", scopeId);
                    p.AddWithValue("@now", now);
                    p.AddWithValue("@listing", slot.Listing);
                    p.AddWithValue("@applied", slot.Applied);
                    p.AddWithValue("@mark", Math.Max(slot.LastMark, mark));
                    p.AddWithValue("@droppedAt", slot.DroppedAt);
                    p.AddWithValue("@replaced", replaced is { } r ? r : DBNull.Value);
                    return command.ExecuteNonQuery();
                });
            }).GetAwaiter().GetResult();
        }
        catch (Exception error) when (!Abandoned(error))
        {
            Interlocked.Increment(ref failed);
            Again(at, db, new MarkWork(at.Epoch, name, unitId, scopeId, mark, attempt + 1, carried), attempt + 1);
            return;
        }
        lock (gate)
        {
            if (rows == 1 && open?.Epoch == at.Epoch)
            {
                slot.CarriedHint = carried && !slot.Row && slot.Version == slot.VersionAt && slot.LastMark == mark
                    && slot.Version != slot.LastMarkVersion ? mark : 0;
                slot.LastMarkVersion = ++slot.Version;
            }
        }
        ToHint(at, slot, unitId, rows == 1);
        // The row held another generation than the slot expected (seeded again now): the mark is written again.
        if (rows != 1) Again(at, db, new MarkWork(at.Epoch, name, unitId, scopeId, mark, attempt + 1, carried), attempt + 1);
    }

    /// <summary>A closed or replaced store, an abandoned epoch, a stop: not a failure.</summary>
    private static bool Abandoned(Exception error) =>
        error is OperationCanceledException or IndexDbException { Failure: IndexDbFailure.Closed or IndexDbFailure.Interrupted };

    /// <summary>A mark whose write failed (or a project mark whose read failed) is queued again, ahead of saves, at most
    /// <see cref="MarkAttempts"/> times; past that the store is given up for the session as for a failed counter reservation
    /// (the status says damaged), so a mark is never lost. An ended epoch's slots carry the mark into the next file themselves.</summary>
    private void Again(Open at, IndexDb db, Work work, int attempt)
    {
        lock (gate)
        {
            if (disposed || open?.Epoch != at.Epoch) return;
            if (attempt <= MarkAttempts)
            {
                Control(work);
                return;
            }
        }
        db.GiveUp();
    }

    private void Damage(Open at, IndexDb db, DamageWork work)
    {
        var slot = SlotFor(at, db, work.Name, work.UnitId);
        // Only the generation found damaged: a newer one saved meanwhile stands.
        if (slot.Generation != work.Generation) return;
        var (wrote, _) = HintRow(at, db, work.Name, work.UnitId, work.ScopeId, slot, slot.StoredBytes, false, false, slot.Listing, slot.Applied, slot.LastMark);
        Interlocked.Increment(ref damaged);
        if (wrote)
        {
            NotifyDiskCopyGone(at, work.Name, work.Generation, IndexLeftOutCause.Damage);
            RefusedOrPushed?.Invoke();
        }
    }

    private void Remove(Open at, IndexDb db, DeleteWork work)
    {
        var slot = SlotFor(at, db, work.Name, work.UnitId);
        var (pageCount, freelistCount) = db.WriteAsync(IndexDbWork.Mark, writer =>
        {
            Fence(at);
            return writer.Transaction(() =>
            {
                foreach (var text in new[] { IndexDbSql.DeleteUnit, IndexDbSql.DeleteUse })
                {
                    using var command = writer.Command(text);
                    command.Parameters.AddWithValue("@id", work.UnitId);
                    command.ExecuteNonQuery();
                }
                return writer.PageStats();
            });
        }).GetAwaiter().GetResult();
        lock (gate)
        {
            if (open?.Epoch != at.Epoch) return;
            if (slot.Generation is { } old)
            {
                Defer(new Pending(work.UnitId, old, slot.StoredBytes));
                files = Math.Max(0, files - 1);
                bytes = Math.Max(0, bytes - slot.StoredBytes);
            }
            // No row is left to hold it: the slot keeps the drop's number, so a read begun before it is not saved.
            slot.Row = false;
            slot.Generation = null;
            slot.HasBlocks = false;
            slot.StoredBytes = 0;
            slot.LastBytes = 0;
            slot.TooLarge = false;
            slot.NamesTooLarge = false;
            flagged.Remove(work.Name);
            // As taken, as marks are (Begun): a new file made later keeps it, and still refuses only reads begun before the drop.
            slot.DroppedAt = Math.Max(slot.DroppedAt, work.Number);
            slot.Version++;
            uses.Remove(work.Name);
        }
        UpdateSpace(at, db, pageCount, freelistCount, measureFile: true);
        Interlocked.Increment(ref deleted);
        Interlocked.Increment(ref changes);
    }

    /// <summary>Marks every row of the store (whole-store mark after <c>laterOverflow</c>).</summary>
    private void MarkStore(Open at, IndexDb db, MarkStoreWork work, CancellationToken token)
    {
        List<SavedUnit> units;
        try { units = Rows(at, db, null, token); }
        catch (Exception error) when (!Abandoned(error))
        {
            Interlocked.Increment(ref failed);
            Again(at, db, work with { Attempt = work.Attempt + 1 }, work.Attempt + 1);
            return;
        }
        foreach (var unit in units)
        {
            token.ThrowIfCancellationRequested();
            MarkUnit(at, db, unit.Name, unit.Identity, unit.ScopeId, work.Mark);
        }
    }

    /// <summary>The live rows of a scope (or of the store), by their headers; damaged ones are passed over.</summary>
    private List<SavedUnit> Rows(Open at, IndexDb db, byte[]? scopeId, CancellationToken token)
    {
        var units = new List<SavedUnit>();
        var after = -1L;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            var batch = db.Read(IndexDbPool.Background, slice =>
            {
                using var command = slice.Command(scopeId is null ? IndexDbSql.StoreRows : IndexDbSql.ScopeRows);
                if (scopeId is not null) command.Parameters.AddWithValue("@scope", scopeId);
                command.Parameters.AddWithValue("@rowid", after);
                BindBounds(command);
                using var row = command.ExecuteReader();
                var rows = new List<(long RowId, byte[]? Id, long? Generation, byte[]? Salt, byte[]? Header, byte[]? Scope)>();
                // A blob column holding another type, or longer than it can be (an id, salt or scope, a header past its bound),
                // reads as null without being loaded: the row is passed over.
                while (row.Read())
                    rows.Add((row.GetInt64(0), Blob(row, 1, lengthColumn: scopeId is null ? 7 : 10, IdBytes), row.IsDBNull(2) ? null : row.GetInt64(2),
                        Blob(row, 3, lengthColumn: scopeId is null ? 8 : 11, IndexStoreKeys.SaltBytes), Blob(row, 4, lengthColumn: scopeId is null ? 6 : 9, MostSealedHeader),
                        scopeId ?? Blob(row, 5, lengthColumn: 9, IdBytes)));
                return rows;
            }, token);
            foreach (var (_, id, generation, salt, header, scope) in batch)
                if (id is not null && generation is { } g && salt is not null && header is not null && scope is not null
                    && Describe(at, db, scope, id, g, salt, header, 0, null, 0, null) is { } unit) units.Add(unit);
            if (batch.Count < 256) return units;
            after = batch[^1].RowId;
        }
    }

    private bool DeleteStep(Open at, IndexDb db, Pending blocks, bool requeueOnMore)
    {
        bool more;
        long pageCount, freelistCount;
        try
        {
            Deleting?.Invoke();
            (more, pageCount, freelistCount) = db.WriteAsync(IndexDbWork.Delete, writer =>
            {
                Fence(at);
                return writer.Transaction(() =>
                {
                    var (_, freeBefore) = writer.PageStats();
                    var removed = 0;
                    foreach (var text in new[] { IndexDbSql.DeleteParts, IndexDbSql.DeleteChildNames, IndexDbSql.DeleteFilters, IndexDbSql.DeleteNamesBlock })
                    {
                        using var command = writer.Command(text);
                        command.Parameters.AddWithValue("@unit", blocks.UnitId);
                        command.Parameters.AddWithValue("@generation", blocks.Generation);
                        if (text != IndexDbSql.DeleteNamesBlock) command.Parameters.AddWithValue("@count", (long)DeleteRows);
                        removed += command.ExecuteNonQuery();
                    }
                    var (pagesAfter, freeAfter) = writer.PageStats();
                    var freedPages = Math.Max(0, freeAfter - freeBefore);
                    writer.Wrote(removed * 128L);
                    if (freedPages > 0) writer.VacuumPages(freedPages);
                    return (removed > 0, pagesAfter, freeAfter);
                });
            }).GetAwaiter().GetResult();
        }
        // A step the disk refused (full, busy past its retries): the blocks are no row's current generation, so the next open's
        // orphan pass deletes them; they stop counting against the limit now, or every failure would shrink it for the session.
        // An ended epoch or a closing store resets the count itself.
        catch (Exception error) when (error is not OperationCanceledException && error is not IndexDbException { Failure: IndexDbFailure.Closed or IndexDbFailure.Interrupted })
        {
            lock (gate)
                if (open?.Epoch == at.Epoch) pendingBytes = Math.Max(0, pendingBytes - blocks.Bytes);
            throw;
        }
        lock (gate)
        {
            if (open?.Epoch != at.Epoch) return false;
            // Not all gone yet: the rest follows in later steps, the bytes still counted as pending.
            if (more)
            {
                if (requeueOnMore) deferred.Enqueue(blocks);
            }
            else pendingBytes = Math.Max(0, pendingBytes - blocks.Bytes);
            if (freelistCount > 0)
            {
                vacuumPending = true;
                Wake();
            }
        }
        UpdateSpace(at, db, pageCount, freelistCount, measureFile: !more);
        return more;
    }

    /// <summary>Gives freed pages back in small steps on the background lane (<c>PRAGMA incremental_vacuum(128)</c>), then requests
    /// an idle <c>wal_checkpoint(TRUNCATE)</c> once the freelist drains so the database and WAL files shrink.</summary>
    private void VacuumStep(Open at, IndexDb db)
    {
        Vacuuming?.Invoke();
        var (pageCount, freed, freelistAfter) = db.WriteAsync(IndexDbWork.Vacuum, writer =>
        {
            Fence(at);
            var (pagesBefore, freeBefore) = writer.PageStats();
            if (freeBefore <= 0) return (pagesBefore, 0L, 0L);
            using var command = writer.Command(IndexDbSql.IncrementalVacuumStep);
            command.ExecuteNonQuery();
            var (pagesAfter, freeAfter) = writer.PageStats();
            var moved = Math.Max(0, freeBefore - freeAfter);
            if (moved > 0) writer.VacuumPages(moved);
            return (pagesAfter, moved, freeAfter);
        }).GetAwaiter().GetResult();
        if (freed > 0) Interlocked.Increment(ref vacuums);
        UpdateSpace(at, db, pageCount, freelistAfter, measureFile: true);
        var requestTruncate = false;
        lock (gate)
        {
            if (open?.Epoch != at.Epoch) return;
            if (freelistAfter > 0 && freed > 0)
            {
                vacuumPending = true;
                Wake();
            }
            else if (freelistAfter == 0 && freed > 0) requestTruncate = true;
        }
        if (requestTruncate) db.RequestTruncate();
    }

    /// <summary>The open's own work: what a crash left (generations at or below the counter's value at open that are no row's
    /// current one), the 30-day removal, development builds' files (once a session), flagged units, and the tally.</summary>
    private void Opening(Open at, IndexDb db, OpenWork work)
    {
        bool done;
        lock (gate) (done, legacyDone) = (legacyDone, true);
        if (!done) try { IndexDbFiles.DeleteLegacy(at.Folder); } catch (Exception error) when (IsIo(error)) { }
        var (count, total, pageCount, freelistCount, flaggedRows) = db.Read(IndexDbPool.Background, slice =>
        {
            using var stored = slice.Command(IndexDbSql.StoredBytes);
            // Each row's clear figure counts within its bounds: a damaged one never skews the tally or admission.
            stored.Parameters.AddWithValue("@most", MostStoredBytes);
            using var units = slice.Command(IndexDbSql.UnitCount);
            var (pages, free) = slice.PageStats();
            var flags = new List<(string Name, bool TooLarge, bool NamesTooLarge)>();
            using (var cmd = slice.Command(IndexDbSql.SelectFlagged))
            {
                cmd.Parameters.AddWithValue("@mostId", (long)IdBytes);
                using var reader = cmd.ExecuteReader();
                while (reader.Read())
                {
                    if (Blob(reader, 0, lengthColumn: 3, IdBytes) is { } id)
                        flags.Add((NameOf(id), reader.GetInt64(1) != 0, reader.GetInt64(2) != 0));
                }
            }
            return ((int)(long)units.ExecuteScalar()!, (long)stored.ExecuteScalar()!, pages, free, flags);
        });
        lock (gate)
        {
            Fence(at);
            (files, bytes) = (count, total);
            flagged.Clear();
            foreach (var (name, tooLarge, namesTooLarge) in flaggedRows) flagged[name] = (tooLarge, namesTooLarge);
            if (freelistCount > 0)
            {
                vacuumPending = true;
                Wake();
            }
        }
        UpdateSpace(at, db, pageCount, freelistCount, measureFile: true);
        Interlocked.Increment(ref changes);
        // The disk limit grew before this file opened: the flags just read still hold too_large, so the rows are cleared now.
        bool clearDue;
        lock (gate) clearDue = clearTooLargeVersion > clearedTooLargeVersion;
        if (clearDue)
            try { ClearTooLarge(at, db); }
            catch (Exception error) when (!Abandoned(error)) { Interlocked.Increment(ref failed); }
        foreach (var query in new[] { IndexDbSql.OrphanParts, IndexDbSql.OrphanChildNames, IndexDbSql.OrphanNames, IndexDbSql.OrphanFilters })
        {
            var (unit, generation) = (Array.Empty<byte>(), -1L);
            while (true)
            {
                var batch = db.Read(IndexDbPool.Background, slice =>
                {
                    using var command = slice.Command(query);
                    command.Parameters.AddWithValue("@unit", unit);
                    command.Parameters.AddWithValue("@generation", generation);
                    command.Parameters.AddWithValue("@below", work.Below + 1);
                    command.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                    command.Parameters.AddWithValue("@mostId", (long)IdBytes);
                    using var row = command.ExecuteReader();
                    var rows = new List<(byte[]? Unit, long Generation, long Bytes)>();
                    // Every row is kept for the keyset; one whose unit is not a blob names no unit of this store, and is neither
                    // loaded nor deleted (the query leaves out one longer than an id).
                    while (row.Read()) rows.Add((Blob(row, 0, lengthColumn: 2, IdBytes), row.GetInt64(1), row.IsDBNull(3) ? 0 : Math.Clamp(row.GetInt64(3), 0, MostStoredBytes)));
                    return rows;
                });
                lock (gate)
                {
                    Fence(at);
                    // What they store counts against the disk limit as any pending delete does, until each step finds them gone.
                    foreach (var (id, g, stored) in batch)
                        if (id is not null) Defer(new Pending(id, g, stored));
                }
                if (batch.Count < 256) break;
                // A unit that is not a blob ends the pass (no keyset follows it without loading it): the rest wait for the next open.
                if (batch[^1].Unit is not { } last) break;
                // The keyset only moves forward: a cursor that would not ends the pass, as startup's does.
                var step = last.AsSpan().SequenceCompareTo(unit);
                if (step < 0 || step == 0 && batch[^1].Generation <= generation) break;
                (unit, generation) = (last, batch[^1].Generation);
            }
        }
        // Then the 30-day removal of unheld units (live and hint rows) with their unit_use rows. After the orphan pass, so the
        // generations it removes are deferred once (by the sweep) rather than found again as orphans; and in its own try, so a
        // sweep the disk refuses never costs the orphan pass, which has already run.
        try { SweepPass(at, db, spacePass: false, more: 0, countSweep: false); }
        catch (Exception error) when (!Abandoned(error)) { Interlocked.Increment(ref failed); }
        Interlocked.Increment(ref sweeps);
    }

    private void Used(Open at, string name, byte[] unitId)
    {
        lock (gate)
            if (!disposed && open?.Epoch == at.Epoch)
            {
                uses[name] = (unitId, Clock().Ticks);
                if (slots.TryGetValue(name, out var slot)) slot.PushedOutAfterReoffer = false;
                useTimer ??= new Timer(_ => UseTick(), null, UseEvery, UseEvery);
            }
    }

    /// <summary>
    /// Offers a refused or pushed-out fully hot unit back to the store as an ordinary re-offer save
    /// (<c>Save(..., reoffer: true)</c>, preserving <c>used_at</c>) when:
    /// <list type="bullet">
    /// <item>the unit currently has no stored generation, is not flagged (<c>too_large</c>/<c>names_too_large</c>), and was not pushed out after an earlier re-offer without a use since;</item>
    /// <item>at least <see cref="ReofferEvery"/> (10 minutes) has elapsed since its last re-offer attempt;</item>
    /// <item>at least one copy in <paramref name="copies"/> is fully hot, at the slot's current version, not number-0, not <c>pendingPass2</c>, not save-lost, and not DDL-marked (preferring one whose own <c>droppedAt</c> is unset);</item>
    /// <item>page-aware admission predicts room for its last attempted bytes in free disk room or by pushing out only unheld units (never another held unit).</item>
    /// </list>
    /// Never called under <c>State.Gate</c>, <c>ConnectionIndex.gate</c>, or <see cref="IndexStore"/>'s gate.
    /// </summary>
    internal bool TryReoffer(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset, IReadOnlyList<DatabaseIndex> copies, long extraInFlight, out long reservedBytes)
    {
        reservedBytes = 0;
        if (kind == IndexUnitKind.Resource || copies.Count == 0 || Current() is not var (at, db)) return false;
        var (_, unitId) = Ids(at, scope, kind, database, dataset);
        var name = NameOf(unitId);
        var now = Clock().Ticks;
        var keyEpoch = CurrentKeyGen();
        Slot? slot;
        bool busy;
        long floor;
        lock (gate)
        {
            if (disposed || open?.Epoch != at.Epoch || epochDb is null) return false;
            if (!slots.TryGetValue(name, out slot) || !slot.Seeded) return false;
            busy = pending.ContainsKey(name) || currentName == name || slot.TurnHeld
                || queuedBatchNames.ContainsKey(name) || currentBatchNames is not null && currentBatchNames.Contains(name);
            if (busy || slot.Generation is not null || slot.TooLarge || slot.NamesTooLarge || slot.PushedOutAfterReoffer) return false;
            if (slot.LastReofferTicks > 0 && now - slot.LastReofferTicks < ReofferEvery.Ticks) return false;
            floor = Interlocked.Read(ref droppedFloor);
        }

        // Pick the best eligible copy at the slot's current version, preferring one whose own droppedAt is unset.
        DatabaseIndex? chosen = null;
        long chosenDropped = long.MaxValue;
        int slotVersion;
        long slotLastMark, slotDroppedAt, slotListing, slotApplied, slotLastBytes;
        bool slotHasRow;
        lock (gate)
        {
            if (disposed || open?.Epoch != at.Epoch) return false;
            slotVersion = slot.Version;
            slotLastMark = slot.LastMark;
            slotDroppedAt = slot.DroppedAt;
            slotListing = slot.Listing;
            slotApplied = slot.Applied;
            slotLastBytes = slot.LastBytes;
            slotHasRow = slot.Row;
        }
        foreach (var copy in copies)
        {
            if (copy.DiskCopy != IndexDiskCopy.Gone || !copy.FullyHot || copy.PendingPass2 || copy.HydratedOnly || copy.FailedPart) continue;
            if (IsSaveLost(copy) || IsCopyMarked(copy) || IsPreConfigureNumberZero(copy, kind)) continue;
            if (copy.Version < 0 || copy.Version != slotVersion || CopyKeyGen(copy) != keyEpoch) continue;
            var raw = kind == IndexUnitKind.Dataset ? copy.StaleSeen : copy.Number;
            var counted = Counted(raw);
            var effectiveNumber = Math.Max(counted, slotListing);
            var begun = Begun(raw, counted);
            var deletedDropped = !slotHasRow ? Math.Max(slotDroppedAt, floor > 0 && begun <= floor ? floor : 0) : 0;
            if (slotLastMark > 0 && begun <= slotLastMark || deletedDropped > 0 && begun <= deletedDropped) continue;
            if (slotApplied > effectiveNumber) continue;
            bool isStale;
            lock (gate) isStale = Stale(scope, copy);
            if (isStale) continue;
            var copyDropped = CopyDroppedAt(copy);
            if (chosen is null || (copyDropped == 0 && chosenDropped > 0))
            {
                chosen = copy;
                chosenDropped = copyDropped;
                if (copyDropped == 0) break;
            }
        }
        if (chosen is null) return false;
        var needed = slotLastBytes > 0 ? slotLastBytes : chosen.LastBytes;
        if (needed <= 0) return false;
        if (!CanAdmitReoffer(at, db, needed, extraInFlight)) return false;

        lock (gate)
        {
            if (disposed || open?.Epoch != at.Epoch || epochDb is null) return false;
            if (slot.Generation is not null || slot.TooLarge || slot.NamesTooLarge || slot.PushedOutAfterReoffer || slot.Version != slotVersion) return false;
            if (pending.ContainsKey(name) || currentName == name || slot.TurnHeld
                || queuedBatchNames.ContainsKey(name) || currentBatchNames is not null && currentBatchNames.Contains(name)) return false;
            if (slot.LastReofferTicks > 0 && now - slot.LastReofferTicks < ReofferEvery.Ticks) return false;
            slot.LastReofferTicks = now;
        }
        Save(scope, kind, chosen, reoffer: true);
        reservedBytes = needed;
        return true;
    }

    /// <summary>Page-aware admission prediction for a re-offer: true iff <paramref name="neededBytes"/> fits in free disk room or
    /// by pushing out only live units no connected source holds (never another held unit).</summary>
    private bool CanAdmitReoffer(Open at, IndexDb db, long neededBytes, long extraInFlight)
    {
        var (heldEntries, _, _) = HeldUnitIds(at);
        long limit, curBytes, curPending, curInFlight, curPages;
        var heldStoredBytes = 0L;
        List<byte[]>? unseededHeld = null;
        lock (gate)
        {
            if (disposed || open?.Epoch != at.Epoch || epochDb is null) return false;
            limit = Math.Min(open.LimitBytes, LimitForChecks);
            (curBytes, curPending, curInFlight, curPages) = (bytes, pendingBytes, inFlightBytes, pagesInUse);
            for (var i = 0; i < heldEntries.Count; i++)
            {
                var (unitId, unitName) = heldEntries[i];
                if (slots.TryGetValue(unitName, out var s) && s.Seeded)
                {
                    if (s.Generation is not null) heldStoredBytes += s.StoredBytes;
                }
                else (unseededHeld ??= []).Add(unitId);
            }
        }
        var enforcePages = EnforcesPages(limit, db);
        var pagesNow = curPages;
        if (enforcePages || unseededHeld is { Count: > 0 })
        {
            try
            {
                var (readPages, extraHeld) = db.Read(IndexDbPool.Background, slice =>
                {
                    var (pageCount, freelistCount) = slice.PageStats();
                    var p = Math.Max(0, pageCount - freelistCount) * db.PageSize;
                    var extra = 0L;
                    if (unseededHeld is not null)
                    {
                        using var cmd = slice.Command(IndexDbSql.SelectUnitUse);
                        var pId = cmd.Parameters.Add("@id", SqliteType.Blob);
                        foreach (var id in unseededHeld)
                        {
                            pId.Value = id;
                            using var reader = cmd.ExecuteReader();
                            if (reader.Read() && !reader.IsDBNull(0) && reader.GetFieldType(0) == typeof(long))
                                extra += reader.IsDBNull(1) || reader.GetFieldType(1) != typeof(long) ? 0L : Math.Clamp(reader.GetInt64(1), 0, MostStoredBytes);
                        }
                    }
                    return (p, extra);
                });
                pagesNow = readPages;
                heldStoredBytes += extraHeld;
            }
            catch (Exception error) when (Abandoned(error) || error is IndexDbException) { return false; }
        }
        var unheldBytes = Math.Max(0, curBytes - heldStoredBytes);
        return Fits(limit, curBytes, curPending, curInFlight + extraInFlight, pagesNow, enforcePages, removed: unheldBytes, more: neededBytes);
    }

    /// <summary>Current open store epoch (0 when closed, not saving, or between open/replacement epochs): used by part loads to detect epoch fencing.</summary>
    internal long CurrentEpoch { get { lock (gate) return CurrentLocked()?.At.Epoch ?? 0; } }

    /// <summary>Page-aware disk-room prediction for the deleted-cold-part rule (docs/search-index.md, Use and the sweep):
    /// true when <paramref name="fallbackBytes"/> (or the unit's recorded <c>last_bytes</c>) is predicted to fit in free room or by
    /// pushing out unheld units and held units unused for at least 10 minutes; false when <c>names_too_large</c> or larger than the
    /// disk limit or everything on disk was used within 10 minutes.</summary>
    internal bool PredictsDiskRoom(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset, long fallbackBytes)
    {
        if (kind == IndexUnitKind.Resource || Current() is not var (at, db)) return false;
        var (_, unitId) = Ids(at, scope, kind, database, dataset);
        var name = NameOf(unitId);
        var (heldEntries, _, _) = HeldUnitIds(at);
        long limit, curBytes, curPending, curInFlight, needed;
        Dictionary<string, long>? memUses = null;
        lock (gate)
        {
            if (disposed || open?.Epoch != at.Epoch || epochDb is null) return false;
            limit = Math.Min(open.LimitBytes, LimitForChecks);
            (curBytes, curPending, curInFlight) = (bytes, pendingBytes, inFlightBytes);
            needed = fallbackBytes;
            if (flagged.TryGetValue(name, out var flags) && flags.NamesTooLarge) return false;
            if (slots.TryGetValue(name, out var slot))
            {
                if (slot.NamesTooLarge) return false;
                if (slot.LastBytes > 0) needed = slot.LastBytes;
            }
            if (uses.Count > 0)
            {
                memUses = new Dictionary<string, long>(uses.Count, StringComparer.Ordinal);
                foreach (var (uName, entry) in uses) memUses[uName] = entry.Ticks;
            }
        }
        if (needed <= 0) needed = IndexStub.Bytes;
        if (needed > limit) return false;
        // Pre-bind any unflushed in-memory use timestamps to held unit IDs outside the DB read slice using explicit (Id, Name) pairs.
        List<(byte[] Id, long MemUsed)>? heldProbe = null;
        if (heldEntries.Count > 0)
        {
            heldProbe = new List<(byte[], long)>(heldEntries.Count);
            foreach (var (id, heldName) in heldEntries)
                heldProbe.Add((id, memUses is not null ? memUses.GetValueOrDefault(heldName) : 0L));
        }
        // Reclaimable disk bytes match the sweep's passes: all unheld live units + held live units unused for >= 10 minutes
        // (by the later of SQLite's unit_use.used_at and any unflushed in-memory use timestamp, never saved_at).
        var cutoff = Clock().Ticks - HeldGrace.Ticks;
        var enforcePages = EnforcesPages(limit, db);
        try
        {
            var (pagesNow, heldLiveBytes, reclaimableHeldBytes) = db.Read(IndexDbPool.Background, slice =>
            {
                var (pageCount, freelistCount) = slice.PageStats();
                var p = Math.Max(0, pageCount - freelistCount) * db.PageSize;
                long heldTotal = 0, heldOld = 0;
                if (heldProbe is not null)
                {
                    using var cmd = slice.Command(IndexDbSql.SelectUnitUse);
                    var pId = cmd.Parameters.Add("@id", SqliteType.Blob);
                    foreach (var (id, memUsed) in heldProbe)
                    {
                        pId.Value = id;
                        using var reader = cmd.ExecuteReader();
                        if (!reader.Read() || reader.IsDBNull(0) || reader.GetFieldType(0) != typeof(long)) continue;
                        var stored = reader.IsDBNull(1) || reader.GetFieldType(1) != typeof(long) ? 0L : Math.Clamp(reader.GetInt64(1), 0, MostStoredBytes);
                        heldTotal += stored;
                        var dbUsed = reader.IsDBNull(2) || reader.GetFieldType(2) != typeof(long) ? 0L : reader.GetInt64(2);
                        if (Math.Max(dbUsed, memUsed) <= cutoff) heldOld += stored;
                    }
                }
                return (p, heldTotal, heldOld);
            });
            var unheldBytes = Math.Max(0, curBytes - heldLiveBytes);
            var reclaimable = unheldBytes + reclaimableHeldBytes;
            return Fits(limit, curBytes, curPending, curInFlight, pagesNow, enforcePages, removed: reclaimable, more: needed);
        }
        catch (Exception error) when (Abandoned(error) || error is IndexDbException) { return false; }
    }

    private void WriteUses(Open at, IndexDb db)
    {
        List<(byte[] UnitId, long Ticks)> batch;
        lock (gate)
        {
            useQueued = false;
            batch = [.. uses.Values];
            uses.Clear();
        }
        if (batch.Count == 0) return;
        db.WriteAsync(IndexDbWork.Use, writer =>
        {
            Fence(at);
            return writer.Transaction(() =>
            {
                foreach (var (unitId, ticks) in batch)
                {
                    using var command = writer.Command(IndexDbSql.Used);
                    command.Parameters.AddWithValue("@unit", unitId);
                    command.Parameters.AddWithValue("@at", ticks);
                    command.ExecuteNonQuery();
                }
                writer.Wrote(batch.Count * 48L);
                return true;
            });
        }).GetAwaiter().GetResult();
    }

    /// <summary>Clear's refusal while the lock is held elsewhere: past 15 s that is a hung predecessor or a process outside the
    /// app's single-instance lock (a test, a tool), so it says only that another process holds the store, as the Memory panel does.</summary>
    internal const string HeldElsewhereMessage = "The saved search indexes cannot be cleared now: another process is using them (another Varia, or a tool opened on their folder). Nothing was deleted.";

    /// <summary>explorer.indexStore.clear (Clear Saved Search Indexes): ends the epoch (what is queued and being written stops),
    /// then deletes the store's file and makes the next one, or, store-less, deletes what the folder holds of the store.
    /// Fires <see cref="Cleared"/> so the search service drops units with cold parts or past the names cap, keeps and
    /// re-announces fully hot units into the new file (when saving is on), and emits <c>explorer.index.changed</c>
    /// (<c>invalidated</c>) for each indexed connection. Refused while another process holds the store (a replacement of
    /// this backend's own in flight is not that: the Clear follows it in the host turn).</summary>
    public Task<IndexStoreClearResult> ClearAsync()
    {
        Open at;
        int count;
        long total;
        long mine;
        List<SaveTracker> ended;
        lock (gate)
        {
            if (disposed || open is null) return Task.FromResult(new IndexStoreClearResult(0, 0, 0));
            if (Db.State is IndexDbHostState.Waiting or IndexDbHostState.HeldElsewhere)
                throw new RequestException("NOT_READY", HeldElsewhereMessage);
            (count, total) = (files, bytes);
            ended = EndEpochLocked(IndexEpochCause.Clear);
            later.Clear();
            laterOverflow = false;
            open = at = open with { Epoch = epochs, EndCause = IndexEpochCause.None };
            (files, bytes) = (0, 0);
            mine = ++configs;
            quietOpen = mine;
        }
        CompleteTrackers(ended);
        return Task.Run(() =>
        {
            Clearing?.Invoke();
            // In the host turn, and only while no configuration came since: a newer one (a key, a mode, saving off) makes its own
            // host call, which deletes the file anyway, and this Clear's earlier options must never reach the host after it.
            var fireCleared = false;
            lock (hostTurn)
            {
                bool current;
                lock (gate) current = !disposed && configs == mine;
                if (current && at.Mode != IndexStoreMode.Unavailable)
                {
                    // A store given up (a second damaged file) deletes its files and the damaged copy and makes no new file.
                    if (Db.Db is not null || Db.Terminal) Db.Replace(Options(at), IndexDbClose.Delete);
                    else
                    {
                        Db.Configure(at.Folder, new IndexDbOptions { Purpose = IndexDbPurpose.DeleteAll });
                        if (at.Mode != IndexStoreMode.Disabled) Db.Configure(at.Folder, Options(at));
                    }
                }
                // Still in the host turn, so no damage replacement can open between the Clear's own file and this.
                lock (gate)
                {
                    if (quietOpen == mine) quietOpen = -1;
                    fireCleared = !disposed && configs == mine;
                }
            }
            Interlocked.Increment(ref changes);
            if (fireCleared) Cleared?.Invoke();
            return new IndexStoreClearResult(count, total, 0);
        });
    }

    // ---- Reading what was saved ----

    /// <summary>A row as its sealed header says: null when the header fails authentication, is not this version's, contradicts the
    /// row's clear names figure (any figure the row has: a negative one always does), or names another unit than its id. A whole-store
    /// or whole-project mark's read passes no figure (null).</summary>
    private SavedUnit? Describe(Open at, IndexDb db, byte[] scopeId, byte[] unitId, long generation, byte[] salt, byte[] sealedHeader, long stored, long? namesBytes, long usedAt,
        byte[]? names, NamesHold? hold = null, long listing = 0, long applied = 0)
    {
        if (salt.Length != IndexStoreKeys.SaltBytes) return null;
        var seal = at.Keys!.For(db.StoreId, unitId, generation, salt);
        if (seal.OpenHeader(sealedHeader) is not { } payload || ReadHeaderPayload(payload) is not { } read) return null;
        var (summary, sync) = read;
        if (summary.NamesBytes > NamesBound || namesBytes is { } figure && Math.Min(summary.NamesBytes, NamesBound) != figure) return null;
        // The builder's own sync bytes are bounded on read as on save.
        if (!IndexStoreNames.TryReadSync(sync, out var database, out var dataset, out var own) || own.Length > IndexStoreLimits.SyncBytes) return null;
        if (summary.Kind != IndexUnitKind.Resource
            && !CryptographicOperations.FixedTimeEquals(unitId, IndexStoreNames.UnitId(at.Keys.Names, scopeId, summary.Kind, database, dataset))) return null;
        var header = new IndexFileHeader(summary.Format, at.Keys.Encrypted, summary.Kind, summary.Provider, summary.ReadAt, summary.Definitions, summary.Children, summary.Objects,
            summary.MemoryBytes, unitId, sync);
        return new(summary.Kind, database, dataset, header, own, stored, new DateTime(Math.Clamp(usedAt, 0, DateTime.MaxValue.Ticks), DateTimeKind.Utc))
        {
            Name = NameOf(unitId), Identity = unitId, ScopeId = scopeId, Epoch = at.Epoch, Generation = generation, Listing = listing, Applied = applied,
            Salt = salt, Summary = summary, NamesBlock = names, Hold = hold
        };
    }

    public List<SavedUnit> List(IndexStoreScope scope, CancellationToken token = default) => List(scope, out _, token);

    public List<SavedUnit> List(IndexStoreScope scope, out int unreadable, CancellationToken token = default) =>
        List(scope, out unreadable, out _, token, tiered: false);

    /// <summary>
    /// A scope's saved units by their headers (startup): first the size (the scope's clear names figures, each clamped to the
    /// bound, from the scope index alone); when that fits the names cap's remaining room (when <paramref name="tiered"/> is true)
    /// and the budget's free room, it is reserved at once and the rows are read
    /// in keyset-paged batches of 256 with their one-block Names, each unit holding its share until its load begins (a row's
    /// block is read only when its share is taken, and that share is never less than the block); otherwise <paramref name="overCap"/>
    /// is set and only the rows and headers are read (the two-step over-cap path). A row whose header fails, or whose clear figure its header contradicts, is damaged: it becomes a hint row, and is
    /// counted in <paramref name="unreadable"/>; one whose clear figures are not integers is never read (it would move the
    /// keyset). A save that commits while the batches run (another connection of the principal, D17) moves its row in the
    /// index's order, so the rows at or above the lowest generation such a save can have are read again, at most
    /// <see cref="ListAgain"/> times: a row read twice is listed once, under its newer generation. The reservations are this
    /// listing's own: the caller gives back what no load took (<see cref="Holding"/>), and another listing of the scope leaves
    /// them alone.
    /// </summary>
    public List<SavedUnit> List(IndexStoreScope scope, out int unreadable, out bool overCap, CancellationToken token = default, bool tiered = false)
    {
        unreadable = 0;
        overCap = false;
        if (Current() is not var (at, db)) return [];
        var scopeId = IndexStoreNames.ScopeId(at.Keys!.Names, scope);
        var units = new List<SavedUnit?>();
        // Each row read, by rowid: where its unit is in the list (-1: damaged, or not a unit that is listed), and its generation.
        var seen = new Dictionary<long, (int At, long Generation)>();
        var budget = Budget;
        var cap = tiered ? NamesCap : null;
        var mine = new List<NamesHold>();
        var left = 0L;
        var damagedRows = 0;
        var batches = 0;
        var capReserved = false;
        try
        {
            var sum = db.Read(IndexDbPool.Interactive, slice =>
            {
                using var command = slice.Command(IndexDbSql.ScopeNamesBytes);
                command.Parameters.AddWithValue("@scope", scopeId);
                command.Parameters.AddWithValue("@bound", NamesBound);
                command.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                return (long)command.ExecuteScalar()!;
            }, token);
            var withNames = false;
            if (budget is not null && sum > 0)
            {
                if (cap is not null)
                {
                    if (cap.TryReserveStartup(sum))
                    {
                        if (budget.TryTake(sum))
                        {
                            withNames = true;
                            capReserved = true;
                        }
                        else
                        {
                            cap.ReleaseStartup(sum);
                        }
                    }
                }
                else
                {
                    withNames = budget.TryTake(sum);
                }
            }
            overCap = sum > 0 && !withNames;
            left = withNames ? sum : 0;
            void Pass(long since)
            {
                // From below every integer, so a row with a negative figure is read (and found damaged), never passed over unseen.
                var (namesBytes, generation, rowid) = (long.MinValue, long.MinValue, long.MinValue);
                while (true)
                {
                    token.ThrowIfCancellationRequested();
                    var batch = db.Read(IndexDbPool.Interactive, slice =>
                    {
                        using var command = slice.Command(withNames ? IndexDbSql.ScopeBatch : IndexDbSql.ScopeHeaders);
                        command.Parameters.AddWithValue("@scope", scopeId);
                        command.Parameters.AddWithValue("@namesBytes", namesBytes);
                        command.Parameters.AddWithValue("@generation", generation);
                        command.Parameters.AddWithValue("@rowid", rowid);
                        command.Parameters.AddWithValue("@integer", IndexDbSql.IntegerType);
                        command.Parameters.AddWithValue("@since", since);
                        BindBounds(command);
                        command.Parameters.AddWithValue("@mostNames", MostSealedNamesBlock);
                        using var row = command.ExecuteReader();
                        var rows = new List<(long RowId, byte[]? Id, long Generation, byte[]? Salt, byte[]? Header, long StoredBytes, long NamesBytes, long Used, byte[]? Names, NamesHold? Hold,
                            long Mark, long Listing, long Applied)>();
                        // A blob column holding another type (a flipped serial type, a crafted file) reads as null: the row is
                        // damaged. So does an id, salt, header or inline Names block longer than a legitimate one: none is loaded.
                        while (row.Read())
                        {
                            var (rowId, rowGeneration, names) = (row.GetInt64(0), row.GetInt64(2), row.GetInt64(6));
                            var rowListing = row.GetInt64(7);
                            var rowApplied = row.GetInt64(8);
                            var rowMark = MarkedAt(rowListing, row.GetInt64(9));
                            NamesHold? hold = null;
                            byte[]? block = null;
                            // Names load only while each unit's share still fits what is left of the reservation; the share covers
                            // the block itself, whatever the figure says, so no ciphertext waits uncharged. A row already read
                            // under this generation takes none.
                            if (withNames && names > 0 && rowMark == 0 && !(seen.TryGetValue(rowId, out var before) && before.Generation == rowGeneration))
                            {
                                var length = row.IsDBNull(14) ? 0 : row.GetInt64(14);
                                var share = Math.Max(names, length);
                                if (share <= left && length <= MostSealedNamesBlock)
                                {
                                    hold = new NamesHold(budget!, share, capReserved ? cap : null);
                                    left -= share;
                                    mine.Add(hold);
                                    block = Blob(row, 12, lengthColumn: 14, MostSealedNamesBlock);
                                }
                            }
                            rows.Add((rowId, Blob(row, 1, lengthColumn: withNames ? 15 : 13, IdBytes), rowGeneration,
                                Blob(row, 3, lengthColumn: withNames ? 16 : 14, IndexStoreKeys.SaltBytes), Blob(row, 4, lengthColumn: withNames ? 13 : 12, MostSealedHeader),
                                row.GetInt64(5), names, row.IsDBNull(11) ? 0 : row.GetInt64(11), block, hold, rowMark, rowListing, rowApplied));
                        }
                        return rows;
                    }, token);
                    foreach (var row in batch)
                    {
                        var known = seen.TryGetValue(row.RowId, out var earlier);
                        // Read already under this generation (by an earlier pass): nothing new.
                        if (known && earlier.Generation == row.Generation)
                        {
                            row.Hold?.Release();
                            continue;
                        }
                        // A row read before under an older generation: the newer one stands in its place.
                        if (known && earlier.At >= 0 && units[earlier.At] is { } older)
                        {
                            older.Hold?.Release();
                            older.TakeNamesBlock();
                            units[earlier.At] = null;
                        }
                        // A generation at or below its row's last mark is marked: not listed (its dataset is read whole), and
                        // the row becomes the hint row its mark should have left.
                        if (row.Mark > 0 && row.Id is { } markedId)
                        {
                            row.Hold?.Release();
                            seen[row.RowId] = (-1, row.Generation);
                            Remark(at, markedId, scopeId, row.Mark);
                            continue;
                        }
                        var unit = row.Id is null || row.Salt is null || row.Header is null ? null
                            : Describe(at, db, scopeId, row.Id, row.Generation, row.Salt, row.Header, row.StoredBytes, row.NamesBytes, row.Used, row.Hold is null ? null : row.Names, row.Hold, row.Listing, row.Applied);
                        if (unit is null)
                        {
                            row.Hold?.Release();
                            if (!known) damagedRows++;
                            seen[row.RowId] = (-1, row.Generation);
                            // An id that is no blob names no unit to mark: the row is passed over, and counted.
                            if (row.Id is not null) Queue(at, NameOf(row.Id), new DamageWork(at.Epoch, NameOf(row.Id), row.Id, scopeId, row.Generation));
                            continue;
                        }
                        if (unit.Kind == IndexUnitKind.Resource)
                        {
                            row.Hold?.Release();
                            seen[row.RowId] = (-1, row.Generation);
                            continue;
                        }
                        seen[row.RowId] = (units.Count, row.Generation);
                        units.Add(unit);
                    }
                    Listed?.Invoke(++batches);
                    if (batch.Count < 256) break;
                    var next = (batch[^1].NamesBytes, batch[^1].Generation, batch[^1].RowId);
                    // The keyset only moves forward (its columns are integers): a cursor that would not ends the pass.
                    if (next.CompareTo((namesBytes, generation, rowid)) <= 0) break;
                    (namesBytes, generation, rowid) = next;
                }
            }
            var since = long.MinValue;
            for (var pass = 0; ; pass++)
            {
                long floor, swapsBefore;
                // The lowest generation a swap that commits from now on can have: the write in flight's, or the next one taken.
                lock (gate) (floor, swapsBefore) = (Math.Min(Db.Counter.Value + 1, writingFrom ?? long.MaxValue), swaps);
                Pass(since);
                bool moved;
                // A swap committed and not yet counted moved its row too.
                lock (gate) moved = swaps != swapsBefore || swapping;
                if (!moved || pass == ListAgain) break;
                since = floor;
            }
        }
        // Whatever stopped the listing, the reservation goes back: nothing of it may stay charged to the shared budget.
        catch (Exception error)
        {
            foreach (var hold in mine) hold.Release();
            if (left > 0)
            {
                budget!.Release(left);
                if (capReserved) cap!.ReleaseStartup(left);
            }
            foreach (var unit in units) unit?.TakeNamesBlock();
            if (error is OperationCanceledException or OutOfMemoryException) throw;
            return [];
        }
        // What the figures reserved beyond what the units took goes back at once.
        if (left > 0)
        {
            budget!.Release(left);
            if (capReserved) cap!.ReleaseStartup(left);
        }
        unreadable = damagedRows;
        // Every reservation not attached to a listed unit was given back as its row was passed over.
        List<SavedUnit> listed = [.. units.OfType<SavedUnit>()];
        lock (gate)
        {
            // Each listing's own reservations, which its loads and its caller's Holding give back: another listing of the same
            // scope (two connections of one principal) never releases them. Spent ones go as each listing comes in.
            holds.RemoveWhere(list => list.TrueForAll(unit => unit.Hold is not { Bytes: > 0 } && unit.NamesBlock is null));
            if (open?.Epoch == at.Epoch)
            {
                if (listed.Where(unit => unit.Hold is not null).ToList() is { Count: > 0 } held) holds.Add(held);
            }
            else ReleaseNames(listed);
        }
        return listed;
    }

    /// <summary>A row's last mark when its generation's listing number is at or below it (a generation at or below a mark is marked,
    /// Generations), else 0. The swap's commit check keeps such a row from being written; one found anyway (a crafted file, or a
    /// mark carried in by a write this check missed) is never loaded as current.</summary>
    private static long MarkedAt(long listing, long lastMark) => lastMark > 0 && listing <= lastMark ? lastMark : 0;

    /// <summary>Queues the mark a marked generation's row should hold (its hint row), once while one is queued.</summary>
    private void Remark(Open at, byte[] unitId, byte[] scopeId, long mark)
    {
        var name = NameOf(unitId);
        lock (gate)
            if (!disposed && open?.Epoch == at.Epoch && !controls.Any(work => work is MarkWork queued && queued.Name == name))
                Control(new MarkWork(at.Epoch, name, unitId, scopeId, mark));
    }

    /// <summary>How many times a listing reads again the rows saves moved while it ran.</summary>
    internal const int ListAgain = 2;

    /// <summary>A check's hook: called on the listing's thread after each batch, with the batch's number.</summary>
    internal Action<int>? Listed { get; set; }

    /// <summary>A blob column, or null when it is NULL or holds another storage class (the tables are not STRICT), which is never
    /// loaded: its type is the value's storage class, read without its content.</summary>
    private static byte[]? Blob(SqliteDataReader row, int column) => row.IsDBNull(column) || row.GetFieldType(column) != typeof(byte[]) ? null : (byte[])row.GetValue(column);

    /// <summary>A blob column whose bytes (SQLite's <c>octet_length()</c>, selected beside it, which reads no content) are at most
    /// <paramref name="most"/>: a longer one is damage and is never loaded, so a damaged or crafted row can't make a read allocate
    /// past what a legitimate seal holds. Bytes, not <c>length()</c>'s characters, which a text value stops counting at its first
    /// NUL. A query selects a value column (a salt, a header, a block) only within the same bound, so SQLite does not read an
    /// oversized one either; a key column the query compares, groups or joins on (the orphan pass's unit) SQLite reads for that
    /// anyway, so there the bound is in the WHERE clause and an oversized one never reaches the results.</summary>
    private static byte[]? Blob(SqliteDataReader row, int column, int lengthColumn, long most) =>
        row.IsDBNull(column) || row.IsDBNull(lengthColumn) || row.GetInt64(lengthColumn) > most ? null : Blob(row, column);

    /// <summary>The bounds a row's query selects its id, salt and header within (<see cref="IndexDbSql.SelectUnit"/>), so SQLite
    /// never reads one past them either.</summary>
    private static void BindBounds(SqliteCommand command)
    {
        command.Parameters.AddWithValue("@mostId", (long)IdBytes);
        command.Parameters.AddWithValue("@mostSalt", (long)IndexStoreKeys.SaltBytes);
        command.Parameters.AddWithValue("@mostHeader", MostSealedHeader);
    }

    /// <summary>Gives back the names reservations of listed units no load took (a reload that ended, or one that loaded only some).</summary>
    public static void ReleaseNames(IEnumerable<SavedUnit> units)
    {
        foreach (var unit in units)
        {
            unit.Hold?.Release();
            unit.TakeNamesBlock();
        }
    }

    /// <summary>Gives the listed units' names reservations back when disposed (what their loads did not already).</summary>
    public static NamesRelease Holding(List<SavedUnit> units) => new(units);

    internal readonly struct NamesRelease(List<SavedUnit> units) : IDisposable
    {
        public void Dispose() => ReleaseNames(units);
    }

    /// <summary>
    /// A build or connect that needs saved units waits for the store here (D18): while the host waits for a lock another process
    /// holds (a restarted backend's predecessor still closing) or its own open or replacement is in flight, at most the lock's
    /// wait limit (15 s) and never past <paramref name="token"/>, so a restart does not read from the server what was saved.
    /// Returns at once when the store is open or does not save; past the wait the backend stays store-less (held elsewhere).
    /// Asynchronous, and never throws: a stop is the caller's to meet at its next step.
    /// </summary>
    public async Task WaitAsync(CancellationToken token)
    {
        Task opened;
        lock (gate)
        {
            if (disposed || open is not { Saves: true } || CurrentLocked() is not null || Db.Terminal) return;
            opened = epochOpened.Task;
        }
        // No pre-filter on the host's state: its own open in flight (a configure's, the state still Off until it settles) is waited
        // for as a replacement is, and the host answers at once when nothing is pending.
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
        limit.CancelAfter(Db.Lock?.WaitLimit ?? TimeSpan.FromSeconds(15));
        WaitingForStore?.Invoke();
        try
        {
            // The host's open settles a moment before the store takes the database: wait for that too, within the same limit.
            if (await Db.WaitAsync(limit.Token).ConfigureAwait(false) is not null) await opened.WaitAsync(limit.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { }
    }

    /// <summary><see cref="Find"/> once the store is there (<see cref="WaitAsync"/>): a SQL Server reload's lookup.</summary>
    public async Task<SavedUnit?> FindAsync(IndexStoreScope scope, IndexUnitKind kind, string database, CancellationToken token)
    {
        await WaitAsync(token).ConfigureAwait(false);
        return token.IsCancellationRequested ? null : Find(scope, kind, database);
    }

    /// <summary>One unit of a scope by its row, or null when the store has no generation of it.</summary>
    public SavedUnit? Find(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset = null, IndexDbPool readerPool = IndexDbPool.Interactive)
    {
        if (kind == IndexUnitKind.Resource || Current() is not var (at, db)) return null;
        var (scopeId, unitId) = Ids(at, scope, kind, database, dataset);
        return Row(at, db, scopeId, unitId, readerPool) is { } found && found.Kind == kind && found.Database == database && found.Dataset == dataset ? found : null;
    }

    /// <summary>The row's current generation: null for no row, a hint row, or a store that cannot answer.</summary>
    private static long? CurrentGeneration(IndexDb db, byte[] unitId, IndexDbPool pool = IndexDbPool.Interactive)
    {
        try
        {
            return db.Read(pool, slice =>
            {
                using var command = slice.Command(IndexDbSql.UnitGeneration);
                command.Parameters.AddWithValue("@id", unitId);
                return command.ExecuteScalar() is long generation ? generation : (long?)null;
            });
        }
        catch (IndexDbException) { return null; }
    }

    /// <summary>Whether <paramref name="unit"/> is still its row's current generation (a load's Io then is the store's, not a rewrite's).</summary>
    public bool Current(SavedUnit unit, IndexDbPool readerPool = IndexDbPool.Interactive) =>
        Current() is var (at, db) && at.Epoch == unit.Epoch && CurrentGeneration(db, unit.Identity, readerPool) == unit.Generation;

    private SavedUnit? Row(Open at, IndexDb db, byte[] scopeId, byte[] unitId, IndexDbPool readerPool = IndexDbPool.Interactive)
    {
        try
        {
            var row = db.Read(readerPool, slice =>
            {
                using var command = slice.Command(IndexDbSql.SelectUnit);
                command.Parameters.AddWithValue("@id", unitId);
                BindBounds(command);
                using var reader = command.ExecuteReader();
                if (!reader.Read() || reader.IsDBNull(0)) return ((long, byte[]?, byte[]?, long, long, long, long, long, long)?)null;
                var listing = reader.GetInt64(8);
                var applied = reader.GetInt64(9);
                // A salt or header of another type, or a header past its bound, is damage: never cast, never loaded.
                return (reader.GetInt64(0), Blob(reader, 1, lengthColumn: 14, IndexStoreKeys.SaltBytes), Blob(reader, 2, lengthColumn: 13, MostSealedHeader),
                    Math.Clamp(reader.GetInt64(3), 0, MostStoredBytes), reader.GetInt64(5),
                    reader.IsDBNull(12) ? 0 : reader.GetInt64(12), MarkedAt(listing, reader.GetInt64(10)), listing, applied);
            });
            if (row is not { } r) return null;
            if (r.Item7 > 0)
            {
                Remark(at, unitId, scopeId, r.Item7);
                return null;
            }
            var unit = r.Item2 is null || r.Item3 is null ? null : Describe(at, db, scopeId, unitId, r.Item1, r.Item2, r.Item3, r.Item4, r.Item5, r.Item6, null, listing: r.Item8, applied: r.Item9);
            if (unit is null) Queue(at, NameOf(unitId), new DamageWork(at.Epoch, NameOf(unitId), unitId, scopeId, r.Item1));
            return unit;
        }
        catch (IndexDbException) { return null; }
    }

    /// <summary>A generation's blocks as the codec asks for them, a few at a time through reader slices, each opened (its tag or
    /// hash checked) as it is handed over.</summary>
    private sealed class BlockSource(IndexDb db, SavedUnit unit, IndexStoreKeys.Generation seal, CancellationToken token, byte[]? inline = null, IndexDbPool readerPool = IndexDbPool.Interactive, Action<int>? blockOpening = null, Action<string, IndexSection, int>? unitBlockOpening = null) : IIndexBlockSource
    {
        private const int Run = 4;
        private readonly Dictionary<(IndexSection, int), byte[]> cache = [];
        /// <summary>A block failed its tag or hash, or is longer than a legitimate seal: the generation is damaged.</summary>
        public bool Damaged { get; private set; }
        /// <summary>A block is not there (the generation was replaced and deleted meanwhile).</summary>
        public bool Missing { get; private set; }

        public ReadOnlyMemory<byte>? Block(IndexSection section, int number)
        {
            token.ThrowIfCancellationRequested();
            if (!cache.Remove((section, number), out var sealedBlock))
            {
                Fetch(section, number);
                if (!cache.Remove((section, number), out sealedBlock))
                {
                    if (!Damaged) Missing = true;
                    return null;
                }
            }
            blockOpening?.Invoke(sealedBlock.Length);
            unitBlockOpening?.Invoke(unit.Name, section, number);
            if (seal.OpenBlock(section, number, sealedBlock) is not { } plain)
            {
                Damaged = true;
                return null;
            }
            return plain;
        }

        private void Fetch(IndexSection section, int number)
        {
            if (section == IndexSection.Names && unit.Summary.Blocks[(int)IndexSection.Names] == 1)
            {
                if (number != 0) return;
                if (inline is { } held)
                {
                    inline = null;
                    cache[(section, 0)] = held;
                    return;
                }
                var (block, tooLong) = db.Read(readerPool, slice =>
                {
                    using var command = slice.Command(IndexDbSql.SelectNamesBlock);
                    command.Parameters.AddWithValue("@unit", unit.Identity);
                    command.Parameters.AddWithValue("@generation", unit.Generation);
                    command.Parameters.AddWithValue("@most", MostSealedNamesBlock);
                    using var reader = command.ExecuteReader();
                    if (!reader.Read()) return ((byte[]?)null, false);
                    var found = Blob(reader, 0, lengthColumn: 1, MostSealedNamesBlock);
                    // A block past its bound reads as NULL without being loaded; its bytes say it was there.
                    return (found, found is null && !reader.IsDBNull(1));
                }, token);
                if (block is not null) cache[(section, 0)] = block;
                Damaged |= tooLong;
                return;
            }
            var most = section == IndexSection.Names ? MostSealedNamesBlock : MostSealedBlock;
            var rows = db.Read(readerPool, slice =>
            {
                using var command = slice.Command(section == IndexSection.ChildNames ? IndexDbSql.SelectChildNames : IndexDbSql.SelectParts);
                command.Parameters.AddWithValue("@unit", unit.Identity);
                command.Parameters.AddWithValue("@generation", unit.Generation);
                command.Parameters.AddWithValue("@from", (long)number);
                command.Parameters.AddWithValue("@count", (long)Run);
                if (section != IndexSection.ChildNames) command.Parameters.AddWithValue("@section", (long)section);
                command.Parameters.AddWithValue("@most", most);
                using var reader = command.ExecuteReader();
                var found = new List<(int, byte[]?)>();
                while (reader.Read()) found.Add(((int)reader.GetInt64(0), Blob(reader, 1, lengthColumn: 2, most)));
                return found;
            }, token);
            // A block longer than its section's seal can be, or of another type, is damage: it is never loaded.
            foreach (var (at, block) in rows)
                if (block is null) Damaged = true;
                else cache[(section, at)] = block;
        }
    }

    /// <summary>Loads a listed unit whole and marks it used. The loaded read is the caller's to hold in <paramref name="index"/>
    /// (Put, which does not save it again) or give back (Abandon). Its names reservation goes back as the load begins, and the
    /// load charges the budget itself (consuming from <paramref name="reservation"/> when provided). With <paramref name="childrenFallback"/>,
    /// a unit that does not fit whole is loaded again without its children (CHILDREN_LEFT_OUT). A block failing authentication answers
    /// Corrupt and turns the row into a hint row; a block that is gone (the generation was replaced meanwhile) answers Io.</summary>
    public IndexLoad<DatabaseIndex> Load(SavedUnit unit, ConnectionIndex index, ObjectIndexLimits limits, StringPool pool, DatabaseIndex? credit = null, bool children = true,
        bool discovered = true, bool childrenFallback = false, CancellationToken token = default, IndexDbPool readerPool = IndexDbPool.Interactive, IndexReservation? reservation = null,
        bool applyBigQueryFloors = true, bool definitions = true)
    {
        unit.Hold?.Release();
        // The inline block is this load's alone, whatever comes of it: nothing keeps it once its charge is given back.
        var inline = unit.TakeNamesBlock();
        if (unit.Kind == IndexUnitKind.Resource || Current() is not var (at, db) || at.Epoch != unit.Epoch) return new(null, IndexFileProblem.Io);
        // A row deleted or saved again since it was listed is not the listed one: its blocks may already be gone.
        if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation) return new(null, IndexFileProblem.Io);
        var loaded = LoadOnce(at, db, unit, limits, pool, credit, children, definitions, discovered, token, inline, readerPool, reservation, applyBigQueryFloors);
        if (loaded.Problem == IndexFileProblem.Budget && childrenFallback && children)
            loaded = LoadOnce(at, db, unit, limits, pool, credit, false, definitions, discovered, token, inline: null, readerPool: readerPool, reservation: reservation, applyBigQueryFloors: applyBigQueryFloors);
        if (loaded.Value is not { } read) return loaded;
        // Swapped while it loaded: what was read may mix nothing (blocks are per generation), but it is no longer the row's.
        if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation)
        {
            index.Abandon(read);
            return new(null, IndexFileProblem.Io);
        }
        if (read.Database != unit.Database || read.Dataset != unit.Dataset)
        {
            index.Abandon(read);
            return new(null, IndexFileProblem.Identity, loaded.Header);
        }
        read.SaveWhenHeld = false;
        read.Sync = unit.Sync;
        if (unit.Listing > 0)
        {
            if (unit.Kind == IndexUnitKind.Dataset) read.StaleSeen = unit.Listing;
            else read.Number = unit.Listing;
        }
        read.MarkStored(unit.Generation);
        if (unit.FileBytes > 0) read.LastBytes = unit.FileBytes;
        // With no slot or an unseeded placeholder, match the version the slot will have when seeded from this row.
        lock (gate)
        {
            read.Version = !slots.TryGetValue(unit.Name, out var slot) ? versionFloor
                : !slot.Seeded || slot.Generation == unit.Generation ? slot.Version : -1;
            SetCopyKeyGen(read, keyGen);
        }
        Used(at, unit.Name, unit.Identity);
        return loaded;
    }

    private IndexLoad<DatabaseIndex> LoadOnce(Open at, IndexDb db, SavedUnit unit, ObjectIndexLimits limits, StringPool pool, DatabaseIndex? credit, bool children, bool definitions, bool discovered,
        CancellationToken token, byte[]? inline = null, IndexDbPool readerPool = IndexDbPool.Interactive, IndexReservation? reservation = null, bool applyBigQueryFloors = true)
    {
        var held = new IndexFileUnit.Segments<object?>();
        IndexFileUnit.PooledAccount? account = null;
        var source = new BlockSource(db, unit, at.Keys!.For(db.StoreId, unit.Identity, unit.Generation, unit.Salt), token, inline, readerPool, BlockOpening, UnitBlockOpening);
        try
        {
            token.ThrowIfCancellationRequested();
            var bigQuery = unit.Header.Provider == IndexProvider.BigQuery;
            var enforceFloors = bigQuery && applyBigQueryFloors;
            account = new(limits, pool, credit, bigQuery, enforceFloors ? limits.BigQueryNamesFloorBytes : 0,
                enforceFloors ? limits.BigQueryDetailsFloor(discovered, credit is { Detailed: true }) : 0, reservation);
            var loaded = IndexUnitCodec.Decode(unit.Summary, source, account, children, held, token, definitions);
            var read = new DatabaseIndex(loaded.Name, loaded.Table, account.Taken + account.Credited, loaded.Modules, loaded.Cut, account.Credited,
                account.Credited > 0 ? account.Credit : null, pooled: true, readAt: unit.Header.ReadAt)
            {
                Dataset = loaded.Dataset, Facts = loaded.Facts, LeftOut = loaded.LeftOut, ChildrenLeftOut = loaded.ChildrenLeftOut, DefinitionsLeftOut = loaded.DefinitionsLeftOut,
                Detailed = loaded.Detailed, FailedPart = loaded.FailedPart, CaseSensitive = loaded.CaseSensitive, DottedI = loaded.DottedI, NameBytes = account.NameBytes, Loaded = true,
                NeededBytes = unit.Summary.NeededBytes, ListingCharge = loaded.Extra.Length, DecodeDroppedDefinitions = loaded.ExtraLeftOut
            };
            return new(read, IndexFileProblem.None, unit.Header, loaded.Extra);
        }
        catch (Exception error)
        {
            // Whatever stopped the load, nothing of it stays charged or pooled.
            account?.Abandon(held);
            var problem = LoadProblem(error, source);
            if (problem == IndexFileProblem.Corrupt) Queue(at, unit.Name, new DamageWork(at.Epoch, unit.Name, unit.Identity, unit.ScopeId, unit.Generation));
            return new(null, problem, unit.Header);
        }
    }

    private long namesBlockBatchQueries;
    /// <summary>How many second-step batch <c>unit_names</c> queries ran on the startup over-cap path (for checks).</summary>
    internal long NamesBlockBatchQueries => Interlocked.Read(ref namesBlockBatchQueries);

    /// <summary>Re-reads the <c>units</c> row for a previously listed unit whose generation was replaced between startup's header
    /// query and its <c>unit_names</c> / Names load (T-4 two-step startup).</summary>
    public SavedUnit? ReReadRow(SavedUnit unit, IndexDbPool readerPool = IndexDbPool.Interactive)
    {
        if (unit.Kind == IndexUnitKind.Resource || Current() is not var (at, db) || at.Epoch != unit.Epoch) return null;
        return Row(at, db, unit.ScopeId, unit.Identity, readerPool) is { } found
            && found.Kind == unit.Kind && found.Database == unit.Database && found.Dataset == unit.Dataset ? found : null;
    }

    /// <summary>Over-cap startup step 2 (docs/search-index.md, Startup): fetches the inline <c>unit_names</c> blocks for a
    /// batch of single-block units in one read transaction by <c>(unit, generation)</c>. Returns the indices in
    /// <paramref name="batch"/> whose row was missing (replaced or deleted since the header query) and those whose
    /// <c>unit_names.block</c> was oversized or non-blob damage (for which <see cref="DamageWork"/> is queued).</summary>
    public (HashSet<int> Missing, HashSet<int> Damaged) FetchNamesBlocks(IReadOnlyList<SavedUnit> batch, CancellationToken token = default, IndexDbPool readerPool = IndexDbPool.Interactive)
    {
        var missing = new HashSet<int>();
        var damaged = new HashSet<int>();
        if (batch.Count == 0 || Current() is not var (at, db)) return (missing, damaged);
        var epoch = batch[0].Epoch;
        if (at.Epoch != epoch) return (missing, damaged);
        var hasSingleBlock = false;
        for (var i = 0; i < batch.Count; i++)
        {
            if (batch[i].Epoch == epoch && batch[i].Summary.Blocks[(int)IndexSection.Names] == 1 && batch[i].NamesBlock is null)
            {
                hasSingleBlock = true;
                break;
            }
        }
        if (!hasSingleBlock) return (missing, damaged);
        Interlocked.Increment(ref namesBlockBatchQueries);
        try
        {
            db.Read(readerPool, slice =>
            {
                using var command = slice.Command(IndexDbSql.SelectNamesBlock);
                var pUnit = command.Parameters.Add("@unit", SqliteType.Blob);
                var pGen = command.Parameters.Add("@generation", SqliteType.Integer);
                command.Parameters.AddWithValue("@most", MostSealedNamesBlock);
                for (var i = 0; i < batch.Count; i++)
                {
                    token.ThrowIfCancellationRequested();
                    var unit = batch[i];
                    if (unit.Epoch != epoch || unit.Summary.Blocks[(int)IndexSection.Names] != 1 || unit.NamesBlock is not null) continue;
                    pUnit.Value = unit.Identity;
                    pGen.Value = unit.Generation;
                    using var reader = command.ExecuteReader();
                    if (!reader.Read())
                    {
                        missing.Add(i);
                        continue;
                    }
                    var found = Blob(reader, 0, lengthColumn: 1, MostSealedNamesBlock);
                    if (found is not null) unit.SetNamesBlock(found);
                    else damaged.Add(i);
                }
                return 0;
            }, token);
        }
        catch (IndexDbException) { }
        finally
        {
            foreach (var i in damaged)
            {
                var unit = batch[i];
                Queue(at, unit.Name, new DamageWork(at.Epoch, unit.Name, unit.Identity, unit.ScopeId, unit.Generation));
            }
        }
        return (missing, damaged);
    }

    /// <summary>Loads ONLY the <see cref="IndexSection.Names"/> tier of a saved unit (T-4 startup reload by tier), leaving
    /// Children, Definitions, and Listing cold on disk. Transfers any startup <see cref="SavedUnit.Hold"/> budget bytes into a
    /// local reservation with zero race window, returning all unused bytes when finished.</summary>
    public IndexLoad<DatabaseIndex> LoadNames(SavedUnit unit, ConnectionIndex index, ObjectIndexLimits limits, StringPool pool,
        bool discovered = true, CancellationToken token = default, IndexDbPool readerPool = IndexDbPool.Interactive, IndexReservation? reservation = null,
        bool applyBigQueryFloors = true, bool markUsed = false)
    {
        var hold = unit.Hold;
        var heldBudget = hold?.TakeBudgetBytes() ?? 0;
        var inline = unit.TakeNamesBlock();
        IndexReservation? ownedReservation = null;
        if (heldBudget > 0)
        {
            if (reservation is null) ownedReservation = new IndexReservation(hold!.Budget, heldBudget);
            else hold!.Budget.Release(heldBudget);
        }
        try
        {
            if (unit.Kind == IndexUnitKind.Resource || Current() is not var (at, db) || at.Epoch != unit.Epoch) return new(null, IndexFileProblem.Io);
            if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation) return new(null, IndexFileProblem.Io);
            var effectiveReservation = reservation ?? ownedReservation;
            var loaded = LoadNamesOnce(at, db, unit, limits, pool, discovered, token, inline, readerPool, effectiveReservation, applyBigQueryFloors);
            if (loaded.Value is not { } read) return loaded;
            if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation)
            {
                index.Abandon(read);
                return new(null, IndexFileProblem.Io);
            }
            if (read.Database != unit.Database || read.Dataset != unit.Dataset)
            {
                index.Abandon(read);
                return new(null, IndexFileProblem.Identity, loaded.Header);
            }
            read.SaveWhenHeld = false;
            read.Sync = unit.Sync;
            if (unit.Listing > 0)
            {
                if (unit.Kind == IndexUnitKind.Dataset) read.StaleSeen = unit.Listing;
                else read.Number = unit.Listing;
            }
            read.MarkStored(unit.Generation);
            if (unit.FileBytes > 0) read.LastBytes = unit.FileBytes;
            lock (gate)
            {
                read.Version = !slots.TryGetValue(unit.Name, out var slot) ? versionFloor
                    : !slot.Seeded || slot.Generation == unit.Generation ? slot.Version : -1;
                SetCopyKeyGen(read, keyGen);
            }
            if (markUsed) Used(at, unit.Name, unit.Identity);
            return loaded;
        }
        finally
        {
            ownedReservation?.Dispose();
            hold?.ReleaseCap();
        }
    }

    private IndexLoad<DatabaseIndex> LoadNamesOnce(Open at, IndexDb db, SavedUnit unit, ObjectIndexLimits limits, StringPool pool, bool discovered,
        CancellationToken token, byte[]? inline = null, IndexDbPool readerPool = IndexDbPool.Interactive, IndexReservation? reservation = null, bool applyBigQueryFloors = true)
    {
        var held = new IndexFileUnit.Segments<object?>();
        IndexFileUnit.PooledAccount? account = null;
        var source = new BlockSource(db, unit, at.Keys!.For(db.StoreId, unit.Identity, unit.Generation, unit.Salt), token, inline, readerPool, BlockOpening, UnitBlockOpening);
        try
        {
            token.ThrowIfCancellationRequested();
            var bigQuery = unit.Header.Provider == IndexProvider.BigQuery;
            var enforceFloors = bigQuery && applyBigQueryFloors;
            account = new(limits, pool, credit: null, bigQuery, enforceFloors ? limits.BigQueryNamesFloorBytes : 0, 0, reservation);
            var loaded = IndexUnitCodec.DecodeNames(unit.Summary, source, account, held, token);
            var read = new DatabaseIndex(loaded.Name, loaded.Table, account.Taken + account.Credited, loaded.Modules, loaded.Cut, account.Credited,
                creditFrom: null, pooled: true, readAt: unit.Header.ReadAt)
            {
                Dataset = loaded.Dataset, Facts = loaded.Facts, LeftOut = loaded.LeftOut, ChildrenLeftOut = loaded.ChildrenLeftOut, DefinitionsLeftOut = loaded.DefinitionsLeftOut,
                Detailed = loaded.Detailed, FailedPart = loaded.FailedPart, CaseSensitive = loaded.CaseSensitive, DottedI = loaded.DottedI, NameBytes = account.NameBytes, Loaded = true,
                NeededBytes = unit.Summary.NeededBytes, ListingCharge = 0, SavedSummary = unit.Summary
            };
            return new(read, IndexFileProblem.None, unit.Header);
        }
        catch (Exception error)
        {
            account?.Abandon(held);
            var problem = LoadProblem(error, source);
            if (problem == IndexFileProblem.Corrupt) Queue(at, unit.Name, new DamageWork(at.Epoch, unit.Name, unit.Identity, unit.ScopeId, unit.Generation));
            return new(null, problem, unit.Header);
        }
    }

    /// <summary>Creates a cold stub-only <see cref="DatabaseIndex"/> directly from <paramref name="unit"/>'s sealed header (T-4
    /// startup over-cap path): never reads, decrypts, unpacks, or pools any section block. Charges <see cref="IndexStub.Bytes"/>
    /// to <paramref name="index"/>'s budget.</summary>
    public IndexLoad<DatabaseIndex> LoadStub(SavedUnit unit, ConnectionIndex index, IndexDbPool readerPool = IndexDbPool.Interactive)
    {
        unit.Hold?.Release();
        unit.TakeNamesBlock();
        if (unit.Kind == IndexUnitKind.Resource || Current() is not var (at, db) || at.Epoch != unit.Epoch) return new(null, IndexFileProblem.Io);
        if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation) return new(null, IndexFileProblem.Io);
        if (!index.Budget.TryTake(IndexStub.Bytes)) return new(null, IndexFileProblem.Budget, unit.Header);
        var read = DatabaseIndex.FromStub(unit, IndexStub.Bytes);
        if (unit.Listing > 0)
        {
            if (unit.Kind == IndexUnitKind.Dataset) read.StaleSeen = unit.Listing;
            else read.Number = unit.Listing;
        }
        read.MarkStored(unit.Generation);
        lock (gate)
        {
            read.Version = !slots.TryGetValue(unit.Name, out var slot) ? versionFloor
                : !slot.Seeded || slot.Generation == unit.Generation ? slot.Version : -1;
            SetCopyKeyGen(read, keyGen);
        }
        return new(read, IndexFileProblem.None, unit.Header);
    }

    /// <summary>Loads only a saved unit's <see cref="IndexSection.Listing"/> blocks (K22) without decoding Names, Children, or
    /// Definitions, so a selective re-read can merge listings and check <see cref="SqlReloadPlan.Worth"/> first.</summary>
    public IndexLoad<byte[]> LoadListing(SavedUnit unit, CancellationToken token = default, IndexDbPool readerPool = IndexDbPool.Interactive)
    {
        if (unit.Kind == IndexUnitKind.Resource || Current() is not var (at, db) || at.Epoch != unit.Epoch) return new(null, IndexFileProblem.Io);
        if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation) return new(null, IndexFileProblem.Io);
        var source = new BlockSource(db, unit, at.Keys!.For(db.StoreId, unit.Identity, unit.Generation, unit.Salt), token, readerPool: readerPool, blockOpening: BlockOpening, unitBlockOpening: UnitBlockOpening);
        try
        {
            token.ThrowIfCancellationRequested();
            var listing = IndexUnitCodec.DecodeListing(unit.Summary, source, token);
            if (CurrentGeneration(db, unit.Identity, readerPool) != unit.Generation) return new(null, IndexFileProblem.Io);
            return new(listing, IndexFileProblem.None, unit.Header);
        }
        catch (Exception error)
        {
            var problem = LoadProblem(error, source);
            if (problem == IndexFileProblem.Corrupt) Queue(at, unit.Name, new DamageWork(at.Epoch, unit.Name, unit.Identity, unit.ScopeId, unit.Generation));
            return new(null, problem, unit.Header);
        }
    }

    /// <summary>A load's failure as a value (K18's error mapping): a failed tag is damage, a missing block or a closed store is
    /// I/O, a refusal keeps its own problem, anything unforeseen in the content is the content's fault.</summary>
    internal static IndexFileProblem LoadProblem(Exception error, IIndexBlockSource? source = null) => error switch
    {
        _ when source is BlockSource { Damaged: true } => IndexFileProblem.Corrupt,
        _ when source is BlockSource { Missing: true } => IndexFileProblem.Io,
        IndexDbException or SqliteException => IndexFileProblem.Io,
        _ => IndexUnitCodec.Problem(error)
    };

    /// <summary>Loads the shared resource set saved for <paramref name="key"/>; one whose content is another key's answers Identity.</summary>
    public IndexLoad<SavedResourceSet> LoadResource(ResourceKey key, long mostBytes, CancellationToken token = default)
    {
        if (Current() is not var (at, db)) return new(null, IndexFileProblem.Io);
        var (scopeId, unitId) = Ids(at, key);
        if (Row(at, db, scopeId, unitId) is not { Kind: IndexUnitKind.Resource } unit) return new(null, IndexFileProblem.Io);
        var source = new BlockSource(db, unit, at.Keys!.For(db.StoreId, unitId, unit.Generation, unit.Salt), token, blockOpening: BlockOpening, unitBlockOpening: UnitBlockOpening);
        try
        {
            var loaded = IndexUnitCodec.Decode(unit.Summary, source, new IndexFileUnit.PlainAccount(mostBytes), true, new IndexFileUnit.Segments<object?>(), token);
            if (loaded.LeftOut > loaded.Table.Count || loaded.Resource is not { } resource) return new(null, IndexFileProblem.Corrupt, unit.Header);
            if (resource != key) return new(null, IndexFileProblem.Identity, unit.Header);
            Used(at, unit.Name, unitId);
            return new(new(resource, new SavedResource(loaded.Table, loaded.LeftOut, unit.Summary.NeededBytes)), IndexFileProblem.None, unit.Header, loaded.Extra);
        }
        catch (Exception error)
        {
            var problem = LoadProblem(error, source);
            if (problem == IndexFileProblem.Corrupt) Queue(at, unit.Name, new DamageWork(at.Epoch, unit.Name, unitId, scopeId, unit.Generation));
            return new(null, problem, unit.Header);
        }
    }

    /// <summary>Whether a listed BigQuery unit may stand for its dataset now: no save, mark or deletion of it is queued or being
    /// written, no mark of its project is queued, and no DDL has marked the dataset or its project since <paramref name="since"/>.</summary>
    public bool Settled(SavedUnit unit, IndexStoreScope scope, long since)
    {
        if (scope.Provider != IndexProvider.BigQuery || unit.Dataset is not { } dataset) return false;
        lock (gate)
        {
            if (disposed || open is not { Saves: true } at || at.Epoch != unit.Epoch) return false;
            if (pending.ContainsKey(unit.Name) || currentName == unit.Name || queuedBatchNames.ContainsKey(unit.Name)
                || (currentBatchNames is not null && currentBatchNames.Contains(unit.Name)) || since < staleFloor) return false;
            if (controls.Any(work => work is MarkWork mark && mark.Name == unit.Name)) return false;
            if (runningStoreMark is not null || controls.Any(work => work is MarkStoreWork)) return false;
            return !(staleMarks.TryGetValue(StaleKey(scope, unit.Database, dataset), out var mark) && mark > since);
        }
    }

    /// <summary>Marks a unit used now (written with the next use batch): for a unit a connection keeps relying on without loading
    /// or saving it again. False when its generation is no longer the current one.</summary>
    public bool MarkUsed(SavedUnit unit)
    {
        if (Current() is not var (at, db) || at.Epoch != unit.Epoch) return false;
        lock (gate)
            if (slots.TryGetValue(unit.Name, out var slot) && slot.Seeded && slot.Generation != unit.Generation) return false;
        if (Row(at, db, unit.ScopeId, unit.Identity) is not { } current || current.Generation != unit.Generation) return false;
        Used(at, unit.Name, unit.Identity);
        return true;
    }

    /// <summary>Queues a listed unit's deletion (it no longer matches its source), in order with the saves.</summary>
    public void Delete(SavedUnit unit)
    {
        if (Active() is not { } at || at.Epoch != unit.Epoch) return;
        Queue(at, unit.Name, new DeleteWork(at.Epoch, unit.Name, unit.Identity, Db.Counter.Next()));
    }

    /// <summary>How long shutdown spends turning queued project marks into unit marks before the store closes.</summary>
    internal static TimeSpan ShutdownMarksLimit { get; } = TimeSpan.FromMilliseconds(250);

    /// <summary>The old backend lets go of the store first (D18): the deletions, marks and damage hint rows queued are handed to the
    /// closing store as items it still commits within its second (a unit a later session must not load), then the store closes. A whole
    /// project's mark still queued (or being written) is first turned into its datasets' marks, read before the store closes and
    /// within <see cref="ShutdownMarksLimit"/>.</summary>
    public void BeginShutdown()
    {
        // Whatever the store's own last writes meet, the host still lets go of the lock in its second.
        try { HandOver(); }
        finally { Db.BeginShutdown(); }
    }

    private void HandOver()
    {
        List<Work> urgent;
        List<MarkStoreWork> storeMarks;
        List<(byte[] UnitId, long Ticks)> pendingUses;
        Open? at;
        var db = Db.Db;
        lock (gate)
        {
            at = open;
            urgent = [.. pending.Values.Where(work => work is DeleteWork or MarkWork or DamageWork)];
            foreach (var work in urgent) Unqueue(work switch { DeleteWork d => d.Name, MarkWork m => m.Name, _ => ((DamageWork)work).Name }, work);
            // A mark queued again after a failed write goes too, as does an urgent delete/mark/damage already dequeued by the writer.
            urgent.AddRange(controls.OfType<MarkWork>());
            if (runningUrgent is { } inFlightUrgent) urgent.Add(inFlightUrgent);
            storeMarks = [.. controls.OfType<MarkStoreWork>()];
            if (runningStoreMark is { } running) storeMarks.Add(running);
            if (storeMarks.Count > 0 || controls.Any(work => work is MarkWork))
            {
                var rest = controls.Where(work => work is not (MarkStoreWork or MarkWork)).ToList();
                controls.Clear();
                foreach (var work in rest) controls.Enqueue(work);
            }
            var deletedNames = urgent.OfType<DeleteWork>().Select(d => d.Name).ToHashSet(StringComparer.Ordinal);
            pendingUses = [.. uses.Where(pair => !deletedNames.Contains(pair.Key)).Select(pair => pair.Value)];
            uses.Clear();
            useQueued = false;
        }
        if (db is not null && at is { Saves: true } && storeMarks.Count > 0)
        {
            // Reads still run until the store's closing flag is set below: each unit in the store gets its own mark item.
            using var limit = new CancellationTokenSource(ShutdownMarksLimit);
            try
            {
                foreach (var drop in storeMarks.Where(drop => drop.Epoch == at.Epoch))
                {
                    foreach (var unit in Rows(at, db, null, limit.Token))
                        urgent.Add(new MarkWork(at.Epoch, unit.Name, unit.Identity, unit.ScopeId, drop.Mark));
                }
            }
            // Whatever stops the reading (the limit, a closing store, a damaged file), the marks found so far are handed over.
            catch (Exception error) when (error is not OutOfMemoryException) { }
        }
        if (db is not null && at is { Saves: true })
        {
            var now = Clock().Ticks;
            foreach (var work in urgent)
                _ = db.WriteAsync(IndexDbWork.Mark, writer => writer.Transaction(() =>
                {
                    if (work is DeleteWork delete)
                    {
                        foreach (var text in new[] { IndexDbSql.DeleteUnit, IndexDbSql.DeleteUse })
                        {
                            using var command = writer.Command(text);
                            command.Parameters.AddWithValue("@id", delete.UnitId);
                            command.ExecuteNonQuery();
                        }
                        return 1;
                    }
                    // A block that failed authentication: a hint row in place of that generation only (a newer one stands).
                    if (work is DamageWork hurt)
                    {
                        using var damage = writer.Command(IndexDbSql.Mark);
                        var d = damage.Parameters;
                        d.AddWithValue("@id", hurt.UnitId);
                        d.AddWithValue("@scope", hurt.ScopeId);
                        d.AddWithValue("@now", now);
                        d.AddWithValue("@listing", 0L);
                        d.AddWithValue("@applied", 0L);
                        d.AddWithValue("@mark", 0L);
                        d.AddWithValue("@droppedAt", 0L);
                        d.AddWithValue("@replaced", hurt.Generation);
                        return damage.ExecuteNonQuery();
                    }
                    var mark = (MarkWork)work;
                    // Whatever the row holds now: a mark at shutdown takes whichever generation it has.
                    using var current = writer.Command(IndexDbSql.UnitGeneration);
                    current.Parameters.AddWithValue("@id", mark.UnitId);
                    var generation = current.ExecuteScalar();
                    using var hint = writer.Command(IndexDbSql.Mark);
                    var p = hint.Parameters;
                    p.AddWithValue("@id", mark.UnitId);
                    p.AddWithValue("@scope", mark.ScopeId);
                    p.AddWithValue("@now", now);
                    p.AddWithValue("@listing", 0L);
                    p.AddWithValue("@applied", 0L);
                    p.AddWithValue("@mark", mark.Mark);
                    p.AddWithValue("@droppedAt", 0L);
                    p.AddWithValue("@replaced", generation ?? DBNull.Value);
                    return hint.ExecuteNonQuery();
                })).ContinueWith(task => _ = task.Exception, TaskScheduler.Default);
            // Flush batched use stamps in one Mark-priority transaction so shutdown stays inside its 1 s bound.
            if (!db.DeleteOnClose && pendingUses.Count > 0)
                _ = db.WriteAsync(IndexDbWork.Mark, writer => writer.Transaction(() =>
                {
                    foreach (var (unitId, ticks) in pendingUses)
                    {
                        using var command = writer.Command(IndexDbSql.Used);
                        command.Parameters.AddWithValue("@unit", unitId);
                        command.Parameters.AddWithValue("@at", ticks);
                        command.ExecuteNonQuery();
                    }
                    return pendingUses.Count;
                })).ContinueWith(task => _ = task.Exception, TaskScheduler.Default);
        }
    }

    /// <summary>Stops the store: nothing queued is written, the write in progress abandons. With saving off, what a scanner kept
    /// from the turn-off's delete is swept now, under the lock, each file link-checked.</summary>
    public void Dispose()
    {
        Thread? thread;
        Open? at;
        lock (gate)
        {
            if (disposed) return;
            at = open;
        }
        BeginShutdown();
        List<SaveTracker> ended;
        List<TaskCompletionSource<ApplySaveOutcome>> canceledOutcomes;
        lock (gate)
        {
            disposed = true;
            ended = [];
            canceledOutcomes = [];
            foreach (var work in pending.Values)
            {
                if (work is SaveWork sw)
                {
                    if (sw.Tracker is { } tracker) ended.Add(tracker);
                    if (sw.Outcome is { } outcome) canceledOutcomes.Add(outcome);
                }
            }
            foreach (var dList in deferredTurnSaves.Values)
            {
                foreach (var sw in dList)
                {
                    if (sw.Tracker is { } tracker) ended.Add(tracker);
                    if (sw.Outcome is { } outcome) canceledOutcomes.Add(outcome);
                }
            }
            deferredTurnSaves.Clear();
            while (batchQueue.TryDequeue(out var batch))
                if (batch.Tracker is { } tracker) ended.Add(tracker);
            queuedBatchNames.Clear();
            queuedBatchReads.Clear();
            pending.Clear();
            order.Clear();
            deletions.Clear();
            queuedSaves.Clear();
            controls.Clear();
            noticeQueue.Clear();
            foreach (var list in holds) ReleaseNames(list);
            holds.Clear();
            thread = worker;
        }
        foreach (var outcome in canceledOutcomes) outcome.TrySetResult(ApplySaveOutcome.FencedByClear);
        CompleteTrackers(ended);
        useTimer?.Dispose();
        try { lifetime.Cancel(); } catch (ObjectDisposedException) { }
        if (at is { Mode: IndexStoreMode.Disabled } && RealFolder(at.Folder)) SweepOff(at.Folder);
        if (thread is not null && thread != Thread.CurrentThread) thread.Join(TimeSpan.FromMilliseconds(500));
    }

    /// <summary>Snapshot of the active store for a cold scan slice (null when saving is off or no DB is open).</summary>
    internal sealed record ColdScanSnapshot(long Epoch, IndexDb Db, IndexStoreKeys Keys, byte[] ScopeId);

    /// <summary>Captures the active store and derived scope id for a cold scan; returns null when the store is not open.</summary>
    internal ColdScanSnapshot? OpenColdScan(IndexStoreScope scope)
    {
        if (Current() is not var (at, db) || at.Keys is not { } keys) return null;
        var scopeId = IndexStoreNames.ScopeId(keys.Names, scope);
        return new(at.Epoch, db, keys, scopeId);
    }

    /// <summary>Computes the 32-byte unit HMAC id for a cold scan unit under <paramref name="keys"/> and <paramref name="scopeId"/>.</summary>
    internal static byte[] ColdUnitId(IndexStoreKeys keys, byte[] scopeId, IndexUnitKind kind, string database, string? dataset) =>
        IndexStoreNames.UnitId(keys.Names, scopeId, kind, database, dataset);

    /// <summary>Opens a unit's sealed header from its row bytes during a cold scan, returning the summary (null on corruption).</summary>
    internal static IndexUnitSummary? OpenColdSummary(IndexStoreKeys.Generation seal, ReadOnlySpan<byte> sealedHeader) =>
        seal.OpenHeader(sealedHeader) is { } payload && ReadHeaderPayload(payload) is var (summary, _) ? summary : null;

    /// <summary>Records that a cold scan met a block failing authentication or size bounds: turns that generation into a hint row.</summary>
    internal void ReportColdDamage(long epoch, byte[] scopeId, byte[] unitId, long generation)
    {
        lock (gate)
        {
            if (open is { Saves: true } at && at.Epoch == epoch)
                Queue(at, NameOf(unitId), new DamageWork(at.Epoch, NameOf(unitId), unitId, scopeId, generation));
        }
    }

    /// <summary>Records unit use when a cold scan finds hits in a unit.</summary>
    internal void RecordColdUse(long epoch, byte[] unitId)
    {
        Open? active;
        lock (gate) active = open is { Saves: true } at && at.Epoch == epoch ? at : null;
        if (active is not null) Used(active, NameOf(unitId), unitId);
    }

    /// <summary>Saving off: every store file, its sidecars and the damaged copy go, under the lock (not taken: nothing is deleted).</summary>
    internal static void SweepOff(string folder)
    {
        using var heldLock = new IndexDbLock(folder);
        if (!heldLock.TryAcquire()) return;
        try { IndexDb.Open(folder, heldLock, new IndexCounter(), new IndexDbOptions { Purpose = IndexDbPurpose.DeleteAll }); }
        catch (Exception error) when (IsIo(error)) { }
        finally { heldLock.Release(); }
    }
}

/// <summary>What a connection's index tells the store (<see cref="ConnectionIndex.Sink"/>): each read as it is held, each unit
/// dropped because its source no longer has it. It decides what is saved:
/// <list type="bullet">
/// <item>a read is saved when its index holds it, with what its header must say: a read without children (CHILDREN_LEFT_OUT)
/// and a read without definitions are saved as such, so no load takes one for a whole read;</item>
/// <item>a read that failed part way (<see cref="DatabaseIndex.FailedPart"/>) is never saved, and leaves any earlier unit as it is;</item>
/// <item>a BigQuery dataset is saved after each pass with its own facts and a sync state that says what the pass left to do
/// (<see cref="BigQuerySync"/>); a project's own entry, which is no dataset, is not a unit;</item>
/// <item>a read its builder marks as not to be saved (<see cref="DatabaseIndex.SaveWhenHeld"/>), or one the store loaded, is not,
/// but for a loaded one announced to a new file (<see cref="Announced(DatabaseIndex)"/>).</item>
/// </list></summary>
internal sealed class IndexStoreSink(IndexStore store, IndexStoreScope scope)
{
    public IndexStoreScope Scope => scope;

    private IndexUnitKind? KindOf(DatabaseIndex read) =>
        scope.Provider == IndexProvider.BigQuery ? read.Dataset is null ? null : IndexUnitKind.Dataset : read.Dataset is null ? IndexUnitKind.Database : null;

    public void Held(DatabaseIndex read)
    {
        if (KindOf(read) is { } kind) Held(kind, read);
        else read.TakeReadAloneRelease()?.Invoke();
    }

    public void Held(IndexUnitKind kind, DatabaseIndex read) => Held(kind, read, announced: false);

    /// <summary>A read told again as the store opens a new file (<see cref="IndexStore.Opened"/>): one the store loaded is saved
    /// too, since the file it was loaded from is gone (Damage: the units in memory are announced to the new file), under the
    /// coordinator's rules as any announce is.</summary>
    public void Announced(DatabaseIndex read)
    {
        if (KindOf(read) is { } kind) Held(kind, read, announced: true);
    }

    public void Announced(IndexUnitKind kind, DatabaseIndex read) => Held(kind, read, announced: true);

    private void Held(IndexUnitKind kind, DatabaseIndex read, bool announced)
    {
        var release = read.TakeReadAloneRelease();
        if (read.FailedPart || read.HydratedOnly || !read.FullyHot || store.IsCopyMarked(read)
            || (announced && (read.PendingPass2 || store.IsSaveLost(read) || !store.Saves))
            || !(read.SaveWhenHeld || announced && read.Loaded) || scope.Provider == IndexProvider.BigQuery != (kind == IndexUnitKind.Dataset))
        {
            release?.Invoke();
            return;
        }
        if (!store.Saves && !announced && kind == IndexUnitKind.Dataset && read.Dataset is not null && !read.PendingPass2)
            store.NotifyStorelessPut(scope, kind, read);
        store.Save(scope, kind, read, onComplete: release, readAlone: release is not null, announced: announced);
    }

    public void SaveBatch(IReadOnlyList<DatabaseIndex> reads, Action? onComplete = null) => store.SaveBatch(scope, reads, onComplete);

    public void HeldResource(ResourceSet set)
    {
        if (scope.Provider == IndexProvider.SqlServer) store.SaveResource(set);
    }

    public void Hold(DatabaseIndex read)
    {
        if (KindOf(read) is { } kind) store.Hold(scope, kind, read.Database, read.Dataset);
    }

    public void RegisterCopy(DatabaseIndex read)
    {
        if (KindOf(read) is not { } kind) return;
        store.RegisterCopy(scope, kind, read);
        if (!store.Saves && read.ClearsDroppedAt && read.BuiltByNumber > 0)
            store.ClearDroppedAtOnPass(scope, kind, read.Database, read.Dataset, read);
    }

    public void Hold(IndexUnitKind kind, DatabaseIndex read)
    {
        if (scope.Provider == IndexProvider.BigQuery == (kind == IndexUnitKind.Dataset))
            store.Hold(scope, kind, read.Database, read.Dataset);
    }

    public void Unhold(DatabaseIndex read)
    {
        if (KindOf(read) is { } kind) store.Unhold(scope, kind, read.Database, read.Dataset);
    }

    public void Unhold(IndexUnitKind kind, DatabaseIndex read)
    {
        if (scope.Provider == IndexProvider.BigQuery == (kind == IndexUnitKind.Dataset))
            store.Unhold(scope, kind, read.Database, read.Dataset);
    }

    public void HoldResource(ResourceKey key)
    {
        if (scope.Provider == IndexProvider.SqlServer) store.HoldResource(key);
    }

    public void UnholdResource(ResourceKey key)
    {
        if (scope.Provider == IndexProvider.SqlServer) store.UnholdResource(key);
    }

    public void Used(DatabaseIndex read)
    {
        if (KindOf(read) is { } kind) store.MarkUsed(scope, kind, read.Database, read.Dataset);
    }

    public void Used(IndexUnitKind kind, string database, string? dataset = null)
    {
        if (scope.Provider == IndexProvider.BigQuery == (kind == IndexUnitKind.Dataset))
            store.MarkUsed(scope, kind, database, dataset);
    }

    public void UsedResource(ResourceKey key)
    {
        if (scope.Provider == IndexProvider.SqlServer) store.MarkResourceUsed(key);
    }

    public bool IsFlagged(IndexUnitKind kind, string database, string? dataset = null) =>
        scope.Provider == IndexProvider.BigQuery == (kind == IndexUnitKind.Dataset) && store.IsFlagged(scope, kind, database, dataset);

    public void Gone(DatabaseIndex read)
    {
        if (KindOf(read) is { } kind) store.Drop(scope, kind, read.Database, read.Dataset);
    }

    /// <summary>An explicitly typed unit (such as SSIS Catalog) that is no longer present on the server: its queued save and stored copy go.</summary>
    public void Gone(IndexUnitKind kind, DatabaseIndex read) => store.Drop(scope, kind, read.Database, read.Dataset);

    public void Stale(string project, string dataset) => store.MarkStale(scope, project, dataset);

    public void Released(DatabaseIndex read) => store.Released(read);

    public long StaleSeq => store.StaleSeq;
}

/// <summary>
/// What a BigQuery dataset's unit says beside its content (<see cref="DatabaseIndex.Sync"/>): what the listing and the details
/// pass left, which the unit's own facts do not say as a whole, and a digest of the listing the read was made from
/// (<see cref="BigQueryEntries.ListingDigest"/>), so a later listing that is the same, of a read with nothing left to read,
/// needs no new read and no new save.
/// <code>u8 2 | u8 flags (1 the listing was cut, 2 details still to read, 4 details failed or left out) | i32 to read | i32 failed | i32 left out | 16 bytes listing digest (zeros: none)</code>
/// </summary>
internal readonly record struct BigQuerySync(bool ListingCut, int Pending, int Failed, int LeftOut, string? Listing = null)
{
    public const int Bytes = 30;
    private const int DigestBytes = 16;

    public bool Whole => Pending == 0 && Failed == 0 && LeftOut == 0;

    public byte[] ToBytes()
    {
        var bytes = new byte[Bytes];
        bytes[0] = 2;
        bytes[1] = (byte)((ListingCut ? 1 : 0) | (Pending > 0 ? 2 : 0) | (Failed > 0 || LeftOut > 0 ? 4 : 0));
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(2), Pending);
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(6), Failed);
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(10), LeftOut);
        if (Listing is { Length: DigestBytes * 2 } digest) Convert.FromHexString(digest).CopyTo(bytes.AsSpan(14));
        return bytes;
    }

    public static BigQuerySync? From(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length != Bytes || bytes[0] != 2 || bytes[1] > 7) return null;
        var (pending, failed, leftOut) = (BinaryPrimitives.ReadInt32LittleEndian(bytes[2..]), BinaryPrimitives.ReadInt32LittleEndian(bytes[6..]),
            BinaryPrimitives.ReadInt32LittleEndian(bytes[10..]));
        var digest = bytes[14..];
        var listing = digest.ContainsAnyExcept((byte)0) ? Convert.ToHexStringLower(digest) : null;
        return pending < 0 || failed < 0 || leftOut < 0 ? null : new((bytes[1] & 1) != 0, pending, failed, leftOut, listing);
    }
}
