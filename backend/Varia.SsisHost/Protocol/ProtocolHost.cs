using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Varia.SsisHost.Protocol;

internal interface ISsisHostDispatcher : IDisposable
{
    IReadOnlyList<string> Methods { get; }
    bool IsSensitiveRequest(string method);
    bool IsSensitiveResponse(string method);
    Task<object> DispatchAsync(string method, IReadOnlyDictionary<string, object?> parameters, RequestContext context);
    void CancelAll();
}

internal sealed class HostOptions
{
    public TimeSpan HelloTimeout { get; set; } = TimeSpan.FromSeconds(20);
    public TimeSpan DrainTimeout { get; set; } = TimeSpan.FromMilliseconds(1500);
    public int MaxInFlight { get; set; } = 64;
    public Action<int> Exit { get; set; } = Environment.Exit;
    public Action<string> Diagnostic { get; set; } = line => Console.Error.WriteLine(line);
}

/// <summary>Protocol v2 over stdio on dedicated non-STA (MTA) reader/writer threads, isolated from the [STAThread] WinForms pump.
/// Exit codes: 0 normal, 64 protocol error, 65 unsupported version, 70 crash.</summary>
internal sealed class ProtocolHost
{
    public const int ExitProtocolError = 64;
    public const int ExitUnsupported = 65;
    public const int ExitCrash = 70;
    private const int MaxMethodBytes = 64;
    private const int MaxErrorCharacters = 16384;

    private readonly FrameReader reader;
    private readonly Outbound outbound;
    private readonly Func<ISsisHostDispatcher> createDispatcher;
    private readonly HostOptions options;
    private readonly ConcurrentDictionary<uint, RequestContext> contexts = new();
    private readonly ConcurrentDictionary<Task, byte> work = new();
    private ISsisHostDispatcher? dispatcher;
    private int responseLimit = ProtocolLimits.ResponseBody;
    private int exitCode = -1;
    private int helloState;
    private bool helloSent;

    public ProtocolHost(Stream input, Stream output, Func<ISsisHostDispatcher> createDispatcher, HostOptions? options = null)
    {
        this.options = options ?? new HostOptions();
        reader = new FrameReader(input, FrameDirection.ToHost, ProtocolLimits.RequestBody);
        outbound = new Outbound(output, () => Terminate(0));
        this.createDispatcher = createDispatcher;
    }

    public int InFlight => contexts.Count;

    /// <summary>Runs the protocol reader on a dedicated non-STA (MTA) thread and blocks until shutdown completes.</summary>
    public int Run()
    {
        var result = 0;
        var readerThread = new Thread(() => { result = RunLoop(); })
        {
            Name = "varia-ssishost-reader",
            IsBackground = false
        };
        readerThread.SetApartmentState(ApartmentState.MTA);
        readerThread.Start();
        readerThread.Join();
        return result;
    }

    private int RunLoop()
    {
        outbound.Start();
        using var helloTimer = new Timer(_ =>
        {
            if (Interlocked.CompareExchange(ref helloState, 2, 0) == 0)
                Fatal("PROTOCOL_ERROR", "No HELLO was received.", ExitProtocolError, "hello timeout");
        }, null, options.HelloTimeout, Timeout.InfiniteTimeSpan);
        try
        {
            var first = reader.Read();
            if (first is null || Interlocked.CompareExchange(ref helloState, 1, 0) != 0) return Shutdown();
            if (first.Value.Header.Kind != FrameKind.Hello || first.Value.Oversize)
                return Fatal("PROTOCOL_ERROR", "The first frame must be HELLO.", ExitProtocolError, "frame before hello");
            if (first.Value.Header.Id != 0 || first.Value.Header.Arg != 0)
                return Fatal("PROTOCOL_ERROR", "HELLO must have id 0 and arg 0.", ExitProtocolError, "hello header");
            var refused = Hello(first.Value.Body);
            if (refused.HasValue) return refused.Value;
            while (reader.Read() is Frame frame)
            {
                if (Volatile.Read(ref exitCode) >= 0) break;
                var fatal = Handle(frame);
                if (fatal.HasValue) return fatal.Value;
            }
        }
        catch (ProtocolException error)
        {
            return Fatal("PROTOCOL_ERROR", "Invalid frame from main (" + error.Code + ").", ExitProtocolError, "protocol " + error.Code);
        }
        catch (IOException)
        {
            // stdin closed: main exited.
        }
        return Shutdown();
    }

    public void Crash(object? exception)
    {
        var type = exception?.GetType().Name ?? "Exception";
        options.Diagnostic("varia-ssishost: unhandled " + type);
        Fatal("BACKEND_CRASH", "The Windows SSIS host failed unexpectedly (" + type + ").", ExitCrash, null);
    }

