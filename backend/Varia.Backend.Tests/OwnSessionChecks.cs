using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Tests;

/// <summary>Which sessions the Activity Monitor knows as Varia's own (OwnSessionLedger) when an open is cancelled, over SqlClient's real
/// pool and a loopback server that answers logins only: no SQL Server, and no statement it would have to run.</summary>
internal static class OwnSessionChecks
{
    private const string Suffix = " - Activity Monitor";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await using var server = new LoginServer();
        using var service = new SqlService();
        var host = (ILiveHost)service;
        var id = service.Register(server.ConnectionString, ServerProfile.Fallback("16.00.1000"), "master");

        // An open cancelled while the server still answers its login: SqlClient lets that login finish, and pools its session.
        var held = server.HoldLogins();
        using (var cancel = new CancellationTokenSource())
        {
            await using var connection = host.PoolConnection(id, null, Suffix);
            var open = host.OpenAsync(connection, cancel.Token);
            await server.LoginWaiting.WaitAsync(TimeSpan.FromSeconds(30));
            cancel.Cancel();
            var cancelled = false;
            try { await open.WaitAsync(TimeSpan.FromSeconds(30)); }
            catch (OperationCanceledException) { cancelled = true; }
            check(cancelled && host.OwnSessions(id).Count == 0, "a pooled open that is cancelled during its login answers at once, with no session yet");
        }
        held.TrySetResult();
        var recorded = SpinWait.SpinUntil(() => server.Sessions.Count > 0 && server.Sessions.All(session => host.OwnSessions(id).Contains(session)), 30_000);
        check(recorded && server.Sessions.Count == 1,
            "the session a cancelled open left in the pool is recorded as Varia's own, without another login: " + string.Join(",", server.Sessions) + " | " + string.Join(",", host.OwnSessions(id)));

        // A session that opened, but whose identity check was cancelled, is Varia's too.
        var sid = service.Register(server.ConnectionString + ";Workstation ID=sid", ServerProfile.Fallback("16.00.1000") with { PrincipalId = "sid:01" }, "master");
        using (var cancel = new CancellationTokenSource())
        {
            service.ProbePrincipal = (_, token) => { cancel.Cancel(); return Task.FromCanceled<string?>(token); };
            await using var connection = host.PoolConnection(sid, null, Suffix);
            var cancelled = false;
            try { await host.OpenAsync(connection, cancel.Token); }
            catch (OperationCanceledException) { cancelled = true; }
            check(cancelled && server.Sessions.Count == 2 && host.OwnSessions(sid).Contains(server.Sessions.Max()),
                "a pooled session whose identity check was cancelled counts as Varia's own while it waits in the pool");
        }

        // No connect timeout and a server that never answers the login: looking for its session ends all the same.
        var endless = service.Register(server.ConnectionString.Replace("Connect Timeout=30", "Connect Timeout=0", StringComparison.Ordinal) + ";Workstation ID=endless", ServerProfile.Fallback("16.00.1000"), "master");
        service.LeftoverBudget = TimeSpan.FromMilliseconds(250);
        var searches = service.LeftoverSearches;
        var silent = server.HoldLogins();
        using (var cancel = new CancellationTokenSource())
        {
            await using var connection = host.PoolConnection(endless, null, Suffix);
            var open = host.OpenAsync(connection, cancel.Token);
            await server.LoginWaiting.WaitAsync(TimeSpan.FromSeconds(30));
            cancel.Cancel();
            try { await open.WaitAsync(TimeSpan.FromSeconds(30)); }
            catch (OperationCanceledException) { }
        }
        var looked = service.LeftoverSearches - searches;
        var ended = SpinWait.SpinUntil(() => service.FindingLeftovers == 0, 30_000);
        check(looked == 1 && ended && server.Sessions.Count == 2, $"the session of a login that is never answered is not looked for without end: {looked}, {service.FindingLeftovers}");
        silent.TrySetResult();

