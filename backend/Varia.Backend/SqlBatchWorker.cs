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
/// on the reader thread. Neither a blocked attention nor closing the connection may hold up the control lane.</summary>
internal sealed class SqlBatchStop
{
    internal const string Unconfirmed = "SQL Server did not confirm cancellation. Varia is closing the connection. Check the session and any changes on the server before retrying.";
    private readonly SqlConnection connection;
    private readonly ActionService.StatementStop stop;
    private readonly CancellationTokenRegistration registration;
    private readonly Timer watchdog;
    private readonly Lock gate = new();
    private readonly Action warn;
    private readonly Action close;
    private bool ended;
    private Task? closing;

    public SqlBatchStop(SqlCommand command, CancellationToken token, Action warn)
        : this(command.Connection!, token, () => SqlService.Attention(command), command.Connection!.Close, warn) { }

    internal SqlBatchStop(SqlConnection connection, CancellationToken token, Action cancel, Action close, Action warn)
    {
        this.connection = connection;
        this.close = close;
        this.warn = warn;
        stop = new ActionService.StatementStop(cancel, token);
        stop.Attach(connection);
        watchdog = new Timer(_ => Escalate());
        registration = token.UnsafeRegister(static state => ((SqlBatchStop)state!).Request(), this);
    }

    private static Task OffThread(Action work) =>
        Task.Factory.StartNew(work, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    private void Request()
    {
        watchdog.Change(TimeSpan.FromSeconds(3), Timeout.InfiniteTimeSpan);
        _ = OffThread(stop.FromOtherThread);
    }

    public Task AbortReaderAsync()
    {
        stop.AbortReader();
        return stop.AttentionFinished;
    }

    internal void Escalate()
    {
        lock (gate)
        {
            if (ended || closing is not null) return;
            closing = OffThread(() =>
            {
                try { close(); }
                catch (Exception error) when (error is SqlException or InvalidOperationException or IOException) { }
            });
            warn();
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
            lock (gate) ended = true;
            watchdog.Dispose();
            if (closing is not null)
            {
                // A queued close must win or be disarmed before the next batch can acquire this connection.
                await closing;
                throw new RequestException("CANCEL_UNCONFIRMED", Unconfirmed);
            }
        }
    }
}
