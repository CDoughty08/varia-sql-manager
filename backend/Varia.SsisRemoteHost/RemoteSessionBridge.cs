using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Varia.SsisRemoteHost;

public enum RemoteFrameKind : byte
{
    Hello = 1,
    Request = 2,
    Response = 3,
    Event = 4,
    Data = 5,
    Cancel = 6,
    Credit = 7,
    Ping = 8,
    Pong = 9,
    GoAway = 10
}

public enum RemoteFrameDirection
{
    ToHost,
    ToClient
}

public readonly record struct RemoteFrameHeader(RemoteFrameKind Kind, uint Length, uint Id, uint Arg)
{
    public const int Size = 16;
    public const byte Magic0 = 0x56;
    public const byte Magic1 = 0x0A;

    public static bool HasEmptyBody(RemoteFrameKind kind) =>
        kind is RemoteFrameKind.Cancel or RemoteFrameKind.Credit or RemoteFrameKind.Ping or RemoteFrameKind.Pong;

    public static bool Travels(RemoteFrameKind kind, RemoteFrameDirection direction) => direction == RemoteFrameDirection.ToHost
        ? kind is RemoteFrameKind.Hello or RemoteFrameKind.Request or RemoteFrameKind.Cancel or RemoteFrameKind.Credit or RemoteFrameKind.Ping
        : kind is RemoteFrameKind.Hello or RemoteFrameKind.Response or RemoteFrameKind.Event or RemoteFrameKind.Data or RemoteFrameKind.Pong or RemoteFrameKind.GoAway;

    public static RemoteFrameHeader Parse(ReadOnlySpan<byte> header, RemoteFrameDirection direction)
    {
        if (header.Length < Size || header[0] != Magic0 || header[1] != Magic1)
            throw new InvalidDataException("BAD_MAGIC");
        var kind = (RemoteFrameKind)header[2];
        if (kind is < RemoteFrameKind.Hello or > RemoteFrameKind.GoAway)
            throw new InvalidDataException("BAD_KIND");
        if (!Travels(kind, direction))
            throw new InvalidDataException("BAD_DIRECTION");
        if (header[3] != 0)
            throw new InvalidDataException("BAD_FLAGS");
        var length = BinaryPrimitives.ReadUInt32LittleEndian(header[4..]);
        if ((length == 0) != HasEmptyBody(kind))
            throw new InvalidDataException("BAD_LENGTH");
        var id = BinaryPrimitives.ReadUInt32LittleEndian(header[8..]);
        var arg = BinaryPrimitives.ReadUInt32LittleEndian(header[12..]);
        return new RemoteFrameHeader(kind, length, id, arg);
    }

    public void Write(Span<byte> dest)
    {
        dest[0] = Magic0;
        dest[1] = Magic1;
        dest[2] = (byte)Kind;
        dest[3] = 0;
        BinaryPrimitives.WriteUInt32LittleEndian(dest[4..], Length);
        BinaryPrimitives.WriteUInt32LittleEndian(dest[8..], Id);
        BinaryPrimitives.WriteUInt32LittleEndian(dest[12..], Arg);
    }
}

public readonly record struct RemoteProtocolFrame(RemoteFrameHeader Header, byte[] Body, bool Oversize = false);

/// <summary>
/// Minimal Protocol v2 async frame & MessagePack helper shared between RemoteSessionBridge and tests.
/// Matches backend/Varia.SsisHost/Protocol/Frames.cs and MsgPack.cs wire formats exactly.
/// </summary>
public static class RemoteProtocolV2
{
    public const int MaxRequestBodyBytes = 4 * 1024 * 1024;
    public const int MaxResponseBodyBytes = 16 * 1024 * 1024;
    private const int MaxMsgPackDepth = 16;
    private const int MaxMsgPackEntries = 4096;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static byte[] EncodeFrame(RemoteFrameKind kind, uint id, uint arg, ReadOnlySpan<byte> body)
    {
        if ((body.Length == 0) != RemoteFrameHeader.HasEmptyBody(kind))
            throw new ArgumentException("Invalid frame body length for kind.", nameof(body));
        var buffer = new byte[RemoteFrameHeader.Size + body.Length];
        new RemoteFrameHeader(kind, (uint)body.Length, id, arg).Write(buffer);
        if (!body.IsEmpty)
            body.CopyTo(buffer.AsSpan(RemoteFrameHeader.Size));
        return buffer;
    }

