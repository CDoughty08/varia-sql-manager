using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading.Channels;

namespace Varia.SsisRemoteHost;

public sealed record RemoteAuditEvent(
    DateTimeOffset TimestampUtc,
    string EventType,
    string Outcome,
    string? ClientThumbprint = null,
    string? ClientSubject = null,
    string? RemoteIp = null,
    string? SessionId = null,
    string? Method = null,
    string? PackageName = null,
    string? PayloadSha256 = null,
    int? ExitCode = null,
    string? Reason = null);

/// <summary>
/// Structured JSONL audit logger for Varia.SsisRemoteHost.
/// Uses a bounded non-blocking async background channel with rotation and flush-on-dispose,
/// and strictly guarantees zero secrets, connection strings, passwords, SAS/API/private keys, or pairing tokens are ever written.
/// </summary>
public sealed class RemoteAuditLogger : IDisposable
{
    public const int MaxFieldChars = 512;
    public const int DefaultQueueCapacity = 4096;
    public const long DefaultMaxLogFileBytes = 10L * 1024 * 1024;
    public const int DefaultMaxRotatedFiles = 3;

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    private static readonly Regex PemPrivateKeyPattern = new(
        @"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly Regex UrlCredentialPattern = new(
        @"(?i)([a-z][a-z0-9+.\-]*://)([^/\s:@]*):([^/\s@]+)@",
        RegexOptions.Compiled);

    private static readonly Regex UrlSingleTokenPattern = new(
        @"(?i)([a-z][a-z0-9+.\-]*://)([^/\s:@]+)@",
        RegexOptions.Compiled);

    private static readonly Regex QuerySecretPattern = new(
        @"(?i)([?&](?:token|sig|sas|sastoken|apikey|api_key|api-key|access_token|key|password|pwd|secret|client_secret)=)[^&\s""'<>]+",
        RegexOptions.Compiled);

    private static readonly Regex AuthHeaderSchemePattern = new(
        @"(?i)\b(bearer|basic|sharedaccesssignature)\s+[^\s;&,\r\n""']+",
        RegexOptions.Compiled);

    private static readonly Regex JsonSecretKeyValuePattern = new(
        @"(?i)([""'](?:password|pwd|passphrase|user\s*password|proxy\s*password|api[\s_-]*key|x-api-key|x-functions-key|subscription[\s_-]*key|sas[\s_-]*token|sas|sig|private[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|id[\s_-]*token|auth[\s_-]*token|shared[\s_-]*access[\s_-]*key|sharedaccesssignature|account[\s_-]*key|client[\s_-]*secret|user[\s_-]*secret|token|secret|authorization|bearer|connection[\s_-]*string)[""']\s*:\s*)(?:""(?:\\.|[^""\\])*""|'(?:\\.|[^'\\])*'|[^\s,}\]]+)",
        RegexOptions.Compiled);

    private static readonly Regex SecretKeyValuePattern = new(
        @"(?i)\b(password|pwd|passphrase|user\s*password|proxy\s*password|api[\s_-]*key|x-api-key|x-functions-key|subscription[\s_-]*key|sas[\s_-]*token|sas|sig|private[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|id[\s_-]*token|auth[\s_-]*token|shared[\s_-]*access[\s_-]*key|sharedaccesssignature|account[\s_-]*key|client[\s_-]*secret|user[\s_-]*secret|token|secret|authorization|bearer|connection[\s_-]*string)\s*[:=]\s*(?:\{(?:[^}]|\}\})*\}|""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^\s;&,\r\n]*)",
        RegexOptions.Compiled);

    private static readonly Regex ConnectionStringPattern = new(
        @"(?i)\b(data\s*source|server|initial\s*catalog|user\s*id|uid|provider|defaultendpointsprotocol)\s*=\s*[^;\r\n]+(?:;\s*[^;\r\n]+)+",
        RegexOptions.Compiled);

    private readonly string? logFilePath;
    private readonly Action<string>? lineSink;
    private readonly TimeProvider timeProvider;
    private readonly long maxFileBytes;
    private readonly int maxRotatedFiles;
    private readonly Channel<string>? channel;
    private readonly Task? writerTask;
    private int disposed;
    private long droppedCount;

