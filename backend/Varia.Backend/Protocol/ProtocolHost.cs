using System.Buffers;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Common;

namespace Varia.Backend.Protocol;

/// <summary>What the host dispatches requests to: SqlService in the application, a stub in the checks.</summary>
internal interface IRequestDispatcher : IDisposable
{
    /// <summary>Every method name, announced in HELLO so main can detect a stale build.</summary>
    IReadOnlyList<string> Methods { get; }
    RequestLane LaneOf(string method);
    /// <summary>Whether Stop (CANCEL reason 1) is answered by the handler, with what it completed, rather than by the host at once.</summary>
    bool AnswersStop(string method);
    /// <summary>Whether a request's frame may carry a secret (methodPolicies' sensitive): its body and JSON buffer are zeroed after parsing.</summary>
    bool Sensitive(string method);
    /// <summary>Whether a request's response frame may carry sensitive data (methodPolicies' sensitiveResponse): its serialized buffers and wire frame are zeroed after writing.</summary>
    bool SensitiveResponse(string method) => false;
    (long GlobalBytes, long QueryBytes) ResultBudget { get; }
    Task<object> DispatchAsync(string method, JsonElement parameters, JsonSerializerOptions json, RequestContext? context);
    void CancelAll();
    /// <summary>On shutdown, before any request is cancelled: work that must outlive the backend lets go of it (SqlService: a
    /// BigQuery job is never cancelled by a stop, docs/bigquery.md, Re-attaching to jobs).</summary>
    void BeginShutdown() { }
    /// <summary>On shutdown, after CancelAll: waits, within the dispatcher's own bound, for work that must not end half done
    /// (SqlService: a Create Catalog past its restore, which then finishes or removes what it created).</summary>
    void DrainCommitted() { }
}

/// <summary>A smaller per-result cap, including the header and result wrapper. The fallback must stand alone.</summary>
internal interface IBoundedResponse
{
    int MaxFrameBytes { get; }
    object Truncated();
}

internal sealed record HostOptions
{
    public TimeSpan HelloTimeout { get; init; } = TimeSpan.FromSeconds(20);
    public TimeSpan DrainTimeout { get; init; } = TimeSpan.FromMilliseconds(1500);
    public TimeSpan MetadataWait { get; init; } = TimeSpan.FromSeconds(30);
    public int MaxInFlight { get; init; } = 288;
    public int MetadataSlots { get; init; } = 8;
    public int ResultSlots { get; init; } = 16;
    /// <summary>Ends the process; the checks record the code instead.</summary>
    public Action<int> Exit { get; init; } = Environment.Exit;
    /// <summary>The exit waits here for a child's tree kill that is under way.</summary>
    public ExitGate ExitGate { get; init; } = ExitGate.Shared;
    /// <summary>Fixed-format diagnostics only: never SQL, messages, server names or connection strings.</summary>
    public Action<string> Diagnostic { get; init; } = line => Console.Error.WriteLine(line);
}

/// <summary>Protocol v2 over stdio. A dedicated reader thread validates every frame, answers PING itself (so liveness
/// survives thread-pool starvation by synchronous SMO calls) and dispatches requests as tasks; Outbound owns stdout.
/// Exit codes: 0 normal, 64 protocol error from main, 65 unsupported version, 70 crash.</summary>
internal sealed class ProtocolHost
{
    public const int ExitProtocolError = 64;
    public const int ExitUnsupported = 65;
    public const int ExitCrash = 70;
    private const int MaxMethodBytes = 64;
    private const int MaxErrorCharacters = 16384;
    private readonly FrameReader reader;
    private readonly Outbound outbound;
    private readonly Func<IRequestDispatcher> createDispatcher;
    private readonly JsonSerializerOptions json;
    private readonly HostOptions options;
    private readonly ConcurrentDictionary<uint, RequestContext> contexts = new();
    private readonly ConcurrentDictionary<Task, byte> work = new();
    private readonly SemaphoreSlim metadataSlots;
    private readonly SemaphoreSlim resultSlots;
    private const int LifecycleRunning = 0;
    private const int LifecycleShuttingDown = 1;
    private const int LifecycleFatal = 2;
    private IRequestDispatcher? dispatcher;
    private int responseLimit = ProtocolLimits.ResponseBody;
    private int exitCode = -1;
    private int lifecycle = LifecycleRunning;
    private readonly TaskCompletionSource<int> completed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int helloState;
    private bool helloSent;

