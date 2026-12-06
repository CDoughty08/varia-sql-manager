using System.Buffers;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Backend.Protocol;

namespace Varia.Ssis.Runner;

/// <summary>
/// Protocol v2 stdio framing host for <c>Varia.Ssis.Runner --rpc</c>.
/// Speaks exact framed MsgPack over raw stdin/stdout, zeroes sensitive request bodies and
/// sensitive <c>EVENT</c> frames (Data Viewer batches) immediately via
/// <see cref="CryptographicOperations.ZeroMemory"/>, and cleanly cancels active runs on <c>CANCEL</c> or EOF.
/// </summary>
public sealed class RunnerProtocolHost
{
    public const int ExitProtocolError = 64;
    public const int ExitUnsupported = 65;
    public const int ExitCrash = 70;
    private const int MaxMethodBytes = 64;
    private const int MaxErrorCharacters = 16_384;
    private const int MaxInFlight = 64;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNameCaseInsensitive = false,
    };

    private readonly FrameReader _reader;
    private readonly Outbound _outbound;
    private readonly Func<RpcModeHandler> _createHandler;
    private readonly Action<string> _diagnostic;
    private readonly Action<int> _exit;
    private readonly TimeSpan _helloTimeout;
    private readonly TimeSpan _drainTimeout;
    private readonly ConcurrentDictionary<uint, InFlightRequest> _inFlight = new();
    private readonly ConcurrentDictionary<Task, byte> _work = new();
    private RpcModeHandler? _handler;
    private int _responseLimit = ProtocolLimits.ResponseBody;
    private int _exitCode = -1;
    private int _helloState;

    public RunnerProtocolHost(
        Stream input,
        Stream output,
        Func<RpcModeHandler>? createHandler = null,
        TimeSpan? helloTimeout = null,
        TimeSpan? drainTimeout = null,
        Action<string>? diagnostic = null,
        Action<int>? exit = null)
    {
        _reader = new FrameReader(input, FrameDirection.ToBackend, ProtocolLimits.RequestBody);
        _outbound = new Outbound(output, () => Terminate(0));
        _createHandler = createHandler ?? (() => new RpcModeHandler());
        _helloTimeout = helloTimeout ?? TimeSpan.FromSeconds(20);
        _drainTimeout = drainTimeout ?? TimeSpan.FromMilliseconds(1500);
        _diagnostic = diagnostic ?? (line => Console.Error.WriteLine(line));
        _exit = exit ?? Environment.Exit;
    }

    public int Run()
    {
        _outbound.Start();
        using var helloTimer = new Timer(_ =>
        {
            if (Interlocked.CompareExchange(ref _helloState, 2, 0) == 0)
            {
                Fatal("PROTOCOL_ERROR", "No HELLO was received.", ExitProtocolError, "hello timeout");
            }
        }, null, _helloTimeout, Timeout.InfiniteTimeSpan);

        try
        {
            var first = _reader.Read();
            if (first is null || Interlocked.CompareExchange(ref _helloState, 1, 0) != 0)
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

            while (_reader.Read() is { } frame)
            {
                if (Volatile.Read(ref _exitCode) >= 0) break;
                if (HandleFrame(frame) is { } fatal) return fatal;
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
        _diagnostic("varia-ssis-run: unhandled " + type);
        Fatal("BACKEND_CRASH", "The cross-platform SSIS runner failed unexpectedly (" + type + ").", ExitCrash, null);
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
            return Fatal("PROTOCOL_UNSUPPORTED", "The cross-platform SSIS runner speaks protocol " + ProtocolLimits.Version + " only.", ExitUnsupported, "unsupported version", supported: true);
        }
        if (hello.TryGetProperty("maxFrameBytes", out var maxFrame) && maxFrame.TryGetInt32(out var mainLimit) && mainLimit > 0)
        {
            _responseLimit = Math.Min(ProtocolLimits.ResponseBody, mainLimit);
        }

        _handler = _createHandler();
        var reply = new
        {
            Version = ProtocolLimits.Version,
            Generation = generation,
            Pid = Environment.ProcessId,
            Runtime = RuntimeInformation.FrameworkDescription,
            Platform = RuntimeInformation.OSDescription,
            Arch = RpcModeHandler.CurrentArchToken(),
            MaxFrameBytes = ProtocolLimits.RequestBody,
            Methods = _handler.Methods,
        };
        _outbound.Control(Frames.Encode(FrameKind.Hello, 0, 0, JsonBridge.Encode(reply, JsonOptions)));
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
                    Respond(header.Id, EncodeError(RunnerErrorCodes.TooLarge, "The request is too large for Varia.Ssis.Runner (limit 4 MB)."));
                    return null;
                }
                return HandleRequest(header, frame.Body);
            case FrameKind.Cancel:
                if (header.Arg is < 1 or > 4)
                {
                    return Fatal("PROTOCOL_ERROR", "Invalid CANCEL reason.", ExitProtocolError, "cancel reason");
                }
                if (_inFlight.TryGetValue(header.Id, out var active))
                {
                    active.Cancel(expired: false);
                }
                return null;
            case FrameKind.Ping:
                _outbound.Control(Frames.Encode(FrameKind.Pong, 0, header.Arg, []));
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
        catch (ProtocolException error)
        {
            RunnerSecureBuffer.Zero(body);
            return Fatal("PROTOCOL_ERROR", "Invalid request envelope (" + error.Code + ").", ExitProtocolError, "envelope " + error.Code);
        }

        if (header.Id == 0 || _inFlight.ContainsKey(header.Id))
        {
            RunnerSecureBuffer.Zero(body);
            return Fatal("PROTOCOL_ERROR", "Invalid request id.", ExitProtocolError, "request id");
        }
        if (start < 0)
        {
            RunnerSecureBuffer.Zero(body);
            Respond(header.Id, EncodeError(RunnerErrorCodes.InvalidParams, "Invalid request parameters."));
            return null;
        }
        if (_inFlight.Count >= MaxInFlight)
        {
            RunnerSecureBuffer.Zero(body);
            Respond(header.Id, EncodeError(RunnerErrorCodes.Busy, "Varia.Ssis.Runner is busy."));
            return null;
        }

        var sensitiveRequest = RpcModeHandler.SensitiveRequestMethods.Contains(method);
        var req = new InFlightRequest(header.Id, header.Arg, OnRequestCancelled);
        _inFlight[header.Id] = req;
        var task = Task.Run(() => ExecuteRequestAsync(req, method, body, start, length, sensitiveRequest));
        _work[task] = 0;
        _ = task.ContinueWith(done => _work.TryRemove(done, out _), TaskScheduler.Default);
        return null;
    }

    private async Task ExecuteRequestAsync(InFlightRequest req, string method, byte[] body, int start, int length, bool sensitiveRequest)
    {
        try
        {
            JsonElement parameters;
            try
            {
                parameters = JsonBridge.ParseControl(body.AsSpan(start, length), sensitive: sensitiveRequest);
            }
            catch (ProtocolException)
            {
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Invalid request parameters.");
            }
            finally
            {
                if (sensitiveRequest)
                {
                    RunnerSecureBuffer.Zero(body);
                }
            }

            var ctx = new RpcRequestContext(req.Token, (payload, droppable, sensitive) => EmitEvent(req.Id, payload, droppable, sensitive));
            var result = await _handler!.DispatchAsync(method, parameters, ctx).ConfigureAwait(false);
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
            _inFlight.TryRemove(req.Id, out _);
            req.Dispose();
        }
    }

    private bool EmitEvent(uint requestId, object payload, bool droppable, bool sensitive)
    {
        if (Volatile.Read(ref _exitCode) >= 0) return false;

        var maxBytes = droppable ? ProtocolLimits.EventBody : ProtocolLimits.EssentialEventBody;
        if (sensitive)
        {
            // Dedicated non-pooled buffers pre-sized to the frame ceiling (<= 256 KiB) so Data Viewer rows
            // never trigger ArrayBufferWriter regrowth leaks or linger in thread-static scratch (M1).
            var initialCap = Math.Min(maxBytes, ProtocolLimits.EventBody);
            var jsonBuf = new ArrayBufferWriter<byte>(initialCap);
            var msgBuf = new ArrayBufferWriter<byte>(initialCap);
            try
            {
                using (var writer = new Utf8JsonWriter(jsonBuf))
                {
                    JsonSerializer.Serialize(writer, payload, JsonOptions);
                }
                using var doc = JsonDocument.Parse(jsonBuf.WrittenMemory);
                JsonBridge.FromJson(doc.RootElement, new MsgPackWriter(msgBuf));
                if (msgBuf.WrittenCount > maxBytes) return false;
                var frame = Frames.Encode(FrameKind.Event, requestId, 0, msgBuf.WrittenSpan);
                _outbound.Control(frame, droppable: droppable, sensitive: true);
                return true;
            }
            finally
            {
                CryptographicOperations.ZeroMemory(MemoryMarshal.AsMemory(jsonBuf.WrittenMemory).Span);
                CryptographicOperations.ZeroMemory(MemoryMarshal.AsMemory(msgBuf.WrittenMemory).Span);
            }
        }

        var encodedFrame = JsonBridge.EncodeFrame(FrameKind.Event, requestId, 0, payload, JsonOptions, maxBytes, out _);
        if (encodedFrame is not null)
        {
            _outbound.Control(encodedFrame, droppable: droppable, sensitive: false);
            return true;
        }
        return false;
    }

    private void OnRequestCancelled(InFlightRequest req, bool expired)
    {
        if (req.TrySettle())
        {
            var code = expired ? RunnerErrorCodes.Timeout : RunnerErrorCodes.Cancelled;
            var message = expired ? "The SSIS runner request timed out." : "The SSIS runner request was cancelled.";
            Respond(req.Id, EncodeError(code, message));
        }
    }

    private byte[] EncodeResult(object result)
    {
        var frame = JsonBridge.EncodeFrame(FrameKind.Response, 0, 0, result, JsonOptions, _responseLimit, out _, wrapperKey: "result");
        if (frame is not null) return frame;
        return EncodeError(RunnerErrorCodes.ResponseTooLarge, "The response exceeded the Protocol v2 frame limit.");
    }

    private static byte[] EncodeError(string code, string message)
    {
        var clipped = message.Length > MaxErrorCharacters ? message[..MaxErrorCharacters] : message;
        var payload = new { Error = new { Code = code, Message = clipped } };
        return Frames.Encode(FrameKind.Response, 0, 0, JsonBridge.Encode(payload, JsonOptions));
    }

    private byte[] MapFailure(InFlightRequest req, Exception error) => error switch
    {
        RunnerRequestException rex => EncodeError(rex.Code, RunnerSecretScrubber.Scrub(rex.Message)),
        OperationCanceledException when req.Expired => EncodeError(RunnerErrorCodes.Timeout, "The SSIS runner request timed out."),
        OperationCanceledException => EncodeError(RunnerErrorCodes.Cancelled, "The SSIS runner request was cancelled."),
        _ => EncodeError(RunnerErrorCodes.BackendError, string.IsNullOrWhiteSpace(error.Message) ? "The SSIS runner request failed." : RunnerSecretScrubber.Scrub(error.Message)),
    };

    private void Respond(uint requestId, byte[] preFramedResponse)
    {
        // Patch the 4-byte request id at offset 8 in the 16-byte header.
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(preFramedResponse.AsSpan(8, 4), requestId);
        _outbound.Control(preFramedResponse, droppable: false, sensitive: false);
    }

    private static (string Method, int ParamsStart, int ParamsLength) ParseEnvelope(byte[] body)
    {
        var reader = new MsgPackReader(body);
        if (reader.PeekType() != MsgPackType.Map) throw new ProtocolException("ENVELOPE", 0);
        var entries = reader.ReadMapHeader();
        if (entries > 2) throw new ProtocolException("ENVELOPE", reader.Consumed);

        string? method = null;
        var paramsStart = -1;
        var paramsLength = 0;
        var seenMethod = false;
        var seenParams = false;

        for (var i = 0u; i < entries; i++)
        {
            var keyAt = reader.Consumed;
            if (reader.PeekType() != MsgPackType.String) throw new ProtocolException("ENVELOPE_KEY", keyAt);
            var keyLen = reader.ReadStringHeader();
            if (keyLen > JsonBridge.MaxKeyBytes) throw new ProtocolException("ENVELOPE_KEY", keyAt);
            var key = Encoding.UTF8.GetString(reader.ReadUtf8Payload(keyLen, keyAt));

            if (key == "method")
            {
                if (seenMethod) throw new ProtocolException("ENVELOPE_DUP", keyAt);
                seenMethod = true;
                var valAt = reader.Consumed;
                if (reader.PeekType() != MsgPackType.String) throw new ProtocolException("METHOD_TYPE", valAt);
                var len = reader.ReadStringHeader();
                if (len == 0 || len > MaxMethodBytes) throw new ProtocolException("METHOD_LEN", valAt);
                method = Encoding.UTF8.GetString(reader.ReadUtf8Payload(len, valAt));
            }
            else if (key == "params")
            {
                if (seenParams) throw new ProtocolException("ENVELOPE_DUP", keyAt);
                seenParams = true;
                paramsStart = reader.Consumed;
                SkipValue(ref reader, 0);
                paramsLength = reader.Consumed - paramsStart;
            }
            else
            {
                throw new ProtocolException("ENVELOPE_KEY", keyAt);
            }
        }

        if (reader.Remaining != 0 || !seenMethod || method is null)
            throw new ProtocolException("ENVELOPE", reader.Consumed);
        return (method, paramsStart, paramsLength);
    }

    private static void SkipValue(ref MsgPackReader reader, int depth)
    {
        if (depth >= JsonBridge.MaxDepth) throw new ProtocolException("DEPTH", reader.Consumed);
        switch (reader.PeekType())
        {
            case MsgPackType.Nil: reader.ReadNil(); break;
            case MsgPackType.Boolean: _ = reader.ReadBoolean(); break;
            case MsgPackType.Integer: _ = reader.ReadInt64(); break;
            case MsgPackType.Float: _ = reader.ReadDouble(); break;
            case MsgPackType.String:
                var len = reader.ReadStringHeader();
                _ = reader.ReadUtf8Payload(len, reader.Consumed);
                break;
            case MsgPackType.Binary: throw new ProtocolException("TYPE", reader.Consumed);
            case MsgPackType.Array:
                var arrCount = reader.ReadArrayHeader();
                for (var i = 0u; i < arrCount; i++) SkipValue(ref reader, depth + 1);
                break;
            case MsgPackType.Map:
                var mapCount = reader.ReadMapHeader();
                for (var i = 0u; i < mapCount; i++)
                {
                    SkipValue(ref reader, depth + 1);
                    SkipValue(ref reader, depth + 1);
                }
                break;
        }
    }

    private int Fatal(string code, string message, int exitStatus, string? note, bool supported = false)
    {
        if (Interlocked.CompareExchange(ref _exitCode, exitStatus, -1) != -1) return exitStatus;
        if (!string.IsNullOrEmpty(note)) _diagnostic("varia-ssis-run: " + note);
        object body = supported
            ? new { Code = code, Message = message, Versions = new[] { ProtocolLimits.Version, ProtocolLimits.Version } }
            : new { Code = code, Message = message };
        _outbound.Control(Frames.Encode(FrameKind.GoAway, 0, 0, JsonBridge.Encode(body, JsonOptions)));
        return Shutdown(exitStatus);
    }

    private int Shutdown(int code = 0)
    {
        Interlocked.CompareExchange(ref _exitCode, code, -1);
        foreach (var req in _inFlight.Values) req.Cancel(expired: false);
        _handler?.CancelAllExecutions();
        var pending = _work.Keys.ToArray();
        if (pending.Length > 0)
        {
            try { Task.WhenAll(pending).Wait(_drainTimeout); } catch { }
        }
        _outbound.Complete(_drainTimeout);
        _handler?.Dispose();
        return Volatile.Read(ref _exitCode);
    }

    private void Terminate(int code)
    {
        Interlocked.CompareExchange(ref _exitCode, code, -1);
        _handler?.CancelAllExecutions();
        _exit(code);
    }

    private sealed class InFlightRequest : IDisposable
    {
        private readonly CancellationTokenSource _cts = new();
        private readonly Timer? _deadlineTimer;
        private readonly Action<InFlightRequest, bool> _onCancelled;
        private int _settled;
        private int _expired;

        public InFlightRequest(uint id, uint deadlineMs, Action<InFlightRequest, bool> onCancelled)
        {
            Id = id;
            _onCancelled = onCancelled;
            if (deadlineMs > 0)
            {
                _deadlineTimer = new Timer(_ => Cancel(expired: true), null, (int)Math.Min(deadlineMs, int.MaxValue), Timeout.Infinite);
            }
        }

        public uint Id { get; }
        public CancellationToken Token => _cts.Token;
        public bool Expired => Volatile.Read(ref _expired) != 0;

        public bool TrySettle() => Interlocked.CompareExchange(ref _settled, 1, 0) == 0;

        public void Cancel(bool expired)
        {
            if (expired) Volatile.Write(ref _expired, 1);
            try { _cts.Cancel(); } catch (ObjectDisposedException) { }
            _onCancelled(this, expired);
        }

        public void Dispose()
        {
            _deadlineTimer?.Dispose();
            _cts.Dispose();
        }
    }
}
