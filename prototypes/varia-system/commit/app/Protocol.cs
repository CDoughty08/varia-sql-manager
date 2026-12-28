using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

/// <summary>The states of docs/platform-recovery.md, "Ask before committing". Closed is its "the attempt is closed".</summary>
enum State { InProgress, MayCommit, Committed, Failed, Closed, Unknown }

/// <summary>What was decided about an Unknown.</summary>
enum Decision { None, Loaded, NotLoaded, RunAgain }

/// <summary>What a worker reports. NoAnswer: the commit was sent and nothing came back. Ended: the SQL or a trigger ended Rune's transaction,
/// or may have.</summary>
enum Outcome { Committed, Failed, NoAnswer, Ended }

/// <summary>What finds the old transaction again. The worker reads it before it asks for permission.
/// Started is empty if the login may not read it, and then the old transaction cannot be seen either. Connection: the session and when it
/// began, because its number is given again. UntilGone: the attempt is over only when that connection is gone too.</summary>
record OldTransaction(string Number, string Server, string? Started, string? RestoreMark, string? Connection = null, bool UntilGone = false);

/// <summary>Moved: another server answers for the target now, or it went back to an earlier time.</summary>
record Attempt(string Id, string Step, string Process, State State, Decision Decision, int Saves, bool Permitted, bool AlwaysPerson, OldTransaction? Old, string? Reported, string? Why, string? Alert, bool Moved = false)
{
    public bool Running => State is State.InProgress or State.MayCommit;
}

/// <summary>One line of JSON to the coordinator, answered by one line.</summary>
record Request(string Op, string? Attempt = null, string? Process = null, string? Step = null, OldTransaction? Old = null, Outcome? Outcome = null, bool Noted = false, Decision Decision = Decision.None, string? Why = null, string? At = null);

record Reply(bool Yes, string? Why = null, Attempt? Attempt = null);

static class Json
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { Converters = { new JsonStringEnumConverter() } };
    public static string Write<T>(T value) => JsonSerializer.Serialize(value, Options);
    public static T Read<T>(string text) => JsonSerializer.Deserialize<T>(text, Options)!;
}

/// <summary>A line to the coordinator. It never repeats anything by itself: null means that no answer came, which is never a yes.</summary>
sealed class CoordinatorLine(Func<IPEndPoint> where, int timeoutMilliseconds) : IDisposable
{
    private TcpClient? _client;
    private StreamReader? _reader;

    public async Task<Reply?> AskAsync(Request request)
    {
        try
        {
            using var limit = new CancellationTokenSource(timeoutMilliseconds);
            if (_client is null)
            {
                _client = new TcpClient { NoDelay = true };
                await _client.ConnectAsync(where(), limit.Token);
                _reader = new StreamReader(_client.GetStream(), Encoding.UTF8);
            }
            await _client.GetStream().WriteAsync(Encoding.UTF8.GetBytes(Json.Write(request) + "\n"), limit.Token);
            string? line = await _reader!.ReadLineAsync(limit.Token);
            if (line is not null) return Json.Read<Reply>(line);
        }
        catch (Exception error) when (error is IOException or SocketException or OperationCanceledException or ObjectDisposedException) { }
        // An answer that comes later belongs to this question, so the next one needs a line of its own.
        Dispose();
        return null;
    }

    /// <summary>Asks until an answer comes.</summary>
    public async Task<Reply> AskUntilAnsweredAsync(Request request, CancellationToken stop = default)
    {
        while (true)
        {
            if (await AskAsync(request) is { } reply) return reply;
            await Task.Delay(50, stop);
        }
    }

    public void Dispose() { _client?.Dispose(); _client = null; _reader = null; }
}