    public ProtocolHost(Stream input, Stream output, Func<IRequestDispatcher> createDispatcher, JsonSerializerOptions json, HostOptions? options = null)
    {
        this.options = options ?? new HostOptions();
        reader = new FrameReader(input, FrameDirection.ToBackend, ProtocolLimits.RequestBody);
        outbound = new Outbound(output, () => _ = Shutdown());
        this.createDispatcher = createDispatcher;
        this.json = json;
        metadataSlots = new SemaphoreSlim(this.options.MetadataSlots);
        resultSlots = new SemaphoreSlim(this.options.ResultSlots);
    }

    /// <summary>Requests registered and not yet finished (a settled request still counts until its work ends).</summary>
    public int InFlight => contexts.Count;

    /// <summary>Runs the reader loop until stdin ends or main breaks the protocol; returns the exit code.</summary>
    public int Run()
    {
        outbound.Start();
        using var helloTimer = new Timer(_ =>
        {
            if (Interlocked.CompareExchange(ref helloState, 2, 0) == 0) Fatal("PROTOCOL_ERROR", "No HELLO was received.", ExitProtocolError, "hello timeout");
        }, null, options.HelloTimeout, Timeout.InfiniteTimeSpan);
        try
        {
            var first = reader.Read();
            if (first is null || Interlocked.CompareExchange(ref helloState, 1, 0) != 0) return Shutdown();
            if (first.Value.Header.Kind != FrameKind.Hello || first.Value.Oversize) return Fatal("PROTOCOL_ERROR", "The first frame must be HELLO.", ExitProtocolError, "frame before hello");
            if (Hello(first.Value.Body) is { } refused) return refused;
            while (reader.Read() is { } frame)
            {
                if (Volatile.Read(ref exitCode) >= 0 || Volatile.Read(ref lifecycle) != LifecycleRunning) break;
                if (Handle(frame) is { } fatal) return fatal;
            }
        }
        catch (ProtocolException error) { return Fatal("PROTOCOL_ERROR", "Invalid frame from main (" + error.Code + ").", ExitProtocolError, "protocol " + error.Code); }
        catch (IOException) { /* stdin failed: main is gone, exactly like EOF. */ }
        return Shutdown();
    }

    /// <summary>Called from AppDomain.UnhandledException: a best-effort GOAWAY naming only the exception type, then exit 70.</summary>
    public void Crash(object? exception)
    {
        var type = exception?.GetType().Name ?? "Exception";
        options.Diagnostic("varia-backend: unhandled " + type + Where(exception as Exception));
        Fatal("BACKEND_CRASH", "The SQL backend failed unexpectedly (" + type + ").", ExitCrash, null);
    }

    private int? Hello(byte[] body)
    {
        JsonElement hello;
        try { hello = JsonBridge.ParseControl(body); }
        catch (ProtocolException error) { return Fatal("PROTOCOL_ERROR", "Invalid HELLO (" + error.Code + ").", ExitProtocolError, "hello " + error.Code); }
        if (hello.ValueKind != JsonValueKind.Object || !hello.TryGetProperty("versions", out var versions) || versions.ValueKind != JsonValueKind.Array || versions.GetArrayLength() != 2
            || !versions[0].TryGetInt32(out var min) || !versions[1].TryGetInt32(out var max) || min > max
            || !hello.TryGetProperty("generation", out var generationValue) || !generationValue.TryGetUInt32(out var generation))
            return Fatal("PROTOCOL_ERROR", "Invalid HELLO.", ExitProtocolError, "hello shape");
        if (min > ProtocolLimits.Version || max < ProtocolLimits.Version)
            return Fatal("PROTOCOL_UNSUPPORTED", "The SQL backend speaks protocol " + ProtocolLimits.Version + " only.", ExitUnsupported, "unsupported version", supported: true);
        if (hello.TryGetProperty("maxFrameBytes", out var maxFrame) && maxFrame.TryGetInt32(out var mainLimit) && mainLimit > 0)
            responseLimit = Math.Min(ProtocolLimits.ResponseBody, mainLimit);
        // SqlService (and the SQL client stack) starts only once main has proven it speaks this protocol.
        var created = createDispatcher();
        Volatile.Write(ref dispatcher, created);
        var budget = created.ResultBudget;
        var reply = new
        {
            Version = ProtocolLimits.Version, Generation = generation, Pid = Environment.ProcessId,
            Runtime = RuntimeInformation.FrameworkDescription, Platform = RuntimeInformation.OSDescription,
            SqlClientVersion = typeof(SqlConnection).Assembly.GetName().Version?.ToString() ?? "",
            MaxFrameBytes = ProtocolLimits.RequestBody, ResultBudget = new { budget.GlobalBytes, budget.QueryBytes }, Methods = created.Methods
        };
        outbound.Control(JsonBridge.EncodeFrame(FrameKind.Hello, 0, 0, reply, json, ProtocolLimits.ResponseBody, out _)!);
        Volatile.Write(ref helloSent, true);
        return null;
    }

