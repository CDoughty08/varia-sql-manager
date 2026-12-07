using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace Varia.Ssis.ScriptSdk;

/// <summary>
/// Handles <c>--wait-for-debugger</c> startup coordination for Tier B (modern .NET) Script Proxy workers,
/// emitting a structured JSON PID payload so Varia SSIS Studio / Rider / VS Code / Visual Studio can attach cleanly.
/// </summary>
public static class DebuggerWaitHost
{
    /// <summary>Environment variable carrying the CSPRNG pipe name from the parent shim (NEVER passed via CLI args).</summary>
    public const string PipeNameEnvVar = "VARIA_SSIS_PROXY_PIPE";

    /// <summary>Environment variable carrying the parent shim process ID for orphan-prevention watchdog checks.</summary>
    public const string ParentPidEnvVar = "VARIA_SSIS_PROXY_PARENT_PID";

    /// <summary>Command-line switch requesting debugger wait before executing user script code.</summary>
    public const string WaitForDebuggerArg = "--wait-for-debugger";

    /// <summary>Formats the structured JSON debugger-wait announcement payload for the current process.</summary>
    public static string FormatAnnouncement(int pid, string role = "scriptProxy") =>
        JsonSerializer.Serialize(new { type = "debuggerWait", pid, role });

    /// <summary>
    /// If <paramref name="args"/> includes <c>--wait-for-debugger</c>, announces the worker PID to <paramref name="statusWriter"/>
    /// (and optionally <paramref name="pipeStream"/>) and waits until a debugger attaches, <paramref name="timeout"/> elapses,
    /// or <paramref name="cancellationToken"/> is cancelled.
    /// </summary>
    public static async Task<bool> WaitIfRequestedAsync(
        IReadOnlyList<string> args,
        TextWriter? statusWriter = null,
        Stream? pipeStream = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        var requested = args.Any(a => string.Equals(a, WaitForDebuggerArg, StringComparison.OrdinalIgnoreCase));
        if (!requested)
        {
            return false;
        }

        var pid = Environment.ProcessId;
        var announcement = FormatAnnouncement(pid);
        (statusWriter ?? Console.Error).WriteLine(announcement);
        await (statusWriter ?? Console.Error).FlushAsync(cancellationToken).ConfigureAwait(false);

        if (pipeStream is not null)
        {
            var bytes = Encoding.UTF8.GetBytes(announcement);
            await SsisBatchCodec.WriteFrameAsync(pipeStream, ProxyMessageKind.DebuggerWait, bytes, cancellationToken: cancellationToken).ConfigureAwait(false);
        }

        var limit = timeout ?? TimeSpan.FromMinutes(5);
        var deadline = Stopwatch.StartNew();
        while (!Debugger.IsAttached && deadline.Elapsed < limit)
        {
            cancellationToken.ThrowIfCancellationRequested();
            await Task.Delay(50, cancellationToken).ConfigureAwait(false);
        }

        return Debugger.IsAttached;
    }
}

