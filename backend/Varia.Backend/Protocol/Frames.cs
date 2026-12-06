using System.Buffers;
using System.Buffers.Binary;

namespace Varia.Backend.Protocol;

/// <summary>Protocol v2 limits shared with src/shared/ipc/wire/protocol.ts.</summary>
internal static class ProtocolLimits
{
    public const int Version = 2;
    public const int RequestBody = 4 * 1024 * 1024;
    public const int ResponseBody = 16 * 1024 * 1024;
    public const int EventBody = 256 * 1024;
    /// <summary>Essential (non-droppable) events: a result set's descriptor, whose 4,096 columns may take about 3.5 MB.</summary>
    public const int EssentialEventBody = 4 * 1024 * 1024;
}

internal enum FrameKind : byte { Hello = 1, Request = 2, Response = 3, Event = 4, Data = 5, Cancel = 6, Credit = 7, Ping = 8, Pong = 9, GoAway = 10 }

/// <summary>Which way the frames being read travel.</summary>
internal enum FrameDirection { ToBackend, ToMain }

/// <summary>The 16-byte little-endian header: magic 56 0A ("V", LF), kind, flags (0), body length, id, arg.</summary>
internal readonly record struct FrameHeader(FrameKind Kind, uint Length, uint Id, uint Arg)
{
    public const int Size = 16;
    public const byte Magic0 = 0x56;
    public const byte Magic1 = 0x0a;

    /// <summary>Kinds whose information is all in the header; every other kind has a non-empty body.</summary>
    public static bool HasEmptyBody(FrameKind kind) => kind is FrameKind.Cancel or FrameKind.Credit or FrameKind.Ping or FrameKind.Pong;

    public static bool Travels(FrameKind kind, FrameDirection direction) => direction == FrameDirection.ToBackend
        ? kind is FrameKind.Hello or FrameKind.Request or FrameKind.Cancel or FrameKind.Credit or FrameKind.Ping
        : kind is FrameKind.Hello or FrameKind.Response or FrameKind.Event or FrameKind.Data or FrameKind.Pong or FrameKind.GoAway;

    /// <summary>Validates magic, kind, direction, flags and the length rule (empty exactly for CANCEL, CREDIT, PING and
    /// PONG). The maximum body size is the reader's concern, so an oversized body can be skipped.</summary>
    public static FrameHeader Parse(ReadOnlySpan<byte> header, FrameDirection direction, long offset = 0)
    {
        if (header[0] != Magic0 || header[1] != Magic1) throw new ProtocolException(offset == 0 && header[0] == (byte)'{' ? "LEGACY" : "BAD_MAGIC", offset);
        var kind = (FrameKind)header[2];
        if (kind is < FrameKind.Hello or > FrameKind.GoAway) throw new ProtocolException("BAD_KIND", offset);
        if (!Travels(kind, direction)) throw new ProtocolException("BAD_DIRECTION", offset);
        if (header[3] != 0) throw new ProtocolException("BAD_FLAGS", offset);
        var length = BinaryPrimitives.ReadUInt32LittleEndian(header[4..]);
        if ((length == 0) != HasEmptyBody(kind)) throw new ProtocolException("BAD_LENGTH", offset);
        return new(kind, length, BinaryPrimitives.ReadUInt32LittleEndian(header[8..]), BinaryPrimitives.ReadUInt32LittleEndian(header[12..]));
    }

    public void Write(Span<byte> destination)
    {
        destination[0] = Magic0;
        destination[1] = Magic1;
        destination[2] = (byte)Kind;
        destination[3] = 0;
        BinaryPrimitives.WriteUInt32LittleEndian(destination[4..], Length);
        BinaryPrimitives.WriteUInt32LittleEndian(destination[8..], Id);
        BinaryPrimitives.WriteUInt32LittleEndian(destination[12..], Arg);
    }
}

/// <summary>A frame read from the stream. An oversized body was skipped: <see cref="Body"/> is empty and
/// <see cref="Oversize"/> is set, so the caller can answer it and stay in sync.</summary>
internal readonly record struct Frame(FrameHeader Header, byte[] Body, bool Oversize = false);

internal sealed class PooledBufferWriter(int initialCapacity) : IBufferWriter<byte>, IDisposable
{
    private byte[]? buffer;
    private int written;
    private int minCapacity = Math.Max(64, initialCapacity);

    public ReadOnlyMemory<byte> WrittenMemory => buffer is null ? ReadOnlyMemory<byte>.Empty : buffer.AsMemory(0, written);
    public ReadOnlySpan<byte> WrittenSpan => buffer is null ? ReadOnlySpan<byte>.Empty : buffer.AsSpan(0, written);
    public Span<byte> WrittenMutableSpan => buffer is null ? Span<byte>.Empty : buffer.AsSpan(0, written);
    public int WrittenCount => written;

    public void Prepare(int capacity)
    {
        written = 0;
        minCapacity = Math.Max(64, capacity);
        if (buffer is not null && buffer.Length < minCapacity) Grow(minCapacity);
    }

    public void Advance(int count)
    {
        if (count < 0 || buffer is null || written + count > buffer.Length) throw new ArgumentOutOfRangeException(nameof(count));
        written += count;
    }

    public Memory<byte> GetMemory(int sizeHint = 0)
    {
        Ensure(sizeHint);
        return buffer.AsMemory(written);
    }

    public Span<byte> GetSpan(int sizeHint = 0)
    {
        Ensure(sizeHint);
        return buffer.AsSpan(written);
    }

