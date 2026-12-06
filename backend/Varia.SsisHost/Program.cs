using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost;

internal static class Program
{
    public const string DefaultRemoteWinFormsPipeName = "Varia.SsisRemoteHost.RemoteWinForms";
    private const int MaxPipePayloadBytes = 16 * 1024 * 1024;
    private const int PipeConnectTimeoutMs = 10_000;

    public static int Main(string[] args)
    {
        if (TryParseRemoteWinFormsArgs(args, out var sessionId, out var pipeName, out var parseError))
        {
            if (parseError is not null)
            {
                Console.Error.WriteLine($"varia-ssishost: {parseError}");
                return 2;
            }
            return RunRemoteWinFormsSession(sessionId!, pipeName ?? DefaultRemoteWinFormsPipeName);
        }

        // Stdout carries Protocol v2 frames only: redirect Console.Out to stderr and detach Console.In before opening raw stdio.
        var input = Console.OpenStandardInput();
        var output = Console.OpenStandardOutput();
        Console.SetOut(Console.Error);
        Console.SetIn(TextReader.Null);

        using var sta = new StaDispatcher();
        var host = new ProtocolHost(input, output, () => new SsisHostDispatcher(staDispatcher: sta));
        AppDomain.CurrentDomain.UnhandledException += (_, exArgs) => host.Crash(exArgs.ExceptionObject);
        return host.Run();
    }

