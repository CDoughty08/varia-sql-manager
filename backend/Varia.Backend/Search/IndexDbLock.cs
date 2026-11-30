namespace Varia.Backend.Search;

internal enum IndexDbLockState
{
    /// <summary>Not tried yet, or released.</summary>
    Free,
    /// <summary>This backend holds the lock and may open the store.</summary>
    Held,
    /// <summary>Another process held it at the last try; the retry runs with backoff (100 ms up to 1 s) for at most 15 s.</summary>
    Waiting,
    /// <summary>Still held after the wait: a hung predecessor or a process outside this app's single-instance lock. Store-less; retried every 30 s and at each configure.</summary>
    HeldElsewhere,
    /// <summary>The lock file is a link or not a regular file: the store never opens.</summary>
    Refused
}

/// <summary>
/// One writer, by lock (D18): an exclusive OS lock on <c>SearchIndex/store.lock</c>, opened with <see cref="FileShare.None"/>
/// and kept open while the backend uses the store. The OS releases it when the process exits or is killed (.NET takes an
/// advisory <c>flock</c> on Linux and macOS). Only the holder opens the database. The file is link-checked and never deleted.
/// <see cref="TryAcquire"/> never blocks (configure has a 10 s deadline and is not resent); <see cref="StartRetry"/> covers a
/// backend restart, whose predecessor lets go in its <c>BeginShutdown</c> (<see cref="IndexDb.Shutdown"/>).
/// </summary>
internal sealed class IndexDbLock : IDisposable
{
    public const string FileName = "store.lock";

    private readonly object gate = new();
    private readonly string path;
    private FileStream? handle;
    private IndexDbLockState state;
    private CancellationTokenSource? retry;
    private TaskCompletionSource<bool> settled = NewSettled();
    private bool disposed;
    // When the current wait began (the first failed try): the wait limit counts from here, whoever waits.
    private long waitingSince;

    public IndexDbLock(string folder) => path = System.IO.Path.Combine(folder, FileName);

