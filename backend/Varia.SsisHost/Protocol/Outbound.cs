using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;

namespace Varia.SsisHost.Protocol;

/// <summary>Dedicated non-STA background writer for stdout. Zeroes sensitive frames immediately after writing.</summary>
internal sealed class Outbound
{
    private readonly struct Outgoing
    {
        public Outgoing(byte[] head, byte[]? body, bool sensitive)
        {
            Head = head;
            Body = body;
            Sensitive = sensitive;
        }

        public byte[] Head { get; }
        public byte[]? Body { get; }
        public bool Sensitive { get; }
        public long Length => Head.Length + (Body?.Length ?? 0);
    }

    public const int MaxDroppableFrames = 1000;
    public const long MaxDroppableBytes = 8 * 1024 * 1024;
    public const int MaxNonDroppableControlFrames = 4096;
    public const long MaxNonDroppableControlBytes = 32L * 1024 * 1024;
    public const int MaxBulkFrames = 1024;
    public const long MaxBulkBytes = 32L * 1024 * 1024;

    private readonly object gate = new();
    private readonly Queue<Outgoing> priority = new();
    private readonly Queue<Outgoing> control = new();
    private readonly Queue<Outgoing> bulk = new();
    private readonly Stream output;
    private readonly Action onBroken;
    private readonly Thread thread;
    private readonly ManualResetEventSlim stopped = new(false);
    private readonly int maxNonDroppableFrames;
    private readonly long maxNonDroppableBytes;
    private readonly int maxBulkFrames;
    private readonly long maxBulkBytes;
    private long priorityBytes;
    private long controlBytes;
    private long bulkBytes;
    private bool completing;
    private long dropped;

    public Outbound(
        Stream output,
        Action onBroken,
        int maxNonDroppableFrames = MaxNonDroppableControlFrames,
        long maxNonDroppableBytes = MaxNonDroppableControlBytes,
        int maxBulkFrames = MaxBulkFrames,
        long maxBulkBytes = MaxBulkBytes)
    {
        this.output = new BufferedStream(output, 64 * 1024);
        this.onBroken = onBroken;
        this.maxNonDroppableFrames = Math.Max(1, maxNonDroppableFrames);
        this.maxNonDroppableBytes = Math.Max(1024, maxNonDroppableBytes);
        this.maxBulkFrames = Math.Max(1, maxBulkFrames);
        this.maxBulkBytes = Math.Max(1024, maxBulkBytes);
        thread = new Thread(Run) { Name = "varia-ssishost-writer", IsBackground = true };
        thread.SetApartmentState(ApartmentState.MTA);
    }

    public long DroppedFrames => Interlocked.Read(ref dropped);

    public long QueuedPriorityBytes
    {
        get { lock (gate) return priorityBytes; }
    }

    public long QueuedControlBytes
    {
        get { lock (gate) return controlBytes; }
    }

    public long QueuedBulkBytes
    {
        get { lock (gate) return bulkBytes; }
    }

    public void Start() => thread.Start();

    /// <summary>
    /// Enqueues a high-priority heartbeat frame (e.g. PONG) ahead of control and bulk queues so heartbeats
    /// can never be starved behind multi-megabyte non-droppable event bursts.
    /// </summary>
    public bool Heartbeat(byte[] frame)
    {
        lock (gate)
        {
            if (completing) return false;
            priority.Enqueue(new Outgoing(frame, null, sensitive: false));
            priorityBytes += frame.Length;
            Monitor.PulseAll(gate);
        }
        return true;
    }

    /// <summary>
    /// Waits for non-droppable control queue capacity without holding caller locks, aborting immediately on cancellation.
    /// </summary>
    public bool WaitForControlCapacity(int frameLength, CancellationToken token = default, Func<bool>? shouldAbort = null)
    {
        if (Thread.CurrentThread == thread) return true;
        using var reg = token.CanBeCanceled
            ? token.Register(() => { lock (gate) Monitor.PulseAll(gate); })
            : default;
        lock (gate)
        {
            while (!completing
                && !token.IsCancellationRequested
                && !(shouldAbort?.Invoke() ?? false)
                && control.Count > 0
                && (control.Count >= maxNonDroppableFrames || controlBytes + frameLength > maxNonDroppableBytes))
            {
                Monitor.Wait(gate, 100);
            }
            return !completing && !token.IsCancellationRequested && !(shouldAbort?.Invoke() ?? false);
        }
    }