    private int? Handle(Frame frame)
    {
        var header = frame.Header;
        switch (header.Kind)
        {
            case FrameKind.Request:
                if (frame.Oversize)
                {
                    // The body was skipped, so framing is intact: answer this id and carry on.
                    Respond(Error(header.Id, "TOO_LARGE", "The request is too large for the SQL backend (limit 4 MB)."), stream: false);
                    return null;
                }
                return Request(header, frame.Body);
            case FrameKind.Cancel:
                if (header.Arg is < 1 or > 4) return Fatal("PROTOCOL_ERROR", "Invalid CANCEL reason.", ExitProtocolError, "cancel reason");
                // Unknown or finished ids are ignored: the request may have completed while the CANCEL was in flight.
                // Off the reader thread: the token's callbacks may block, and this thread answers PING.
                if (contexts.TryGetValue(header.Id, out var cancelled)) cancelled.Cancel((CancelReason)header.Arg, offThread: true);
                return null;
            case FrameKind.Credit:
                if (header.Arg is < 1 or > 16 * 1024 * 1024) return Fatal("PROTOCOL_ERROR", "Invalid CREDIT.", ExitProtocolError, "credit");
                if (contexts.TryGetValue(header.Id, out var stream) && stream.IsStream) stream.Grant(header.Arg);
                return null;
            case FrameKind.Ping:
                outbound.Control(Frames.Encode(FrameKind.Pong, 0, header.Arg, []));
                return null;
            default:
                return Fatal("PROTOCOL_ERROR", "Unexpected " + header.Kind + " frame.", ExitProtocolError, "unexpected " + header.Kind);
        }
    }

    private int? Request(FrameHeader header, byte[] body)
    {
        var handedOff = false;
        try
        {
            string method;
            int start, length;
            long? credit;
            try { (method, start, length, credit) = Envelope(body); }
            catch (ProtocolException error) { return Fatal("PROTOCOL_ERROR", "Invalid request envelope (" + error.Code + ").", ExitProtocolError, "envelope " + error.Code); }
            if (header.Id == 0 || contexts.ContainsKey(header.Id)) return Fatal("PROTOCOL_ERROR", "Invalid request id.", ExitProtocolError, "request id");
            if (start < 0)
            {
                Respond(Error(header.Id, "INVALID_PARAMS", "Invalid request parameters."), stream: false);
                return null;
            }
            if (contexts.Count >= options.MaxInFlight)
            {
                Respond(Error(header.Id, "BUSY", "The backend is busy. Retry after a running operation finishes."), stream: credit is not null);
                return null;
            }
            var context = new RequestContext(header.Id, method, dispatcher!.LaneOf(method), header.Arg, credit, Cancelled, SendData, SendEvent, SendCreditedEvent);
            contexts[header.Id] = context;
            var task = Task.Run(() => HandleAsync(context, body, start, length));
            handedOff = true;
            work[task] = 0;
            _ = task.ContinueWith(done => work.TryRemove(done, out _), TaskScheduler.Default);
            return null;
        }
        finally
        {
            if (!handedOff) CryptographicOperations.ZeroMemory(body);
        }
    }

