namespace Varia.Backend.Search;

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

    public IndexCounter Counter => counter;
    public IndexDb? Db { get { lock (gate) return db; } }
    public IndexDbHostState State { get { lock (gate) return state; } }
    /// <summary>The lock, for checks (and T-1b's status); null before the first configure.</summary>
    internal IndexDbLock? Lock { get { lock (gate) return storeLock; } }
    /// <summary>Runs when a store opens, at configure or when the retry takes the lock (off the request thread then).</summary>
    public Action<IndexDb>? Opened { get; set; }
    /// <summary>Applied to each new lock (the checks shorten the waits).</summary>
    internal Action<IndexDbLock>? Tune { get; set; }
    internal Func<string, string>? WalAnswer { get; set; }

    private static TaskCompletionSource<IndexDb?> New() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>
    /// Tries the lock once without blocking and opens the store if it got it; otherwise starts (or keeps) the retry. A folder
    /// <see cref="IndexStore.CheckFolder"/> accepted. Returns the state now.
    /// </summary>
    public IndexDbHostState Configure(string storeFolder, IndexDbOptions storeOptions)
    {
        IndexDbLock heldLock;
        lock (gate)
        {
            if (shutDown) return state;
            if (db is not null || state == IndexDbHostState.GivenUp) return state;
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
            if (heldLock.State == IndexDbLockState.Refused) return Settle(IndexDbHostState.Refused, null);
            state = heldLock.State == IndexDbLockState.HeldElsewhere ? IndexDbHostState.HeldElsewhere : IndexDbHostState.Waiting;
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
            if (shutDown || !ReferenceEquals(heldLock, storeLock) || db is not null) return state;
            storeFolder = folder!;
            storeOptions = options;
        }
        var result = IndexDb.Open(storeFolder, heldLock, counter, storeOptions, WalAnswer);
        IndexDb? openedDb = null;
        lock (gate)
        {
            if (result.Db is { } made)
            {
                if (shutDown || !ReferenceEquals(heldLock, storeLock))
                {
                    // Shut down (or reconfigured) while opening: close what was just opened, in order.
                    made.Shutdown();
                    return state;
                }
                db = made;
                made.GaveUp = () => { lock (gate) if (ReferenceEquals(db, made)) state = IndexDbHostState.GivenUp; };
                openedDb = made;
                Settle(IndexDbHostState.Open, made);
            }
            else
            {
                // The store is not this backend's to use: let go, so the next configure (or another process) tries again.
                heldLock.Release();
                Settle(result.Problem switch
                {
                    IndexDbOpenProblem.Damaged => IndexDbHostState.Damaged,
                    IndexDbOpenProblem.Incompatible => IndexDbHostState.Incompatible,
                    IndexDbOpenProblem.Refused => IndexDbHostState.Refused,
                    _ => IndexDbHostState.Unavailable
                }, null);
            }
        }
        if (openedDb is not null) Opened?.Invoke(openedDb);
        return State;
    }

    private IndexDbHostState Settle(IndexDbHostState next, IndexDb? value)
    {
        state = next;
        opened.TrySetResult(value);
        return next;
    }

    /// <summary>
    /// The open store, waiting for the lock at most its wait limit (15 s) when a restart's predecessor still holds it; null when
    /// the backend is store-less. Past the wait the state is held elsewhere.
    /// </summary>
    public async Task<IndexDb?> WaitAsync(CancellationToken token = default)
    {
        IndexDbLock? heldLock;
        Task<IndexDb?> task;
        lock (gate)
        {
            if (db is not null) return db;
            if (state != IndexDbHostState.Waiting || storeLock is null) return null;
            heldLock = storeLock;
            task = opened.Task;
        }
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
        return await task.WaitAsync(token).ConfigureAwait(false);
    }

    /// <summary>
    /// The old backend lets go first: closes the store in <see cref="IndexDb.Shutdown"/>'s order (which releases the lock last,
    /// or keeps it past 1 s), or stops the retry and releases the lock when no store is open. Idempotent.
    /// </summary>
    public bool BeginShutdown()
    {
        IndexDb? open;
        IndexDbLock? heldLock;
        lock (gate)
        {
            if (shutDown) return true;
            shutDown = true;
            open = db;
            heldLock = storeLock;
            db = null;
            state = IndexDbHostState.Off;
            opened.TrySetResult(null);
        }
        if (open is not null) return open.Shutdown();
        heldLock?.Dispose();
        return true;
    }

    public void Dispose() => BeginShutdown();
}
