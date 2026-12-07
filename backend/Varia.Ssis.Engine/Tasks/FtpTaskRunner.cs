using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text;
using System.Text.RegularExpressions;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;

namespace Varia.Ssis.Engine.Tasks;

public sealed record FtpOperationRequest(
    string ServerName,
    int ServerPort,
    string Operation,
    string? LocalPath,
    string? RemotePath,
    bool OverwriteDestination,
    bool IsTransferAscii);

internal sealed record FtpConnectionSettings(
    string ServerName,
    int ServerPort,
    string UserName,
    string Password,
    bool UseFtps,
    bool ImplicitFtps,
    int TimeoutSeconds);

/// <summary>
/// Cross-platform native managed FTP / FTPS task runner using <see cref="TcpClient"/> and
/// <see cref="SslStream"/> (zero external dependencies):
/// - Supports <c>Send</c>, <c>Receive</c>, <c>DeleteRemote</c>, <c>DeleteLocal</c>,
///   <c>CreateLocalDirectory</c>, <c>RemoveLocalDirectory</c>, <c>CreateRemoteDirectory</c>,
///   and <c>RemoveRemoteDirectory</c>.
/// - Enforces <c>AllowedFileRoots</c> / <c>BaseDirectory</c> via <c>ResolveSafeEnginePath</c> on all local paths.
/// - Prevents FTP command injection (rejecting CR/LF/NUL in protocol arguments) and FTP PASV bounce SSRF
///   (always opening passive data channels to the control connection's peer IP address).
/// - Validates TLS certificates strictly for FTPS (explicit <c>AUTH TLS</c> and implicit port 990).
/// </summary>
public sealed class FtpTaskRunner : ISsisTaskRunner
{
    private const int DefaultTimeoutSeconds = 60;
    private const int MaxReplyLines = 128;
    private const int MaxReplyLineChars = 8192;

