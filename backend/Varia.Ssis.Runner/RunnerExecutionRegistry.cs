using System.Collections.Concurrent;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.DataFlow;

namespace Varia.Ssis.Runner;

/// <summary>
/// Tracks one in-flight execution session inside <c>Varia.Ssis.Runner</c> with a Pause-at-Start async gate,
/// cancellation token, and run-scoped <see cref="NativeDataViewerController"/>.
/// </summary>
public sealed class RunnerExecutionSession : IDisposable
{
    private readonly CancellationTokenSource _stopCts;
    private readonly TaskCompletionSource<bool> _resumeTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<HybridRemoteTaskResult>> _pendingHybridCalls = new(StringComparer.Ordinal);
    private readonly object _gate = new();
    private int _paused;
    private int _resumed;
    private bool _disposed;

    public RunnerExecutionSession(string runId, CancellationToken requestToken)
    {
        RunId = runId;
        _stopCts = CancellationTokenSource.CreateLinkedTokenSource(requestToken);
        DataViewerController = new NativeDataViewerController();
    }

    public string RunId { get; }
    public CancellationToken Token => _stopCts.Token;
    public NativeDataViewerController DataViewerController { get; }
    public bool IsPaused => Volatile.Read(ref _paused) != 0;
    public bool IsCancelled => _stopCts.IsCancellationRequested;

    public void EnterPause() => Volatile.Write(ref _paused, 1);

    public async Task<bool> WaitForResumeAsync()
    {
        if (_stopCts.IsCancellationRequested) return false;
        if (Volatile.Read(ref _resumed) != 0) return true;

        using var reg = _stopCts.Token.Register(() => _resumeTcs.TrySetResult(false));
        try
        {
            return await _resumeTcs.Task.ConfigureAwait(false);
        }
        finally
        {
            Volatile.Write(ref _paused, 0);
        }
    }

    public bool Resume()
    {
        lock (_gate)
        {
            if (_disposed || _stopCts.IsCancellationRequested) return false;
            if (Interlocked.Exchange(ref _resumed, 1) != 0) return false;
            Volatile.Write(ref _paused, 0);
            _resumeTcs.TrySetResult(true);
            return true;
        }
    }

    public const int MaxPendingHybridCalls = 64;
    public static readonly TimeSpan DefaultHybridLeafTimeout = TimeSpan.FromMinutes(35);

