namespace Varia.Backend.Search;

/// <summary>What <see cref="IndexDbHost.Replace"/> does with the old file once every connection has closed.</summary>
internal enum IndexDbClose
{
    /// <summary>Deleted, with its sidecars (a Clear, a key reset, a mode change, saving off).</summary>
    Delete,
    /// <summary>Moved aside as the damaged copy.</summary>
    MoveAside,
    /// <summary>Left as it is (no key store: an encrypted file opens again once the key store is back).</summary>
    Keep
}

internal enum IndexDbHostState
{
    /// <summary>Not configured, or shut down.</summary>
    Off,
    /// <summary>Another process held the lock at configure (a restart's predecessor still closing); retrying with backoff.</summary>
    Waiting,
    Open,
    /// <summary>The lock is still held after the wait: store-less, retried every 30 s and at each configure.</summary>
    HeldElsewhere,
    /// <summary>The folder can't hold the store (WAL refused, a file could not be made): store-less until the next configure.</summary>
    Unavailable,
    /// <summary>A store file or the lock file is a link or not a regular file.</summary>
    Refused,
    /// <summary>A second damaged file this session (the first is moved aside and replaced): store-less until a restart.</summary>
    Damaged,
    Incompatible,
    /// <summary>The store gave up for the session (a counter reservation failed its retries); only a backend restart revives it.</summary>
    GivenUp
}

/// <summary>
/// The store's lifetime in one backend (D18): the lock, then the database. <see cref="Configure"/> never blocks (it has a 10 s
/// deadline and main doesn't resend it): it tries the lock once, opens the store when it got it, and otherwise starts the
/// retry in the background and returns. A build or connect that needs saved units waits with <see cref="WaitAsync"/>, at most
/// 15 s. A lock still held after that leaves the backend store-less, retrying every 30 s and at each configure.
/// <see cref="BeginShutdown"/> lets go first, in <see cref="IndexDb.Shutdown"/>'s order. T-1b wires it into the store.
/// </summary>
internal sealed class IndexDbHost(IndexCounter counter) : IDisposable
{
    private readonly object gate = new();
    private IndexDbLock? storeLock;
    private string? folder;
    private IndexDbOptions options = new();
    private IndexDb? db;
    private IndexDbHostState state;
    private TaskCompletionSource<IndexDb?> opened = New();
    private bool shutDown;
    // What the first shutdown reported (true: the lock was let go), and whether the last open's cleanup let go of its lock.
    private bool shutdownReleased = true, cleanupReleased = true;
    /// <summary>The lock an open is in flight for, and a configure that came in meanwhile.</summary>
    private IndexDbLock? opening;
    private ManualResetEventSlim? openDone;
    private (string Folder, IndexDbOptions Options)? pending;
    private int damages;
    private bool replacedDamaged;

    public IndexCounter Counter => counter;
    public IndexDb? Db { get { lock (gate) return db; } }
    public IndexDbHostState State { get { lock (gate) return StateLocked(); } }
    /// <summary>The lock, for checks (and T-1b's status); null before the first configure.</summary>
    internal IndexDbLock? Lock { get { lock (gate) return storeLock; } }
    /// <summary>Runs when a store opens, at configure or when the retry takes the lock (off the request thread then).</summary>
    public Action<IndexDb>? Opened { get; set; }
    /// <summary>Applied to each new lock (the checks shorten the waits).</summary>
    internal Action<IndexDbLock>? Tune { get; set; }
    internal Func<string, string>? WalAnswer { get; set; }
    /// <summary>Runs before a failed or discarded open lets go (for the checks).</summary>
    internal Action? BeforeCleanup { get; set; }

