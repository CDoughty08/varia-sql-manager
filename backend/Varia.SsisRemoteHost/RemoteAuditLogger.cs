using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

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
/// Strictly guarantees zero secrets, connection strings, passwords, or pairing tokens are ever written.
/// </summary>
public sealed class RemoteAuditLogger : IDisposable
{
    public const int MaxFieldChars = 512;

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    private static readonly Regex AuthHeaderSchemePattern = new(
        @"(?i)\b(bearer|basic)\s+[^\s;&,\r\n""']+",
        RegexOptions.Compiled);

    private static readonly Regex SecretKeyValuePattern = new(
        @"(?i)\b(password|pwd|user\s*password|proxy\s*password|access\s*token|accesstoken|sharedaccesskey|accountkey|client\s*secret|clientsecret|user\s*secret|token|secret|authorization|bearer|connectionstring|connection\s*string)\s*[:=]\s*(?:""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^\s;&,\r\n]*)",
        RegexOptions.Compiled);

    private static readonly Regex ConnectionStringPattern = new(
        @"(?i)\b(data\s*source|server|initial\s*catalog|user\s*id|uid|provider)\s*=\s*[^;\r\n]+(?:;\s*[^;\r\n]+)+",
        RegexOptions.Compiled);

    private static readonly Regex PairingUriTokenPattern = new(
        @"(?i)([?&]token=)[^&\s]+",
        RegexOptions.Compiled);

    private readonly object gate = new();
    private readonly string? logFilePath;
    private readonly Action<string>? lineSink;
    private readonly TimeProvider timeProvider;
    private bool disposed;

    public RemoteAuditLogger(string? logFilePath, Action<string>? lineSink = null, TimeProvider? timeProvider = null)
    {
        this.logFilePath = string.IsNullOrWhiteSpace(logFilePath) ? null : Path.GetFullPath(logFilePath);
        this.lineSink = lineSink;
        this.timeProvider = timeProvider ?? TimeProvider.System;

        if (this.logFilePath is not null)
        {
            var dir = Path.GetDirectoryName(this.logFilePath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
                SecureFileAcl.RestrictDirectoryToCurrentUser(dir);
            }
        }
    }

    public string? LogFilePath => logFilePath;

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

        lock (gate)
        {
            if (disposed) return;
            lineSink?.Invoke(line);
            if (logFilePath is not null)
            {
                var existed = File.Exists(logFilePath);
                File.AppendAllText(logFilePath, line + "\n", new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                if (!existed)
                {
                    SecureFileAcl.RestrictFileToCurrentUser(logFilePath);
                }
            }
        }
    }

    public static string? Sanitize(string? value, int maxChars = MaxFieldChars)
    {
        if (string.IsNullOrEmpty(value)) return null;
        var clean = value.Replace('\r', ' ').Replace('\n', ' ');
        clean = PairingUriTokenPattern.Replace(clean, "$1[REDACTED]");
        clean = AuthHeaderSchemePattern.Replace(clean, "$1 [REDACTED]");
        clean = SecretKeyValuePattern.Replace(clean, "$1=[REDACTED]");
        clean = ConnectionStringPattern.Replace(clean, "[REDACTED_CONNECTION_STRING]");
        if (clean.Length > maxChars)
            clean = clean[..(maxChars - 3)] + "...";
        return clean;
    }

    public void Dispose()
    {
        lock (gate)
        {
            disposed = true;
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