    public async Task<HybridRemoteTaskResult> AwaitHybridLeafAsync(
        string proxyCallId,
        CancellationToken cancellationToken,
        TimeSpan? timeout = null)
    {
        TaskCompletionSource<HybridRemoteTaskResult> tcs;
        lock (_gate)
        {
            if (_disposed || _stopCts.IsCancellationRequested)
                throw new OperationCanceledException(_stopCts.Token);
            if (_pendingHybridCalls.Count >= MaxPendingHybridCalls)
                throw new InvalidOperationException($"Too many concurrent pending hybrid leaf calls (max {MaxPendingHybridCalls}).");
            tcs = new TaskCompletionSource<HybridRemoteTaskResult>(TaskCreationOptions.RunContinuationsAsynchronously);
            if (!_pendingHybridCalls.TryAdd(proxyCallId, tcs))
                throw new InvalidOperationException($"Duplicate hybrid proxyCallId '{proxyCallId}'.");
        }

        var effectiveTimeout = timeout ?? DefaultHybridLeafTimeout;
        using var timeoutCts = new CancellationTokenSource(effectiveTimeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(_stopCts.Token, cancellationToken, timeoutCts.Token);
        using var reg = linked.Token.Register(() =>
        {
            if (timeoutCts.IsCancellationRequested && !_stopCts.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
            {
                tcs.TrySetException(new TimeoutException($"Hybrid remote leaf call '{proxyCallId}' timed out after {(int)effectiveTimeout.TotalSeconds}s without completion."));
            }
            else
            {
                tcs.TrySetCanceled(linked.Token);
            }
        });
        try
        {
            return await tcs.Task.ConfigureAwait(false);
        }
        finally
        {
            _pendingHybridCalls.TryRemove(proxyCallId, out _);
        }
    }

    public bool CancelHybridLeaf(string proxyCallId)
    {
        if (!_pendingHybridCalls.TryRemove(proxyCallId, out var tcs))
            return false;
        return tcs.TrySetCanceled();
    }

    public bool CompleteHybridLeaf(string proxyCallId, HybridRemoteTaskResult result)
    {
        if (!_pendingHybridCalls.TryRemove(proxyCallId, out var tcs))
            return false;
        return tcs.TrySetResult(result);
    }

    public bool Cancel()
    {
        lock (_gate)
        {
            if (_disposed) return false;
            DataViewerController.UnblockAll();
            var already = _stopCts.IsCancellationRequested;
            if (!already)
            {
                try { _stopCts.Cancel(); }
                catch (ObjectDisposedException) { }
            }
            _resumeTcs.TrySetResult(false);
            foreach (var kv in _pendingHybridCalls)
            {
                kv.Value.TrySetCanceled();
            }
            return !already;
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            try { _stopCts.Cancel(); } catch { }
            _resumeTcs.TrySetResult(false);
            foreach (var kv in _pendingHybridCalls)
            {
                kv.Value.TrySetCanceled();
            }
            _pendingHybridCalls.Clear();
            DataViewerController.Dispose();
            _stopCts.Dispose();
        }
    }
}

/// <summary>Thread-safe registry of active runs inside <c>Varia.Ssis.Runner</c>.</summary>
public sealed class RunnerExecutionRegistry : IDisposable
{
    public const int MaxConcurrentExecutions = 4;

    private readonly object _gate = new();
    private readonly ConcurrentDictionary<string, RunnerExecutionSession> _sessions = new(StringComparer.Ordinal);
    private bool _disposed;

    public int ActiveCount => _sessions.Count;

    public RunnerExecutionSession Register(string runId, CancellationToken requestToken)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_sessions.Count >= MaxConcurrentExecutions)
                throw new RunnerRequestException(RunnerErrorCodes.Busy, "Too many concurrent SSIS executions are already running.");
            if (_sessions.ContainsKey(runId))
                throw new RunnerRequestException(RunnerErrorCodes.Busy, $"An execution with runId '{runId}' is already active.");

            var session = new RunnerExecutionSession(runId, requestToken);
            if (!_sessions.TryAdd(runId, session))
            {
                session.Dispose();
                throw new RunnerRequestException(RunnerErrorCodes.Busy, $"An execution with runId '{runId}' is already active.");
            }
            return session;
        }
    }

    public void Unregister(string runId)
    {
        RunnerExecutionSession? removed;
        lock (_gate)
        {
            _sessions.TryRemove(runId, out removed);
        }
        removed?.Dispose();
    }

    public (bool Resumed, bool Found) Resume(string runId)
    {
        if (!_sessions.TryGetValue(runId, out var session))
            return (false, false);
        return (session.Resume(), true);
    }

    public (bool Stopped, bool Found) Stop(string runId)
    {
        if (!_sessions.TryGetValue(runId, out var session))
            return (false, false);
        return (session.Cancel(), true);
    }

    public (bool Applied, bool Found, string State) ControlViewer(string runId, string viewerId, string action)
    {
        if (!_sessions.TryGetValue(runId, out var session))
            return (false, false, "not_found");
        return session.DataViewerController.Control(viewerId, action);
    }

    public (bool Completed, bool Found) CompleteHybridLeaf(string runId, string proxyCallId, HybridRemoteTaskResult result)
    {
        if (!_sessions.TryGetValue(runId, out var session))
            return (false, false);
        return (session.CompleteHybridLeaf(proxyCallId, result), true);
    }

    public void CancelAll()
    {
        foreach (var session in _sessions.Values)
        {
            session.Cancel();
        }
    }

    public void Dispose()
    {
        List<RunnerExecutionSession> toDispose;
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            toDispose = new List<RunnerExecutionSession>(_sessions.Count);
            foreach (var kv in _sessions)
            {
                if (_sessions.TryRemove(kv.Key, out var session))
                {
                    toDispose.Add(session);
                }
            }
        }
        foreach (var session in toDispose)
        {
            session.Dispose();
        }
    }
}