    private static TaskCompletionSource<IndexDb?> New() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>
    /// Tries the lock once without blocking and opens the store if it got it; otherwise starts (or keeps) the retry. A folder
    /// <see cref="IndexStore.CheckFolder"/> accepted. Returns the state now. While an open is in flight (this one's or the
    /// retry's) nothing else opens or lets go of the lock: a configure then is remembered and applied once that open settles.
    /// </summary>
    public IndexDbHostState Configure(string storeFolder, IndexDbOptions storeOptions)
    {
        IndexDbLock heldLock;
        lock (gate)
        {
            if (shutDown) return state;
            if (db is not null || state == IndexDbHostState.GivenUp) return state;
            if (opening is not null)
            {
                pending = (storeFolder, storeOptions);
                return StateLocked();
            }
            if (storeLock is null || folder != storeFolder)
            {
                storeLock?.Dispose();
                folder = storeFolder;
                storeLock = new IndexDbLock(storeFolder);
                Tune?.Invoke(storeLock);
                var created = storeLock;
                storeLock.Acquired = () => OpenHeld(created);
            }
            options = storeOptions;
            heldLock = storeLock;
            if (opened.Task.IsCompleted) opened = New();
        }
        if (heldLock.TryAcquire()) return OpenHeld(heldLock);
        lock (gate)
        {
            // The retry may have taken the lock and opened (or begun opening) meanwhile; it owns the outcome then.
            if (shutDown || db is not null || opening is not null || !ReferenceEquals(heldLock, storeLock)) return StateLocked();
            if (heldLock.State == IndexDbLockState.Refused) return Settle(IndexDbHostState.Refused, null);
            if (heldLock.State == IndexDbLockState.Held) return StateLocked();
            state = IndexDbHostState.Waiting;
        }
        heldLock.StartRetry();
        return State;
    }

    private IndexDbHostState OpenHeld(IndexDbLock heldLock)
    {
        string storeFolder;
        IndexDbOptions storeOptions;
        lock (gate)
        {
            if (shutDown || !ReferenceEquals(heldLock, storeLock) || db is not null || opening is not null) return StateLocked();
            storeFolder = folder!;
            storeOptions = options;
            opening = heldLock;
            openDone = new ManualResetEventSlim();
        }
        return Opening(heldLock, storeFolder, storeOptions);
    }

    // The open itself, with `opening` already set (by OpenHeld, or by Replace, which keeps it set from the old store's close on).
    private IndexDbHostState Opening(IndexDbLock heldLock, string storeFolder, IndexDbOptions storeOptions)
    {
        var result = OpenReplacing(storeFolder, heldLock, storeOptions);
        IndexDb? openedDb = null, closeDb = null;
        (string Folder, IndexDbOptions Options)? next;
        bool stopped, moved;
        ManualResetEventSlim done;
        lock (gate)
        {
            done = openDone!;
            next = pending;
            pending = null;
            stopped = shutDown;
            // A configure for another folder came in while opening: close this one and configure that next.
            moved = next is { } wanted && wanted.Folder != storeFolder;
            if (result.Db is { } made)
            {
                if (stopped || moved) closeDb = made;
                else
                {
                    db = made;
                    made.GaveUp = () => { lock (gate) if (ReferenceEquals(db, made)) state = IndexDbHostState.GivenUp; };
                    openedDb = made;
                    Settle(IndexDbHostState.Open, made);
                    // Open: nothing is left to clean up, and from now on a configure or shutdown sees the store itself.
                    opening = null;
                    openDone = null;
                }
            }
            // Not the holder: the lock was let go before this open began (a stale retry); nothing about the store changed.
            else if (!stopped && !moved && result.Problem != IndexDbOpenProblem.NotHolder)
                Settle(result.Problem switch
                {
                    // A store-less mode's cleanup, done: it lets go below, and the store stays off until a configure opens it.
                    IndexDbOpenProblem.None => IndexDbHostState.Off,
                    IndexDbOpenProblem.Damaged => IndexDbHostState.Damaged,
                    IndexDbOpenProblem.Incompatible => IndexDbHostState.Incompatible,
                    IndexDbOpenProblem.Refused => IndexDbHostState.Refused,
                    _ => IndexDbHostState.Unavailable
                }, null);
            // A same-folder configure that came in during a failed open tries again; after a good open it has nothing to do.
            if (stopped || (!moved && result.Db is not null)) next = null;
        }
        if (openedDb is not null)
        {
            done.Set();
            Opened?.Invoke(openedDb);
            return State;
        }
        // Outside the gate, with the open still marked in flight, so no configure or shutdown acts on this lock meanwhile: a
        // store's shutdown can take up to its limit, and releases the lock last (or keeps it past the limit).
        BeforeCleanup?.Invoke();
        var released = true;
        if (closeDb is not null) released = closeDb.Shutdown();
        // The store is not this backend's to use: let go, so the next configure (or another process) tries again.
        else if (result.Problem != IndexDbOpenProblem.NotHolder) heldLock.Release();
        lock (gate)
        {
            opening = null;
            openDone = null;
            stopped = shutDown;
            // Past its limit the closed store keeps its lock (its writer may still run): the next configure must not let go of it.
            if (!released && ReferenceEquals(storeLock, heldLock)) storeLock = null;
            // A configure that came in during the cleanup is the latest word.
            if (pending is { } late) { next = late; pending = null; }
            if (stopped) next = null;
        }
        if (stopped && released) heldLock.Dispose();
        Volatile.Write(ref cleanupReleased, released);
        done.Set();
        if (next is { } again) return Configure(again.Folder, again.Options);
        return State;
    }