    private void Ensure(int sizeHint)
    {
        if (sizeHint < 0) throw new ArgumentOutOfRangeException(nameof(sizeHint));
        var needed = Math.Max(sizeHint, 1);
        if (buffer is null)
        {
            buffer = ArrayPool<byte>.Shared.Rent(Math.Max(minCapacity, needed));
            return;
        }
        if (buffer.Length - written >= needed) return;
        Grow(needed);
    }

    private void Grow(int needed)
    {
        var required = checked(written + needed);
        var currentLength = buffer?.Length ?? 0;
        var nextLength = currentLength == 0 ? Math.Max(minCapacity, required) : Math.Max(required, currentLength <= Array.MaxLength / 2 ? currentLength * 2 : Array.MaxLength);
        var next = ArrayPool<byte>.Shared.Rent(nextLength);
        if (buffer is not null)
        {
            if (written > 0) buffer.AsSpan(0, written).CopyTo(next);
            ArrayPool<byte>.Shared.Return(buffer);
        }
        buffer = next;
    }

    public void Reset(int maxRetainedBytes)
    {
        written = 0;
        if (buffer is not null && buffer.Length > maxRetainedBytes)
        {
            var old = buffer;
            buffer = null;
            ArrayPool<byte>.Shared.Return(old);
        }
    }

    public void Dispose()
    {
        written = 0;
        if (buffer is not null)
        {
            var old = buffer;
            buffer = null;
            ArrayPool<byte>.Shared.Return(old);
        }
    }
}

internal static class Frames
{
    private const int DefaultScratchCapacity = 4096;
    internal const int MaxRetainedScratchBytes = 256 * 1024;
    [ThreadStatic] private static PooledBufferWriter? msgPackScratch;

    internal static PooledBufferWriter RentScratch(ref PooledBufferWriter? slot, int minCapacity = DefaultScratchCapacity)
    {
        var buffer = slot;
        if (buffer is not null)
        {
            slot = null;
            buffer.Prepare(Math.Max(DefaultScratchCapacity, minCapacity));
            return buffer;
        }
        return new PooledBufferWriter(Math.Max(DefaultScratchCapacity, minCapacity));
    }

    internal static void ReturnScratch(ref PooledBufferWriter? slot, PooledBufferWriter buffer)
    {
        buffer.Reset(MaxRetainedScratchBytes);
        if (slot is null) slot = buffer;
        else buffer.Dispose();
    }

    /// <summary>One array holding the header and body, for a single write.</summary>
    public static byte[] Encode(FrameKind kind, uint id, uint arg, ReadOnlySpan<byte> body)
    {
        if ((body.Length == 0) != FrameHeader.HasEmptyBody(kind)) throw new ArgumentException("Invalid frame body length for its kind.", nameof(body));
        var frame = GC.AllocateUninitializedArray<byte>(FrameHeader.Size + body.Length);
        new FrameHeader(kind, (uint)body.Length, id, arg).Write(frame);
        body.CopyTo(frame.AsSpan(FrameHeader.Size));
        return frame;
    }

    /// <summary>Writes a MessagePack body into a reusable pooled scratch buffer directly after a reserved 16-byte header,
    /// then packs the header and body into one final exact-sized array.</summary>
    public static byte[] Encode(FrameKind kind, uint id, uint arg, Action<MsgPackWriter> write, int estimatedBodyBytes = DefaultScratchCapacity)
    {
        var buffer = RentScratch(ref msgPackScratch, checked(FrameHeader.Size + estimatedBodyBytes));
        try
        {
            _ = buffer.GetSpan(FrameHeader.Size);
            buffer.Advance(FrameHeader.Size);
            write(new MsgPackWriter(buffer));
            var bodyLength = buffer.WrittenCount - FrameHeader.Size;
            if ((bodyLength == 0) != FrameHeader.HasEmptyBody(kind)) throw new ArgumentException("Invalid frame body length for its kind.", nameof(write));
            new FrameHeader(kind, (uint)bodyLength, id, arg).Write(buffer.WrittenMutableSpan);
            return buffer.WrittenSpan.ToArray();
        }
        finally { ReturnScratch(ref msgPackScratch, buffer); }
    }
}

/// <summary>Reads frames on a dedicated thread. The header is validated before the body is allocated; an oversized
/// body is drained through a 64 KiB scratch buffer.</summary>
internal sealed class FrameReader(Stream input, FrameDirection direction, int maxBody)
{
    private readonly byte[] header = new byte[FrameHeader.Size];
    private byte[]? scratch;
    private long position;

    /// <summary>Stream offset of the next frame.</summary>
    public long Position => position;

    /// <summary>The next frame, or null at a clean end of stream. A stream ending inside a frame is TRUNCATED.</summary>
    public Frame? Read()
    {
        var start = position;
        var filled = input.ReadAtLeast(header, FrameHeader.Size, throwOnEndOfStream: false);
        if (filled == 0) return null;
        if (filled < FrameHeader.Size) throw new ProtocolException("TRUNCATED", start);
        var parsed = FrameHeader.Parse(header, direction, start);
        position += FrameHeader.Size;
        if (parsed.Length > maxBody)
        {
            scratch ??= new byte[64 * 1024];
            for (var remaining = (long)parsed.Length; remaining > 0;)
            {
                var read = input.Read(scratch, 0, (int)Math.Min(scratch.Length, remaining));
                if (read == 0) throw new ProtocolException("TRUNCATED", start);
                remaining -= read;
            }
            position += parsed.Length;
            return new Frame(parsed, [], Oversize: true);
        }
        var body = parsed.Length == 0 ? [] : new byte[parsed.Length];
        if (input.ReadAtLeast(body, body.Length, throwOnEndOfStream: false) < body.Length) throw new ProtocolException("TRUNCATED", start);
        position += parsed.Length;
        return new Frame(parsed, body);
    }
}