    public bool Control(byte[] frame, bool droppable = false, bool sensitive = false, bool bypassBackpressure = false)
    {
        lock (gate)
        {
            if (completing)
            {
                if (sensitive) SecureBuffer.Zero(frame);
                return false;
            }
            if (droppable)
            {
                if (control.Count >= MaxDroppableFrames || controlBytes + frame.Length > MaxDroppableBytes)
                {
                    if (sensitive) SecureBuffer.Zero(frame);
                    dropped++;
                    return false;
                }
            }
            else if (!bypassBackpressure && Thread.CurrentThread != thread)
            {
                while (!completing
                    && control.Count > 0
                    && (control.Count >= maxNonDroppableFrames || controlBytes + frame.Length > maxNonDroppableBytes))
                {
                    Monitor.Wait(gate);
                }
                if (completing)
                {
                    if (sensitive) SecureBuffer.Zero(frame);
                    return false;
                }
            }
            control.Enqueue(new Outgoing(frame, null, sensitive));
            controlBytes += frame.Length;
            Monitor.PulseAll(gate);
        }
        return true;
    }

    public bool Bulk(byte[] frame, bool sensitive = false)
    {
        lock (gate)
        {
            if (Thread.CurrentThread != thread)
            {
                while (!completing
                    && bulk.Count > 0
                    && (bulk.Count >= maxBulkFrames || bulkBytes + frame.Length > maxBulkBytes))
                {
                    Monitor.Wait(gate);
                }
            }
            if (completing)
            {
                if (sensitive) SecureBuffer.Zero(frame);
                return false;
            }
            bulk.Enqueue(new Outgoing(frame, null, sensitive));
            bulkBytes += frame.Length;
            Monitor.PulseAll(gate);
            return true;
        }
    }

    public bool Complete(TimeSpan timeout)
    {
        lock (gate)
        {
            completing = true;
            Monitor.PulseAll(gate);
        }
        return Thread.CurrentThread == thread || stopped.Wait(timeout);
    }

    private void Run()
    {
        try
        {
            var dirty = false;
            while (true)
            {
                Outgoing frame;
                var hasFrame = false;
                lock (gate)
                {
                    if (priority.Count > 0)
                    {
                        frame = priority.Dequeue();
                        priorityBytes -= frame.Length;
                        hasFrame = true;
                        Monitor.PulseAll(gate);
                    }
                    else if (control.Count > 0)
                    {
                        frame = control.Dequeue();
                        controlBytes -= frame.Length;
                        hasFrame = true;
                        Monitor.PulseAll(gate);
                    }
                    else if (bulk.Count > 0)
                    {
                        frame = bulk.Dequeue();
                        bulkBytes -= frame.Length;
                        hasFrame = true;
                        Monitor.PulseAll(gate);
                    }
                    else if (!dirty)
                    {
                        if (completing) return;
                        Monitor.Wait(gate);
                        continue;
                    }
                    else
                    {
                        frame = default;
                    }
                }
                if (!hasFrame)
                {
                    output.Flush();
                    dirty = false;
                    continue;
                }
                try
                {
                    output.Write(frame.Head, 0, frame.Head.Length);
                    if (frame.Body is not null) output.Write(frame.Body, 0, frame.Body.Length);
                    dirty = true;
                }
                finally
                {
                    if (frame.Sensitive)
                    {
                        SecureBuffer.Zero(frame.Head);
                        if (frame.Body is not null) SecureBuffer.Zero(frame.Body);
                    }
                }
            }
        }
        catch (Exception error) when (error is IOException || error is ObjectDisposedException)
        {
            lock (gate)
            {
                completing = true;
                DrainZeroLocked(priority);
                DrainZeroLocked(control);
                DrainZeroLocked(bulk);
                priorityBytes = 0;
                controlBytes = 0;
                bulkBytes = 0;
                Monitor.PulseAll(gate);
            }
            stopped.Set();
            onBroken();
        }
        finally
        {
            lock (gate)
            {
                completing = true;
                DrainZeroLocked(priority);
                DrainZeroLocked(control);
                DrainZeroLocked(bulk);
                priorityBytes = 0;
                controlBytes = 0;
                bulkBytes = 0;
                Monitor.PulseAll(gate);
            }
            stopped.Set();
        }
    }

    private static void DrainZeroLocked(Queue<Outgoing> queue)
    {
        while (queue.Count > 0)
        {
            var item = queue.Dequeue();
            if (item.Sensitive)
            {
                SecureBuffer.Zero(item.Head);
                if (item.Body is not null) SecureBuffer.Zero(item.Body);
            }
        }
    }
}