    public static async ValueTask<RemoteProtocolFrame?> ReadFrameAsync(
        Stream stream,
        RemoteFrameDirection direction,
        int maxBodyBytes,
        CancellationToken ct)
    {
        var headerBuf = new byte[RemoteFrameHeader.Size];
        var readHeader = await ReadExactlyOrEofAsync(stream, headerBuf, ct).ConfigureAwait(false);
        if (readHeader == 0) return null;
        if (readHeader < RemoteFrameHeader.Size) throw new InvalidDataException("TRUNCATED");

        var header = RemoteFrameHeader.Parse(headerBuf, direction);
        if (header.Length > (uint)maxBodyBytes)
        {
            var scratch = new byte[64 * 1024];
            try
            {
                var remaining = (long)header.Length;
                while (remaining > 0)
                {
                    var chunk = (int)Math.Min(scratch.Length, remaining);
                    var n = await stream.ReadAsync(scratch.AsMemory(0, chunk), ct).ConfigureAwait(false);
                    if (n == 0) throw new InvalidDataException("TRUNCATED");
                    remaining -= n;
                }
            }
            finally
            {
                CryptographicOperations.ZeroMemory(scratch);
            }
            return new RemoteProtocolFrame(header, [], Oversize: true);
        }

        var body = header.Length == 0 ? [] : new byte[header.Length];
        if (body.Length > 0)
        {
            var readBody = await ReadExactlyOrEofAsync(stream, body, ct).ConfigureAwait(false);
            if (readBody < body.Length)
            {
                CryptographicOperations.ZeroMemory(body);
                throw new InvalidDataException("TRUNCATED");
            }
        }
        return new RemoteProtocolFrame(header, body);
    }

