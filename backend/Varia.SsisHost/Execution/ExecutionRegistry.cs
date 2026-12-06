using System;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;

namespace Varia.SsisHost.Execution;

/// <summary>
/// Tracks one in-flight local SSIS execution session, providing a clean Pause-at-Start gate
/// (released by ssisHost.exec.resume or cancelled by CANCEL / ssisHost.exec.stop) and PID tracking.
/// </summary>
internal sealed class ExecutionSession : IDisposable
{
    private readonly ManualResetEventSlim resumeGate = new(initialState: false);
    private readonly CancellationTokenSource stopCts;
    private readonly object stateGate = new();
    private int paused;
    private int resumed;
    private int scriptProxyPid;
    private bool disposed;

    public ExecutionSession(string runId, CancellationToken requestToken)
    {
        RunId = runId;
        stopCts = CancellationTokenSource.CreateLinkedTokenSource(requestToken);
    }

    public string RunId { get; }
    public CancellationToken Token => stopCts.Token;
    public bool IsPaused => Volatile.Read(ref paused) != 0;
    public bool IsCancelled => stopCts.IsCancellationRequested;
    public int? ScriptProxyPid
    {
        get
        {
            var pid = Volatile.Read(ref scriptProxyPid);
            return pid > 0 ? pid : null;
        }
    }

    public void EnterPause()
    {
        Volatile.Write(ref paused, 1);
    }

    public bool TrySetScriptProxyPid(int pid)
    {
        if (pid <= 0) return false;
        return Interlocked.Exchange(ref scriptProxyPid, pid) != pid;
    }

    /// <summary>Blocks asynchronously on the Pause-at-Start gate until Resume() or cancellation (zero busy-wait).</summary>
    public async Task<bool> WaitForResumeAsync()
    {
        if (stopCts.IsCancellationRequested) return false;
        if (Volatile.Read(ref resumed) != 0) return true;

        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        RegisteredWaitHandle? waitHandle = null;
        CancellationTokenRegistration cancelReg = default;
        try
        {
            cancelReg = stopCts.Token.Register(() => tcs.TrySetResult(false));
            waitHandle = ThreadPool.RegisterWaitForSingleObject(
                resumeGate.WaitHandle,
                (state, _) => ((TaskCompletionSource<bool>)state!).TrySetResult(true),
                tcs,
                Timeout.Infinite,
                executeOnlyOnce: true);

            if (stopCts.IsCancellationRequested) return false;
            if (Volatile.Read(ref resumed) != 0) return true;
            return await tcs.Task.ConfigureAwait(false);
        }
        finally
        {
            try { waitHandle?.Unregister(null); } catch { }
            cancelReg.Dispose();
            Volatile.Write(ref paused, 0);
        }
    }

    public bool Resume()
    {
        lock (stateGate)
        {
            if (disposed || stopCts.IsCancellationRequested) return false;
            if (Interlocked.Exchange(ref resumed, 1) != 0) return false;
            Volatile.Write(ref paused, 0);
            resumeGate.Set();
            return true;
        }
    }

    public bool Cancel()
    {
        lock (stateGate)
        {
            if (disposed) return false;
            var already = stopCts.IsCancellationRequested;
            if (!already)
            {
                try { stopCts.Cancel(); }
                catch (ObjectDisposedException) { }
            }
            return !already;
        }
    }

    public void Dispose()
    {
        lock (stateGate)
        {
            if (disposed) return;
            disposed = true;
            try { stopCts.Cancel(); } catch { }
            resumeGate.Dispose();
            stopCts.Dispose();
        }
    }
}

/// <summary>Thread-safe registry of active local executions inside Varia.SsisHost.</summary>
internal sealed class ExecutionRegistry : IDisposable
{
    public const int MaxConcurrentExecutions = 4;

    private readonly ConcurrentDictionary<string, ExecutionSession> sessions = new(StringComparer.Ordinal);
    private bool disposed;

    public int ActiveCount => sessions.Count;

    public ExecutionSession Register(string runId, CancellationToken requestToken)
    {
        if (disposed) throw new ObjectDisposedException(nameof(ExecutionRegistry));
        if (sessions.Count >= MaxConcurrentExecutions)
            throw new Protocol.RequestException("BUSY", "Too many concurrent local SSIS executions are already running.");

        var session = new ExecutionSession(runId, requestToken);
        if (!sessions.TryAdd(runId, session))
        {
            session.Dispose();
            throw new Protocol.RequestException("BUSY", $"An execution with runId '{runId}' is already active.");
        }
        return session;
    }

    public void Unregister(string runId)
    {
        if (sessions.TryRemove(runId, out var session))
            session.Dispose();
    }

    public bool TryGet(string runId, out ExecutionSession? session)
    {
        if (sessions.TryGetValue(runId, out var found))
        {
            session = found;
            return true;
        }
        session = null;
        return false;
    }

    public (bool Resumed, bool Found) Resume(string runId)
    {
        if (!sessions.TryGetValue(runId, out var session))
            return (false, false);
        return (session.Resume(), true);
    }

    public (bool Stopped, bool Found) Stop(string runId)
    {
        if (!sessions.TryGetValue(runId, out var session))
            return (false, false);
        return (session.Cancel(), true);
    }

    public void CancelAll()
    {
        foreach (var session in sessions.Values)
            session.Cancel();
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        foreach (var kv in sessions)
        {
            if (sessions.TryRemove(kv.Key, out var session))
                session.Dispose();
        }
    }
}