    /// <summary>The envelope { method: str ≤ 64 bytes, params: map, credit?: uint }. Only its structure is checked here;
    /// params are transcoded on the request's own task. A malformed value inside params returns start −1: the frame's
    /// length keeps framing intact, so that request is answered INVALID_PARAMS like any other bad parameter.</summary>
    private static (string Method, int Start, int Length, long? Credit) Envelope(byte[] body)
    {
        var reader = new MsgPackReader(body);
        var count = reader.ReadMapHeader();
        if (count is < 2 or > 3) throw new ProtocolException("ENVELOPE", 0);
        string? method = null;
        int start = -1, length = 0;
        long? credit = null;
        for (var i = 0; i < count; i++)
        {
            var at = reader.Consumed;
            var key = reader.ReadStringUtf8();
            if (key.SequenceEqual("method"u8) && method is null)
            {
                var name = reader.ReadStringUtf8();
                if (name.Length is 0 or > MaxMethodBytes) throw new ProtocolException("ENVELOPE", at);
                method = Encoding.UTF8.GetString(name);
            }
            else if (key.SequenceEqual("params"u8) && start < 0)
            {
                if (reader.PeekType() != MsgPackType.Map) throw new ProtocolException("ENVELOPE", at);
                start = reader.Consumed;
                try { reader.Skip(); }
                catch (ProtocolException) { return (method ?? "", -1, 0, null); }
                length = reader.Consumed - start;
            }
            else if (key.SequenceEqual("credit"u8) && credit is null)
            {
                var value = reader.ReadUInt64();
                if (value is < 64 * 1024 or > 16 * 1024 * 1024) throw new ProtocolException("ENVELOPE", at);
                credit = (long)value;
            }
            else throw new ProtocolException("ENVELOPE", at);
        }
        if (method is null || start < 0) throw new ProtocolException("ENVELOPE", 0);
        if (reader.Remaining > 0) throw new ProtocolException("TRAILING", reader.Consumed);
        return (method, start, length, credit);
    }

    private async Task HandleAsync(RequestContext context, byte[] body, int start, int length)
    {
        SemaphoreSlim? slot = null;
        try
        {
            JsonElement parameters;
            var sensitive = dispatcher!.Sensitive(context.Method);
            var sensitiveResponse = dispatcher!.SensitiveResponse(context.Method);
            try { parameters = JsonBridge.ParseControl(body.AsSpan(start, length), sensitive); }
            catch (ProtocolException) { throw new RequestException("INVALID_PARAMS", "Invalid request parameters."); }
            // The frame body holds the secret in clear text; managed strings made from it cannot be zeroed.
            finally { if (sensitive) CryptographicOperations.ZeroMemory(body); }
            var lane = context.Lane switch { RequestLane.Metadata => metadataSlots, RequestLane.Results => resultSlots, _ => null };
            if (lane is not null)
            {
                var wait = context.Remaining is { } remaining && remaining < options.MetadataWait ? remaining : options.MetadataWait;
                if (!await lane.WaitAsync(wait, context.Token).ConfigureAwait(false))
                {
                    context.Token.ThrowIfCancellationRequested();
                    throw new RequestException("BUSY", "The backend is busy. Retry after a running operation finishes.");
                }
                slot = lane;
            }
            var result = await dispatcher!.DispatchAsync(context.Method, parameters, json, context).ConfigureAwait(false);
            byte[] answer;
            try { answer = Result(context.Id, result, sensitiveResponse); }
            catch
            {
                context.Unsent?.Invoke();
                throw;
            }
            // A CANCEL or the deadline answered first: the result is dropped, so what it stored for main goes too.
            bool won;
            try { won = context.TrySettle(context.BeforeSettle); }
            catch
            {
                if (sensitiveResponse) CryptographicOperations.ZeroMemory(answer);
                throw;
            }
            if (won)
            {
                var queued = false;
                try
                {
                    context.Committed?.Invoke();
                    Respond(answer, context.IsStream, sensitiveResponse);
                    queued = true;
                }
                finally
                {
                    if (!queued && sensitiveResponse) CryptographicOperations.ZeroMemory(answer);
                }
            }
            else
            {
                if (sensitiveResponse) CryptographicOperations.ZeroMemory(answer);
                context.Dropped?.Invoke();
            }
        }
        catch (Exception error) { Respond(context, Failure(context, error)); }
        finally
        {
            // A request answered TIMEOUT keeps its slot until its work really ends (SMO cannot be interrupted).
            slot?.Release();
            contexts.TryRemove(context.Id, out _);
            context.Dispose();
        }
    }