    public static async ValueTask WriteFrameAsync(
        Stream stream,
        RemoteFrameHeader header,
        ReadOnlyMemory<byte> body,
        CancellationToken ct)
    {
        var headerBuf = new byte[RemoteFrameHeader.Size];
        header.Write(headerBuf);
        await stream.WriteAsync(headerBuf, ct).ConfigureAwait(false);
        if (!body.IsEmpty)
            await stream.WriteAsync(body, ct).ConfigureAwait(false);
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    public static byte[] EncodeErrorResponseFrame(uint requestId, string code, string message)
    {
        var payload = EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["error"] = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["code"] = code,
                ["message"] = message
            }
        });
        return EncodeFrame(RemoteFrameKind.Response, requestId, 0, payload);
    }

    public static byte[] EncodeGoAwayFrame(string code, string message)
    {
        var payload = EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["code"] = code,
            ["message"] = message
        });
        return EncodeFrame(RemoteFrameKind.GoAway, 0, 0, payload);
    }

    public static byte[] EncodeControlValue(object? value)
    {
        using var ms = new MemoryStream();
        WriteValue(ms, value);
        return ms.ToArray();
    }

    public static byte[] EncodeMap(IReadOnlyDictionary<string, object?> map) => EncodeControlValue(map);

    public static Dictionary<string, object?>? TryDecodeControlMap(byte[] body)
    {
        if (body.Length == 0) return null;
        try
        {
            var pos = 0;
            var value = ReadValue(body, ref pos, 0);
            if (pos != body.Length) return null;
            return value as Dictionary<string, object?>;
        }
        catch
        {
            return null;
        }
    }

    private static async ValueTask<int> ReadExactlyOrEofAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var total = 0;
        while (total < buffer.Length)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(total, buffer.Length - total), ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    private static object? ReadValue(byte[] data, ref int pos, int depth)
    {
        if (depth > MaxMsgPackDepth) throw new InvalidDataException("DEPTH");
        if (pos >= data.Length) throw new InvalidDataException("TRUNCATED");
        var tag = data[pos++];

        if (tag <= 0x7F) return (long)tag;
        if (tag >= 0xE0) return (long)(sbyte)tag;
        if (tag == 0xC0) return null;
        if (tag == 0xC2) return false;
        if (tag == 0xC3) return true;

        if (tag >= 0xA0 && tag <= 0xBF) return ReadUtf8(data, ref pos, tag & 0x1F);
        if (tag == 0xD9) return ReadUtf8(data, ref pos, ReadByte(data, ref pos));
        if (tag == 0xDA) return ReadUtf8(data, ref pos, ReadUInt16BE(data, ref pos));
        if (tag == 0xDB) return ReadUtf8(data, ref pos, checked((int)ReadUInt32BE(data, ref pos)));

        if (tag == 0xCC) return (long)ReadByte(data, ref pos);
        if (tag == 0xCD) return (long)ReadUInt16BE(data, ref pos);
        if (tag == 0xCE) return (long)ReadUInt32BE(data, ref pos);
        if (tag == 0xCF) return checked((long)ReadUInt64BE(data, ref pos));
        if (tag == 0xD0) return (long)(sbyte)ReadByte(data, ref pos);
        if (tag == 0xD1) return (long)(short)ReadUInt16BE(data, ref pos);
        if (tag == 0xD2) return (long)(int)ReadUInt32BE(data, ref pos);
        if (tag == 0xD3) return (long)ReadUInt64BE(data, ref pos);
        if (tag == 0xCB) return BitConverter.Int64BitsToDouble((long)ReadUInt64BE(data, ref pos));

        if (tag >= 0x90 && tag <= 0x9F) return ReadArray(data, ref pos, tag & 0x0F, depth + 1);
        if (tag == 0xDC) return ReadArray(data, ref pos, ReadUInt16BE(data, ref pos), depth + 1);
        if (tag == 0xDD) return ReadArray(data, ref pos, checked((int)ReadUInt32BE(data, ref pos)), depth + 1);

        if (tag >= 0x80 && tag <= 0x8F) return ReadMap(data, ref pos, tag & 0x0F, depth + 1);
        if (tag == 0xDE) return ReadMap(data, ref pos, ReadUInt16BE(data, ref pos), depth + 1);
        if (tag == 0xDF) return ReadMap(data, ref pos, checked((int)ReadUInt32BE(data, ref pos)), depth + 1);

        throw new InvalidDataException("TYPE");
    }

    private static List<object?> ReadArray(byte[] data, ref int pos, int count, int depth)
    {
        if (count > MaxMsgPackEntries) throw new InvalidDataException("ARRAY_LIMIT");
        var list = new List<object?>(count);
        for (var i = 0; i < count; i++)
            list.Add(ReadValue(data, ref pos, depth));
        return list;
    }

    private static Dictionary<string, object?> ReadMap(byte[] data, ref int pos, int count, int depth)
    {
        if (count > MaxMsgPackEntries) throw new InvalidDataException("MAP_LIMIT");
        var map = new Dictionary<string, object?>(count, StringComparer.Ordinal);
        for (var i = 0; i < count; i++)
        {
            if (ReadValue(data, ref pos, depth) is not string key)
                throw new InvalidDataException("MAP_KEY");
            if (key is "__proto__" or "constructor" or "prototype")
                throw new InvalidDataException("FORBIDDEN_KEY");
            if (map.ContainsKey(key))
                throw new InvalidDataException("DUP_KEY");
            map[key] = ReadValue(data, ref pos, depth);
        }
        return map;
    }

    private static string ReadUtf8(byte[] data, ref int pos, int len)
    {
        if (len < 0 || pos + len > data.Length) throw new InvalidDataException("TRUNCATED");
        var text = StrictUtf8.GetString(data, pos, len);
        pos += len;
        return text;
    }

    private static byte ReadByte(byte[] data, ref int pos)
    {
        if (pos >= data.Length) throw new InvalidDataException("TRUNCATED");
        return data[pos++];
    }

    private static ushort ReadUInt16BE(byte[] data, ref int pos)
    {
        if (pos + 2 > data.Length) throw new InvalidDataException("TRUNCATED");
        var val = BinaryPrimitives.ReadUInt16BigEndian(data.AsSpan(pos, 2));
        pos += 2;
        return val;
    }

    private static uint ReadUInt32BE(byte[] data, ref int pos)
    {
        if (pos + 4 > data.Length) throw new InvalidDataException("TRUNCATED");
        var val = BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(pos, 4));
        pos += 4;
        return val;
    }

    private static ulong ReadUInt64BE(byte[] data, ref int pos)
    {
        if (pos + 8 > data.Length) throw new InvalidDataException("TRUNCATED");
        var val = BinaryPrimitives.ReadUInt64BigEndian(data.AsSpan(pos, 8));
        pos += 8;
        return val;
    }

    private static void WriteValue(Stream ms, object? value)
    {
        switch (value)
        {
            case null:
                ms.WriteByte(0xC0);
                break;
            case bool b:
                ms.WriteByte(b ? (byte)0xC3 : (byte)0xC2);
                break;
            case int i:
                WriteInt64(ms, i);
                break;
            case long l:
                WriteInt64(ms, l);
                break;
            case string s:
                WriteString(ms, s);
                break;
            case IReadOnlyDictionary<string, object?> map:
                WriteMap(ms, map);
                break;
            case IReadOnlyList<object?> list:
                WriteArray(ms, list);
                break;
            default:
                WriteString(ms, value.ToString() ?? string.Empty);
                break;
        }
    }

    private static void WriteInt64(Stream ms, long v)
    {
        if (v >= 0 && v <= 0x7F) { ms.WriteByte((byte)v); return; }
        if (v >= -32 && v < 0) { ms.WriteByte((byte)v); return; }
        if (v >= 0 && v <= byte.MaxValue) { ms.WriteByte(0xCC); ms.WriteByte((byte)v); return; }
        if (v >= 0 && v <= ushort.MaxValue) { ms.WriteByte(0xCD); WriteUInt16BE(ms, (ushort)v); return; }
        if (v >= 0 && v <= uint.MaxValue) { ms.WriteByte(0xCE); WriteUInt32BE(ms, (uint)v); return; }
        ms.WriteByte(0xD3);
        Span<byte> buf = stackalloc byte[8];
        BinaryPrimitives.WriteInt64BigEndian(buf, v);
        ms.Write(buf);
    }

    private static void WriteString(Stream ms, string s)
    {
        var bytes = StrictUtf8.GetBytes(s);
        if (bytes.Length <= 31) ms.WriteByte((byte)(0xA0 | bytes.Length));
        else if (bytes.Length <= byte.MaxValue) { ms.WriteByte(0xD9); ms.WriteByte((byte)bytes.Length); }
        else if (bytes.Length <= ushort.MaxValue) { ms.WriteByte(0xDA); WriteUInt16BE(ms, (ushort)bytes.Length); }
        else { ms.WriteByte(0xDB); WriteUInt32BE(ms, (uint)bytes.Length); }
        ms.Write(bytes);
    }

    private static void WriteMap(Stream ms, IReadOnlyDictionary<string, object?> map)
    {
        var nonNullCount = 0;
        foreach (var kv in map)
            if (kv.Value is not null) nonNullCount++;

        if (nonNullCount <= 15) ms.WriteByte((byte)(0x80 | nonNullCount));
        else if (nonNullCount <= ushort.MaxValue) { ms.WriteByte(0xDE); WriteUInt16BE(ms, (ushort)nonNullCount); }
        else { ms.WriteByte(0xDF); WriteUInt32BE(ms, (uint)nonNullCount); }

        foreach (var kv in map)
        {
            if (kv.Value is null) continue;
            WriteString(ms, kv.Key);
            WriteValue(ms, kv.Value);
        }
    }

    private static void WriteArray(Stream ms, IReadOnlyList<object?> list)
    {
        if (list.Count <= 15) ms.WriteByte((byte)(0x90 | list.Count));
        else if (list.Count <= ushort.MaxValue) { ms.WriteByte(0xDC); WriteUInt16BE(ms, (ushort)list.Count); }
        else { ms.WriteByte(0xDD); WriteUInt32BE(ms, (uint)list.Count); }
        foreach (var item in list)
            WriteValue(ms, item);
    }

    private static void WriteUInt16BE(Stream ms, ushort v)
    {
        Span<byte> buf = stackalloc byte[2];
        BinaryPrimitives.WriteUInt16BigEndian(buf, v);
        ms.Write(buf);
    }

    private static void WriteUInt32BE(Stream ms, uint v)
    {
        Span<byte> buf = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(buf, v);
        ms.Write(buf);
    }
}