    private int? Hello(byte[] body)
    {
        object? decoded;
        try { decoded = MsgPackReader.DecodeControl(body); }
        catch (ProtocolException error)
        {
            return Fatal("PROTOCOL_ERROR", "Invalid HELLO (" + error.Code + ").", ExitProtocolError, "hello " + error.Code);
        }
        if (decoded is not Dictionary<string, object?> map
            || !map.TryGetValue("versions", out var versionsObj) || versionsObj is not List<object?> versions || versions.Count != 2
            || !TryToInt64(versions[0], out var min) || !TryToInt64(versions[1], out var max) || min > max
            || !map.TryGetValue("generation", out var genObj) || !TryToInt64(genObj, out var generation) || generation < 0 || generation > uint.MaxValue)
        {
            return Fatal("PROTOCOL_ERROR", "Invalid HELLO.", ExitProtocolError, "hello shape");
        }
        if (min > ProtocolLimits.Version || max < ProtocolLimits.Version)
            return Fatal("PROTOCOL_UNSUPPORTED", "The Windows SSIS host speaks protocol " + ProtocolLimits.Version + " only.", ExitUnsupported, "unsupported version", supported: true);
        if (map.TryGetValue("maxFrameBytes", out var maxFrameObj) && TryToInt64(maxFrameObj, out var mainLimit) && mainLimit > 0 && mainLimit < responseLimit)
            responseLimit = (int)mainLimit;

        dispatcher = createDispatcher();
        var methods = new List<object?>(dispatcher.Methods.Count);
        for (var i = 0; i < dispatcher.Methods.Count; i++) methods.Add(dispatcher.Methods[i]);

        var reply = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["version"] = ProtocolLimits.Version,
            ["generation"] = generation,
            ["pid"] = Process.GetCurrentProcess().Id,
            ["runtime"] = RuntimeInformation.FrameworkDescription.Trim(),
            ["platform"] = RuntimeInformation.OSDescription.Trim(),
            ["arch"] = Environment.Is64BitProcess ? "x64" : "x86",
            ["maxFrameBytes"] = ProtocolLimits.RequestBody,
            ["methods"] = methods
        };
        outbound.Control(Frames.Encode(FrameKind.Hello, 0, 0, MsgPackWriter.EncodeControl(reply)), bypassBackpressure: true);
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
                    Respond(header.Id, Error("TOO_LARGE", "The request is too large for the Windows SSIS host (limit 4 MB)."), sensitive: false);
                    return null;
                }
                return Request(header, frame.Body);
            case FrameKind.Cancel:
                if (header.Arg < 1 || header.Arg > 4)
                    return Fatal("PROTOCOL_ERROR", "Invalid CANCEL reason.", ExitProtocolError, "cancel reason");
                if (contexts.TryGetValue(header.Id, out var cancelled))
                    cancelled.Cancel((CancelReason)header.Arg, offThread: true);
                return null;
            case FrameKind.Credit:
                if (header.Arg < 1 || header.Arg > 16 * 1024 * 1024)
                    return Fatal("PROTOCOL_ERROR", "Invalid CREDIT.", ExitProtocolError, "credit");
                if (header.Id != 0 && contexts.TryGetValue(header.Id, out var credited))
                    credited.AddCredit(header.Arg);
                return null;
            case FrameKind.Ping:
                if (header.Id != 0)
                    return Fatal("PROTOCOL_ERROR", "PING must have id 0.", ExitProtocolError, "ping id");
                // Answered immediately on the dedicated MTA reader thread via high-priority heartbeat lane
                // so modal WinForms dialogs or 32 MiB event bursts never starve heartbeats.
                outbound.Heartbeat(Frames.Encode(FrameKind.Pong, 0, header.Arg, Array.Empty<byte>()));
                return null;
            default:
                return Fatal("PROTOCOL_ERROR", "Unexpected " + header.Kind + " frame.", ExitProtocolError, "unexpected " + header.Kind);
        }
    }

    private int? Request(FrameHeader header, byte[] body)
    {
        string method;
        int start, length;
        ulong initialCredit;
        try { (method, start, length, initialCredit) = Envelope(body); }
        catch (ProtocolException error)
        {
            SecureBuffer.Zero(body);
            return Fatal("PROTOCOL_ERROR", "Invalid request envelope (" + error.Code + ").", ExitProtocolError, "envelope " + error.Code);
        }
        if (header.Id == 0 || contexts.ContainsKey(header.Id))
        {
            SecureBuffer.Zero(body);
            return Fatal("PROTOCOL_ERROR", "Invalid request id.", ExitProtocolError, "request id");
        }
        if (start < 0)
        {
            SecureBuffer.Zero(body);
            Respond(header.Id, Error("INVALID_PARAMS", "Invalid request parameters."), sensitive: false);
            return null;
        }
        if (contexts.Count >= options.MaxInFlight)
        {
            if (dispatcher!.IsSensitiveRequest(method)) SecureBuffer.Zero(body);
            Respond(header.Id, Error("BUSY", "The Windows SSIS host is busy. Retry after a running operation finishes."), sensitive: false);
            return null;
        }
        var context = new RequestContext(header.Id, method, header.Arg, Cancelled, SendEvent, initialCredit);
        contexts[header.Id] = context;
        var task = Task.Run(() => HandleAsync(context, body, start, length));
        work[task] = 0;
        _ = task.ContinueWith(done => work.TryRemove(done, out _), TaskScheduler.Default);
        return null;
    }

    private static (string Method, int Start, int Length, ulong InitialCredit) Envelope(byte[] body)
    {
        var reader = new MsgPackReader(body);
        var count = reader.ReadMapHeader();
        if (count < 2 || count > 3) throw new ProtocolException("ENVELOPE", 0);
        string? method = null;
        var start = -1;
        var length = 0;
        var hasCredit = false;
        ulong initialCredit = 0;
        for (var i = 0; i < count; i++)
        {
            var at = reader.Consumed;
            var key = reader.ReadString(MsgPackReader.MaxKeyBytes);
            if (key == "method" && method is null)
            {
                var name = reader.ReadString(MaxMethodBytes);
                if (name.Length == 0) throw new ProtocolException("ENVELOPE", at);
                method = name;
            }
            else if (key == "params" && start < 0)
            {
                if (reader.PeekType() != MsgPackType.Map) throw new ProtocolException("ENVELOPE", at);
                start = reader.Consumed;
                try { reader.Skip(); }
                catch (ProtocolException) { return (method ?? "", -1, 0, 0); }
                length = reader.Consumed - start;
            }
            else if (key == "credit" && !hasCredit)
            {
                var value = reader.ReadUInt64();
                if (value < 64 * 1024 || value > 16 * 1024 * 1024) throw new ProtocolException("ENVELOPE", at);
                hasCredit = true;
                initialCredit = value;
            }
            else throw new ProtocolException("ENVELOPE", at);
        }
        if (method is null || start < 0) throw new ProtocolException("ENVELOPE", 0);
        if (reader.Remaining > 0) throw new ProtocolException("TRAILING", reader.Consumed);
        return (method, start, length, initialCredit);
    }

    private async Task HandleAsync(RequestContext context, byte[] body, int start, int length)
    {
        var sensitiveRequest = dispatcher!.IsSensitiveRequest(context.Method);
        var sensitiveResponse = dispatcher!.IsSensitiveResponse(context.Method);
        try
        {
            IReadOnlyDictionary<string, object?> parameters;
            try
            {
                var parsed = MsgPackReader.DecodeControl(body, start, length);
                if (parsed is not Dictionary<string, object?> map)
                    throw new RequestException("INVALID_PARAMS", "Invalid request parameters.");
                parameters = map;
            }
            catch (ProtocolException)
            {
                throw new RequestException("INVALID_PARAMS", "Invalid request parameters.");
            }
            finally
            {
                if (sensitiveRequest) SecureBuffer.Zero(body);
            }

            var result = await dispatcher.DispatchAsync(context.Method, parameters, context).ConfigureAwait(false);
            var answer = Result(result, sensitiveResponse);
            if (!context.TrySettleAndExecute(() => Respond(context.Id, answer, sensitiveResponse)) && sensitiveResponse)
                SecureBuffer.Zero(answer);
        }
        catch (Exception error)
        {
            Respond(context, Failure(context, error));
        }
        finally
        {
            contexts.TryRemove(context.Id, out _);
            context.Dispose();
        }
    }

    private void Cancelled(RequestContext context)
    {
        Respond(context, CancelledError(context));
    }

    private static byte[] CancelledError(RequestContext context) => context.Reason == CancelReason.Expired
        ? Error("TIMEOUT", "The operation exceeded its time limit of " + (((long)context.DeadlineMs + 999) / 1000) + " seconds.")
        : Error("CANCELLED", "The operation was cancelled.");

    private static byte[] Failure(RequestContext context, Exception error)
    {
        if (context.Token.IsCancellationRequested && error is OperationCanceledException)
            return CancelledError(context);
        if (error is RequestException request)
            return Error(request.Code, request.Message);
        if (error is OperationCanceledException)
            return Error("TIMEOUT", "The operation exceeded its time limit.");
        return Error("BACKEND_ERROR", "The Windows SSIS host operation failed (" + error.GetType().Name + ").");
    }

    private byte[] Result(object result, bool sensitive)
    {
        using var writer = new MsgPackWriter(256, sensitive);
        writer.WriteMapHeader(1);
        writer.WriteString("result");
        writer.WriteValue(result, depth: 1);
        if (writer.Length > responseLimit)
            throw new RequestException("RESPONSE_TOO_LARGE", "The Windows SSIS host result is too large to return (limit 16 MB).");
        return writer.ToArray();
    }

    private static byte[] Error(string code, string message)
    {
        using var writer = new MsgPackWriter(128);
        writer.WriteMapHeader(1);
        writer.WriteString("error");
        writer.WriteMapHeader(2);
        writer.WriteString("code");
        writer.WriteString(code);
        writer.WriteString("message");
        writer.WriteString(message.Length > MaxErrorCharacters ? message.Substring(0, MaxErrorCharacters) : message);
        return writer.ToArray();
    }

    private void Respond(RequestContext context, byte[] body)
    {
        context.TrySettleAndExecute(() => Respond(context.Id, body, sensitive: false));
    }

    private void Respond(uint id, byte[] body, bool sensitive)
    {
        var frame = Frames.Encode(FrameKind.Response, id, 0, body);
        if (sensitive) SecureBuffer.Zero(body);
        outbound.Control(frame, droppable: false, sensitive: sensitive, bypassBackpressure: true);
    }

    private bool SendEvent(RequestContext context, object value, bool droppable, bool sensitive)
    {
        if (!Volatile.Read(ref helloSent) || Volatile.Read(ref exitCode) >= 0) return false;
        byte[] body;
        try
        {
            using var writer = new MsgPackWriter(256, sensitive);
            writer.WriteValue(value, depth: 0);
            body = writer.ToArray();
        }
        catch (InvalidOperationException)
        {
            return false;
        }
        var maxBody = droppable ? ProtocolLimits.EventBody : ProtocolLimits.EssentialEventBody;
        if (body.Length > maxBody)
        {
            if (sensitive) SecureBuffer.Zero(body);
            return false;
        }
        var frame = Frames.Encode(FrameKind.Event, context.Id, 0, body);
        if (sensitive) SecureBuffer.Zero(body);
        if (context.HasCreditWindow && !context.TryConsumeCredit(frame.Length, waitForCredit: !droppable))
        {
            if (sensitive) SecureBuffer.Zero(frame);
            return false;
        }
        if (!droppable && !outbound.WaitForControlCapacity(frame.Length, context.Token, () => context.IsSettled || context.Reason != CancelReason.None))
        {
            if (sensitive) SecureBuffer.Zero(frame);
            return false;
        }
        var enqueued = context.TryExecuteIfUnsettled(() => outbound.Control(frame, droppable: droppable, sensitive: sensitive, bypassBackpressure: !droppable));
        if (!enqueued && sensitive)
            SecureBuffer.Zero(frame);
        return enqueued;
    }

    private int Fatal(string code, string message, int exit, string? diagnostic, bool supported = false)
    {
        if (diagnostic is not null) options.Diagnostic("varia-ssishost: " + diagnostic);
        using var writer = new MsgPackWriter(128);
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
        outbound.Control(Frames.Encode(FrameKind.GoAway, 0, 0, writer.ToArray()), bypassBackpressure: true);
        // Zero any staged sensitive buffers before abnormal exit.
        try { dispatcher?.Dispose(); } catch { }
        return Terminate(exit);
    }

    private int Shutdown()
    {
        if (Volatile.Read(ref exitCode) >= 0) return exitCode;
        foreach (var context in contexts.Values)
            context.Cancel(CancelReason.Shutdown, offThread: true);
        try { dispatcher?.CancelAll(); } catch { }
        try
        {
            var running = new List<Task>(work.Keys).ToArray();
            if (running.Length > 0) Task.WaitAll(running, options.DrainTimeout);
        }
        catch (AggregateException) { }
        var disposed = Task.Run(() => dispatcher?.Dispose());
        try { disposed.Wait(options.DrainTimeout); } catch (AggregateException) { }
        return Terminate(0);
    }

    private int Terminate(int code)
    {
        if (Interlocked.CompareExchange(ref exitCode, code, -1) != -1) return exitCode;
        outbound.Complete(TimeSpan.FromSeconds(1));
        options.Exit(code);
        return code;
    }

    private static bool TryToInt64(object? value, out long result)
    {
        if (value is long l) { result = l; return true; }
        if (value is int i) { result = i; return true; }
        result = 0;
        return false;
    }
}