    /// <summary>A unary request answers as soon as it is cancelled or its deadline passes; work that ignores the token
    /// keeps running and its late result is discarded. Queries answer with their summary, and streams after their
    /// current page. Stop (reason 1) on an object action or an SSIS write (AnswersStop) answers with the action's steps once SQL
    /// Server has ended its statement, within the service's grace, so the user learns what the write completed.</summary>
    private void Cancelled(RequestContext context)
    {
        if (context.Lane == RequestLane.Query || context.IsStream || context.Reason == CancelReason.User && dispatcher?.AnswersStop(context.Method) == true) return;
        Respond(context, CancelledError(context));
    }

    private byte[] CancelledError(RequestContext context) => context.Reason == CancelReason.Expired
        ? Error(context.Id, "TIMEOUT", "The operation exceeded its time limit of " + (context.DeadlineMs + 999) / 1000 + " seconds.")
        : Error(context.Id, "CANCELLED", "The operation was canceled.");

    private byte[] Failure(RequestContext context, Exception error)
    {
        // SqlClient reports a cancelled command as a SqlException; either way the token says why it stopped.
        if (context.Token.IsCancellationRequested && (error is OperationCanceledException || Find<SqlException>(error) is not null)) return CancelledError(context);
        return error switch
        {
            RequestException request => Error(context.Id, request.Code, request.Message, request.Details),
            JsonException => Error(context.Id, "INVALID_PARAMS", "Invalid request parameters."),
            // The operation's own time limit (for example database discovery's 30 seconds), not main's deadline.
            OperationCanceledException => Error(context.Id, "TIMEOUT", "The operation exceeded its time limit."),
            _ when Find<SqlException>(error) is { } sql => Error(context.Id, "SQL_ERROR", sql.Message),
            // SMO wraps server failures (permissions, missing objects) in its own exception types.
            _ when error.GetType().Namespace?.StartsWith("Microsoft.SqlServer.Management", StringComparison.Ordinal) == true => Error(context.Id, "SMO_ERROR", error.GetBaseException().Message),
            // The sentence hides the cause (such as a native library that cannot load from a long install path), so the details
            // name the exception's types for Copy details; never its message.
            _ when context.Method.StartsWith("ssisStudio.", StringComparison.Ordinal) => Error(context.Id, "BACKEND_ERROR", "The SSIS Studio backend operation failed.", new(null, null, null, null, Exception: ErrorDetailsLimits.Summary(error))),
            _ => Error(context.Id, "BACKEND_ERROR", "The backend operation failed. Verify the connection and object permissions.", new(null, null, null, null, Exception: ErrorDetailsLimits.Summary(error)))
        };
    }