public interface ISessionBackend : IAsyncDisposable
{
    Stream Input { get; }
    Stream Output { get; }
    int? ProcessId { get; }
}

public interface ISessionBackendFactory
{
    ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand);
}

/// <summary>
/// Spawns one local Varia.SsisHost.exe process per authenticated session, bound to a dedicated
/// Windows Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) so stream disconnect or timeout cleanly
/// terminates the child and all its descendants with zero orphans.
/// </summary>
public sealed class SsisHostChildBackendFactory : ISessionBackendFactory
{
    public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand)
    {
        var exe = policy.SsisHostExecutablePath;
        if (!File.Exists(exe))
            throw new FileNotFoundException($"Varia.SsisHost executable not found at '{exe}'.", exe);

        var startInfo = new ProcessStartInfo
        {
            FileName = exe,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        foreach (var kv in policy.BuildChildPolicyEnvironment())
            startInfo.Environment[kv.Key] = kv.Value;
        if (!string.IsNullOrWhiteSpace(targetBand))
            startInfo.Environment["VARIA_SSIS_PREFERRED_BAND"] = targetBand.Trim();

        var proc = new Process { StartInfo = startInfo };
        if (!proc.Start())
        {
            proc.Dispose();
            throw new InvalidOperationException($"Failed to start '{exe}'.");
        }

        // Drain stderr asynchronously so child diagnostics never block the pipe.
        _ = Task.Run(async () =>
        {
            try
            {
                while (await proc.StandardError.ReadLineAsync().ConfigureAwait(false) is not null) { }
            }
            catch { }
        });

        SessionJobObject? job = null;
        if (OperatingSystem.IsWindows())
        {
            job = new SessionJobObject();
            try
            {
                job.AssignProcess(proc);
            }
            catch
            {
                job.Dispose();
                try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); } catch { }
                proc.Dispose();
                throw;
            }
        }

        return new ProcessSessionBackend(proc, job);
    }

    private sealed class ProcessSessionBackend : ISessionBackend
    {
        private readonly Process process;
        private readonly SessionJobObject? jobObject;
        private int disposed;

        public ProcessSessionBackend(Process process, SessionJobObject? jobObject)
        {
            this.process = process;
            this.jobObject = jobObject;
        }

        public Stream Input => process.StandardInput.BaseStream;
        public Stream Output => process.StandardOutput.BaseStream;
        public int? ProcessId
        {
            get
            {
                try { return process.Id; } catch { return null; }
            }
        }

        public ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0)
                return ValueTask.CompletedTask;

            try { process.StandardInput.Close(); } catch { }
            if (OperatingSystem.IsWindows())
            {
                try { jobObject?.Dispose(); } catch { }
            }
            try
            {
                if (!process.HasExited)
                    process.Kill(entireProcessTree: true);
            }
            catch { }
            try { process.Dispose(); } catch { }
            return ValueTask.CompletedTask;
        }
    }
}

