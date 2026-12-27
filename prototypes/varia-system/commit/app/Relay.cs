using System.Net;
using System.Net.Sockets;

enum Direction { Request, Reply }

/// <summary>What a relay does with everything that passes, in both directions. Down: it ends every connection and takes no new one.</summary>
enum Line { Pass, Hold, Drop, Down }

/// <summary>Sits between two programs on one computer. It knows nothing about what passes.</summary>
sealed class Relay : IDisposable
{
    private sealed class Link(Socket client, Socket server)
    {
        public volatile bool Closed;
        public void Close() { Closed = true; client.Dispose(); server.Dispose(); }
    }

    /// <summary>The end of a connection arrives this many ms after the bytes before it. SQL Server drops a commit that it has not begun when
    /// it sees the end, and the hard case is the one where it does not. A busy server needs some time to begin.</summary>
    private const int LastBytes = 1000;

    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly Lock _gate = new();
    private readonly HashSet<Link> _links = [];
    private readonly long[] _passed = new long[2];
    private readonly IPAddress _host;
    private Line _line;
    private volatile bool _wasHeld;
    private TaskCompletionSource _changed = NewSignal();
    private (Direction Way, TaskCompletionSource Caught)? _trap;

    public Relay(string host, int port)
    {
        _host = IPAddress.Parse(host);
        TargetPort = port;
        _listener.Start(64);
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        _ = Task.Run(AcceptAsync);
    }

    public int Port { get; }
    public int TargetPort { get; set; }

    /// <summary>The bytes that went through one way so far. They count just before they go on, so whoever got a reply knows that its request is in it.</summary>
    public long Passed(Direction way) => Interlocked.Read(ref _passed[(int)way]);

    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    public void Set(Line line)
    {
        lock (_gate)
        {
            _line = line;
            _changed.SetResult();
            _changed = NewSignal();
        }
        if (line == Line.Down) Cut();
    }

    /// <summary>Ends every connection now, with whatever is held in it. New ones are taken.</summary>
    public void Cut()
    {
        Link[] links;
        lock (_gate) links = [.. _links];
        foreach (var link in links) link.Close();
    }

    /// <summary>Holds the next bytes that go this way, and everything after them. The task ends when they have been caught.</summary>
    public Task HoldNext(Direction way)
    {
        lock (_gate)
        {
            var caught = NewSignal();
            _trap = (way, caught);
            return caught.Task;
        }
    }

    /// <summary>Waits until every connection has ended by itself.</summary>
    public async Task EmptyAsync()
    {
        for (int i = 0; i < 1000; i++)
        {
            lock (_gate) if (_links.Count == 0) return;
            await Task.Delay(20);
        }
        throw new TimeoutException("A connection through the relay did not end.");
    }

    private async Task AcceptAsync()
    {
        try
        {
            while (true)
            {
                var client = await _listener.AcceptSocketAsync();
                _ = Task.Run(() => ConnectAsync(client));
            }
        }
        catch (Exception error) when (error is SocketException or ObjectDisposedException) { }
    }

    private async Task ConnectAsync(Socket client)
    {
        var server = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp);
        var link = new Link(client, server);
        lock (_gate) if (_line != Line.Down) _links.Add(link); else link.Close();
        try
        {
            client.NoDelay = server.NoDelay = true;
            await server.ConnectAsync(_host, TargetPort);
            await Task.WhenAll(PumpAsync(link, client, server, Direction.Request), PumpAsync(link, server, client, Direction.Reply));
        }
        catch (Exception error) when (error is SocketException or ObjectDisposedException) { }
        link.Close();
        lock (_gate) _links.Remove(link);
    }

    private async Task PumpAsync(Link link, Socket from, Socket to, Direction way)
    {
        var buffer = new byte[64 * 1024];
        try
        {
            int count;
            while ((count = await from.ReceiveAsync(buffer)) > 0)
                if (await MayPassAsync(way, true) && !link.Closed) { Interlocked.Add(ref _passed[(int)way], count); await SendAllAsync(to, buffer.AsMemory(0, count)); }
        }
        catch (Exception error) when (error is SocketException or ObjectDisposedException) { }
        // The end waits like the bytes before it, so the commit of a dead process still arrives.
        if (!await MayPassAsync(way, false)) return;
        if (_wasHeld) await Task.Delay(LastBytes);
        link.Close();
    }

    private static async Task SendAllAsync(Socket to, ReadOnlyMemory<byte> bytes)
    {
        while (bytes.Length > 0) bytes = bytes[await to.SendAsync(bytes)..];
    }

    private async Task<bool> MayPassAsync(Direction way, bool bytes)
    {
        while (true)
        {
            Task changed;
            lock (_gate)
            {
                if (bytes && _trap is { } trap && trap.Way == way)
                {
                    _trap = null;
                    _line = Line.Hold;
                    trap.Caught.SetResult();
                }
                if (_line != Line.Hold) return _line == Line.Pass;
                _wasHeld = true;
                changed = _changed.Task;
            }
            await changed;
        }
    }

    public void Dispose() { _listener.Stop(); Set(Line.Down); }
}