    internal byte[] Result(uint id, object result, bool sensitive = false)
    {
        if (!sensitive)
        {
            var limit = result is IBoundedResponse bounded ? Math.Min(responseLimit, bounded.MaxFrameBytes - FrameHeader.Size) : responseLimit;
            var frame = JsonBridge.EncodeFrame(FrameKind.Response, id, 0, result, json, limit, out _, wrapperKey: "result");
            if (frame is null && result is IBoundedResponse clipped)
                frame = JsonBridge.EncodeFrame(FrameKind.Response, id, 0, clipped.Truncated(), json, limit, out _, wrapperKey: "result");
            if (frame is null) throw new RequestException("RESPONSE_TOO_LARGE", "The backend result is too large to return (limit 16 MB).");
            return frame;
        }
        // Sensitive responses serialize and frame through pooled buffers that zero their entire backing array on every
        // growth and on disposal before returning to ArrayPool<byte>.Shared, avoiding unpooled intermediate copies while
        // preserving secret zeroing (docs/architecture.md).
        var writerOptions = new JsonWriterOptions { Encoder = json.Encoder, Indented = json.WriteIndented, MaxDepth = json.MaxDepth == 0 ? JsonBridge.MaxDepth : json.MaxDepth };
        using var jsonBuffer = new ZeroingBufferWriter(4096);
        using (var jsonWriter = new Utf8JsonWriter(jsonBuffer, writerOptions))
            JsonSerializer.Serialize(jsonWriter, result, json);
        var estimatedFrameBytes = (int)Math.Min((long)responseLimit + FrameHeader.Size + 4096, FrameHeader.Size + Math.Max(64L, (long)jsonBuffer.WrittenCount + 16));
        using var frameBuffer = new ZeroingBufferWriter(estimatedFrameBytes);
        _ = frameBuffer.GetSpan(FrameHeader.Size);
        frameBuffer.Advance(FrameHeader.Size);
        var writer = new MsgPackWriter(frameBuffer);
        writer.WriteMapHeader(1);
        writer.WriteString("result");
        JsonBridge.FromJson(jsonBuffer.WrittenMemory, writer, depth: 1);
        var bodyLength = frameBuffer.WrittenCount - FrameHeader.Size;
        if (bodyLength > responseLimit) throw new RequestException("RESPONSE_TOO_LARGE", "The backend result is too large to return (limit 16 MB).");
        new FrameHeader(FrameKind.Response, (uint)bodyLength, id, 0).Write(frameBuffer.MutableWrittenSpan);
        var encoded = GC.AllocateUninitializedArray<byte>(frameBuffer.WrittenCount);
        frameBuffer.WrittenSpan.CopyTo(encoded);
        return encoded;
    }

    /// <summary>Pooled <see cref="IBufferWriter{T}"/> for sensitive frames: zeroes the entire backing array with
    /// <see cref="CryptographicOperations.ZeroMemory"/> on every growth and on disposal before returning it to the pool.</summary>
    internal sealed class ZeroingBufferWriter : IBufferWriter<byte>, IDisposable
    {
        private readonly ArrayPool<byte> pool;
        private byte[]? buffer;
        private int written;
        private bool disposed;

        public ZeroingBufferWriter(int initialCapacity = 4096, ArrayPool<byte>? pool = null)
        {
            if (initialCapacity < 0) throw new ArgumentOutOfRangeException(nameof(initialCapacity));
            this.pool = pool ?? ArrayPool<byte>.Shared;
            if (initialCapacity > 0) buffer = this.pool.Rent(initialCapacity);
        }

        public int WrittenCount => written;
        public ReadOnlyMemory<byte> WrittenMemory
        {
            get
            {
                ObjectDisposedException.ThrowIf(disposed, this);
                return buffer is null ? ReadOnlyMemory<byte>.Empty : buffer.AsMemory(0, written);
            }
        }
        public ReadOnlySpan<byte> WrittenSpan
        {
            get
            {
                ObjectDisposedException.ThrowIf(disposed, this);
                return buffer is null ? ReadOnlySpan<byte>.Empty : buffer.AsSpan(0, written);
            }
        }
        public Span<byte> MutableWrittenSpan
        {
            get
            {
                ObjectDisposedException.ThrowIf(disposed, this);
                return buffer is null ? Span<byte>.Empty : buffer.AsSpan(0, written);
            }
        }

        public void Advance(int count)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (count < 0) throw new ArgumentOutOfRangeException(nameof(count));
            if (count == 0) return;
            if (buffer is null || count > buffer.Length - written) throw new InvalidOperationException("Cannot advance past the end of the buffer.");
            written += count;
        }