        // ISsisHost.SsisActionConnection is unpooled and must still record its SPID in ownSessions while open (#1774).
        var ssisHost = (Varia.Backend.Ssis.ISsisHost)service;
        var ssisSpid = 0;
        var recordedWhileOpen = false;
        await using (var ssisAction = ssisHost.SsisActionConnection(id, "SSISDB"))
        {
            await ssisHost.OpenAsync(ssisAction, CancellationToken.None);
            ssisSpid = ssisAction.ServerProcessId;
            recordedWhileOpen = ssisSpid > 0 && host.OwnSessions(id).Contains(ssisSpid);
        }
        var removedAfterClose = ssisSpid > 0 && !host.OwnSessions(id).Contains(ssisSpid);
        check(recordedWhileOpen && removedAfterClose,
            $"ISsisHost.SsisActionConnection records its SPID as Varia's own while open and removes it on close (spid={ssisSpid}, open={recordedWhileOpen}, removed={removedAfterClose})");
    }

    /// <summary>Enough of TDS 7.4 for SqlClient to log in without encryption: each login gets the next session id, in its answer's packet
    /// header as SQL Server sends it.</summary>
    private sealed class LoginServer : IAsyncDisposable
    {
        private readonly TcpListener listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource stop = new();
        private readonly ConcurrentQueue<int> sessions = new();
        private TaskCompletionSource waiting = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly Task accepting;
        private Task gate = Task.CompletedTask;
        private int lastSession = 53;

        public LoginServer()
        {
            listener.Start();
            accepting = Task.Run(AcceptAsync);
        }

        public string ConnectionString => $"Data Source=tcp:127.0.0.1,{((IPEndPoint)listener.LocalEndpoint).Port};User ID=reader;Password=unused-offline;Encrypt=Optional;Connect Timeout=30;Connect Retry Count=0;Application Name=Varia Checks";
        /// <summary>The ids of the sessions that logged in.</summary>
        public IReadOnlyCollection<int> Sessions => sessions;
        /// <summary>A login arrived since they were last held, and is held.</summary>
        public Task LoginWaiting => waiting.Task;
        public TaskCompletionSource HoldLogins()
        {
            var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            waiting = new(TaskCreationOptions.RunContinuationsAsynchronously);
            gate = held.Task;
            return held;
        }

        private async Task AcceptAsync()
        {
            try { while (true) _ = ServeAsync(await listener.AcceptTcpClientAsync(stop.Token)); }
            catch (Exception error) when (error is OperationCanceledException or SocketException or ObjectDisposedException) { }
        }

        private async Task ServeAsync(TcpClient client)
        {
            using (client)
                try
                {
                    var stream = client.GetStream();
                    await ReadAsync(stream);
                    // VERSION, ENCRYPTION (not supported) and the terminator, then their data.
                    await WriteAsync(stream, 0, [0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 3, 0xe8, 0, 0, 2]);
                    await ReadAsync(stream);
                    waiting.TrySetResult();
                    await gate.WaitAsync(stop.Token);
                    var session = Interlocked.Increment(ref lastSession);
                    sessions.Enqueue(session);
                    await WriteAsync(stream, session, [.. LoginAck(), 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
                    while (true) await ReadAsync(stream);
                }
                catch (Exception error) when (error is IOException or OperationCanceledException or ObjectDisposedException) { }
        }

        private static byte[] LoginAck()
        {
            var name = Encoding.Unicode.GetBytes("Microsoft SQL Server");
            byte[] data = [1, 0x74, 0, 0, 4, (byte)(name.Length / 2), .. name, 16, 0, 3, 0xe8];
            return [0xad, (byte)data.Length, 0, .. data];
        }

        private async Task ReadAsync(NetworkStream stream)
        {
            var header = new byte[8];
            do
            {
                await stream.ReadExactlyAsync(header, stop.Token);
                await stream.ReadExactlyAsync(new byte[BinaryPrimitives.ReadUInt16BigEndian(header.AsSpan(2)) - header.Length], stop.Token);
            }
            while ((header[1] & 1) == 0);
        }

        private async Task WriteAsync(NetworkStream stream, int session, byte[] data)
        {
            var packet = new byte[8 + data.Length];
            packet[0] = 4;
            packet[1] = 1;
            BinaryPrimitives.WriteUInt16BigEndian(packet.AsSpan(2), (ushort)packet.Length);
            BinaryPrimitives.WriteUInt16BigEndian(packet.AsSpan(4), (ushort)session);
            packet[6] = 1;
            data.CopyTo(packet, 8);
            await stream.WriteAsync(packet, stop.Token);
        }

        public async ValueTask DisposeAsync()
        {
            // The accept loop ends before the listener stops: accepting on a stopped one is an error of its own.
            stop.Cancel();
            await accepting;
            listener.Stop();
            stop.Dispose();
        }
    }
}