    /// <summary>
    /// One open, and the replacements it may need: a file made under another key or mode, or another schema version, starts over
    /// in the next number (whose open deletes it); a damaged file is moved aside as the damaged copy and the next number made,
    /// once a session: a second damaged file gives the store up (<see cref="IndexDbHostState.Damaged"/>, store-less).
    /// </summary>
    private IndexDbOpenResult OpenReplacing(string storeFolder, IndexDbLock heldLock, IndexDbOptions storeOptions)
    {
        for (var attempt = 0; ; attempt++)
        {
            IndexDbOpenResult result;
            try { result = IndexDb.Open(storeFolder, heldLock, counter, storeOptions, WalAnswer); }
            catch (Exception error) when (error is not OutOfMemoryException) { result = new IndexDbOpenResult(null, IndexDbOpenProblem.Unavailable, 0, false); }
            // A file this open made itself failing is the folder's problem, not a file's: no replacement would do better.
            if (result.Db is not null || result.Number < 0 || result.Created || attempt >= 2) return result;
            switch (result.Problem)
            {
                case IndexDbOpenProblem.Mismatch or IndexDbOpenProblem.Incompatible:
                    break;
                case IndexDbOpenProblem.Damaged:
                    if (Interlocked.Increment(ref damages) > 1) return result;
                    lock (gate) replacedDamaged = true;
                    IndexDbFiles.MoveDamaged(storeFolder, result.Number);
                    break;
                default:
                    return result;
            }
            storeOptions = storeOptions with { MinNumber = Math.Max(storeOptions.MinNumber, result.Number + 1) };
        }
    }

    /// <summary>
    /// Replaces the open store under the lock it keeps (a Clear, a key reset, a mode change, a damaged file, or a store-less mode
    /// that closes it): the old store closes as a shutdown does, its file deleted, moved aside as the damaged copy, or kept, and
    /// the host then opens with <paramref name="next"/> (a cleanup purpose opens nothing and lets go). A replaced file's successor
    /// takes the next number. Waits at most the close's limit plus the open; a close past its limit gives the store up (its
    /// writer may still run). The second damaged file of a session gives it up too. Returns the state after.
    /// </summary>
    public IndexDbHostState Replace(IndexDbOptions next, IndexDbClose how)
    {
        IndexDb old;
        IndexDbLock heldLock;
        string storeFolder;
        lock (gate)
        {
            if (shutDown || db is null || storeLock is null || opening is not null)
            {
                // Nothing open to replace: the next open uses these options.
                if (!shutDown) options = next;
                return StateLocked();
            }
            old = db;
            db = null;
            heldLock = storeLock;
            storeFolder = folder!;
            opening = heldLock;
            openDone = new ManualResetEventSlim();
            if (how != IndexDbClose.Keep) next = next with { MinNumber = Math.Max(next.MinNumber, old.Number + 1) };
            options = next;
            state = IndexDbHostState.Waiting;
            if (opened.Task.IsCompleted) opened = New();
        }
        old.DeleteOnClose = how != IndexDbClose.Keep;
        old.MoveAsideOnClose = how == IndexDbClose.MoveAside;
        var closed = old.Close();
        var secondDamage = how == IndexDbClose.MoveAside && Interlocked.Increment(ref damages) > 1;
        if (!closed || secondDamage)
        {
            if (closed) heldLock.Release();
            ManualResetEventSlim done;
            lock (gate)
            {
                done = openDone!;
                opening = null;
                openDone = null;
                if (!closed && ReferenceEquals(storeLock, heldLock)) storeLock = null;
                Settle(closed ? IndexDbHostState.Damaged : IndexDbHostState.GivenUp, null);
            }
            Volatile.Write(ref cleanupReleased, closed);
            done.Set();
            return State;
        }
        if (how == IndexDbClose.MoveAside) lock (gate) replacedDamaged = true;
        return Opening(heldLock, storeFolder, next);
    }