        public Memory<byte> GetMemory(int sizeHint = 0)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            EnsureCapacity(sizeHint);
            return buffer.AsMemory(written);
        }

        public Span<byte> GetSpan(int sizeHint = 0)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            EnsureCapacity(sizeHint);
            return buffer.AsSpan(written);
        }

        private void EnsureCapacity(int sizeHint)
        {
            if (sizeHint < 0) throw new ArgumentOutOfRangeException(nameof(sizeHint));
            if (sizeHint == 0) sizeHint = 1;
            if (buffer is not null && buffer.Length - written >= sizeHint) return;
            var required = checked(written + sizeHint);
            var currentLength = buffer?.Length ?? 0;
            var doubled = currentLength <= Array.MaxLength / 2 ? currentLength * 2 : Array.MaxLength;
            var nextSize = currentLength == 0 ? Math.Max(256, required) : Math.Max(required, doubled);
            var next = pool.Rent(nextSize);
            if (buffer is not null)
            {
                if (written > 0) buffer.AsSpan(0, written).CopyTo(next);
                CryptographicOperations.ZeroMemory(buffer);
                pool.Return(buffer);
            }
            buffer = next;
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            if (buffer is not null)
            {
                CryptographicOperations.ZeroMemory(buffer);
                pool.Return(buffer);
                buffer = null;
            }
            written = 0;
        }
    }

    private static byte[] Error(uint id, string code, string message, ErrorDetails? details = null) =>
        Frames.Encode(FrameKind.Response, id, 0, writer =>
        {
            writer.WriteMapHeader(1);
            writer.WriteString("error");
            writer.WriteMapHeader(details is null ? 2 : 3);
            writer.WriteString("code");
            writer.WriteString(code);
            writer.WriteString("message");
            writer.WriteString(message.Length > MaxErrorCharacters ? message[..MaxErrorCharacters] : message);
            if (details is not null)
            {
                writer.WriteString("details");
                writer.WriteMapHeader((details.Number is null ? 0 : 1) + (details.State is null ? 0 : 1) + (details.Class is null ? 0 : 1) + (details.Server is null ? 0 : 1)
                    + (details.Reason is null ? 0 : 1) + (details.Exception is null ? 0 : 1) + (details.Row is null ? 0 : 1) + (details.Field is null ? 0 : 1));
                if (details.Number is { } number) { writer.WriteString("number"); writer.WriteInt64(number); }
                if (details.State is { } state) { writer.WriteString("state"); writer.WriteInt64(state); }
                if (details.Class is { } level) { writer.WriteString("class"); writer.WriteInt64(level); }
                if (details.Server is { } server)
                {
                    writer.WriteString("server");
                    writer.WriteString(server.Length > ConnectionFailures.MaxServerLength ? server[..ConnectionFailures.MaxServerLength] : server);
                }
                if (details.Reason is { } reason) { writer.WriteString("reason"); writer.WriteString(reason); }
                if (details.Exception is { } exception)
                {
                    writer.WriteString("exception");
                    writer.WriteString(exception.Length > ErrorDetailsLimits.MaxExceptionLength ? exception[..ErrorDetailsLimits.MaxExceptionLength] : exception);
                }
                if (details.Row is { } row) { writer.WriteString("row"); writer.WriteInt64(row); }
                if (details.Field is { } field) { writer.WriteString("field"); writer.WriteString(field); }
            }
        });

    private void Respond(RequestContext context, byte[] frame)
    {
        if (context.TrySettle()) Respond(frame, context.IsStream);
    }

    private void Respond(byte[] frame, bool stream, bool sensitive = false)
    {
        // A stream's terminal RESPONSE follows its DATA frames on the bulk lane.
        if (stream) outbound.Bulk(frame, sensitive);
        else outbound.Control(frame, droppable: false, sensitive: sensitive);
    }

    private void SendData(RequestContext context, uint sequence, byte[] body)
    {
        var header = new byte[FrameHeader.Size];
        new FrameHeader(FrameKind.Data, (uint)body.Length, context.Id, sequence).Write(header);
        outbound.Bulk(header, body);
    }

    private void SendEvent(RequestContext context, object value, bool droppable) => Event(context.Id, value, droppable);

    /// <summary>A live EVENT: never droppable (the producer sends one only after the previous one was acknowledged), at
    /// most 256 KiB. Returns its body length, or −1 when it was not queued for its size.</summary>
    private int SendCreditedEvent(RequestContext context, object value)
    {
        byte[]? frame;
        int length;
        try { frame = JsonBridge.EncodeFrame(FrameKind.Event, context.Id, 0, value, json, ProtocolLimits.EventBody, out length); }
        catch (InvalidOperationException) { return -1; }
        if (frame is null) return -1;
        outbound.Control(frame, droppable: false);
        return length;
    }

    /// <summary>A global EVENT (id 0), such as results.memory. Always droppable: false when it was not queued (the control
    /// lane is full while main is not reading), so the publisher can send it again later.</summary>
    public bool Publish(object value) => Volatile.Read(ref helloSent) && Event(0, value, droppable: true);

    private bool Event(uint id, object value, bool droppable)
    {
        if (Volatile.Read(ref exitCode) >= 0 || Volatile.Read(ref lifecycle) != LifecycleRunning) return false;
        var limit = droppable ? ProtocolLimits.EventBody : ProtocolLimits.EssentialEventBody;
        byte[]? frame;
        try { frame = JsonBridge.EncodeFrame(FrameKind.Event, id, 0, value, json, limit, out _); }
        catch (InvalidOperationException) { return false; }
        // Events are best effort and bounded at the source; the summary carries everything that matters.
        if (frame is null || Volatile.Read(ref exitCode) >= 0 || Volatile.Read(ref lifecycle) != LifecycleRunning) return false;
        return outbound.Control(frame, droppable);
    }

    private int Fatal(string code, string message, int exit, string? diagnostic, bool supported = false)
    {
        if (Interlocked.CompareExchange(ref lifecycle, LifecycleFatal, LifecycleRunning) != LifecycleRunning)
            return completed.Task.GetAwaiter().GetResult();
        try
        {
            if (diagnostic is not null) options.Diagnostic("varia-backend: " + diagnostic);
            outbound.Control(Frames.Encode(FrameKind.GoAway, 0, 0, writer =>
            {
                writer.WriteMapHeader(supported ? 3 : 2);
                writer.WriteString("code");
                writer.WriteString(code);
                writer.WriteString("message");
                writer.WriteString(message);
                if (supported)
                {
                    writer.WriteString("versions");
                    writer.WriteArrayHeader(2);
                    writer.WriteInt64(ProtocolLimits.Version);
                    writer.WriteInt64(ProtocolLimits.Version);
                }
            }));
            return Terminate(exit);
        }
        finally { completed.TrySetResult(Math.Max(0, Volatile.Read(ref exitCode))); }
    }

    /// <summary>stdin ended or stdout broke: main closed the pipe or exited. Cancel everything, give work a moment to stop,
    /// wait (bounded) for work that must not end half done, and end every session (open transactions roll back when their
    /// connections close).</summary>
    private int Shutdown()
    {
        if (Interlocked.CompareExchange(ref lifecycle, LifecycleShuttingDown, LifecycleRunning) != LifecycleRunning)
            return completed.Task.GetAwaiter().GetResult();
        try
        {
            var active = Volatile.Read(ref dispatcher);
            try { active?.BeginShutdown(); } catch (Exception) { /* Best effort while exiting. */ }
            foreach (var context in contexts.Values) context.Cancel(CancelReason.Shutdown, offThread: true);
            try { active?.CancelAll(); } catch (Exception) { /* Best effort while exiting. */ }
            try { Task.WaitAll([.. work.Keys], options.DrainTimeout); } catch (AggregateException) { }
            // Main gives a generation with such work a longer grace (methodPolicies' drainMs) before it kills the process.
            try { active?.DrainCommitted(); } catch (Exception) { /* Best effort while exiting. */ }
            // Closing a session can wait on the network; main may already be gone, so never let that keep the process alive.
            var disposed = Task.Run(() => active?.Dispose());
            try { disposed.Wait(options.DrainTimeout); } catch (AggregateException) { /* Best effort while exiting. */ }
            return Terminate(0);
        }
        finally { completed.TrySetResult(Math.Max(0, Volatile.Read(ref exitCode))); }
    }

    private int Terminate(int code)
    {
        if (Interlocked.CompareExchange(ref exitCode, code, -1) != -1) return exitCode;
        outbound.Complete(TimeSpan.FromSeconds(1));
        options.ExitGate.Exit(options.Exit, code);
        return code;
    }

    private static string Where(Exception? error) =>
        error?.TargetSite is { } site ? " at " + (site.DeclaringType?.Name ?? "?") + "." + site.Name : "";

    private static T? Find<T>(Exception? error) where T : Exception
    {
        for (; error is not null; error = error.InnerException) if (error is T match) return match;
        return null;
    }
}