    private static readonly Regex PasvTupleRegex = new(
        @"\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex EpsvPortRegex = new(
        @"\(\|\|\|(\d{1,5})\|\)",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.FtpTask",
            "Microsoft.SqlServer.Dts.Tasks.FtpTask.FtpTask");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var ftpEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("FtpData", StringComparison.OrdinalIgnoreCase));
        if (ftpEl is null)
        {
            return SsisTaskExecutionOutcome.Failure($"FTP Task '{context.Executable.ObjectName}' is missing <FtpData>.");
        }

        var connRef = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "Connection", "ConnectionName")
            ?? TaskXmlHelper.GetAttr(ftpEl, "Connection");
        if (string.IsNullOrWhiteSpace(connRef))
        {
            return SsisTaskExecutionOutcome.Failure($"FTP Task '{context.Executable.ObjectName}' has no FTP connection configured.");
        }

        var resolvedConn = context.RuntimeState.Connections.Resolve(
            connRef,
            expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
        var settings = ParseFtpSettings(resolvedConn);
        if (string.IsNullOrWhiteSpace(settings.ServerName))
        {
            return SsisTaskExecutionOutcome.Failure($"FTP connection '{resolvedConn.Name}' has no ServerName configured.");
        }

        if (!string.IsNullOrEmpty(settings.Password))
        {
            context.RuntimeState.Telemetry.RegisterSecret(settings.Password);
        }

        var operation = (TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "Operation", "Operation")
            ?? TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "TaskOperationType", "TaskOperationType")
            ?? "Receive").Trim();
        var isLocalVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpEl, "IsLocalPathVariable"));
        var isRemoteVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpEl, "IsRemotePathVariable"));
        var rawLocal = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "LocalPath");
        var rawRemote = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "RemotePath");
        var overwrite = TaskXmlHelper.ParseBool(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, ftpEl, "OverwriteDestination"));
        var isAscii = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpEl, "IsTransferAscii"));

        var localPath = ResolvePathOrVariable(context, rawLocal, isLocalVar);
        var remotePath = ResolvePathOrVariable(context, rawRemote, isRemoteVar);

        var request = new FtpOperationRequest(settings.ServerName, settings.ServerPort, operation, localPath, remotePath, overwrite, isAscii);

        if (context.RuntimeState.Options.FtpTransportOverride is not null)
        {
            // Enforce AllowedFileRoots / BaseDirectory on local paths even when a custom transport override is injected.
            if (!string.IsNullOrWhiteSpace(localPath) && HasLocalRootPolicy(context))
            {
                _ = ValidateLocalPathOrWildcardParent(context, localPath, allowRoot: NormalizeOperation(operation) == "receive");
            }
            await context.RuntimeState.Options.FtpTransportOverride(request, cancellationToken).ConfigureAwait(false);
            return SsisTaskExecutionOutcome.Success();
        }

        var normalizedOp = NormalizeOperation(operation);

        // Local-only operations do not require opening a network connection.
        switch (normalizedOp)
        {
            case "deletelocal":
                ExecuteDeleteLocal(context, localPath);
                return SsisTaskExecutionOutcome.Success();
            case "createlocaldirectory":
                ExecuteCreateLocalDirectory(context, localPath);
                return SsisTaskExecutionOutcome.Success();
            case "removelocaldirectory":
                ExecuteRemoveLocalDirectory(context, localPath);
                return SsisTaskExecutionOutcome.Success();
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(settings.TimeoutSeconds));
        var ct = timeoutCts.Token;

        await using var client = await NativeFtpSession.ConnectAsync(settings, ct).ConfigureAwait(false);
        try
        {
            switch (normalizedOp)
            {
                case "send":
                    await ExecuteSendAsync(context, client, localPath, remotePath, isAscii, ct).ConfigureAwait(false);
                    break;
                case "receive":
                    await ExecuteReceiveAsync(context, client, localPath, remotePath, overwrite, isAscii, ct).ConfigureAwait(false);
                    break;
                case "deleteremote":
                    if (string.IsNullOrWhiteSpace(remotePath))
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires RemotePath for DeleteRemote.");
                    await client.DeleteFileAsync(remotePath!, ct).ConfigureAwait(false);
                    break;
                case "createremotedirectory":
                    if (string.IsNullOrWhiteSpace(remotePath))
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires RemotePath for CreateRemoteDirectory.");
                    await client.CreateDirectoryAsync(remotePath!, ct).ConfigureAwait(false);
                    break;
                case "removeremotedirectory":
                    if (string.IsNullOrWhiteSpace(remotePath))
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires RemotePath for RemoveRemoteDirectory.");
                    await client.RemoveDirectoryAsync(remotePath!, ct).ConfigureAwait(false);
                    break;
                default:
                    return SsisTaskExecutionOutcome.Failure($"FTP Task '{context.Executable.ObjectName}' has unsupported operation '{operation}'.");
            }
        }
        finally
        {
            await client.TryQuitAsync().ConfigureAwait(false);
        }

        return SsisTaskExecutionOutcome.Success();
    }

    private static bool HasLocalRootPolicy(SsisTaskExecutionContext context) =>
        !string.IsNullOrWhiteSpace(context.RuntimeState.Options.BaseDirectory)
        || (context.RuntimeState.Options.AllowedFileRoots is { Count: > 0 });

    private static string NormalizeOperation(string operation) => operation.Trim().ToLowerInvariant() switch
    {
        "send" or "sendfiles" or "0" => "send",
        "receive" or "receivefiles" or "1" => "receive",
        "createlocaldirectory" or "createlocaldir" or "2" => "createlocaldirectory",
        "createremotedirectory" or "createremotedir" or "3" => "createremotedirectory",
        "removelocaldirectory" or "removelocaldir" or "4" => "removelocaldirectory",
        "removeremotedirectory" or "removeremotedir" or "5" => "removeremotedirectory",
        "deletelocal" or "deletelocalfiles" or "6" => "deletelocal",
        "deleteremote" or "deleteremotefiles" or "7" => "deleteremote",
        var other => other,
    };

    private static string ValidateLocalPathOrWildcardParent(SsisTaskExecutionContext context, string rawPath, bool allowRoot)
    {
        if (rawPath.Contains('*') || rawPath.Contains('?'))
        {
            var dir = Path.GetDirectoryName(rawPath);
            if (string.IsNullOrWhiteSpace(dir)) dir = ".";
            return context.RuntimeState.ResolveSafeEnginePath(dir, $"FTP Task '{context.Executable.ObjectName}' local directory", allowRoot: true);
        }
        return context.RuntimeState.ResolveSafeEnginePath(rawPath, $"FTP Task '{context.Executable.ObjectName}' local path", allowRoot: allowRoot);
    }

    private static List<string> EnumerateSafeLocalFiles(SsisTaskExecutionContext context, string? localPath)
    {
        if (string.IsNullOrWhiteSpace(localPath))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires LocalPath.");
        }

        if (localPath.Contains('*') || localPath.Contains('?'))
        {
            var dir = Path.GetDirectoryName(localPath);
            var pattern = Path.GetFileName(localPath);
            if (string.IsNullOrWhiteSpace(dir)) dir = ".";
            var safeDir = context.RuntimeState.ResolveSafeEnginePath(dir, $"FTP Task '{context.Executable.ObjectName}' local directory", allowRoot: true);
            if (!Directory.Exists(safeDir))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' local directory '{safeDir}' does not exist.");
            }
            var files = new List<string>();
            foreach (var match in Directory.GetFiles(safeDir, pattern, SearchOption.TopDirectoryOnly))
            {
                files.Add(context.RuntimeState.ResolveSafeEnginePath(match, $"FTP Task '{context.Executable.ObjectName}' local file", allowRoot: false));
            }
            return files;
        }

        var safeFile = context.RuntimeState.ResolveSafeEnginePath(localPath, $"FTP Task '{context.Executable.ObjectName}' local file", allowRoot: false);
        if (!File.Exists(safeFile))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' local file '{safeFile}' does not exist.");
        }
        return [safeFile];
    }

    private static void ExecuteDeleteLocal(SsisTaskExecutionContext context, string? localPath)
    {
        var files = EnumerateSafeLocalFiles(context, localPath);
        foreach (var file in files)
        {
            File.Delete(file);
        }
    }

    private static void ExecuteCreateLocalDirectory(SsisTaskExecutionContext context, string? localPath)
    {
        if (string.IsNullOrWhiteSpace(localPath))
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires LocalPath for CreateLocalDirectory.");
        var safeDir = context.RuntimeState.ResolveSafeEnginePath(localPath, $"FTP Task '{context.Executable.ObjectName}' local directory", allowRoot: false);
        Directory.CreateDirectory(safeDir);
    }

    private static void ExecuteRemoveLocalDirectory(SsisTaskExecutionContext context, string? localPath)
    {
        if (string.IsNullOrWhiteSpace(localPath))
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires LocalPath for RemoveLocalDirectory.");
        var safeDir = context.RuntimeState.ResolveSafeEnginePath(localPath, $"FTP Task '{context.Executable.ObjectName}' local directory", allowRoot: false);
        if (Directory.Exists(safeDir))
        {
            Directory.Delete(safeDir, recursive: false);
        }
    }

    private static async Task ExecuteSendAsync(
        SsisTaskExecutionContext context,
        NativeFtpSession client,
        string? localPath,
        string? remotePath,
        bool isAscii,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(remotePath))
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires RemotePath for Send.");

        var files = EnumerateSafeLocalFiles(context, localPath);
        await client.SetTransferTypeAsync(isAscii, ct).ConfigureAwait(false);

        var remoteIsDir = remotePath!.EndsWith('/') || files.Count > 1;
        foreach (var localFile in files)
        {
            ct.ThrowIfCancellationRequested();
            var targetRemote = remoteIsDir
                ? remotePath.TrimEnd('/') + "/" + Path.GetFileName(localFile)
                : remotePath;
            await using var fs = new FileStream(localFile, FileMode.Open, FileAccess.Read, FileShare.Read, 65_536, useAsync: true);
            await client.UploadStreamAsync(targetRemote, fs, ct).ConfigureAwait(false);
        }
    }

    private static async Task ExecuteReceiveAsync(
        SsisTaskExecutionContext context,
        NativeFtpSession client,
        string? localPath,
        string? remotePath,
        bool overwrite,
        bool isAscii,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(localPath))
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires LocalPath for Receive.");
        if (string.IsNullOrWhiteSpace(remotePath))
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' requires RemotePath for Receive.");

        var resolvedLocal = context.RuntimeState.ResolveSafeEnginePath(
            localPath!,
            $"FTP Task '{context.Executable.ObjectName}' local destination",
            allowRoot: true);

        string destFile;
        if (Directory.Exists(resolvedLocal) || localPath!.EndsWith(Path.DirectorySeparatorChar) || localPath.EndsWith('/'))
        {
            var remoteName = Path.GetFileName(remotePath!.Replace('\\', '/'));
            if (string.IsNullOrWhiteSpace(remoteName) || remoteName is "." or "..")
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"FTP Task '{context.Executable.ObjectName}' remote path '{remotePath}' does not contain a valid file name.");
            }
            destFile = context.RuntimeState.ResolveSafeEnginePath(
                Path.Combine(resolvedLocal, remoteName),
                $"FTP Task '{context.Executable.ObjectName}' local destination file",
                allowRoot: false);
        }
        else
        {
            destFile = context.RuntimeState.ResolveSafeEnginePath(
                resolvedLocal,
                $"FTP Task '{context.Executable.ObjectName}' local destination file",
                allowRoot: false);
        }

        if (!overwrite && File.Exists(destFile))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP Task '{context.Executable.ObjectName}' destination file already exists and OverwriteDestination is false.");
        }

        var parentDir = Path.GetDirectoryName(destFile);
        if (!string.IsNullOrEmpty(parentDir))
        {
            _ = context.RuntimeState.ResolveSafeEnginePath(parentDir, $"FTP Task '{context.Executable.ObjectName}' destination directory", allowRoot: true);
            Directory.CreateDirectory(parentDir);
        }

        await client.SetTransferTypeAsync(isAscii, ct).ConfigureAwait(false);
        var fileMode = overwrite ? FileMode.Create : FileMode.CreateNew;
        var openedDestination = false;
        var existedBeforeOpen = File.Exists(destFile);
        try
        {
            await client.DownloadToStreamAsync(
                remotePath!,
                () =>
                {
                    existedBeforeOpen = File.Exists(destFile);
                    var fs = new FileStream(destFile, fileMode, FileAccess.Write, FileShare.None, 65_536, useAsync: true);
                    openedDestination = true;
                    return fs;
                },
                ct).ConfigureAwait(false);
        }
        catch
        {
            if (openedDestination && !existedBeforeOpen)
            {
                try { File.Delete(destFile); } catch { }
            }
            throw;
        }
    }

    private static string? ResolvePathOrVariable(SsisTaskExecutionContext context, string? raw, bool isVariable)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (isVariable) return context.RuntimeState.GetVariableValue(context.Scope, raw)?.ToString();
        var connDef = context.RuntimeState.Connections.FindDefinition(raw);
        if (connDef is not null)
        {
            return context.RuntimeState.Connections.ResolveDocument(
                connDef,
                expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope)).ConnectionString;
        }
        return raw;
    }

    internal static FtpConnectionSettings ParseFtpSettings(ResolvedSsisConnection conn)
    {
        var server = string.Empty;
        var port = 21;
        var userName = "anonymous";
        var password = string.Empty;
        var useFtps = false;
        var timeoutSeconds = DefaultTimeoutSeconds;

        if (conn.RawObjectData is not null)
        {
            var ftpConnEl = conn.RawObjectData.Descendants()
                .FirstOrDefault(e => e.Name.LocalName.Equals("FtpConnection", StringComparison.OrdinalIgnoreCase));
            if (ftpConnEl is not null)
            {
                server = TaskXmlHelper.GetAttr(ftpConnEl, "ServerName") ?? string.Empty;
                port = TaskXmlHelper.ParseInt(TaskXmlHelper.GetAttr(ftpConnEl, "ServerPort"), 21);
                var xmlUser = TaskXmlHelper.GetAttr(ftpConnEl, "ServerUserName");
                if (!string.IsNullOrWhiteSpace(xmlUser)) userName = xmlUser;
                var xmlPass = TaskXmlHelper.GetAttr(ftpConnEl, "ServerPassword")
                    ?? ftpConnEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("ServerPassword", StringComparison.OrdinalIgnoreCase))?.Value;
                if (!string.IsNullOrEmpty(xmlPass)) password = xmlPass;
                useFtps = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpConnEl, "UseFtps"))
                    || TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpConnEl, "UseSsl"))
                    || TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(ftpConnEl, "EnableSsl"));
                timeoutSeconds = Math.Clamp(TaskXmlHelper.ParseInt(TaskXmlHelper.GetAttr(ftpConnEl, "Timeout"), DefaultTimeoutSeconds), 1, 300);
            }
        }

        if (!string.IsNullOrWhiteSpace(conn.ConnectionString))
        {
            var trimmed = conn.ConnectionString.Trim();
            var kvPairs = SsisOleDbToSqlClientTranslator.ParseKeyValuePairs(trimmed);
            if (kvPairs.Count > 0)
            {
                foreach (var (k, rawVal) in kvPairs)
                {
                    var v = SsisOleDbToSqlClientTranslator.UnquoteValue(rawVal.Trim());
                    if (k.Equals("ServerName", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("Server", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("Data Source", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!string.IsNullOrWhiteSpace(v))
                        {
                            ApplyBareFtpEndpoint(v, ref server, ref port, ref useFtps);
                        }
                    }
                    else if ((k.Equals("ServerPort", StringComparison.OrdinalIgnoreCase) || k.Equals("Port", StringComparison.OrdinalIgnoreCase))
                        && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var kvPort))
                    {
                        port = kvPort;
                    }
                    else if (k.Equals("ServerUserName", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("UserName", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("User ID", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("Uid", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!string.IsNullOrWhiteSpace(v)) userName = v;
                    }
                    else if (k.Equals("ServerPassword", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("Password", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("Pwd", StringComparison.OrdinalIgnoreCase))
                    {
                        password = v;
                    }
                    else if (k.Equals("UseFtps", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("UseSsl", StringComparison.OrdinalIgnoreCase)
                        || k.Equals("EnableSsl", StringComparison.OrdinalIgnoreCase))
                    {
                        useFtps = TaskXmlHelper.ParseBool(v);
                    }
                    else if (k.Equals("Timeout", StringComparison.OrdinalIgnoreCase)
                        && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var kvTimeout))
                    {
                        timeoutSeconds = Math.Clamp(kvTimeout, 1, 300);
                    }
                }
            }
            else
            {
                ApplyBareFtpEndpoint(trimmed, ref server, ref port, ref useFtps);
            }
        }

        if (port <= 0 || port > 65_535) port = 21;
        var implicitFtps = port == 990;
        if (implicitFtps) useFtps = true;
        if (string.IsNullOrEmpty(password) && userName.Equals("anonymous", StringComparison.OrdinalIgnoreCase))
        {
            password = "anonymous@varia.local";
        }

        return new FtpConnectionSettings(server.Trim(), port, userName, password, useFtps, implicitFtps, timeoutSeconds);
    }

    private static void ApplyBareFtpEndpoint(string endpoint, ref string server, ref int port, ref bool useFtps)
    {
        var trimmed = endpoint.Trim();
        if (trimmed.StartsWith("ftps://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("ftp://", StringComparison.OrdinalIgnoreCase))
        {
            if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri))
            {
                server = uri.IdnHost.Trim('[', ']');
                if (!uri.IsDefaultPort) port = uri.Port;
                else if (uri.Scheme.Equals("ftps", StringComparison.OrdinalIgnoreCase)) port = 990;
                if (uri.Scheme.Equals("ftps", StringComparison.OrdinalIgnoreCase)) useFtps = true;
            }
        }
        else if (trimmed.StartsWith('['))
        {
            var closeBracket = trimmed.IndexOf(']');
            if (closeBracket > 1)
            {
                server = trimmed[1..closeBracket];
                if (closeBracket + 2 < trimmed.Length && trimmed[closeBracket + 1] == ':'
                    && int.TryParse(trimmed[(closeBracket + 2)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out var bracketPort))
                {
                    port = bracketPort;
                }
            }
            else
            {
                server = trimmed;
            }
        }
        else if (IPAddress.TryParse(trimmed, out _))
        {
            // Bare IPv4 or IPv6 literal (e.g. "::1" or "127.0.0.1"): preserve verbatim without splitting on ':'.
            server = trimmed;
        }
        else
        {
            var firstColon = trimmed.IndexOf(':');
            var lastColon = trimmed.LastIndexOf(':');
            if (firstColon > 0 && firstColon == lastColon
                && int.TryParse(trimmed[(lastColon + 1)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedPort))
            {
                server = trimmed[..lastColon];
                port = parsedPort;
            }
            else
            {
                server = trimmed;
            }
        }
    }

    private sealed class NativeFtpSession : IAsyncDisposable
    {
        private readonly TcpClient _controlClient;
        private readonly FtpConnectionSettings _settings;
        private readonly IPAddress _peerAddress;
        private readonly byte[] _readBuffer = new byte[4096];
        private int _readOffset;
        private int _readCount;
        private Stream _controlStream;
        private StreamWriter _writer;
        private bool _disposed;

        private NativeFtpSession(TcpClient controlClient, IPAddress peerAddress, Stream controlStream, FtpConnectionSettings settings)
        {
            _controlClient = controlClient;
            _peerAddress = peerAddress;
            _controlStream = controlStream;
            _settings = settings;
            _writer = new StreamWriter(controlStream, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), bufferSize: 4096, leaveOpen: true)
            {
                NewLine = "\r\n",
                AutoFlush = true,
            };
        }

        public static async Task<NativeFtpSession> ConnectAsync(FtpConnectionSettings settings, CancellationToken ct)
        {
            var client = new TcpClient();
            Stream? stream = null;
            NativeFtpSession? session = null;
            try
            {
                await client.ConnectAsync(settings.ServerName, settings.ServerPort, ct).ConfigureAwait(false);
                var remoteEndPoint = client.Client.RemoteEndPoint as IPEndPoint
                    ?? throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP control connection did not resolve a remote IP endpoint.");
                var peerIp = remoteEndPoint.Address.IsIPv4MappedToIPv6
                    ? remoteEndPoint.Address.MapToIPv4()
                    : remoteEndPoint.Address;
                stream = client.GetStream();

                if (settings.ImplicitFtps)
                {
                    stream = await UpgradeToTlsAsync(stream, settings.ServerName, ct).ConfigureAwait(false);
                }

                session = new NativeFtpSession(client, peerIp, stream, settings);
                var greeting = await session.ReadReplyAsync(ct).ConfigureAwait(false);
                if (greeting.Code is < 200 or >= 300)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP server rejected connection (code {greeting.Code}).");
                }

                if (settings.UseFtps && !settings.ImplicitFtps)
                {
                    var authReply = await session.SendCommandAsync("AUTH TLS", ct).ConfigureAwait(false);
                    if (authReply.Code != 234)
                    {
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTPS server refused AUTH TLS upgrade (code {authReply.Code}).");
                    }
                    await session.UpgradeControlStreamAsync(ct).ConfigureAwait(false);
                }

                ValidateProtocolArg(settings.UserName, "UserName");
                ValidateProtocolArg(settings.Password, "Password");

                var userReply = await session.SendCommandAsync($"USER {settings.UserName}", ct).ConfigureAwait(false);
                if (userReply.Code == 331)
                {
                    var passReply = await session.SendCommandAsync($"PASS {settings.Password}", ct).ConfigureAwait(false);
                    if (passReply.Code is < 200 or >= 300)
                    {
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP authentication failed (code {passReply.Code}).");
                    }
                }
                else if (userReply.Code is < 200 or >= 300)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP USER command rejected (code {userReply.Code}).");
                }

                if (settings.UseFtps)
                {
                    var pbsz = await session.SendCommandAsync("PBSZ 0", ct).ConfigureAwait(false);
                    if (pbsz.Code is < 200 or >= 300)
                    {
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTPS PBSZ 0 failed (code {pbsz.Code}).");
                    }
                    var prot = await session.SendCommandAsync("PROT P", ct).ConfigureAwait(false);
                    if (prot.Code is < 200 or >= 300)
                    {
                        throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTPS PROT P failed (code {prot.Code}).");
                    }
                }

                return session;
            }
            catch
            {
                if (session is not null)
                {
                    try { await session.DisposeAsync().ConfigureAwait(false); } catch { }
                }
                else
                {
                    if (stream is not null)
                    {
                        try { await stream.DisposeAsync().ConfigureAwait(false); } catch { }
                    }
                    try { client.Dispose(); } catch { }
                }
                throw;
            }
        }

        public async Task SetTransferTypeAsync(bool isAscii, CancellationToken ct)
        {
            var reply = await SendCommandAsync(isAscii ? "TYPE A" : "TYPE I", ct).ConfigureAwait(false);
            if (reply.Code is < 200 or >= 300)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP TYPE command failed (code {reply.Code}).");
            }
        }

        public async Task UploadStreamAsync(string remotePath, Stream source, CancellationToken ct)
        {
            ValidateProtocolArg(remotePath, "RemotePath");
            using var dataClient = await OpenPassiveDataConnectionAsync(ct).ConfigureAwait(false);
            var storReply = await SendCommandAsync($"STOR {remotePath}", ct).ConfigureAwait(false);
            if (storReply.Code is not (125 or 150))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP STOR failed (code {storReply.Code}: {storReply.Message}).");
            }

            await using (var dataStream = await WrapDataStreamAsync(dataClient, ct).ConfigureAwait(false))
            {
                await source.CopyToAsync(dataStream, 65_536, ct).ConfigureAwait(false);
                await dataStream.FlushAsync(ct).ConfigureAwait(false);
            }
            dataClient.Close();

            var doneReply = await ReadReplyAsync(ct).ConfigureAwait(false);
            if (doneReply.Code is < 200 or >= 300)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP STOR completion failed (code {doneReply.Code}: {doneReply.Message}).");
            }
        }

        public async Task DownloadToStreamAsync(string remotePath, Func<Stream> openDestination, CancellationToken ct)
        {
            ValidateProtocolArg(remotePath, "RemotePath");
            using var dataClient = await OpenPassiveDataConnectionAsync(ct).ConfigureAwait(false);
            var retrReply = await SendCommandAsync($"RETR {remotePath}", ct).ConfigureAwait(false);
            if (retrReply.Code is not (125 or 150))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP RETR failed (code {retrReply.Code}: {retrReply.Message}).");
            }

            await using (var destination = openDestination())
            await using (var dataStream = await WrapDataStreamAsync(dataClient, ct).ConfigureAwait(false))
            {
                await dataStream.CopyToAsync(destination, 65_536, ct).ConfigureAwait(false);
                await destination.FlushAsync(ct).ConfigureAwait(false);
            }
            dataClient.Close();

            var doneReply = await ReadReplyAsync(ct).ConfigureAwait(false);
            if (doneReply.Code is < 200 or >= 300)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP RETR completion failed (code {doneReply.Code}: {doneReply.Message}).");
            }
        }

        public async Task DeleteFileAsync(string remotePath, CancellationToken ct)
        {
            ValidateProtocolArg(remotePath, "RemotePath");
            var reply = await SendCommandAsync($"DELE {remotePath}", ct).ConfigureAwait(false);
            if (reply.Code is < 200 or >= 300)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP DELE failed (code {reply.Code}: {reply.Message}).");
            }
        }

        public async Task CreateDirectoryAsync(string remotePath, CancellationToken ct)
        {
            ValidateProtocolArg(remotePath, "RemotePath");
            var reply = await SendCommandAsync($"MKD {remotePath}", ct).ConfigureAwait(false);
            if (reply.Code is < 200 or >= 300)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP MKD failed (code {reply.Code}: {reply.Message}).");
            }
        }

        public async Task RemoveDirectoryAsync(string remotePath, CancellationToken ct)
        {
            ValidateProtocolArg(remotePath, "RemotePath");
            var reply = await SendCommandAsync($"RMD {remotePath}", ct).ConfigureAwait(false);
            if (reply.Code is < 200 or >= 300)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP RMD failed (code {reply.Code}: {reply.Message}).");
            }
        }

        public async Task TryQuitAsync()
        {
            if (_disposed) return;
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await SendCommandAsync("QUIT", cts.Token).ConfigureAwait(false);
            }
            catch { }
        }

        public async ValueTask DisposeAsync()
        {
            if (_disposed) return;
            _disposed = true;
            try { _writer.Dispose(); } catch { }
            try { await _controlStream.DisposeAsync().ConfigureAwait(false); } catch { }
            try { _controlClient.Dispose(); } catch { }
        }

        private async Task<TcpClient> OpenPassiveDataConnectionAsync(CancellationToken ct)
        {
            // Prefer EPSV (IPv4+IPv6 safe, port-only); fall back to PASV for legacy IPv4 servers.
            var dataPort = -1;
            var epsv = await SendCommandAsync("EPSV", ct).ConfigureAwait(false);
            if (epsv.Code == 229)
            {
                var m = EpsvPortRegex.Match(epsv.Message);
                if (m.Success && int.TryParse(m.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
                    && parsed is > 0 and <= 65_535)
                {
                    dataPort = parsed;
                }
            }

            if (dataPort < 0)
            {
                var pasv = await SendCommandAsync("PASV", ct).ConfigureAwait(false);
                if (pasv.Code != 227)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"FTP passive mode negotiation failed (code {pasv.Code}).");
                }
                var m = PasvTupleRegex.Match(pasv.Message);
                if (!m.Success)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server returned an unparseable PASV response.");
                }
                var p1 = int.Parse(m.Groups[5].Value, CultureInfo.InvariantCulture);
                var p2 = int.Parse(m.Groups[6].Value, CultureInfo.InvariantCulture);
                if (p1 is < 0 or > 255 || p2 is < 0 or > 255)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server returned an invalid PASV port.");
                }
                dataPort = (p1 << 8) + p2;
                if (dataPort is <= 0 or > 65_535)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server returned an out-of-range PASV port.");
                }
            }

            // Security (SSRF / FTP bounce guard): ALWAYS connect the data channel to the validated control peer IP,
            // ignoring any redirected IP address advertised in a PASV response!
            var dataClient = new TcpClient(_peerAddress.AddressFamily);
            try
            {
                await dataClient.ConnectAsync(_peerAddress, dataPort, ct).ConfigureAwait(false);
                return dataClient;
            }
            catch
            {
                dataClient.Dispose();
                throw;
            }
        }

        private async Task<Stream> WrapDataStreamAsync(TcpClient dataClient, CancellationToken ct)
        {
            Stream dataStream = dataClient.GetStream();
            if (_settings.UseFtps)
            {
                dataStream = await UpgradeToTlsAsync(dataStream, _settings.ServerName, ct).ConfigureAwait(false);
            }
            return dataStream;
        }

        private async Task UpgradeControlStreamAsync(CancellationToken ct)
        {
            _writer.Dispose();
            _readOffset = 0;
            _readCount = 0;
            _controlStream = await UpgradeToTlsAsync(_controlStream, _settings.ServerName, ct).ConfigureAwait(false);
            _writer = new StreamWriter(_controlStream, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), bufferSize: 4096, leaveOpen: true)
            {
                NewLine = "\r\n",
                AutoFlush = true,
            };
        }

        private static async Task<SslStream> UpgradeToTlsAsync(Stream inner, string targetHost, CancellationToken ct)
        {
            var ssl = new SslStream(inner, leaveInnerStreamOpen: false);
            try
            {
                await ssl.AuthenticateAsClientAsync(
                    new SslClientAuthenticationOptions
                    {
                        TargetHost = targetHost,
                        EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
                        CertificateRevocationCheckMode = System.Security.Cryptography.X509Certificates.X509RevocationMode.Online,
                    },
                    ct).ConfigureAwait(false);
                return ssl;
            }
            catch
            {
                await ssl.DisposeAsync().ConfigureAwait(false);
                throw;
            }
        }

        private async Task<(int Code, string Message)> SendCommandAsync(string command, CancellationToken ct)
        {
            await _writer.WriteLineAsync(command.AsMemory(), ct).ConfigureAwait(false);
            return await ReadReplyAsync(ct).ConfigureAwait(false);
        }

        private async Task<(int Code, string Message)> ReadReplyAsync(CancellationToken ct)
        {
            string? firstLine = await ReadBoundedLineAsync(ct).ConfigureAwait(false);
            if (firstLine is null || firstLine.Length < 3 || !int.TryParse(firstLine.AsSpan(0, 3), NumberStyles.Integer, CultureInfo.InvariantCulture, out var code))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server closed the connection or sent a malformed reply.");
            }

            var message = firstLine.Length > 4 ? firstLine[4..] : string.Empty;
            if (firstLine.Length >= 4 && firstLine[3] == '-')
            {
                var sb = new StringBuilder(message);
                var expectedEnd = firstLine[..3] + " ";
                for (var lineIdx = 1; lineIdx < MaxReplyLines; lineIdx++)
                {
                    var next = await ReadBoundedLineAsync(ct).ConfigureAwait(false)
                        ?? throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server closed the connection mid-reply.");
                    sb.Append('\n').Append(next);
                    if (next.StartsWith(expectedEnd, StringComparison.Ordinal))
                    {
                        return (code, sb.ToString());
                    }
                }
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server reply exceeded maximum line limit.");
            }

            return (code, message);
        }

        private async Task<string?> ReadBoundedLineAsync(CancellationToken ct)
        {
            // P2-34: Hard-bounded control-channel line reader so a hostile/broken FTP server sending a
            // non-terminated stream fails fast at MaxReplyLineChars bytes without unbounded RAM buffering.
            using var lineBytes = new MemoryStream(256);
            var anyRead = false;

            while (true)
            {
                if (_readOffset >= _readCount)
                {
                    _readOffset = 0;
                    _readCount = await _controlStream.ReadAsync(_readBuffer.AsMemory(0, _readBuffer.Length), ct).ConfigureAwait(false);
                    if (_readCount == 0)
                    {
                        if (!anyRead) return null;
                        break;
                    }
                }

                anyRead = true;
                var span = _readBuffer.AsSpan(_readOffset, _readCount - _readOffset);
                var lfIdx = span.IndexOf((byte)'\n');
                var chunkLen = lfIdx >= 0 ? lfIdx : span.Length;

                // Allow at most MaxReplyLineChars bytes (plus an optional trailing '\r' before '\n').
                var effectiveChunkLen = chunkLen;
                if (lfIdx >= 0 && effectiveChunkLen > 0 && span[effectiveChunkLen - 1] == (byte)'\r')
                {
                    effectiveChunkLen--;
                }

                if (lineBytes.Length + effectiveChunkLen > MaxReplyLineChars)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server reply line exceeded maximum length.");
                }

                if (effectiveChunkLen > 0)
                {
                    lineBytes.Write(_readBuffer, _readOffset, effectiveChunkLen);
                }

                if (lfIdx >= 0)
                {
                    _readOffset += lfIdx + 1;
                    break;
                }

                _readOffset = _readCount;
            }

            if (lineBytes.Length > 0 && lineBytes.TryGetBuffer(out var seg) && seg.Array is not null
                && seg.Array[seg.Offset + seg.Count - 1] == (byte)'\r')
            {
                lineBytes.SetLength(lineBytes.Length - 1);
            }

            if (lineBytes.Length > MaxReplyLineChars)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, "FTP server reply line exceeded maximum length.");
            }

            return Encoding.UTF8.GetString(lineBytes.GetBuffer(), 0, (int)lineBytes.Length);
        }

        private static void ValidateProtocolArg(string value, string label)
        {
            for (var i = 0; i < value.Length; i++)
            {
                var ch = value[i];
                if (ch == '\r' || ch == '\n' || ch == '\0')
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.PathSecurityError,
                        $"FTP {label} contains forbidden control characters (CR/LF/NUL).");
                }
            }
        }
    }
}