    /// <summary>Whether a damaged file was moved aside and replaced this session (the status says so).</summary>
    public bool ReplacedDamaged { get { lock (gate) return replacedDamaged; } }

    private IndexDbHostState Settle(IndexDbHostState next, IndexDb? value)
    {
        state = next;
        opened.TrySetResult(value);
        return next;
    }

    /// <summary>Waiting turns held elsewhere when the lock's own retry passes the wait limit.</summary>
    private IndexDbHostState StateLocked() =>
        state == IndexDbHostState.Waiting && storeLock?.State == IndexDbLockState.HeldElsewhere ? IndexDbHostState.HeldElsewhere : state;

    /// <summary>
    /// The open store, waiting for the lock at most its wait limit (15 s) when a restart's predecessor still holds it; null when
    /// the backend is store-less. Past the wait the state is held elsewhere.
    /// </summary>
    public async Task<IndexDb?> WaitAsync(CancellationToken token = default)
    {
        IndexDbLock? heldLock;
        Task<IndexDb?> task;
        bool inFlight;
        lock (gate)
        {
            if (db is not null) return db;
            if (storeLock is null) return null;
            heldLock = storeLock;
            task = opened.Task;
            // An open in flight (a configure's own, or the retry's) settles soon: wait for it rather than go store-less.
            inFlight = opening is not null;
            if (!inFlight && state != IndexDbHostState.Waiting) return null;
        }
        if (inFlight) return await Bounded(task, heldLock, token).ConfigureAwait(false);
        if (!await heldLock.WaitAsync(token).ConfigureAwait(false))
        {
            lock (gate)
            {
                if (db is not null) return db;
                if (state == IndexDbHostState.Waiting && heldLock.State == IndexDbLockState.HeldElsewhere) state = IndexDbHostState.HeldElsewhere;
            }
            return null;
        }
        // Held: the retry's Acquired opens the store (or Configure did); wait for that open to settle.
        return await Bounded(task, heldLock, token).ConfigureAwait(false);
    }

    // An open discarded for a folder change never settles this task: the wait stays within the lock's own limit.
    private static async Task<IndexDb?> Bounded(Task<IndexDb?> task, IndexDbLock heldLock, CancellationToken token)
    {
        try { return await task.WaitAsync(heldLock.WaitLimit, token).ConfigureAwait(false); }
        catch (TimeoutException) { return null; }
    }

    /// <summary>
    /// The old backend lets go first: closes the store in <see cref="IndexDb.Shutdown"/>'s order (which releases the lock last,
    /// or keeps it past 1 s), or stops the retry and releases the lock when no store is open. An open in flight is waited for, at most the same limit. Idempotent.
    /// </summary>
    public bool BeginShutdown()
    {
        IndexDb? open;
        IndexDbLock? heldLock;
        ManualResetEventSlim? inFlight;
        lock (gate)
        {
            if (shutDown) return shutdownReleased;
            shutDown = true;
            open = db;
            heldLock = storeLock;
            inFlight = opening is not null ? openDone : null;
            db = null;
            state = IndexDbHostState.Off;
            opened.TrySetResult(null);
        }
        if (open is not null) return shutdownReleased = open.Shutdown();
        // An open in flight still uses the lock: it closes what it opened and lets go itself (OpenHeld). Wait for that at
        // most the shutdown limit; past it the lock is kept, as a slow close keeps it.
        if (inFlight is not null) return shutdownReleased = inFlight.Wait(IndexDb.ShutdownLimit) && Volatile.Read(ref cleanupReleased);
        heldLock?.Dispose();
        return true;
    }

    public void Dispose() => BeginShutdown();
}