/// <summary>
/// Out-of-process modern .NET worker host that connects to the parent <c>net472</c> <c>ScriptProxyShim</c>
/// over its secured Named Pipe (<see cref="TokenImpersonationLevel.None"/>, pipe name supplied exclusively via
/// environment variable or stdin — never CLI args), watches parent process liveness, and dispatches
/// <see cref="VariaScriptTask"/> or Data Flow component batches.
/// </summary>
public static class ProxyWorkerHost
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
    };

    /// <summary>
    /// Reads the CSPRNG pipe name exclusively from <see cref="DebuggerWaitHost.PipeNameEnvVar"/> or a single stdin line
    /// (never from command-line arguments, which are visible in OS process listings).
    /// </summary>
    public static string ResolvePipeName(TextReader? stdin = null)
    {
        var fromEnv = Environment.GetEnvironmentVariable(DebuggerWaitHost.PipeNameEnvVar)?.Trim();
        if (!string.IsNullOrEmpty(fromEnv))
        {
            return fromEnv;
        }

        var line = (stdin ?? Console.In).ReadLine()?.Trim();
        if (!string.IsNullOrEmpty(line))
        {
            return line;
        }

        throw new InvalidOperationException(
            $"Named pipe name was not supplied via {DebuggerWaitHost.PipeNameEnvVar} or stdin.");
    }

    /// <summary>
    /// Connects to the parent shim's secured local Named Pipe with <see cref="TokenImpersonationLevel.None"/>.
    /// </summary>
    public static async Task<NamedPipeClientStream> ConnectClientAsync(
        string pipeName,
        int connectTimeoutMs = 15_000,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(pipeName);
        var client = new NamedPipeClientStream(
            serverName: ".",
            pipeName: pipeName,
            direction: PipeDirection.InOut,
            options: PipeOptions.Asynchronous,
            impersonationLevel: TokenImpersonationLevel.None);
        try
        {
            await client.ConnectAsync(connectTimeoutMs, cancellationToken).ConfigureAwait(false);
            return client;
        }
        catch
        {
            await client.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    /// <summary>Runs a Tier B <see cref="VariaScriptTask"/> worker process against the parent secured Named Pipe.</summary>
    public static async Task<int> RunTaskAsync(
        VariaScriptTask task,
        string[] args,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(task);
        var pipeName = ResolvePipeName();
        using var parentWatchdogCts = CreateParentWatchdog(cancellationToken);
        await using var pipe = await ConnectClientAsync(pipeName, cancellationToken: parentWatchdogCts.Token).ConfigureAwait(false);
        return await RunTaskOverStreamAsync(task, pipe, args, parentWatchdogCts.Token).ConfigureAwait(false);
    }

    /// <summary>Runs a Tier B <see cref="VariaScriptTask"/> over any bidirectional <see cref="Stream"/> (pipe or in-memory test stream).</summary>
    public static async Task<int> RunTaskOverStreamAsync(
        VariaScriptTask task,
        Stream stream,
        string[] args,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(task);
        ArgumentNullException.ThrowIfNull(stream);

        await DebuggerWaitHost.WaitIfRequestedAsync(args, pipeStream: stream, cancellationToken: cancellationToken).ConfigureAwait(false);

        while (!cancellationToken.IsCancellationRequested)
        {
            var frame = await SsisBatchCodec.ReadFrameAsync(stream, cancellationToken).ConfigureAwait(false);
            if (frame is null)
            {
                return 0;
            }

            var (kind, _, payload) = frame.Value;
            switch (kind)
            {
                case ProxyMessageKind.Hello:
                {
                    var ack = JsonSerializer.SerializeToUtf8Bytes(new { pid = Environment.ProcessId, protocolVersion = SsisBatchCodec.ProtocolVersion }, JsonOptions);
                    await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.HelloAck, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    break;
                }
                case ProxyMessageKind.ExecuteTask:
                {
                    var req = JsonSerializer.Deserialize<TaskExecuteWireRequest>(payload, JsonOptions)
                        ?? new TaskExecuteWireRequest("ScriptTask", new Dictionary<string, JsonElement>(), [], []);
                    var vars = BuildVariableBag(req.Variables, req.ReadOnlyVariables);
                    var conns = BuildConnections(req.Connections);
                    var events = new BufferedSsisEventSink();
                    var context = new SsisTaskContext(req.TaskName ?? "ScriptTask", vars, events, conns, cancellationToken);

                    try
                    {
                        var result = await task.ExecuteAsync(context).ConfigureAwait(false);
                        var resp = JsonSerializer.SerializeToUtf8Bytes(new
                        {
                            result = (int)result,
                            modifiedVariables = vars.ModifiedValues,
                            events = events.Events,
                        }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.TaskResult, resp, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "TASK_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.Shutdown:
                    return 0;
                default:
                    await WriteErrorFrameAsync(stream, "UNEXPECTED_FRAME", $"Unexpected frame kind '{kind}' for Script Task worker.", cancellationToken).ConfigureAwait(false);
                    break;
            }
        }

        return 0;
    }

    /// <summary>Runs a Tier B <see cref="VariaTransformComponent{TRow}"/> over the secured Named Pipe.</summary>
    public static async Task<int> RunTransformAsync<TRow>(
        VariaTransformComponent<TRow> component,
        string[] args,
        CancellationToken cancellationToken = default)
        where TRow : SsisRow, new()
    {
        ArgumentNullException.ThrowIfNull(component);
        var pipeName = ResolvePipeName();
        using var parentWatchdogCts = CreateParentWatchdog(cancellationToken);
        await using var pipe = await ConnectClientAsync(pipeName, cancellationToken: parentWatchdogCts.Token).ConfigureAwait(false);
        return await RunTransformOverStreamAsync(component, pipe, args, parentWatchdogCts.Token).ConfigureAwait(false);
    }

    /// <summary>Runs a Tier B <see cref="VariaTransformComponent{TRow}"/> over any bidirectional <see cref="Stream"/>.</summary>
    public static async Task<int> RunTransformOverStreamAsync<TRow>(
        VariaTransformComponent<TRow> component,
        Stream stream,
        string[] args,
        CancellationToken cancellationToken = default)
        where TRow : SsisRow, new()
    {
        ArgumentNullException.ThrowIfNull(component);
        ArgumentNullException.ThrowIfNull(stream);

        await DebuggerWaitHost.WaitIfRequestedAsync(args, pipeStream: stream, cancellationToken: cancellationToken).ConfigureAwait(false);

        SsisComponentContext? context = null;
        BufferedSsisEventSink? events = null;
        SsisVariableBag? vars = null;
        var isAsyncOutput = false;

        while (!cancellationToken.IsCancellationRequested)
        {
            var frame = await SsisBatchCodec.ReadFrameAsync(stream, cancellationToken).ConfigureAwait(false);
            if (frame is null)
            {
                return 0;
            }

            var (kind, _, payload) = frame.Value;
            switch (kind)
            {
                case ProxyMessageKind.Hello:
                {
                    var ack = JsonSerializer.SerializeToUtf8Bytes(new { pid = Environment.ProcessId, protocolVersion = SsisBatchCodec.ProtocolVersion }, JsonOptions);
                    await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.HelloAck, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    break;
                }
                case ProxyMessageKind.ComponentPreExecute:
                {
                    var req = JsonSerializer.Deserialize<ComponentPreExecuteWireRequest>(payload, JsonOptions)
                        ?? new ComponentPreExecuteWireRequest("ScriptComponent", [], [], new Dictionary<string, JsonElement>(), [], [], false, SsisBatchCodec.DefaultBatchSize);
                    vars = BuildVariableBag(req.Variables, req.ReadOnlyVariables);
                    events = new BufferedSsisEventSink();
                    isAsyncOutput = req.IsAsynchronousOutput;
                    context = new SsisComponentContext(
                        req.ComponentName ?? "ScriptComponent",
                        vars,
                        events,
                        req.InputColumns ?? [],
                        req.OutputColumns ?? req.InputColumns ?? [],
                        BuildConnections(req.Connections),
                        req.BatchSize > 0 ? req.BatchSize : SsisBatchCodec.DefaultBatchSize,
                        cancellationToken);
                    try
                    {
                        component.PreExecute(context);
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new { events = events.DrainEvents(), modifiedVariables = vars.ModifiedValues }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        context = null;
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.BatchInput:
                {
                    if (context is null)
                    {
                        await WriteErrorFrameAsync(stream, "NOT_INITIALIZED", "Received BatchInput before ComponentPreExecute.", cancellationToken).ConfigureAwait(false);
                        break;
                    }

                    try
                    {
                        var (schema, rows, endOfRowset) = SsisBatchCodec.DecodeBatchTyped<TRow>(payload);
                        VariaOutputBuffer<TRow>? asyncBuffer = isAsyncOutput
                            ? new VariaOutputBuffer<TRow>(
                                context.OutputColumns,
                                maxRowsPerBatch: context.BatchSize,
                                flushBatch: batch =>
                                {
                                    var encoded = SsisBatchCodec.EncodeBatch(context.OutputColumns, batch.Cast<SsisRow>().ToArray(), endOfRowset: false);
                                    SsisBatchCodec.WriteFrame(stream, ProxyMessageKind.BatchOutput, encoded, flags: SsisBatchCodec.FrameFlagMoreFrames);
                                })
                            : null;

                        component.ProcessBatch(rows, asyncBuffer, context);

                        if (asyncBuffer is not null)
                        {
                            // Always emit a terminal BatchOutput frame (flags == 0) to close the multi-frame sequence
                            // for this BatchInput, even if all rows were already flushed via intermediate frames.
                            var outBytes = SsisBatchCodec.EncodeBatch(context.OutputColumns, asyncBuffer.Rows.Cast<SsisRow>().ToArray(), endOfRowset);
                            await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.BatchOutput, outBytes, flags: 0, cancellationToken: cancellationToken).ConfigureAwait(false);
                        }
                        else
                        {
                            var outBytes = SsisBatchCodec.EncodeBatch(schema, rows.Cast<SsisRow>().ToArray(), endOfRowset);
                            await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.BatchOutput, outBytes, cancellationToken: cancellationToken).ConfigureAwait(false);
                        }
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.ComponentPostExecute:
                {
                    try
                    {
                        if (context is not null)
                        {
                            component.PostExecute(context);
                        }
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new
                        {
                            events = events?.DrainEvents() ?? [],
                            modifiedVariables = vars?.ModifiedValues ?? new Dictionary<string, object?>(),
                        }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.Shutdown:
                    return 0;
                default:
                    await WriteErrorFrameAsync(stream, "UNEXPECTED_FRAME", $"Unexpected frame kind '{kind}' for Transform worker.", cancellationToken).ConfigureAwait(false);
                    break;
            }
        }

        return 0;
    }

    /// <summary>Runs a Tier B <see cref="VariaSourceComponent{TRow}"/> over the secured Named Pipe.</summary>
    public static async Task<int> RunSourceAsync<TRow>(
        VariaSourceComponent<TRow> component,
        string[] args,
        CancellationToken cancellationToken = default)
        where TRow : SsisRow, new()
    {
        ArgumentNullException.ThrowIfNull(component);
        var pipeName = ResolvePipeName();
        using var parentWatchdogCts = CreateParentWatchdog(cancellationToken);
        await using var pipe = await ConnectClientAsync(pipeName, cancellationToken: parentWatchdogCts.Token).ConfigureAwait(false);
        return await RunSourceOverStreamAsync(component, pipe, args, parentWatchdogCts.Token).ConfigureAwait(false);
    }

    /// <summary>Runs a Tier B <see cref="VariaSourceComponent{TRow}"/> over any bidirectional <see cref="Stream"/>.</summary>
    public static async Task<int> RunSourceOverStreamAsync<TRow>(
        VariaSourceComponent<TRow> component,
        Stream stream,
        string[] args,
        CancellationToken cancellationToken = default)
        where TRow : SsisRow, new()
    {
        ArgumentNullException.ThrowIfNull(component);
        ArgumentNullException.ThrowIfNull(stream);

        await DebuggerWaitHost.WaitIfRequestedAsync(args, pipeStream: stream, cancellationToken: cancellationToken).ConfigureAwait(false);

        SsisComponentContext? context = null;
        BufferedSsisEventSink? events = null;
        SsisVariableBag? vars = null;

        while (!cancellationToken.IsCancellationRequested)
        {
            var frame = await SsisBatchCodec.ReadFrameAsync(stream, cancellationToken).ConfigureAwait(false);
            if (frame is null) return 0;

            var (kind, _, payload) = frame.Value;
            switch (kind)
            {
                case ProxyMessageKind.Hello:
                {
                    var ack = JsonSerializer.SerializeToUtf8Bytes(new { pid = Environment.ProcessId, protocolVersion = SsisBatchCodec.ProtocolVersion }, JsonOptions);
                    await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.HelloAck, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    break;
                }
                case ProxyMessageKind.ComponentPreExecute:
                {
                    var req = JsonSerializer.Deserialize<ComponentPreExecuteWireRequest>(payload, JsonOptions)
                        ?? new ComponentPreExecuteWireRequest("SourceComponent", [], [], new Dictionary<string, JsonElement>(), [], [], true, SsisBatchCodec.DefaultBatchSize);
                    vars = BuildVariableBag(req.Variables, req.ReadOnlyVariables);
                    events = new BufferedSsisEventSink();
                    context = new SsisComponentContext(
                        req.ComponentName ?? "SourceComponent",
                        vars,
                        events,
                        [],
                        req.OutputColumns ?? [],
                        BuildConnections(req.Connections),
                        req.BatchSize > 0 ? req.BatchSize : SsisBatchCodec.DefaultBatchSize,
                        cancellationToken);
                    try
                    {
                        component.PreExecute(context);
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new { events = events.DrainEvents(), modifiedVariables = vars.ModifiedValues }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        context = null;
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.SourcePull:
                {
                    if (context is null)
                    {
                        await WriteErrorFrameAsync(stream, "NOT_INITIALIZED", "Received SourcePull before ComponentPreExecute.", cancellationToken).ConfigureAwait(false);
                        break;
                    }

                    try
                    {
                        var outputBuffer = new VariaOutputBuffer<TRow>(
                            context.OutputColumns,
                            maxRowsPerBatch: context.BatchSize,
                            flushBatch: batch =>
                            {
                                var encoded = SsisBatchCodec.EncodeBatch(context.OutputColumns, batch.Cast<SsisRow>().ToArray(), endOfRowset: false);
                                SsisBatchCodec.WriteFrame(stream, ProxyMessageKind.BatchOutput, encoded);
                            });

                        component.CreateNewOutputRows(outputBuffer, context);
                        if (!outputBuffer.EndOfRowset)
                        {
                            outputBuffer.SetEndOfRowset();
                        }

                        // Send terminal empty batch with endOfRowset=true to signal source completion cleanly.
                        var terminal = SsisBatchCodec.EncodeBatch(context.OutputColumns, [], endOfRowset: true);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.BatchOutput, terminal, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.ComponentPostExecute:
                {
                    try
                    {
                        if (context is not null) component.PostExecute(context);
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new
                        {
                            events = events?.DrainEvents() ?? [],
                            modifiedVariables = vars?.ModifiedValues ?? new Dictionary<string, object?>(),
                        }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.Shutdown:
                    return 0;
                default:
                    await WriteErrorFrameAsync(stream, "UNEXPECTED_FRAME", $"Unexpected frame kind '{kind}' for Source worker.", cancellationToken).ConfigureAwait(false);
                    break;
            }
        }

        return 0;
    }

    /// <summary>Runs a Tier B <see cref="VariaDestinationComponent{TRow}"/> over the secured Named Pipe.</summary>
    public static async Task<int> RunDestinationAsync<TRow>(
        VariaDestinationComponent<TRow> component,
        string[] args,
        CancellationToken cancellationToken = default)
        where TRow : SsisRow, new()
    {
        ArgumentNullException.ThrowIfNull(component);
        var pipeName = ResolvePipeName();
        using var parentWatchdogCts = CreateParentWatchdog(cancellationToken);
        await using var pipe = await ConnectClientAsync(pipeName, cancellationToken: parentWatchdogCts.Token).ConfigureAwait(false);
        return await RunDestinationOverStreamAsync(component, pipe, args, parentWatchdogCts.Token).ConfigureAwait(false);
    }

    /// <summary>Runs a Tier B <see cref="VariaDestinationComponent{TRow}"/> over any bidirectional <see cref="Stream"/>.</summary>
    public static async Task<int> RunDestinationOverStreamAsync<TRow>(
        VariaDestinationComponent<TRow> component,
        Stream stream,
        string[] args,
        CancellationToken cancellationToken = default)
        where TRow : SsisRow, new()
    {
        ArgumentNullException.ThrowIfNull(component);
        ArgumentNullException.ThrowIfNull(stream);

        await DebuggerWaitHost.WaitIfRequestedAsync(args, pipeStream: stream, cancellationToken: cancellationToken).ConfigureAwait(false);

        SsisComponentContext? context = null;
        BufferedSsisEventSink? events = null;
        SsisVariableBag? vars = null;

        while (!cancellationToken.IsCancellationRequested)
        {
            var frame = await SsisBatchCodec.ReadFrameAsync(stream, cancellationToken).ConfigureAwait(false);
            if (frame is null) return 0;

            var (kind, _, payload) = frame.Value;
            switch (kind)
            {
                case ProxyMessageKind.Hello:
                {
                    var ack = JsonSerializer.SerializeToUtf8Bytes(new { pid = Environment.ProcessId, protocolVersion = SsisBatchCodec.ProtocolVersion }, JsonOptions);
                    await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.HelloAck, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    break;
                }
                case ProxyMessageKind.ComponentPreExecute:
                {
                    var req = JsonSerializer.Deserialize<ComponentPreExecuteWireRequest>(payload, JsonOptions)
                        ?? new ComponentPreExecuteWireRequest("DestinationComponent", [], [], new Dictionary<string, JsonElement>(), [], [], false, SsisBatchCodec.DefaultBatchSize);
                    vars = BuildVariableBag(req.Variables, req.ReadOnlyVariables);
                    events = new BufferedSsisEventSink();
                    context = new SsisComponentContext(
                        req.ComponentName ?? "DestinationComponent",
                        vars,
                        events,
                        req.InputColumns ?? [],
                        [],
                        BuildConnections(req.Connections),
                        req.BatchSize > 0 ? req.BatchSize : SsisBatchCodec.DefaultBatchSize,
                        cancellationToken);
                    try
                    {
                        component.PreExecute(context);
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new { events = events.DrainEvents(), modifiedVariables = vars.ModifiedValues }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        context = null;
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.BatchInput:
                {
                    if (context is null)
                    {
                        await WriteErrorFrameAsync(stream, "NOT_INITIALIZED", "Received BatchInput before ComponentPreExecute.", cancellationToken).ConfigureAwait(false);
                        break;
                    }

                    try
                    {
                        var (_, rows, _) = SsisBatchCodec.DecodeBatchTyped<TRow>(payload);
                        component.ProcessBatch(rows, context);
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new { processedRows = rows.Count }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.ComponentPostExecute:
                {
                    try
                    {
                        if (context is not null) component.PostExecute(context);
                        var ack = JsonSerializer.SerializeToUtf8Bytes(new
                        {
                            events = events?.DrainEvents() ?? [],
                            modifiedVariables = vars?.ModifiedValues ?? new Dictionary<string, object?>(),
                        }, JsonOptions);
                        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Ack, ack, cancellationToken: cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        await WriteErrorFrameAsync(stream, "COMPONENT_EXCEPTION", ex.Message, cancellationToken).ConfigureAwait(false);
                    }
                    break;
                }
                case ProxyMessageKind.Shutdown:
                    return 0;
                default:
                    await WriteErrorFrameAsync(stream, "UNEXPECTED_FRAME", $"Unexpected frame kind '{kind}' for Destination worker.", cancellationToken).ConfigureAwait(false);
                    break;
            }
        }

        return 0;
    }

    private static CancellationTokenSource CreateParentWatchdog(CancellationToken outerToken)
    {
        var linked = CancellationTokenSource.CreateLinkedTokenSource(outerToken);
        var rawPid = Environment.GetEnvironmentVariable(DebuggerWaitHost.ParentPidEnvVar);
        if (int.TryParse(rawPid, out var parentPid) && parentPid > 0)
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    using var parent = Process.GetProcessById(parentPid);
                    await parent.WaitForExitAsync(linked.Token).ConfigureAwait(false);
                    await linked.CancelAsync().ConfigureAwait(false);
                }
                catch (ArgumentException)
                {
                    // Parent already exited.
                    await linked.CancelAsync().ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                }
                catch
                {
                    // Best-effort watchdog; Windows Job Object KILL_ON_JOB_CLOSE is the primary hard guarantee.
                }
            }, CancellationToken.None);
        }
        return linked;
    }

    private static async Task WriteErrorFrameAsync(Stream stream, string code, string message, CancellationToken ct)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new { code, message }, JsonOptions);
        await SsisBatchCodec.WriteFrameAsync(stream, ProxyMessageKind.Error, bytes, cancellationToken: ct).ConfigureAwait(false);
    }

    private static SsisVariableBag BuildVariableBag(
        Dictionary<string, JsonElement>? rawVars,
        List<string>? readOnlyNames)
    {
        var initial = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        if (rawVars is not null)
        {
            foreach (var pair in rawVars)
            {
                initial[pair.Key] = UnwrapJsonElement(pair.Value);
            }
        }
        return new SsisVariableBag(initial, readOnlyNames);
    }

    private static Dictionary<string, SsisConnectionDescriptor> BuildConnections(List<SsisConnectionDescriptor>? list)
    {
        var map = new Dictionary<string, SsisConnectionDescriptor>(StringComparer.OrdinalIgnoreCase);
        if (list is not null)
        {
            foreach (var item in list)
            {
                map[item.Name] = item;
            }
        }
        return map;
    }

    private static object? UnwrapJsonElement(JsonElement el) => el.ValueKind switch
    {
        JsonValueKind.Null or JsonValueKind.Undefined => null,
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        JsonValueKind.Number => el.TryGetInt64(out var i64) ? i64 : el.GetDouble(),
        JsonValueKind.String => el.GetString(),
        _ => el.GetRawText(),
    };

    private sealed record TaskExecuteWireRequest(
        string? TaskName,
        Dictionary<string, JsonElement>? Variables,
        List<string>? ReadOnlyVariables,
        List<SsisConnectionDescriptor>? Connections);

    private sealed record ComponentPreExecuteWireRequest(
        string? ComponentName,
        List<SsisColumnSchema>? InputColumns,
        List<SsisColumnSchema>? OutputColumns,
        Dictionary<string, JsonElement>? Variables,
        List<string>? ReadOnlyVariables,
        List<SsisConnectionDescriptor>? Connections,
        bool IsAsynchronousOutput,
        int BatchSize);
}
