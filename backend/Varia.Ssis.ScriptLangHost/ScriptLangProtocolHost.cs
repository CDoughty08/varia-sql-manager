using System.Buffers;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Backend.Protocol;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Isolated Protocol v2 stdio host for <c>Varia.Ssis.ScriptLangHost</c>.
/// Reuses source-linked <c>Varia.Backend.Protocol</c> framing (<c>Frames</c>, <c>MsgPack</c>, <c>JsonBridge</c>,
/// <c>Outbound</c>) compiled directly as <c>internal</c> with zero shared ProjectReferences to <c>Varia.Backend</c>.
/// </summary>
internal sealed class ScriptLangProtocolHost
{
    public const int ExitProtocolError = 64;
    public const int ExitUnsupported = 65;
    public const int ExitCrash = 70;
    private const int MaxMethodBytes = 64;
    private const int MaxErrorCharacters = 16384;
    private const int MaxInFlight = 64;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNameCaseInsensitive = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        MaxDepth = JsonBridge.MaxDepth,
    };

    private readonly FrameReader reader;
    private readonly Outbound outbound;
    private readonly Func<ScriptLangDispatcher> createDispatcher;
    private readonly Action<string> diagnostic;
    private readonly Action<int> exit;
    private readonly TimeSpan helloTimeout;
    private readonly TimeSpan drainTimeout;
    private readonly ConcurrentDictionary<uint, InFlightRequest> inFlight = new();
    private readonly ConcurrentDictionary<Task, byte> work = new();
    private readonly object sessionOrderGate = new();
    private readonly Dictionary<string, Task> sessionMutationTails = new(StringComparer.Ordinal);
    private ScriptLangDispatcher? dispatcher;
    private int responseLimit = ProtocolLimits.ResponseBody;
    private int exitCode = -1;
    private int helloState;

    public ScriptLangProtocolHost(
        Stream input,
        Stream output,
        Func<ScriptLangDispatcher> createDispatcher,
        TimeSpan? helloTimeout = null,
        TimeSpan? drainTimeout = null,
        Action<string>? diagnostic = null,
        Action<int>? exit = null)
    {
        reader = new FrameReader(input, FrameDirection.ToBackend, ProtocolLimits.RequestBody);
        outbound = new Outbound(output, () => Terminate(0));
        this.createDispatcher = createDispatcher;
        this.helloTimeout = helloTimeout ?? TimeSpan.FromSeconds(20);
        this.drainTimeout = drainTimeout ?? TimeSpan.FromMilliseconds(1500);
        this.diagnostic = diagnostic ?? (line => Console.Error.WriteLine(line));
        this.exit = exit ?? Environment.Exit;
    }

    public int Run()
    {
        outbound.Start();
        using var helloTimer = new Timer(_ =>
        {
            if (Interlocked.CompareExchange(ref helloState, 2, 0) == 0)
            {
                Fatal("PROTOCOL_ERROR", "No HELLO was received.", ExitProtocolError, "hello timeout");
            }
        }, null, helloTimeout, Timeout.InfiniteTimeSpan);

        try
        {
            var first = reader.Read();
            if (first is null || Interlocked.CompareExchange(ref helloState, 1, 0) != 0)
            {
                return Shutdown();
            }
            if (first.Value.Header.Kind != FrameKind.Hello || first.Value.Oversize)
            {
                return Fatal("PROTOCOL_ERROR", "The first frame must be HELLO.", ExitProtocolError, "frame before hello");
            }
            if (HandleHello(first.Value.Body) is { } refused)
            {
                return refused;
            }
            while (reader.Read() is { } frame)
            {
                if (Volatile.Read(ref exitCode) >= 0)
                {
                    break;
                }
                if (HandleFrame(frame) is { } fatal)
                {
                    return fatal;
                }
            }
        }
        catch (ProtocolException error)
        {
            return Fatal("PROTOCOL_ERROR", "Invalid frame from main (" + error.Code + ").", ExitProtocolError, "protocol " + error.Code);
        }
        catch (IOException)
        {
            // Stdin closed by main; treat identically to EOF.
        }

        return Shutdown();
    }

    public void Crash(object? exception)
    {
        var type = exception?.GetType().Name ?? "Exception";
        diagnostic("varia-script-langhost: unhandled " + type);
        Fatal("BACKEND_CRASH", "The C# script language host failed unexpectedly (" + type + ").", ExitCrash, null);
    }

    private int? HandleHello(byte[] body)
    {
        JsonElement hello;
        try { hello = JsonBridge.ParseControl(body); }
        catch (ProtocolException error) { return Fatal("PROTOCOL_ERROR", "Invalid HELLO (" + error.Code + ").", ExitProtocolError, "hello " + error.Code); }

        if (hello.ValueKind != JsonValueKind.Object
            || !hello.TryGetProperty("versions", out var versions) || versions.ValueKind != JsonValueKind.Array || versions.GetArrayLength() != 2
            || !versions[0].TryGetInt32(out var min) || !versions[1].TryGetInt32(out var max) || min > max
            || !hello.TryGetProperty("generation", out var genVal) || !genVal.TryGetUInt32(out var generation))
        {
            return Fatal("PROTOCOL_ERROR", "Invalid HELLO.", ExitProtocolError, "hello shape");
        }
        if (min > ProtocolLimits.Version || max < ProtocolLimits.Version)
        {
            return Fatal("PROTOCOL_UNSUPPORTED", "The C# script language host speaks protocol " + ProtocolLimits.Version + " only.", ExitUnsupported, "unsupported version", supported: true);
        }
        if (hello.TryGetProperty("maxFrameBytes", out var maxFrame) && maxFrame.TryGetInt32(out var mainLimit) && mainLimit > 0)
        {
            responseLimit = Math.Min(ProtocolLimits.ResponseBody, mainLimit);
        }

        dispatcher = createDispatcher();
        var reply = new
        {
            Version = ProtocolLimits.Version,
            Generation = generation,
            Pid = Environment.ProcessId,
            Runtime = RuntimeInformation.FrameworkDescription,
            Platform = RuntimeInformation.OSDescription,
            MaxFrameBytes = ProtocolLimits.RequestBody,
            Methods = dispatcher.Methods,
        };
        outbound.Control(Frames.Encode(FrameKind.Hello, 0, 0, JsonBridge.Encode(reply, JsonOptions)));
        return null;
    }

    private int? HandleFrame(Frame frame)
    {
        var header = frame.Header;
        switch (header.Kind)
        {
            case FrameKind.Request:
                if (frame.Oversize)
                {
                    Respond(header.Id, EncodeError("TOO_LARGE", "The request is too large for the C# script language host (limit 4 MB)."));
                    return null;
                }
                return HandleRequest(header, frame.Body);
            case FrameKind.Cancel:
                if (header.Arg is < 1 or > 4)
                {
                    return Fatal("PROTOCOL_ERROR", "Invalid CANCEL reason.", ExitProtocolError, "cancel reason");
                }
                if (inFlight.TryGetValue(header.Id, out var active))
                {
                    active.Cancel(expired: false);
                }
                return null;
            case FrameKind.Ping:
                outbound.Control(Frames.Encode(FrameKind.Pong, 0, header.Arg, []));
                return null;
            default:
                return Fatal("PROTOCOL_ERROR", "Unexpected " + header.Kind + " frame.", ExitProtocolError, "unexpected " + header.Kind);
        }
    }

    private int? HandleRequest(FrameHeader header, byte[] body)
    {
        string method;
        int start, length;
        try { (method, start, length) = ParseEnvelope(body); }
        catch (ProtocolException error) { return Fatal("PROTOCOL_ERROR", "Invalid request envelope (" + error.Code + ").", ExitProtocolError, "envelope " + error.Code); }

        if (header.Id == 0 || inFlight.ContainsKey(header.Id))
        {
            return Fatal("PROTOCOL_ERROR", "Invalid request id.", ExitProtocolError, "request id");
        }
        if (start < 0)
        {
            Respond(header.Id, EncodeError(ScriptLangErrorCodes.InvalidParams, "Invalid request parameters."));
            return null;
        }
        if (inFlight.Count >= MaxInFlight)
        {
            Respond(header.Id, EncodeError(ScriptLangErrorCodes.Busy, "The C# script language host is busy."));
            return null;
        }

        var req = new InFlightRequest(header.Id, header.Arg, OnRequestCancelled);
        inFlight[header.Id] = req;

        var sessionId = TryExtractSessionId(body.AsSpan(start, length));
        Task? waitBeforeDispatch = null;
        TaskCompletionSource? mutationBarrier = null;

        if (sessionId is not null)
        {
            if (IsSessionMutationMethod(method))
            {
                mutationBarrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                lock (sessionOrderGate)
                {
                    sessionMutationTails.TryGetValue(sessionId, out waitBeforeDispatch);
                    sessionMutationTails[sessionId] = mutationBarrier.Task;
                }
            }
            else
            {
                lock (sessionOrderGate)
                {
                    sessionMutationTails.TryGetValue(sessionId, out waitBeforeDispatch);
                }
            }
        }

        var task = Task.Run(() => ExecuteRequestAsync(req, method, body, start, length, waitBeforeDispatch, mutationBarrier, sessionId));
        work[task] = 0;
        _ = task.ContinueWith(done => work.TryRemove(done, out _), TaskScheduler.Default);
        return null;
    }

    private async Task ExecuteRequestAsync(
        InFlightRequest req,
        string method,
        byte[] body,
        int start,
        int length,
        Task? waitBeforeDispatch,
        TaskCompletionSource? mutationBarrier,
        string? sessionId)
    {
        try
        {
            if (waitBeforeDispatch is not null)
            {
                await waitBeforeDispatch.WaitAsync(req.Token).ConfigureAwait(false);
            }

            JsonElement parameters;
            try { parameters = JsonBridge.ParseControl(body.AsSpan(start, length)); }
            catch (ProtocolException) { throw new ScriptLangException(ScriptLangErrorCodes.InvalidParams, "Invalid request parameters."); }

            var result = await dispatcher!.DispatchAsync(method, parameters, JsonOptions, req.Token).ConfigureAwait(false);
            var encoded = EncodeResult(result);
            if (req.TrySettle())
            {
                Respond(req.Id, encoded);
            }
        }
        catch (Exception error)
        {
            if (req.TrySettle())
            {
                Respond(req.Id, MapFailure(req, error));
            }
        }
        finally
        {
            if (mutationBarrier is not null)
            {
                CompleteMutationBarrier(waitBeforeDispatch, mutationBarrier, sessionId);
            }
            inFlight.TryRemove(req.Id, out _);
            req.Dispose();
        }
    }

    private void CompleteMutationBarrier(Task? waitBeforeDispatch, TaskCompletionSource mutationBarrier, string? sessionId)
    {
        if (waitBeforeDispatch is not null && !waitBeforeDispatch.IsCompleted)
        {
            // This request was cancelled while a prior mutation for the same session was still running.
            // Preserve strict FIFO ordering for subsequent mutations by releasing our barrier only after the prior finishes.
            _ = waitBeforeDispatch.ContinueWith(
                (_, state) =>
                {
                    var (barrier, sid) = ((TaskCompletionSource, string?))state!;
                    barrier.TrySetResult();
                    PruneSessionMutationTail(sid, barrier.Task);
                },
                (mutationBarrier, sessionId),
                CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);
            return;
        }

        mutationBarrier.TrySetResult();
        PruneSessionMutationTail(sessionId, mutationBarrier.Task);
    }

    private void PruneSessionMutationTail(string? sessionId, Task completedTail)
    {
        if (sessionId is null)
        {
            return;
        }
        lock (sessionOrderGate)
        {
            if (sessionMutationTails.TryGetValue(sessionId, out var current) && ReferenceEquals(current, completedTail))
            {
                sessionMutationTails.Remove(sessionId);
            }
        }
    }

    private static bool IsSessionMutationMethod(string method) =>
        method is ScriptLangMethodNames.OpenSession
            or ScriptLangMethodNames.UpdateDocument
            or ScriptLangMethodNames.CloseSession;

    private static string? TryExtractSessionId(ReadOnlySpan<byte> paramsBytes)
    {
        try
        {
            var reader = new MsgPackReader(paramsBytes);
            var count = reader.ReadMapHeader();
            for (var i = 0; i < count; i++)
            {
                var key = reader.ReadStringUtf8();
                if (key.SequenceEqual("sessionId"u8))
                {
                    if (reader.PeekType() == MsgPackType.String)
                    {
                        var value = reader.ReadStringUtf8();
                        if (value.Length is > 0 and <= 128)
                        {
                            return Encoding.UTF8.GetString(value);
                        }
                    }
                    return null;
                }
                reader.Skip();
            }
        }
        catch (ProtocolException)
        {
            // Defer malformed parameter reporting to ExecuteRequestAsync.
        }
        return null;
    }

    private void OnRequestCancelled(InFlightRequest req, bool expired)
    {
        if (req.TrySettle())
        {
            var payload = expired
                ? EncodeError(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.")
                : EncodeError(ScriptLangErrorCodes.Cancelled, "The script language operation was cancelled.");
            Respond(req.Id, payload);
        }
    }

    private static byte[] MapFailure(InFlightRequest req, Exception error)
    {
        if (error is OperationCanceledException)
        {
            return req.Expired
                ? EncodeError(ScriptLangErrorCodes.Timeout, "The script language operation exceeded its time limit.")
                : EncodeError(ScriptLangErrorCodes.Cancelled, "The script language operation was cancelled.");
        }
        return error switch
        {
            ScriptLangException ex => EncodeError(ex.Code, ex.Message),
            JsonException => EncodeError(ScriptLangErrorCodes.InvalidParams, "Invalid request parameters."),
            _ => EncodeError(ScriptLangErrorCodes.BackendError, "The C# script language operation failed."),
        };
    }

    private static (string Method, int Start, int Length) ParseEnvelope(byte[] body)
    {
        var reader = new MsgPackReader(body);
        var count = reader.ReadMapHeader();
        if (count != 2)
        {
            throw new ProtocolException("ENVELOPE", 0);
        }
        string? method = null;
        int start = -1, length = 0;
        for (var i = 0; i < count; i++)
        {
            var at = reader.Consumed;
            var key = reader.ReadStringUtf8();
            if (key.SequenceEqual("method"u8) && method is null)
            {
                var name = reader.ReadStringUtf8();
                if (name.Length is 0 or > MaxMethodBytes)
                {
                    throw new ProtocolException("ENVELOPE", at);
                }
                method = Encoding.UTF8.GetString(name);
            }
            else if (key.SequenceEqual("params"u8) && start < 0)
            {
                if (reader.PeekType() != MsgPackType.Map)
                {
                    throw new ProtocolException("ENVELOPE", at);
                }
                start = reader.Consumed;
                try { reader.Skip(); }
                catch (ProtocolException) { return (method ?? "", -1, 0); }
                length = reader.Consumed - start;
            }
            else
            {
                throw new ProtocolException("ENVELOPE", at);
            }
        }
        if (method is null || start < 0)
        {
            throw new ProtocolException("ENVELOPE", 0);
        }
        if (reader.Remaining > 0)
        {
            throw new ProtocolException("TRAILING", reader.Consumed);
        }
        return (method, start, length);
    }

    private byte[] EncodeResult(object result)
    {
        var buffer = new ArrayBufferWriter<byte>();
        var writer = new MsgPackWriter(buffer);
        writer.WriteMapHeader(1);
        writer.WriteString("result");
        JsonBridge.FromJson(JsonSerializer.SerializeToUtf8Bytes(result, JsonOptions), writer, depth: 1);
        if (buffer.WrittenCount > responseLimit)
        {
            throw new ScriptLangException("RESPONSE_TOO_LARGE", "The language host result exceeded the 16 MB limit.");
        }
        return buffer.WrittenSpan.ToArray();
    }

    private static byte[] EncodeError(string code, string message)
    {
        var buffer = new ArrayBufferWriter<byte>();
        var writer = new MsgPackWriter(buffer);
        writer.WriteMapHeader(1);
        writer.WriteString("error");
        writer.WriteMapHeader(2);
        writer.WriteString("code");
        writer.WriteString(code);
        writer.WriteString("message");
        writer.WriteString(message.Length > MaxErrorCharacters ? message[..MaxErrorCharacters] : message);
        return buffer.WrittenSpan.ToArray();
    }

    private void Respond(uint id, byte[] body)
    {
        outbound.Control(Frames.Encode(FrameKind.Response, id, 0, body));
    }

    private int Fatal(string code, string message, int exitValue, string? diag, bool supported = false)
    {
        if (diag is not null)
        {
            diagnostic("varia-script-langhost: " + diag);
        }
        var buffer = new ArrayBufferWriter<byte>();
        var writer = new MsgPackWriter(buffer);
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
        outbound.Control(Frames.Encode(FrameKind.GoAway, 0, 0, buffer.WrittenSpan));
        return Terminate(exitValue);
    }

    private int Shutdown()
    {
        if (Volatile.Read(ref exitCode) >= 0)
        {
            return exitCode;
        }
        foreach (var req in inFlight.Values)
        {
            req.Cancel(expired: false);
        }
        try { Task.WaitAll([.. work.Keys], drainTimeout); } catch (AggregateException) { }
        try { dispatcher?.Dispose(); } catch (Exception) { }
        return Terminate(0);
    }

    private int Terminate(int code)
    {
        if (Interlocked.CompareExchange(ref exitCode, code, -1) != -1)
        {
            return exitCode;
        }
        outbound.Complete(TimeSpan.FromSeconds(1));
        exit(code);
        return code;
    }

    private sealed class InFlightRequest : IDisposable
    {
        private readonly CancellationTokenSource cts = new();
        private readonly CancellationTokenRegistration registration;
        private readonly Action<InFlightRequest, bool> onCancelled;
        private int settled;
        // 0 = active, 1 = cancelled by main, 2 = timed out by deadline
        private int cancelReason;

        public InFlightRequest(uint id, uint deadlineMs, Action<InFlightRequest, bool> onCancelled)
        {
            Id = id;
            this.onCancelled = onCancelled;
            registration = cts.Token.Register(() =>
            {
                if (Volatile.Read(ref settled) == 0)
                {
                    var prior = Interlocked.CompareExchange(ref cancelReason, 2, 0);
                    var reason = prior == 0 ? 2 : prior;
                    onCancelled(this, reason == 2);
                }
            });
            if (deadlineMs > 0)
            {
                cts.CancelAfter(TimeSpan.FromMilliseconds(deadlineMs));
            }
        }

        public uint Id { get; }
        public CancellationToken Token => cts.Token;
        public bool Expired => Volatile.Read(ref cancelReason) == 2;

        public bool TrySettle() => Interlocked.Exchange(ref settled, 1) == 0;

        public void Cancel(bool expired)
        {
            var desired = expired ? 2 : 1;
            var prior = Interlocked.CompareExchange(ref cancelReason, desired, 0);
            var effective = prior == 0 ? desired : prior;
            onCancelled(this, effective == 2);
            ThreadPool.UnsafeQueueUserWorkItem(static self =>
            {
                try { self.cts.Cancel(); }
                catch (ObjectDisposedException) { }
            }, this, preferLocal: false);
        }

        public void Dispose()
        {
            registration.Dispose();
            cts.Dispose();
        }
    }
}

/// <summary>
/// Public test/hosting entrypoint for driving the Protocol v2 framing loop over arbitrary streams without exposing
/// source-linked <c>Varia.Backend.Protocol</c> types publicly.
/// </summary>
public static class ScriptLangHostRunner
{
    public static int RunStreams(
        Stream input,
        Stream output,
        IScriptReferenceProvider? referenceProvider = null,
        TimeSpan? helloTimeout = null,
        TimeSpan? drainTimeout = null,
        Action<string>? diagnostic = null)
    {
        var host = new ScriptLangProtocolHost(
            input,
            output,
            () => new ScriptLangDispatcher(new ScriptLangWorkspaceEngine(referenceProvider)),
            helloTimeout: helloTimeout,
            drainTimeout: drainTimeout,
            diagnostic: diagnostic ?? (_ => { }),
            exit: _ => { });
        return host.Run();
    }
}