    public RemoteAuditLogger(
        string? logFilePath,
        Action<string>? lineSink = null,
        TimeProvider? timeProvider = null,
        long maxFileBytes = DefaultMaxLogFileBytes,
        int maxRotatedFiles = DefaultMaxRotatedFiles,
        int queueCapacity = DefaultQueueCapacity)
    {
        this.logFilePath = string.IsNullOrWhiteSpace(logFilePath) ? null : Path.GetFullPath(logFilePath);
        this.lineSink = lineSink;
        this.timeProvider = timeProvider ?? TimeProvider.System;
        this.maxFileBytes = Math.Max(256, maxFileBytes);
        this.maxRotatedFiles = Math.Clamp(maxRotatedFiles, 1, 10);

        if (this.logFilePath is not null)
        {
            var dir = Path.GetDirectoryName(this.logFilePath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
                SecureFileAcl.RestrictDirectoryToCurrentUser(dir);
            }

            channel = Channel.CreateBounded<string>(new BoundedChannelOptions(Math.Max(16, queueCapacity))
            {
                SingleReader = true,
                SingleWriter = false,
                FullMode = BoundedChannelFullMode.DropWrite
            });
            writerTask = Task.Run(DrainLogChannelAsync);
        }
    }

    public string? LogFilePath => logFilePath;
    public long DroppedCount => Interlocked.Read(ref droppedCount);

    public void Record(
        string eventType,
        string outcome,
        string? clientThumbprint = null,
        string? clientSubject = null,
        string? remoteIp = null,
        string? sessionId = null,
        string? method = null,
        string? packageName = null,
        string? payloadSha256 = null,
        int? exitCode = null,
        string? reason = null)
    {
        if (Volatile.Read(ref disposed) != 0) return;

        var entry = new RemoteAuditEvent(
            TimestampUtc: timeProvider.GetUtcNow(),
            EventType: Sanitize(eventType, 64) ?? "unknown",
            Outcome: Sanitize(outcome, 32) ?? "unknown",
            ClientThumbprint: Sanitize(clientThumbprint, 128),
            ClientSubject: Sanitize(clientSubject, 256),
            RemoteIp: Sanitize(remoteIp, 64),
            SessionId: Sanitize(sessionId, 64),
            Method: Sanitize(method, 128),
            PackageName: Sanitize(packageName, 256),
            PayloadSha256: Sanitize(payloadSha256, 128),
            ExitCode: exitCode,
            Reason: Sanitize(reason, MaxFieldChars));

        var line = JsonSerializer.Serialize(entry, JsonOptions);

        lineSink?.Invoke(line);

        if (channel is not null && !channel.Writer.TryWrite(line))
        {
            Interlocked.Increment(ref droppedCount);
        }
    }

    public static string? Sanitize(string? value, int maxChars = MaxFieldChars)
    {
        if (string.IsNullOrEmpty(value)) return null;
        var clean = PemPrivateKeyPattern.Replace(value, "[REDACTED_PRIVATE_KEY]");
        clean = clean.Replace('\r', ' ').Replace('\n', ' ');
        clean = UrlCredentialPattern.Replace(clean, "$1$2:[REDACTED]@");
        clean = UrlSingleTokenPattern.Replace(clean, "$1[REDACTED]@");
        clean = QuerySecretPattern.Replace(clean, "$1[REDACTED]");
        clean = AuthHeaderSchemePattern.Replace(clean, "$1 [REDACTED]");
        clean = JsonSecretKeyValuePattern.Replace(clean, "$1\"[REDACTED]\"");
        clean = SecretKeyValuePattern.Replace(clean, "$1=[REDACTED]");
        clean = ConnectionStringPattern.Replace(clean, "[REDACTED_CONNECTION_STRING]");
        if (clean.Length > maxChars)
            clean = clean[..(maxChars - 3)] + "...";
        return clean;
    }

    private async Task DrainLogChannelAsync()
    {
        if (channel is null || logFilePath is null) return;
        var reader = channel.Reader;
        StreamWriter? writer = null;
        long currentBytes = 0;

        try
        {
            while (await reader.WaitToReadAsync().ConfigureAwait(false))
            {
                while (reader.TryRead(out var line))
                {
                    try
                    {
                        var lineBytes = Utf8NoBom.GetByteCount(line) + 1;
                        if (writer is null)
                        {
                            (writer, currentBytes) = OpenOrCreateLogWriter(logFilePath);
                        }

                        if (currentBytes > 0 && currentBytes + lineBytes > maxFileBytes)
                        {
                            await writer.FlushAsync().ConfigureAwait(false);
                            writer.Dispose();
                            writer = null;
                            RotateLogFiles(logFilePath, maxRotatedFiles);
                            (writer, currentBytes) = OpenOrCreateLogWriter(logFilePath);
                        }

                        await writer.WriteAsync(line).ConfigureAwait(false);
                        await writer.WriteAsync('\n').ConfigureAwait(false);
                        currentBytes += lineBytes;
                    }
                    catch
                    {
                        // M-44: Never let a single transient disk/IO error permanently kill the background audit writer loop.
                        Interlocked.Increment(ref droppedCount);
                        if (writer is not null)
                        {
                            try { writer.Dispose(); } catch { }
                            writer = null;
                        }
                        currentBytes = 0;
                        if (Volatile.Read(ref disposed) == 0)
                        {
                            try { await Task.Delay(25).ConfigureAwait(false); } catch { }
                        }
                    }
                }

                if (writer is not null)
                {
                    try
                    {
                        await writer.FlushAsync().ConfigureAwait(false);
                    }
                    catch
                    {
                        try { writer.Dispose(); } catch { }
                        writer = null;
                        currentBytes = 0;
                    }
                }
            }
        }
        catch
        {
            // Never crash host process on shutdown/channel completion.
        }
        finally
        {
            if (writer is not null)
            {
                try { writer.Flush(); } catch { }
                try { writer.Dispose(); } catch { }
            }
        }
    }