/// <summary>
/// Windows Job Object configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class SessionJobObject : IDisposable
{
    private const uint JobObjectLimitKillOnJobClose = 0x00002000;
    private const int JobObjectExtendedLimitInformationClass = 9;

    private readonly SafeJobHandle handle;
    private bool disposed;

    public SessionJobObject()
    {
        var raw = CreateJobObjectW(IntPtr.Zero, null);
        if (raw == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed.");
        handle = new SafeJobHandle(raw);

        var info = new JobObjectExtendedLimitInformation
        {
            BasicLimitInformation = new JobObjectBasicLimitInformation
            {
                LimitFlags = JobObjectLimitKillOnJobClose
            }
        };

        var length = Marshal.SizeOf<JobObjectExtendedLimitInformation>();
        var ptr = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(info, ptr, fDeleteOld: false);
            if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformationClass, ptr, (uint)length))
            {
                var err = Marshal.GetLastWin32Error();
                handle.Dispose();
                throw new Win32Exception(err, "SetInformationJobObject(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) failed.");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(ptr);
        }
    }

    public bool IsClosed => disposed || handle.IsClosed || handle.IsInvalid;

    public void AssignProcess(Process process)
    {
        if (process is null) throw new ArgumentNullException(nameof(process));
        if (disposed) throw new ObjectDisposedException(nameof(SessionJobObject));
        if (!AssignProcessToJobObject(handle, process.Handle))
        {
            var err = Marshal.GetLastWin32Error();
            if (process.HasExited) return;
            throw new Win32Exception(err, $"AssignProcessToJobObject failed for PID {process.Id}.");
        }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        handle.Dispose();
    }

    private sealed class SafeJobHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        internal SafeJobHandle(IntPtr existing) : base(ownsHandle: true) => SetHandle(existing);
        protected override bool ReleaseHandle() => CloseHandle(handle);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectBasicLimitInformation
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectExtendedLimitInformation
    {
        public JobObjectBasicLimitInformation BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string? lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(SafeJobHandle hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(SafeJobHandle hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);
}

/// <summary>
/// Frame-aware Protocol v2 proxy bridging authenticated HTTP/2 full-duplex streams to session-scoped
/// Varia.SsisHost child processes while enforcing 4 MiB frame caps, MaxConcurrentRuns, idle timeouts,
/// AllowedRoots path containment, sensitive frame zeroing, and immutable zero-secret audit logging.
/// </summary>
public sealed class RemoteSessionBridge
{
    private static readonly HashSet<string> SensitiveRequestMethods = new(StringComparer.Ordinal)
    {
        "ssisHost.stage.chunk",
        "stage.upload",
        "ssisHost.dpapi.protect",
        "ssisHost.dpapi.unprotect",
        "ssisHost.connection.test",
        "ssisHost.winforms.open",
        "winforms.open",
        "ssisHost.metadata.refresh",
        "ssisHost.exec.run",
        "exec.run",
        "ssisHost.exec.validate",
        "validate"
    };

    private static readonly HashSet<string> SensitiveResponseMethods = new(StringComparer.Ordinal)
    {
        "ssisHost.dpapi.unprotect",
        "ssisHost.winforms.open",
        "winforms.open"
    };

    private static readonly HashSet<string> PathEnforcedMethods = new(StringComparer.Ordinal)
    {
        "exec.run",
        "ssisHost.exec.run",
        "validate",
        "ssisHost.exec.validate",
        "winforms.open",
        "ssisHost.winforms.open",
        "stage.upload",
        "ssisHost.stage.begin",
        "ssisHost.connection.test"
    };

    private static readonly string[] PathParameterKeys =
    [
        "workspaceRoot",
        "packagePath",
        "projectPath",
        "filePath",
        "path",
        "inputPath",
        "outputPath",
        "sourcePath"
    ];

    private readonly ValidatedRemotePolicy policy;
    private readonly RemoteAuditLogger audit;
    private readonly ISessionBackendFactory backendFactory;
    private readonly SemaphoreSlim runSlots;
    private int activeSessions;
    private int activeRuns;

    /// <summary>Optional test hook invoked with the zeroed buffer right after a sensitive frame is cleared.</summary>
    internal Action<byte[]>? OnSensitiveFrameZeroed { get; set; }

    public RemoteSessionBridge(
        ValidatedRemotePolicy policy,
        RemoteAuditLogger audit,
        ISessionBackendFactory? backendFactory = null)
    {
        this.policy = policy ?? throw new ArgumentNullException(nameof(policy));
        this.audit = audit ?? throw new ArgumentNullException(nameof(audit));
        this.backendFactory = backendFactory ?? new SsisHostChildBackendFactory();
        runSlots = new SemaphoreSlim(policy.MaxConcurrentRuns, policy.MaxConcurrentRuns);
    }

    public int ActiveSessions => Volatile.Read(ref activeSessions);
    public int ActiveRuns => Volatile.Read(ref activeRuns);

    public async Task BridgeAsync(
        Stream clientInput,
        Stream clientOutput,
        string clientThumbprint,
        string clientSubject,
        string remoteIp,
        string? targetBand,
        CancellationToken requestAborted)
    {
        var sessionId = Guid.NewGuid().ToString("N")[..16];
        Interlocked.Increment(ref activeSessions);
        audit.Record(
            "session.opened",
            "ok",
            clientThumbprint: clientThumbprint,
            clientSubject: clientSubject,
            remoteIp: remoteIp,
            sessionId: sessionId);

        ISessionBackend? backend = null;
        var activeSessionRuns = new ConcurrentDictionary<uint, string>();
        var pendingMethods = new ConcurrentDictionary<uint, string>();
        using var clientWriteLock = new SemaphoreSlim(1, 1);
        using var idleCts = new CancellationTokenSource();
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(requestAborted, idleCts.Token);

        void ResetIdleTimer()
        {
            try { idleCts.CancelAfter(TimeSpan.FromSeconds(policy.IdleTimeoutSeconds)); } catch { }
        }

        try
        {
            backend = backendFactory.CreateSessionBackend(policy, targetBand);
            ResetIdleTimer();

            var clientToHost = PumpClientToHostAsync(
                clientInput,
                clientOutput,
                clientWriteLock,
                backend.Input,
                sessionId,
                clientThumbprint,
                clientSubject,
                remoteIp,
                activeSessionRuns,
                pendingMethods,
                ResetIdleTimer,
                linkedCts.Token);

            var hostToClient = PumpHostToClientAsync(
                backend.Output,
                clientOutput,
                clientWriteLock,
                sessionId,
                clientThumbprint,
                clientSubject,
                remoteIp,
                activeSessionRuns,
                pendingMethods,
                ResetIdleTimer,
                linkedCts.Token);

            await Task.WhenAny(clientToHost, hostToClient).ConfigureAwait(false);
            linkedCts.Cancel();
            try { await Task.WhenAll(clientToHost, hostToClient).ConfigureAwait(false); } catch { }
        }
        finally
        {
            // Release any run slots still held by this session on disconnect/timeout.
            foreach (var kv in activeSessionRuns)
            {
                if (activeSessionRuns.TryRemove(kv.Key, out var pkgName))
                {
                    ReleaseRunSlot();
                    audit.Record(
                        "rpc.exec.end",
                        idleCts.IsCancellationRequested ? "idleTimeout" : "disconnected",
                        clientThumbprint: clientThumbprint,
                        clientSubject: clientSubject,
                        remoteIp: remoteIp,
                        sessionId: sessionId,
                        method: "ssisHost.exec.run",
                        packageName: pkgName,
                        exitCode: -1);
                }
            }

            if (backend is not null)
                await backend.DisposeAsync().ConfigureAwait(false);

            Interlocked.Decrement(ref activeSessions);
            audit.Record(
                "session.closed",
                idleCts.IsCancellationRequested ? "idleTimeout" : "ok",
                clientThumbprint: clientThumbprint,
                clientSubject: clientSubject,
                remoteIp: remoteIp,
                sessionId: sessionId);
        }
    }

    private async Task PumpClientToHostAsync(
        Stream clientInput,
        Stream clientOutput,
        SemaphoreSlim clientWriteLock,
        Stream hostInput,
        string sessionId,
        string clientThumbprint,
        string clientSubject,
        string remoteIp,
        ConcurrentDictionary<uint, string> activeSessionRuns,
        ConcurrentDictionary<uint, string> pendingMethods,
        Action resetIdle,
        CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                RemoteProtocolFrame? maybeFrame;
                try
                {
                    maybeFrame = await RemoteProtocolV2.ReadFrameAsync(
                        clientInput,
                        RemoteFrameDirection.ToHost,
                        RemoteProtocolV2.MaxRequestBodyBytes,
                        ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (InvalidDataException ex)
                {
                    audit.Record(
                        "policy.denied",
                        "denied",
                        clientThumbprint: clientThumbprint,
                        clientSubject: clientSubject,
                        remoteIp: remoteIp,
                        sessionId: sessionId,
                        reason: $"Protocol violation: {ex.Message}");
                    await SendToClientLockedAsync(
                        clientOutput,
                        clientWriteLock,
                        RemoteProtocolV2.EncodeGoAwayFrame("PROTOCOL_ERROR", $"Invalid Protocol v2 frame ({ex.Message})."),
                        CancellationToken.None).ConfigureAwait(false);
                    break;
                }

                if (!maybeFrame.HasValue)
                    break;

                resetIdle();
                var frame = maybeFrame.Value;

                if (frame.Oversize)
                {
                    audit.Record(
                        "policy.denied",
                        "denied",
                        clientThumbprint: clientThumbprint,
                        clientSubject: clientSubject,
                        remoteIp: remoteIp,
                        sessionId: sessionId,
                        reason: $"Request frame exceeded 4 MiB cap ({frame.Header.Length} bytes).");
                    if (frame.Header.Kind == RemoteFrameKind.Request)
                    {
                        await SendToClientLockedAsync(
                            clientOutput,
                            clientWriteLock,
                            RemoteProtocolV2.EncodeErrorResponseFrame(
                                frame.Header.Id,
                                "TOO_LARGE",
                                $"Request frame exceeds {RemoteProtocolV2.MaxRequestBodyBytes} byte limit."),
                            ct).ConfigureAwait(false);
                    }
                    continue;
                }

                var isSensitive = false;
                try
                {
                    if (frame.Header.Kind == RemoteFrameKind.Request)
                    {
                        var control = RemoteProtocolV2.TryDecodeControlMap(frame.Body);
                        var method = control?.TryGetValue("method", out var mObj) == true ? mObj as string : null;
                        var paramMap = control?.TryGetValue("params", out var pObj) == true ? pObj as Dictionary<string, object?> : null;

                        if (method is not null)
                        {
                            isSensitive = SensitiveRequestMethods.Contains(method);
                            pendingMethods[frame.Header.Id] = method;

                            var denial = EvaluateRequestPolicy(method, paramMap, out var isExecRun, out var pkgName, out var payloadHash);
                            if (denial is not null)
                            {
                                pendingMethods.TryRemove(frame.Header.Id, out _);
                                audit.Record(
                                    "policy.denied",
                                    "denied",
                                    clientThumbprint: clientThumbprint,
                                    clientSubject: clientSubject,
                                    remoteIp: remoteIp,
                                    sessionId: sessionId,
                                    method: method,
                                    packageName: pkgName,
                                    reason: denial.Value.Message);
                                await SendToClientLockedAsync(
                                    clientOutput,
                                    clientWriteLock,
                                    RemoteProtocolV2.EncodeErrorResponseFrame(frame.Header.Id, denial.Value.Code, denial.Value.Message),
                                    ct).ConfigureAwait(false);
                                continue;
                            }

                            if (isExecRun)
                            {
                                if (!TryAcquireRunSlot())
                                {
                                    pendingMethods.TryRemove(frame.Header.Id, out _);
                                    var msg = $"Remote host concurrency limit reached (maxConcurrentRuns={policy.MaxConcurrentRuns}).";
                                    audit.Record(
                                        "policy.denied",
                                        "denied",
                                        clientThumbprint: clientThumbprint,
                                        clientSubject: clientSubject,
                                        remoteIp: remoteIp,
                                        sessionId: sessionId,
                                        method: method,
                                        packageName: pkgName,
                                        reason: msg);
                                    await SendToClientLockedAsync(
                                        clientOutput,
                                        clientWriteLock,
                                        RemoteProtocolV2.EncodeErrorResponseFrame(frame.Header.Id, "CONCURRENCY_LIMIT", msg),
                                        ct).ConfigureAwait(false);
                                    continue;
                                }

                                activeSessionRuns[frame.Header.Id] = pkgName ?? "package";
                                audit.Record(
                                    "rpc.exec.start",
                                    "started",
                                    clientThumbprint: clientThumbprint,
                                    clientSubject: clientSubject,
                                    remoteIp: remoteIp,
                                    sessionId: sessionId,
                                    method: method,
                                    packageName: pkgName,
                                    payloadSha256: payloadHash);
                            }
                        }
                    }

                    await RemoteProtocolV2.WriteFrameAsync(hostInput, frame.Header, frame.Body, ct).ConfigureAwait(false);
                }
                finally
                {
                    if (isSensitive && frame.Body.Length > 0)
                    {
                        CryptographicOperations.ZeroMemory(frame.Body);
                        OnSensitiveFrameZeroed?.Invoke(frame.Body);
                    }
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
    }

    private async Task PumpHostToClientAsync(
        Stream hostOutput,
        Stream clientOutput,
        SemaphoreSlim clientWriteLock,
        string sessionId,
        string clientThumbprint,
        string clientSubject,
        string remoteIp,
        ConcurrentDictionary<uint, string> activeSessionRuns,
        ConcurrentDictionary<uint, string> pendingMethods,
        Action resetIdle,
        CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var maybeFrame = await RemoteProtocolV2.ReadFrameAsync(
                    hostOutput,
                    RemoteFrameDirection.ToClient,
                    RemoteProtocolV2.MaxResponseBodyBytes,
                    ct).ConfigureAwait(false);
                if (!maybeFrame.HasValue)
                    break;

                resetIdle();
                var frame = maybeFrame.Value;
                if (frame.Oversize)
                    continue;

                var isSensitiveResponse = false;
                try
                {
                    if (frame.Header.Kind == RemoteFrameKind.Response)
                    {
                        if (pendingMethods.TryRemove(frame.Header.Id, out var method))
                            isSensitiveResponse = SensitiveResponseMethods.Contains(method);

                        if (activeSessionRuns.TryRemove(frame.Header.Id, out var pkgName))
                        {
                            ReleaseRunSlot();
                            var respMap = RemoteProtocolV2.TryDecodeControlMap(frame.Body);
                            var hasError = respMap?.ContainsKey("error") == true;
                            var resultMap = respMap?.TryGetValue("result", out var rObj) == true ? rObj as Dictionary<string, object?> : null;
                            var okFlag = resultMap?.TryGetValue("ok", out var okObj) == true && okObj is bool b && b;
                            var exitCode = hasError ? 1 : (resultMap is null || okFlag ? 0 : 1);
                            audit.Record(
                                "rpc.exec.end",
                                exitCode == 0 ? "succeeded" : "failed",
                                clientThumbprint: clientThumbprint,
                                clientSubject: clientSubject,
                                remoteIp: remoteIp,
                                sessionId: sessionId,
                                method: "ssisHost.exec.run",
                                packageName: pkgName,
                                exitCode: exitCode);
                        }
                    }

                    var encoded = RemoteProtocolV2.EncodeFrame(frame.Header.Kind, frame.Header.Id, frame.Header.Arg, frame.Body);
                    try
                    {
                        await SendToClientLockedAsync(clientOutput, clientWriteLock, encoded, ct).ConfigureAwait(false);
                    }
                    finally
                    {
                        if (isSensitiveResponse)
                            CryptographicOperations.ZeroMemory(encoded);
                    }
                }
                finally
                {
                    if (isSensitiveResponse && frame.Body.Length > 0)
                    {
                        CryptographicOperations.ZeroMemory(frame.Body);
                        OnSensitiveFrameZeroed?.Invoke(frame.Body);
                    }
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
    }

    private (string Code, string Message)? EvaluateRequestPolicy(
        string method,
        Dictionary<string, object?>? parameters,
        out bool isExecRun,
        out string? packageName,
        out string? payloadSha256)
    {
        isExecRun = method is "exec.run" or "ssisHost.exec.run";
        packageName = null;
        payloadSha256 = null;

        if (parameters is null) return null;

        if (parameters.TryGetValue("packageEntryName", out var entryObj) && entryObj is string entryStr && !string.IsNullOrWhiteSpace(entryStr))
            packageName = Path.GetFileName(entryStr.Trim());
        else if (parameters.TryGetValue("packagePath", out var pkgPathObj) && pkgPathObj is string pkgPathStr && !string.IsNullOrWhiteSpace(pkgPathStr))
            packageName = Path.GetFileName(pkgPathStr.Trim());

        if (parameters.TryGetValue("packageXmlBase64", out var xmlObj) && xmlObj is string xmlB64)
        {
            var approxBytes = (xmlB64.Length * 3L) / 4L;
            if (approxBytes > policy.MaxStagedPayloadBytes)
                return ("TOO_LARGE", $"Inline payload exceeds maxStagedPayloadBytes ({policy.MaxStagedPayloadBytes} bytes).");
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes(xmlB64));
            payloadSha256 = Convert.ToHexString(hash).ToLowerInvariant();
        }

        if (method is "winforms.open" or "ssisHost.winforms.open" && !policy.AllowRemoteWinForms)
            return ("POLICY_WINFORMS_DISABLED", "Remote WinForms editors are disabled by host policy (allowRemoteWinForms=false).");

        if (method is "stage.upload" or "ssisHost.stage.begin")
        {
            if (parameters.TryGetValue("totalBytes", out var tbObj) && tbObj is long tb && tb > policy.MaxStagedPayloadBytes)
                return ("TOO_LARGE", $"Staged payload ({tb} bytes) exceeds maxStagedPayloadBytes ({policy.MaxStagedPayloadBytes} bytes).");
            if (parameters.TryGetValue("relativePath", out var relObj) && relObj is string relPath)
            {
                if (!ValidatedRemotePolicy.ValidateConfinedRelativePath(relPath, out _, out var relErr))
                    return ("POLICY_PATH_DENIED", relErr ?? "Invalid relative staging path.");
            }
        }

        if (PathEnforcedMethods.Contains(method))
        {
            foreach (var key in PathParameterKeys)
            {
                if (parameters.TryGetValue(key, out var valObj) && valObj is string pathVal && !string.IsNullOrWhiteSpace(pathVal))
                {
                    if (!policy.TryValidateContainedPath(pathVal, out _, out var reason))
                        return ("POLICY_PATH_DENIED", $"Parameter '{key}' denied by host policy: {reason}");
                }
            }

            if (method == "ssisHost.connection.test"
                && parameters.TryGetValue("creationName", out var cnObj) && cnObj is string creationName
                && parameters.TryGetValue("connectionString", out var csObj) && csObj is string connStr)
            {
                var upper = creationName.Trim().ToUpperInvariant();
                if (upper is "FILE" or "FLATFILE" or "MULTIFILE"
                    || upper.StartsWith("FILE:", StringComparison.Ordinal)
                    || upper.StartsWith("FLATFILE:", StringComparison.Ordinal))
                {
                    if (!policy.TryValidateContainedPath(connStr, out _, out var reason))
                        return ("POLICY_PATH_DENIED", $"File connection path denied by host policy: {reason}");
                }
            }
        }

        return null;
    }

    private bool TryAcquireRunSlot()
    {
        if (!runSlots.Wait(0))
            return false;
        Interlocked.Increment(ref activeRuns);
        return true;
    }

    private void ReleaseRunSlot()
    {
        Interlocked.Decrement(ref activeRuns);
        runSlots.Release();
    }

    private static async Task SendToClientLockedAsync(Stream clientOutput, SemaphoreSlim gate, byte[] frameBytes, CancellationToken ct)
    {
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await clientOutput.WriteAsync(frameBytes, ct).ConfigureAwait(false);
            await clientOutput.FlushAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }
}
