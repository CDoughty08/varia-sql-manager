using System.Diagnostics;
using System.Net;
using System.Runtime.InteropServices;

/// <summary>The coordinator's process and a direct line to it. It can be killed and started again with the same file.</summary>
sealed class CoordinatorHost : IAsyncDisposable
{
    public const int ContactLimit = 2000;
    private readonly string _file = Path.Combine(Path.GetTempPath(), $"varia-commit-{Guid.NewGuid():N}.db");
    private readonly string _mistake;
    // An address of its own: the port of a dead coordinator may soon belong to another one, which would then answer for it.
    private static int s_count;
    private readonly string _address = NewAddress(Interlocked.Increment(ref s_count));
    private Process _process = null!;

    private CoordinatorHost(string? mistake) => _mistake = mistake ?? "";

    private static string NewAddress(int number) => $"127.1.{number / 200}.{number % 200 + 1}";
    public IPEndPoint Where { get; private set; } = null!;

    public static async Task<CoordinatorHost> StartAsync(string? mistake = null)
    {
        var host = new CoordinatorHost(mistake);
        await host.StartAgainAsync();
        return host;
    }

    public async Task StartAgainAsync()
    {
        _process = Programs.Start("coordinator", _address, _file, ContactLimit.ToString(), _mistake);
        Where = new IPEndPoint(IPAddress.Parse(_address), int.Parse((await _process.StandardOutput.ReadLineAsync())!));
    }

    public void Kill() { _process.Kill(); _process.WaitForExit(); }
    public Task DiedAsync() => _process.WaitForExitAsync();
    public CoordinatorLine Line() => new(() => Where, 5000);

    public async Task<Reply> AskAsync(Request request)
    {
        using var line = Line();
        return await line.AskUntilAnsweredAsync(request);
    }

    public async Task<Attempt> ReadAsync(string attempt) => (await AskAsync(new Request("read", attempt))).Attempt!;

    /// <summary>Waits until the attempt is neither in progress nor in the middle of a commit.</summary>
    public async Task<Attempt> UntilOverAsync(string attempt)
    {
        using var line = Line();
        for (var waited = Stopwatch.StartNew(); ; await Task.Delay(25))
        {
            var now = (await line.AskUntilAnsweredAsync(new Request("read", attempt))).Attempt!;
            if (!now.Running) return now;
            if (waited.Elapsed.TotalSeconds > 90) throw new TimeoutException($"The attempt is still {now.State} after 90 seconds.");
        }
    }

    public ValueTask DisposeAsync()
    {
        Kill();
        foreach (string end in new[] { "", "-wal", "-shm" }) File.Delete(_file + end);
        return ValueTask.CompletedTask;
    }
}

static class Programs
{
    public static Process Start(params string[] arguments) => Process.Start(new ProcessStartInfo(Environment.ProcessPath!, arguments) { RedirectStandardInput = true, RedirectStandardOutput = true })!;
}

/// <summary>The computer of one attempt: the worker's process, the relays around it, and the process beside it that says it is alive and
/// reports its death. Only the worker is really a process of its own; the other two live in the test.</summary>
sealed class Machine : IAsyncDisposable
{
    private readonly CancellationTokenSource _over = new();
    private readonly TaskCompletionSource _ended = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Process _process;
    private readonly string _attempt, _name;
    private readonly Func<Machine, string, Task> _atPoint;
    private readonly Task _reading, _beating;
    private volatile bool _frozen, _done;
    private static int s_broken;

    public string Step { get; }
    public Relay Database { get; }
    public Relay Worker { get; }
    public Relay Beside { get; }
    /// <summary>The points that the worker reached, for the message when something is wrong.</summary>
    public List<string> Said { get; } = [];
    /// <summary>The worker's process is over, however it ended.</summary>
    public Task Ended => _ended.Task;
    public bool Killed { get; private set; }
    /// <summary>How many workers of all tests ended without a result, although nobody had killed them.</summary>
    public static int Broken => s_broken;

    private Machine(CoordinatorHost coordinator, WorkerSettings settings, Func<Machine, string, Task> atPoint)
    {
        (_attempt, _name, _atPoint, Step) = (settings.Attempt, settings.Process, atPoint, settings.Step);
        Database = new Relay(settings.Server.Host, settings.Server.Port);
        Worker = new Relay(coordinator.Where.Address.ToString(), coordinator.Where.Port);
        Beside = new Relay(coordinator.Where.Address.ToString(), coordinator.Where.Port);
        _process = Programs.Start("worker");
        _process.StandardInput.WriteLine(Json.Write(settings with { Server = settings.Server with { Host = "127.0.0.1", Port = Database.Port }, CoordinatorPort = Worker.Port }));
        _process.StandardInput.Flush();
        _reading = Task.Run(ReadAsync);
        _beating = Task.Run(BeatAsync);
    }

