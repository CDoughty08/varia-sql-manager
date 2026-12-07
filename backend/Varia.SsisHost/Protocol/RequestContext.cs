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
    public const long MaxCreditWindowBytes = 64L * 1024 * 1024;

    private readonly CancellationTokenSource source = new();
    private readonly CancellationTokenRegistration registration;
    private readonly Action<RequestContext>? cancelled;
    private readonly Func<RequestContext, object, bool, bool, bool>? sendEvent;
    private readonly object eventGate = new();
    private readonly object creditGate = new();
    private long creditBytes;
    private int creditEnabled;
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
            sendEvent is null
                ? (Func<RequestContext, object, bool, bool, bool>?)null
                : (ctx, val, droppable, _) => { sendEvent(ctx, val, droppable); return true; })
    {
    }

    public RequestContext(
        uint id,
        string method,
        uint deadlineMs,
        Action<RequestContext>? cancelled,
        Action<RequestContext, object, bool, bool>? sendEvent)
        : this(
            id,
            method,
            deadlineMs,
            cancelled,
            sendEvent is null
                ? (Func<RequestContext, object, bool, bool, bool>?)null
                : (ctx, val, droppable, sensitive) => { sendEvent(ctx, val, droppable, sensitive); return true; })
    {
    }

    public RequestContext(
        uint id,
        string method,
        uint deadlineMs,
        Action<RequestContext>? cancelled,
        Func<RequestContext, object, bool, bool, bool>? sendEvent,
        ulong initialCredit = 0)
    {
        Id = id;
        Method = method;
        DeadlineMs = deadlineMs;
        this.cancelled = cancelled;
        this.sendEvent = sendEvent;
        if (initialCredit > 0)
        {
            creditEnabled = 1;
            creditBytes = initialCredit > (ulong)MaxCreditWindowBytes ? MaxCreditWindowBytes : (long)initialCredit;
        }
        registration = source.Token.Register(() =>
        {
            Interlocked.CompareExchange(ref reason, (int)CancelReason.Expired, 0);
            WakeCreditWaiters();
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
    public bool HasCreditWindow => Volatile.Read(ref creditEnabled) != 0;
    public long AvailableCreditBytes => Interlocked.Read(ref creditBytes);

    public bool TrySettle()
    {
        bool won;
        lock (eventGate) won = Interlocked.Exchange(ref settled, 1) == 0;
        if (won) WakeCreditWaiters();
        return won;
    }

    /// <summary>
    /// Atomically settles the request and executes <paramref name="onSettled"/> under <c>eventGate</c>
    /// so no EVENT frame can be enqueued after the terminal RESPONSE frame. <paramref name="onSettled"/>
    /// MUST be non-blocking.
    /// </summary>
    public bool TrySettleAndExecute(Action onSettled)
    {
        bool won;
        lock (eventGate)
        {
            won = Interlocked.Exchange(ref settled, 1) == 0;
            if (won) onSettled();
        }
        if (won) WakeCreditWaiters();
        return won;
    }

    /// <summary>
    /// Runs a fast, non-blocking enqueue action under <c>eventGate</c> only if the request is not yet settled.
    /// Never call blocking credit or outbound waits inside <paramref name="enqueueAction"/>.
    /// </summary>
    public bool TryExecuteIfUnsettled(Func<bool> enqueueAction)
    {
        lock (eventGate)
        {
            if (IsSettled) return false;
            return enqueueAction();
        }
    }

    public void Cancel(CancelReason why, bool offThread = false)
    {
        if (Interlocked.CompareExchange(ref reason, (int)why, 0) != 0) return;
        if (offThread)
        {
            // Flip settled state via Announce (non-blocking under eventGate) BEFORE waking waiters so
            // credit-blocked essential events observe Reason != None && IsSettled and exit immediately.
            Announce();
            WakeCreditWaiters();
            ThreadPool.QueueUserWorkItem(_ =>
            {
                CancelToken();
                WakeCreditWaiters();
            });
        }
        else
        {
            CancelToken();
            Announce();
            WakeCreditWaiters();
        }
    }

    public void AddCredit(uint bytes)
    {
        if (bytes == 0) return;
        lock (creditGate)
        {
            Volatile.Write(ref creditEnabled, 1);
            var next = creditBytes + bytes;
            creditBytes = next > MaxCreditWindowBytes ? MaxCreditWindowBytes : next;
            Monitor.PulseAll(creditGate);
        }
    }

    /// <summary>
    /// Consumes flow-control credit bytes when credit metering is enabled for this request.
    /// Non-blocking for droppable frames; waits until FrameKind.Credit replenishes or cancellation for essential frames.
    /// </summary>
    public bool TryConsumeCredit(int bytes, bool waitForCredit)
    {
        if (Volatile.Read(ref creditEnabled) == 0 || bytes <= 0) return true;
        lock (creditGate)
        {
            while (creditBytes < bytes)
            {
                if (!waitForCredit || IsSettled || Reason != CancelReason.None || source.IsCancellationRequested)
                    return false;
                Monitor.Wait(creditGate, 250);
            }
            if (IsSettled || Reason != CancelReason.None || source.IsCancellationRequested)
                return false;
            creditBytes -= bytes;
            return true;
        }
    }

    public void SendEvent(object value, bool droppable, bool sensitive = false)
    {
        TrySendEvent(value, droppable, sensitive);
    }

    public bool TrySendEvent(object value, bool droppable, bool sensitive = false)
    {
        // Never hold eventGate across blocking credit/outbound waits (prevents Cancel -> TrySettle deadlock).
        if (IsSettled || Reason != CancelReason.None) return false;
        return sendEvent?.Invoke(this, value, droppable, sensitive) ?? true;
    }

    private void WakeCreditWaiters()
    {
        lock (creditGate) Monitor.PulseAll(creditGate);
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
        WakeCreditWaiters();
        registration.Dispose();
        source.Dispose();
    }
}
