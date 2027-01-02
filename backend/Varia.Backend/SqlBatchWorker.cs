using System.Collections.Concurrent;
using System.Data;
using Microsoft.Data.SqlClient;
using Varia.Backend.Actions;

namespace Varia.Backend;

/// <summary>SqlClient's async execute and result transitions can block Cancel indefinitely while a loop sends
/// row counts before a result set. Use the synchronous calls on one dedicated thread per running script, reused
/// across result sets and GO repetitions. Never abandon an in-flight call or let another reader use its session.</summary>
internal sealed class SqlBatchWorker : IDisposable
{
    private readonly BlockingCollection<Action> queue = new(1);
    private readonly Thread thread;

    public SqlBatchWorker()
    {
        thread = new Thread(() =>
        {
            foreach (var work in queue.GetConsumingEnumerable()) work();
        }) { IsBackground = true, Name = "Varia SQL batch" };
        thread.Start();
    }

    public Task<SqlDataReader> ExecuteAsync(SqlCommand command, CancellationToken token) =>
        InvokeAsync(() => command.ExecuteReader(CommandBehavior.SequentialAccess), token);

    public Task<bool> NextAsync(SqlDataReader reader, CancellationToken token) => InvokeAsync(reader.NextResult, token);

    private Task<T> InvokeAsync<T>(Func<T> work, CancellationToken token)
    {
        var done = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        queue.Add(() =>
        {
            // A Stop while the work was queued had no command to interrupt.
            if (token.IsCancellationRequested) { done.SetCanceled(token); return; }
            try { done.SetResult(work()); }
            catch (Exception error) { done.SetException(error); }
        });
        return done.Task;
    }

    public void Dispose()
    {
        queue.CompleteAdding();
        thread.Join();
        queue.Dispose();
    }
}

/// <summary>Only for a user batch on an unpooled SQL connection. StatementStop still handles PRINT/RAISERROR
/// on the reader thread. A slow attention (including statement rollback) is progress, never a reason to
/// race SqlClient's reader with Close. Only an explicit user request can end the session from another connection.</summary>
internal sealed class SqlBatchStop
{
    private readonly SqlConnection connection;
    private readonly ActionService.StatementStop stop;
    private readonly CancellationTokenRegistration registration;
    private readonly Timer progress;
    private readonly Lock gate = new();
    private readonly Func<SqlBatchStop, Action?> delayed;
    private Action? unregister;
    private bool notified;
    private bool ended;
    private bool closed;
    private TaskCompletionSource? closing;

    public SqlBatchStop(SqlCommand command, CancellationToken token, Func<SqlBatchStop, Action?> delayed)
        : this(command.Connection!, token, () => SqlService.Attention(command), delayed) { }

    internal SqlBatchStop(SqlConnection connection, CancellationToken token, Action cancel, Func<SqlBatchStop, Action?> delayed)
    {
        this.connection = connection;
        this.delayed = delayed;
        stop = new ActionService.StatementStop(cancel, token);
        stop.Attach(connection);
        progress = new Timer(_ => NotifyDelayed());
        registration = token.UnsafeRegister(static state => ((SqlBatchStop)state!).Request(), this);
    }

    private static Task OffThread(Action work) =>
        Task.Factory.StartNew(work, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    private void Request()
    {
        progress.Change(TimeSpan.FromSeconds(3), Timeout.InfiniteTimeSpan);
        _ = OffThread(stop.FromOtherThread);
    }

    public Task AbortReaderAsync()
    {
        stop.AbortReader();
        return stop.AttentionFinished;
    }

    internal void NotifyDelayed()
    {
        lock (gate)
        {
            if (ended || notified) return;
            notified = true;
            unregister = delayed(this);
        }
    }

    internal void IfWaiting(Action report)
    {
        lock (gate) if (!ended && !closed && closing is null) report();
    }

    /// <summary>Check again after confirmation and opening the observer. Keep ownership until its guarded
    /// KILL has answered, so it cannot act on a later run even if the reader finishes in the meantime.</summary>
    internal async Task<bool> CloseFromObserverAsync(Func<Task<bool>> close)
    {
        TaskCompletionSource claimed;
        lock (gate)
        {
            if (ended || closed || !notified || closing is not null) return false;
            closing = claimed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }
        var accepted = false;
        try { return accepted = await close(); }
        finally
        {
            lock (gate)
            {
                closed = accepted;
                closing = null;
                claimed.SetResult();
            }
        }
    }

    public async Task FinishAsync(SqlDataReader? reader)
    {
        try
        {
            if (reader is not null) await reader.DisposeAsync();
        }
        finally
        {
            registration.Dispose();
            stop.Detach(connection);
            await stop.AttentionFinished;
            Task? pending;
            lock (gate)
            {
                ended = true;
                unregister?.Invoke();
                pending = closing?.Task;
            }
            progress.Dispose();
            if (pending is not null) await pending;
        }
    }
}
