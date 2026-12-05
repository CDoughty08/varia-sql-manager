using System;
using System.Threading;

namespace Varia.SsisHost.Protocol;

internal enum CancelReason { None = 0, User = 1, Deadline = 2, ConsumerGone = 3, Shutdown = 4, Expired = 5 }

/// <summary>Structured error value returned as a Protocol v2 RESPONSE error envelope.</summary>
internal sealed class RequestException : Exception
{
    public RequestException(string code, string message) : base(message)
    {
        Code = code;
    }

    public string Code { get; }
}

/// <summary>One in-flight REQUEST from main with deadline cancellation, event emission, and exactly-once settlement.</summary>
internal sealed class RequestContext : IDisposable
{
    private readonly CancellationTokenSource source = new();
    private readonly CancellationTokenRegistration registration;
    private readonly Action<RequestContext>? cancelled;
    private readonly Action<RequestContext, object, bool, bool>? sendEvent;
    private readonly object eventGate = new();
    private int settled;
    private int reason;
    private int announced;

    public RequestContext(
        uint id,
        string method,
        uint deadlineMs,
        Action<RequestContext>? cancelled = null,
        Action<RequestContext, object, bool>? sendEvent = null)
        : this(
            id,
            method,
            deadlineMs,
            cancelled,
            sendEvent is null ? (Action<RequestContext, object, bool, bool>?)null : (ctx, val, droppable, _) => sendEvent(ctx, val, droppable))
    {
    }

    public RequestContext(
        uint id,
        string method,
        uint deadlineMs,
        Action<RequestContext>? cancelled,
        Action<RequestContext, object, bool, bool>? sendEvent)
    {
        Id = id;
        Method = method;
        DeadlineMs = deadlineMs;
        this.cancelled = cancelled;
        this.sendEvent = sendEvent;
        registration = source.Token.Register(() =>
        {
            Interlocked.CompareExchange(ref reason, (int)CancelReason.Expired, 0);
            Announce();
        });
        if (deadlineMs > 0)
        {
            // .NET Framework 4.8 CancelAfter rejects values > int.MaxValue; clamp safely so a large uint header arg never crashes the reader thread.
            var clampedMs = deadlineMs > int.MaxValue ? int.MaxValue : (int)deadlineMs;
            source.CancelAfter(clampedMs);
        }
    }

    public uint Id { get; }
    public string Method { get; }
    public uint DeadlineMs { get; }
    public CancellationToken Token => source.Token;
    public CancelReason Reason => (CancelReason)Volatile.Read(ref reason);
    public bool IsSettled => Volatile.Read(ref settled) != 0;

    public bool TrySettle()
    {
        lock (eventGate) return Interlocked.Exchange(ref settled, 1) == 0;
    }

    public void Cancel(CancelReason why, bool offThread = false)
    {
        if (Interlocked.CompareExchange(ref reason, (int)why, 0) != 0) return;
        Announce();
        if (offThread) ThreadPool.QueueUserWorkItem(_ => CancelToken());
        else CancelToken();
    }

    public void SendEvent(object value, bool droppable, bool sensitive = false)
    {
        lock (eventGate)
        {
            if (!IsSettled) sendEvent?.Invoke(this, value, droppable, sensitive);
        }
    }

    private void Announce()
    {
        if (Interlocked.Exchange(ref announced, 1) == 0) cancelled?.Invoke(this);
    }

    private void CancelToken()
    {
        try { source.Cancel(); }
        catch (ObjectDisposedException) { }
    }

    public void Dispose()
    {
        registration.Dispose();
        source.Dispose();
    }
}
