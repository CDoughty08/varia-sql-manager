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
    private readonly object gate = new();
    private readonly Queue<Outgoing> control = new();
    private readonly Queue<Outgoing> bulk = new();
    private readonly Stream output;
    private readonly Action onBroken;
    private readonly Thread thread;
    private readonly ManualResetEventSlim stopped = new(false);
    private long controlBytes;
    private bool completing;
    private long dropped;

    public Outbound(Stream output, Action onBroken)
    {
        this.output = new BufferedStream(output, 64 * 1024);
        this.onBroken = onBroken;
        thread = new Thread(Run) { Name = "varia-ssishost-writer", IsBackground = true };
        thread.SetApartmentState(ApartmentState.MTA);
    }

    public long DroppedFrames => Interlocked.Read(ref dropped);

    public void Start() => thread.Start();

    public bool Control(byte[] frame, bool droppable = false, bool sensitive = false)
    {
        lock (gate)
        {
            if (completing)
            {
                if (sensitive) SecureBuffer.Zero(frame);
                return false;
            }
            if (droppable && (control.Count >= MaxDroppableFrames || controlBytes + frame.Length > MaxDroppableBytes))
            {
                if (sensitive) SecureBuffer.Zero(frame);
                dropped++;
                return false;
            }
            control.Enqueue(new Outgoing(frame, null, sensitive));
            controlBytes += frame.Length;
            Monitor.Pulse(gate);
        }
        return true;
    }

    public void Bulk(byte[] frame, bool sensitive = false)
    {
        lock (gate)
        {
            if (completing)
            {
                if (sensitive) SecureBuffer.Zero(frame);
                return;
            }
            bulk.Enqueue(new Outgoing(frame, null, sensitive));
            Monitor.Pulse(gate);
        }
    }

    public bool Complete(TimeSpan timeout)
    {
        lock (gate)
        {
            completing = true;
            Monitor.Pulse(gate);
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
                    if (control.Count > 0)
                    {
                        frame = control.Dequeue();
                        controlBytes -= frame.Length;
                        hasFrame = true;
                    }
                    else if (bulk.Count > 0)
                    {
                        frame = bulk.Dequeue();
                        hasFrame = true;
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
                DrainZeroLocked(control);
                DrainZeroLocked(bulk);
            }
            stopped.Set();
            onBroken();
        }
        finally
        {
            lock (gate)
            {
                DrainZeroLocked(control);
                DrainZeroLocked(bulk);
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