    /// <summary>Begins a new attempt of a step and starts its worker. At each point the worker waits until atPoint has returned.</summary>
    public static async Task<(Machine Machine, string Attempt)> BeginAsync(CoordinatorHost coordinator, WorkerSettings settings, Func<Machine, string, Task>? atPoint = null)
    {
        settings = settings with { Attempt = Guid.NewGuid().ToString("N"), Process = Guid.NewGuid().ToString("N") };
        var begun = await coordinator.AskAsync(new Request("begin", settings.Attempt, settings.Process, settings.Step));
        if (!begun.Yes) throw new InvalidOperationException($"No new attempt: {begun.Why}.");
        return (new Machine(coordinator, settings, atPoint ?? ((_, _) => Task.CompletedTask)), settings.Attempt);
    }

    private async Task ReadAsync()
    {
        bool noted = false;
        try
        {
            while (await _process.StandardOutput.ReadLineAsync() is { } line)
            {
                Said.Add(line);
                if (line == "sending") noted = true;
                if (line.StartsWith("done ", StringComparison.Ordinal)) _done = true;
                if (!line.StartsWith("at ", StringComparison.Ordinal)) continue;
                await _atPoint(this, line[3..]);
                if (Killed) continue;
                try { await _process.StandardInput.WriteLineAsync("go"); await _process.StandardInput.FlushAsync(); } catch (IOException) { }
            }
            await _process.WaitForExitAsync();
            if (!_done && !Killed) Interlocked.Increment(ref s_broken);
            _ended.SetResult();
        }
        catch (Exception error) { _ended.TrySetException(error); return; }
        if (_done) return;
        using var beside = new CoordinatorLine(() => new(IPAddress.Loopback, Beside.Port), 500);
        try { await beside.AskUntilAnsweredAsync(new Request("died", _attempt, _name, Noted: noted), _over.Token); } catch (OperationCanceledException) { }
    }

    private async Task BeatAsync()
    {
        using var line = new CoordinatorLine(() => new(IPAddress.Loopback, Beside.Port), 500);
        while (!_over.IsCancellationRequested && !Ended.IsCompleted)
        {
            if (!_frozen) await line.AskAsync(new Request("alive", _attempt, _name));
            await Task.Delay(150);
        }
    }

    public void Kill() { Killed = true; _process.Kill(); }

    /// <summary>Stops the process as the system would, with every connection still open, and the one beside it too.</summary>
    public async Task FreezeAsync()
    {
        _frozen = true;
        Beside.Set(Line.Hold);
        Signal(19);
        // On a busy computer some threads go on for a while. The fault has struck only when all of them have stopped.
        while (Directory.GetDirectories($"/proc/{_process.Id}/task").Any(Runs)) await Task.Delay(1);
    }

    private static bool Runs(string thread)
    {
        try { return !File.ReadAllText($"{thread}/stat").Contains(") T "); }
        catch (IOException) { return true; }
    }
    public void Thaw() { Signal(18); _frozen = false; Beside.Set(Line.Pass); }

    private void Signal(int signal) { if (kill(_process.Id, signal) != 0) throw new InvalidOperationException("The worker could not be stopped or continued."); }

    [DllImport("libc")] private static extern int kill(int process, int signal);

    public void CoordinatorMoved(int port) => Worker.TargetPort = Beside.TargetPort = port;

    /// <summary>For the end of a test. Each worker should come to its own end: the test did not have to kill it, and no error that it did not expect
    /// ended it.</summary>
    public async Task<bool> EndAsync()
    {
        bool byItself = await Task.WhenAny(Ended, Task.Delay(30_000)) == Ended && (_done || Killed);
        if (!Ended.IsCompleted) Kill();
        await Ended;
        // What a dead worker had sent still arrives.
        await Database.EmptyAsync();
        return byItself;
    }

    public async ValueTask DisposeAsync()
    {
        if (!_process.HasExited) Kill();
        await _over.CancelAsync();
        await Task.WhenAll(_reading, _beating);
        foreach (var relay in new[] { Database, Worker, Beside }) relay.Dispose();
        _process.Dispose();
    }
}