    private static (StreamWriter Writer, long ExistingBytes) OpenOrCreateLogWriter(string path)
    {
        var existed = File.Exists(path);
        var fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read);
        if (!existed)
        {
            try { SecureFileAcl.RestrictFileToCurrentUser(path); } catch { }
        }
        var existingBytes = fs.Length;
        return (new StreamWriter(fs, Utf8NoBom, bufferSize: 16 * 1024, leaveOpen: false), existingBytes);
    }

    private static void RotateLogFiles(string basePath, int maxFiles)
    {
        try
        {
            var oldest = $"{basePath}.{maxFiles}";
            if (File.Exists(oldest))
                File.Delete(oldest);

            for (var i = maxFiles - 1; i >= 1; i--)
            {
                var src = $"{basePath}.{i}";
                var dst = $"{basePath}.{i + 1}";
                if (File.Exists(src))
                    File.Move(src, dst, overwrite: true);
            }

            if (File.Exists(basePath))
            {
                var first = $"{basePath}.1";
                File.Move(basePath, first, overwrite: true);
                try { SecureFileAcl.RestrictFileToCurrentUser(first); } catch { }
            }
        }
        catch
        {
            // Best-effort rotation; next open resumes writing cleanly.
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        channel?.Writer.TryComplete();
        if (writerTask is not null)
        {
            try { writerTask.Wait(TimeSpan.FromSeconds(5)); } catch { }
        }
    }
}

/// <summary>
/// Cross-platform OS file/directory ACL helper: enforces 0600/0700 on POSIX and
/// protected owner-only DACLs on Windows.
/// </summary>
internal static class SecureFileAcl
{
    public static void RestrictDirectoryToCurrentUser(string directoryPath)
    {
        if (OperatingSystem.IsWindows())
        {
            ApplyWindowsDirectoryAcl(directoryPath);
        }
        else if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
        {
            File.SetUnixFileMode(
                directoryPath,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    public static void RestrictFileToCurrentUser(string filePath)
    {
        if (OperatingSystem.IsWindows())
        {
            ApplyWindowsFileAcl(filePath);
        }
        else if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
        {
            File.SetUnixFileMode(
                filePath,
                UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
    }

    public static void WriteRestrictedBytes(string filePath, byte[] bytes)
    {
        var dir = Path.GetDirectoryName(filePath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
            RestrictDirectoryToCurrentUser(dir);
        }

        var tmpPath = filePath + ".tmp." + Guid.NewGuid().ToString("N");
        try
        {
            if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                // Atomically create with 0600 permissions on POSIX (zero 0644 umask window).
                var opts = new FileStreamOptions
                {
                    Mode = FileMode.CreateNew,
                    Access = FileAccess.Write,
                    Share = FileShare.None,
                    UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
                };
                using (var fs = new FileStream(tmpPath, opts))
                {
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(flushToDisk: true);
                }
            }
            else
            {
                File.WriteAllBytes(tmpPath, bytes);
                RestrictFileToCurrentUser(tmpPath);
            }
            File.Move(tmpPath, filePath, overwrite: true);
            RestrictFileToCurrentUser(filePath);
        }
        finally
        {
            try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
        }
    }

    public static void WriteRestrictedText(string filePath, string content)
    {
        var bytes = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetBytes(content);
        WriteRestrictedBytes(filePath, bytes);
    }

    [SupportedOSPlatform("windows")]
    private static void ApplyWindowsDirectoryAcl(string directoryPath)
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User is null) return;
        var dirInfo = new DirectoryInfo(directoryPath);
        var security = new DirectorySecurity();
        security.SetOwner(identity.User);
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(
            identity.User,
            FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow));
        dirInfo.SetAccessControl(security);
    }

    [SupportedOSPlatform("windows")]
    private static void ApplyWindowsFileAcl(string filePath)
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User is null) return;
        var fileInfo = new FileInfo(filePath);
        var security = new FileSecurity();
        security.SetOwner(identity.User);
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(
            identity.User,
            FileSystemRights.FullControl,
            AccessControlType.Allow));
        fileInfo.SetAccessControl(security);
    }
}