    internal static bool TryParseRemoteWinFormsArgs(
        string[]? args,
        out string? sessionId,
        out string? pipeName,
        out string? error)
    {
        sessionId = null;
        pipeName = null;
        error = null;
        if (args is null || args.Length == 0) return false;

        var sawFlag = false;
        for (var i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], "--remote-winforms-session", StringComparison.Ordinal))
            {
                sawFlag = true;
                if (i + 1 >= args.Length)
                {
                    error = "Missing value for --remote-winforms-session.";
                    return true;
                }
                sessionId = args[++i];
            }
            else if (string.Equals(args[i], "--pipe", StringComparison.Ordinal))
            {
                if (i + 1 >= args.Length)
                {
                    error = "Missing value for --pipe.";
                    return true;
                }
                pipeName = args[++i];
            }
        }

        if (!sawFlag) return false;

        if (!IsValidOpaqueToken(sessionId, 16, 128))
        {
            error = "Invalid --remote-winforms-session identifier.";
            return true;
        }
        if (pipeName is not null && !IsValidPipeName(pipeName))
        {
            error = "Invalid --pipe name.";
            return true;
        }
        return true;
    }

    internal static int RunRemoteWinFormsSession(
        string sessionId,
        string pipeName,
        Func<WinFormsOpenRequest, CancellationToken, Task<WinFormsOpenOutcome>>? customRunner = null)
    {
        using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        try
        {
            pipe.Connect(PipeConnectTimeoutMs);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"varia-ssishost: could not connect to RemoteApp session pipe ({ex.GetType().Name}).");
            return 1;
        }

        return ExecuteRemoteWinFormsHandoffAsync(pipe, sessionId, customRunner, CancellationToken.None)
            .GetAwaiter()
            .GetResult();
    }

    internal static async Task<int> ExecuteRemoteWinFormsHandoffAsync(
        Stream pipeStream,
        string sessionId,
        Func<WinFormsOpenRequest, CancellationToken, Task<WinFormsOpenOutcome>>? customRunner,
        CancellationToken ct)
    {
        if (pipeStream is null) throw new ArgumentNullException(nameof(pipeStream));
        if (!IsValidOpaqueToken(sessionId, 16, 128)) return 2;

        byte[]? claimBytes = null;
        byte[]? jobBytes = null;
        byte[]? responseBytes = null;
        try
        {
            // 1. Send opaque sessionId claim (zero secrets on command line; server verifies exact peer Windows user SID!).
            claimBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = sessionId
            }, sensitive: false);
            await WriteLengthPrefixedAsync(pipeStream, claimBytes, ct).ConfigureAwait(false);

            // 2. Receive job payload from Varia.SsisRemoteHost over ACL'd Named Pipe.
            jobBytes = await ReadLengthPrefixedAsync(pipeStream, MaxPipePayloadBytes, ct).ConfigureAwait(false);
            if (jobBytes is null) return 1;

            var jobObj = MsgPackReader.DecodeControl(jobBytes);
            SecureBuffer.Zero(jobBytes);
            jobBytes = null;

            if (jobObj is not Dictionary<string, object?> jobMap) return 1;
            if (!jobMap.TryGetValue("ok", out var okObj) || okObj is not true)
            {
                var errCode = jobMap.TryGetValue("code", out var c) ? c as string : "DENIED";
                Console.Error.WriteLine($"varia-ssishost: remote session rejected ({errCode}).");
                return 3;
            }

            var targetKind = jobMap.TryGetValue("targetKind", out var tk) ? tk as string : null;
            var targetBand = jobMap.TryGetValue("targetBand", out var tb) ? tb as string : null;
            var packageXml = jobMap.TryGetValue("packageXml", out var px) ? px as string : null;
            if (string.IsNullOrWhiteSpace(targetKind) || string.IsNullOrWhiteSpace(targetBand) || string.IsNullOrWhiteSpace(packageXml))
            {
                responseBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = false,
                    ["code"] = "INVALID_PARAMS",
                    ["message"] = "RemoteApp session job payload is incomplete."
                }, sensitive: false);
                await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
                return 2;
            }

            var request = new WinFormsOpenRequest(
                sessionId,
                targetKind!,
                targetBand!,
                packageXml!,
                jobMap.TryGetValue("taskId", out var tid) ? tid as string : null,
                jobMap.TryGetValue("taskRefId", out var tref) ? tref as string : null,
                jobMap.TryGetValue("taskName", out var tname) ? tname as string : null,
                jobMap.TryGetValue("componentId", out var cid) ? cid as string : null,
                jobMap.TryGetValue("componentName", out var cname) ? cname as string : null);

            WinFormsOpenOutcome outcome;
            try
            {
                if (customRunner is not null)
                {
                    outcome = await customRunner(request, ct).ConfigureAwait(false);
                }
                else
                {
                    using var sta = new StaDispatcher();
                    var locator = new WindowsManagedDtsLocator();
                    var loader = new RuntimeAssemblyLoader(locator);
                    var emitter = new DynamicAdapterEmitter();
                    var tracker = new WinFormsModalTracker();
                    var focus = new Win32WindowFocus();
                    var runner = new WinFormsEditorRunner(loader, emitter, sta, tracker, focus);
                    outcome = await runner.RunAsync(request, ct).ConfigureAwait(false);
                }
            }
            catch (RequestException reqEx)
            {
                responseBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = false,
                    ["code"] = reqEx.Code,
                    ["message"] = reqEx.Message
                }, sensitive: false);
                await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
                return 1;
            }
            catch (Exception ex)
            {
                responseBytes = EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = false,
                    ["code"] = "BACKEND_ERROR",
                    ["message"] = $"RemoteApp WinForms editor failed ({ex.GetType().Name})."
                }, sensitive: false);
                await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
                return 1;
            }

            // 3. Send mutated XML back over the Named Pipe and zero all sensitive wire buffers in finally.
            var reply = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["changed"] = outcome.Changed,
                ["cancelled"] = outcome.Cancelled,
                ["dialogResult"] = outcome.DialogResult
            };
            if (outcome.UpdatedXml is not null) reply["updatedXml"] = outcome.UpdatedXml;
            if (outcome.Warnings.Count > 0)
            {
                var list = new List<object?>(outcome.Warnings.Count);
                for (var i = 0; i < outcome.Warnings.Count; i++) list.Add(outcome.Warnings[i]);
                reply["warnings"] = list;
            }
            if (outcome.Errors.Count > 0)
            {
                var list = new List<object?>(outcome.Errors.Count);
                for (var i = 0; i < outcome.Errors.Count; i++) list.Add(outcome.Errors[i]);
                reply["errors"] = list;
            }

            responseBytes = EncodePipeMap(reply, sensitive: true);
            await WriteLengthPrefixedAsync(pipeStream, responseBytes, ct).ConfigureAwait(false);
            return 0;
        }
        finally
        {
            if (claimBytes is not null) SecureBuffer.Zero(claimBytes);
            if (jobBytes is not null) SecureBuffer.Zero(jobBytes);
            if (responseBytes is not null) SecureBuffer.Zero(responseBytes);
        }
    }

    internal static byte[] EncodePipeMap(Dictionary<string, object?> map, bool sensitive)
    {
        using var writer = new MsgPackWriter(256, sensitive);
        writer.WriteValue(map, depth: 0);
        return writer.ToArray();
    }

    internal static async Task WriteLengthPrefixedAsync(Stream stream, byte[] payload, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        FrameHeader.WriteUInt32LittleEndian(lenBuf, 0, (uint)payload.Length);
        await stream.WriteAsync(lenBuf, 0, 4, ct).ConfigureAwait(false);
        if (payload.Length > 0)
            await stream.WriteAsync(payload, 0, payload.Length, ct).ConfigureAwait(false);
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    internal static async Task<byte[]?> ReadLengthPrefixedAsync(Stream stream, int maxBytes, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        var readLen = await ReadExactOrEofAsync(stream, lenBuf, 4, ct).ConfigureAwait(false);
        if (readLen == 0) return null;
        if (readLen < 4) throw new IOException("Truncated Named Pipe length prefix.");
        var length = FrameHeader.ReadUInt32LittleEndian(lenBuf, 0);
        if (length == 0 || length > (uint)maxBytes)
            throw new IOException("Named Pipe payload length out of bounds.");
        var payload = new byte[length];
        var got = await ReadExactOrEofAsync(stream, payload, (int)length, ct).ConfigureAwait(false);
        if (got < (int)length)
        {
            SecureBuffer.Zero(payload);
            throw new IOException("Truncated Named Pipe payload.");
        }
        return payload;
    }

    private static async Task<int> ReadExactOrEofAsync(Stream stream, byte[] buffer, int count, CancellationToken ct)
    {
        var total = 0;
        while (total < count)
        {
            var n = await stream.ReadAsync(buffer, total, count - total, ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    private static bool IsValidOpaqueToken(string? value, int minLen, int maxLen)
    {
        if (string.IsNullOrEmpty(value) || value!.Length < minLen || value.Length > maxLen) return false;
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'))
                return false;
        }
        return true;
    }

    private static bool IsValidPipeName(string value)
    {
        if (value.Length == 0 || value.Length > 128) return false;
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_'))
                return false;
        }
        return true;
    }
}