    /// <summary>How long a build or connect waits for the lock (as <c>WaitForLookupAsync</c> waits for an initial build).</summary>
    internal TimeSpan WaitLimit { get; set; } = TimeSpan.FromSeconds(15);
    internal TimeSpan FirstBackoff { get; set; } = TimeSpan.FromMilliseconds(100);
    internal TimeSpan MostBackoff { get; set; } = TimeSpan.FromSeconds(1);
    /// <summary>The slow retry once the lock is held elsewhere.</summary>
    internal TimeSpan SlowRetry { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Runs (off the caller's thread) each time the retry takes the lock, so the store opens.</summary>
    public Action? Acquired { get; set; }

    public string Path => path;
    public IndexDbLockState State { get { lock (gate) return state; } }
    public bool Held { get { lock (gate) return state == IndexDbLockState.Held; } }

    private static TaskCompletionSource<bool> NewSettled() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>One try that never blocks: true when this backend now holds the lock (or already did).</summary>
    public bool TryAcquire() => Take(null);

    // The retry's try counts only when it takes the lock itself, and not once it was stopped: a configure that took it
    // meanwhile owns the open.
    private bool Take(CancellationToken? retryToken)
    {
        lock (gate)
        {
            if (disposed || retryToken is { IsCancellationRequested: true }) return false;
            if (state == IndexDbLockState.Held) return retryToken is null;
            if (!IndexDbFiles.Plain(path))
            {
                state = IndexDbLockState.Refused;
                settled.TrySetResult(false);
                return false;
            }
            try
            {
                var open = new FileStreamOptions { Mode = FileMode.OpenOrCreate, Access = FileAccess.ReadWrite, Share = FileShare.None, BufferSize = 0 };
                if (!OperatingSystem.IsWindows()) open.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
                handle = new FileStream(path, open);
            }
            catch (Exception error) when (IndexDbFiles.IsIo(error))
            {
                if (state is IndexDbLockState.Free or IndexDbLockState.Refused)
                {
                    state = IndexDbLockState.Waiting;
                    waitingSince = Environment.TickCount64;
                    // A release settled the last wait; this one needs its own.
                    if (settled.Task.IsCompleted) settled = NewSettled();
                }
                return false;
            }
            // Opened by name, so a link swapped in after the check could have been followed: check what was opened.
            if (!IndexDbFiles.Plain(path))
            {
                handle.Dispose();
                handle = null;
                state = IndexDbLockState.Refused;
                settled.TrySetResult(false);
                return false;
            }
            state = IndexDbLockState.Held;
            retry?.Cancel();
            retry = null;
            settled.TrySetResult(true);
            return true;
        }
    }

    /// <summary>
    /// Starts the background retry unless the lock is held or a retry runs: backoff from 100 ms up to 1 s until the wait limit,
    /// then held elsewhere, retried every 30 s. A configure calls <see cref="TryAcquire"/> first and this after, never waiting.
    /// </summary>
    public void StartRetry()
    {
        CancellationToken token;
        lock (gate)
        {
            if (disposed || state is IndexDbLockState.Held or IndexDbLockState.Refused || retry is not null) return;
            if (state == IndexDbLockState.Free) { state = IndexDbLockState.Waiting; waitingSince = Environment.TickCount64; }
            if (settled.Task.IsCompleted && state == IndexDbLockState.Waiting) settled = NewSettled();
            retry = new CancellationTokenSource();
            token = retry.Token;
        }
        _ = Task.Run(() => RetryAsync(token), CancellationToken.None);
    }

    private async Task RetryAsync(CancellationToken token)
    {
        var backoff = FirstBackoff;
        try
        {
            while (!token.IsCancellationRequested)
            {
                TimeSpan delay;
                lock (gate)
                {
                    var left = TimeSpan.FromMilliseconds(Math.Max(0, (long)WaitLimit.TotalMilliseconds - (Environment.TickCount64 - waitingSince)));
                    if (state == IndexDbLockState.Waiting && left == TimeSpan.Zero) ElsewhereLocked();
                    // The last backoff ends at the wait limit, so held elsewhere is said on time.
                    delay = state == IndexDbLockState.HeldElsewhere ? SlowRetry : backoff < left ? backoff : left;
                }
                await Task.Delay(delay, token).ConfigureAwait(false);
                var slow = delay == SlowRetry;
                if (!slow) backoff = TimeSpan.FromTicks(Math.Min(backoff.Ticks * 2, MostBackoff.Ticks));
                if (Take(token))
                {
                    Acquired?.Invoke();
                    return;
                }
                lock (gate) if (state == IndexDbLockState.Refused) return;
            }
        }
        catch (OperationCanceledException) { }
        finally { lock (gate) if (retry?.Token == token) retry = null; }
    }

    /// <summary>
    /// Waits, at most the wait limit, for the lock: true once held, false when it is held elsewhere, refused or released. A build
    /// or connect that needs saved units waits here, so a restart doesn't read every dataset from the server again.
    /// </summary>
    public async Task<bool> WaitAsync(CancellationToken token)
    {
        Task<bool> task;
        TimeSpan left;
        lock (gate)
        {
            if (state == IndexDbLockState.Held) return true;
            if (state != IndexDbLockState.Waiting) return false;
            task = settled.Task;
            left = TimeSpan.FromMilliseconds(Math.Max(0, (long)WaitLimit.TotalMilliseconds - (Environment.TickCount64 - waitingSince)));
        }
        try { return await task.WaitAsync(left, token).ConfigureAwait(false); }
        catch (TimeoutException)
        {
            lock (gate)
            {
                if (state == IndexDbLockState.Held) return true;
                if (state == IndexDbLockState.Waiting) ElsewhereLocked();
            }
            return false;
        }
    }

    private void ElsewhereLocked()
    {
        state = IndexDbLockState.HeldElsewhere;
        settled.TrySetResult(false);
    }

    /// <summary>Lets go of the lock (the file stays), and stops the retry.</summary>
    public void Release()
    {
        lock (gate)
        {
            retry?.Cancel();
            retry = null;
            handle?.Dispose();
            handle = null;
            if (state != IndexDbLockState.Refused) state = IndexDbLockState.Free;
            settled.TrySetResult(false);
        }
    }

    public void Dispose()
    {
        lock (gate) disposed = true;
        Release();
    }
}
