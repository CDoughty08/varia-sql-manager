using System;
using System.IO;

namespace Varia.SsisHost.Protocol;

/// <summary>Protocol v2 limits shared with src/shared/ipc/wire/protocol.ts.</summary>
internal static class ProtocolLimits
{
    public const int Version = 2;
    public const int RequestBody = 4 * 1024 * 1024;
    public const int ResponseBody = 16 * 1024 * 1024;
    public const int EventBody = 256 * 1024;
    public const int EssentialEventBody = 4 * 1024 * 1024;
}

internal enum FrameKind : byte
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

internal enum FrameDirection
{
    ToHost,
    ToMain
}

/// <summary>The 16-byte little-endian header: magic 56 0A ("V", LF), kind, flags (0), body length, id, arg.</summary>
internal readonly struct FrameHeader
{
    public const int Size = 16;
    public const byte Magic0 = 0x56;
    public const byte Magic1 = 0x0a;

    public FrameHeader(FrameKind kind, uint length, uint id, uint arg)
    {
        Kind = kind;
        Length = length;
        Id = id;
        Arg = arg;
    }

    public FrameKind Kind { get; }
    public uint Length { get; }
    public uint Id { get; }
    public uint Arg { get; }

    public static bool HasEmptyBody(FrameKind kind) =>
        kind == FrameKind.Cancel || kind == FrameKind.Credit || kind == FrameKind.Ping || kind == FrameKind.Pong;

    public static bool Travels(FrameKind kind, FrameDirection direction) => direction == FrameDirection.ToHost
        ? kind == FrameKind.Hello || kind == FrameKind.Request || kind == FrameKind.Cancel || kind == FrameKind.Credit || kind == FrameKind.Ping
        : kind == FrameKind.Hello || kind == FrameKind.Response || kind == FrameKind.Event || kind == FrameKind.Data || kind == FrameKind.Pong || kind == FrameKind.GoAway;

    public static FrameHeader Parse(byte[] header, int offset, FrameDirection direction, long streamOffset = 0)
    {
        if (header[offset] != Magic0 || header[offset + 1] != Magic1)
            throw new ProtocolException(streamOffset == 0 && header[offset] == (byte)'{' ? "LEGACY" : "BAD_MAGIC", streamOffset);
        var kind = (FrameKind)header[offset + 2];
        if (kind < FrameKind.Hello || kind > FrameKind.GoAway)
            throw new ProtocolException("BAD_KIND", streamOffset);
        if (!Travels(kind, direction))
            throw new ProtocolException("BAD_DIRECTION", streamOffset);
        if (header[offset + 3] != 0)
            throw new ProtocolException("BAD_FLAGS", streamOffset);
        var length = ReadUInt32LittleEndian(header, offset + 4);
        if ((length == 0) != HasEmptyBody(kind))
            throw new ProtocolException("BAD_LENGTH", streamOffset);
        var id = ReadUInt32LittleEndian(header, offset + 8);
        var arg = ReadUInt32LittleEndian(header, offset + 12);
        return new FrameHeader(kind, length, id, arg);
    }

    public void Write(byte[] destination, int offset)
    {
        destination[offset] = Magic0;
        destination[offset + 1] = Magic1;
        destination[offset + 2] = (byte)Kind;
        destination[offset + 3] = 0;
        WriteUInt32LittleEndian(destination, offset + 4, Length);
        WriteUInt32LittleEndian(destination, offset + 8, Id);
        WriteUInt32LittleEndian(destination, offset + 12, Arg);
    }

    internal static uint ReadUInt32LittleEndian(byte[] buffer, int offset) =>
        (uint)(buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16) | (buffer[offset + 3] << 24));

    internal static void WriteUInt32LittleEndian(byte[] buffer, int offset, uint value)
    {
        buffer[offset] = (byte)value;
        buffer[offset + 1] = (byte)(value >> 8);
        buffer[offset + 2] = (byte)(value >> 16);
        buffer[offset + 3] = (byte)(value >> 24);
    }
}

internal readonly struct Frame
{
    public Frame(FrameHeader header, byte[] body, bool oversize = false)
    {
        Header = header;
        Body = body;
        Oversize = oversize;
    }

    public FrameHeader Header { get; }
    public byte[] Body { get; }
    public bool Oversize { get; }
}

internal static class Frames
{
    public static byte[] Encode(FrameKind kind, uint id, uint arg, byte[] body)
    {
        if ((body.Length == 0) != FrameHeader.HasEmptyBody(kind))
            throw new ArgumentException("Invalid frame body length for its kind.", nameof(body));
        var frame = new byte[FrameHeader.Size + body.Length];
        new FrameHeader(kind, (uint)body.Length, id, arg).Write(frame, 0);
        if (body.Length > 0)
            Buffer.BlockCopy(body, 0, frame, FrameHeader.Size, body.Length);
        return frame;
    }
}

/// <summary>Reads frames on a dedicated background thread. Validates headers before allocation and drains oversize bodies through a 64 KiB scratch buffer.</summary>
internal sealed class FrameReader
{
    private readonly Stream input;
    private readonly FrameDirection direction;
    private readonly int maxBody;
    private readonly byte[] header = new byte[FrameHeader.Size];
    private byte[]? scratch;
    private long position;

    public FrameReader(Stream input, FrameDirection direction, int maxBody)
    {
        this.input = input;
        this.direction = direction;
        this.maxBody = maxBody;
    }

    public long Position => position;

    public Frame? Read()
    {
        var start = position;
        var filled = ReadAtLeast(input, header, 0, FrameHeader.Size);
        if (filled == 0) return null;
        if (filled < FrameHeader.Size) throw new ProtocolException("TRUNCATED", start);
        var parsed = FrameHeader.Parse(header, 0, direction, start);
        position += FrameHeader.Size;
        if (parsed.Length > maxBody)
        {
            scratch ??= new byte[64 * 1024];
            for (var remaining = (long)parsed.Length; remaining > 0;)
            {
                var chunk = (int)Math.Min(scratch.Length, remaining);
                var read = input.Read(scratch, 0, chunk);
                if (read == 0) throw new ProtocolException("TRUNCATED", start);
                remaining -= read;
            }
            SecureBuffer.Zero(scratch);
            position += parsed.Length;
            return new Frame(parsed, Array.Empty<byte>(), oversize: true);
        }
        var body = parsed.Length == 0 ? Array.Empty<byte>() : new byte[parsed.Length];
        if (body.Length > 0 && ReadAtLeast(input, body, 0, body.Length) < body.Length)
            throw new ProtocolException("TRUNCATED", start);
        position += parsed.Length;
        return new Frame(parsed, body);
    }

    private static int ReadAtLeast(Stream stream, byte[] buffer, int offset, int count)
    {
        var total = 0;
        while (total < count)
        {
            var read = stream.Read(buffer, offset + total, count - total);
            if (read == 0) break;
            total += read;
        }
        return total;
    }
}
