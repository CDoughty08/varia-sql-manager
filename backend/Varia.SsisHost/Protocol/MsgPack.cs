using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Runtime.CompilerServices;
using System.Text;

namespace Varia.SsisHost.Protocol;

/// <summary>Protocol violation carrying only a code and offset, never offending bytes or secrets.</summary>
internal sealed class ProtocolException : Exception
{
    public ProtocolException(string code, long offset) : base("Protocol " + code + " at offset " + offset)
    {
        Code = code;
        Offset = offset;
    }

    public string Code { get; }
    public long Offset { get; }
}

internal static class SecureBuffer
{
    /// <summary>Zeroes a sensitive byte buffer without allowing JIT dead-store elimination.</summary>
    [MethodImpl(MethodImplOptions.NoInlining | MethodImplOptions.NoOptimization)]
    public static void Zero(byte[]? buffer)
    {
        if (buffer is null || buffer.Length == 0) return;
        Array.Clear(buffer, 0, buffer.Length);
    }

    [MethodImpl(MethodImplOptions.NoInlining | MethodImplOptions.NoOptimization)]
    public static void Zero(byte[]? buffer, int offset, int count)
    {
        if (buffer is null || count <= 0) return;
        Array.Clear(buffer, offset, count);
    }
}

internal enum MsgPackType : byte { Nil, Boolean, Integer, Float, String, Binary, Array, Map }

/// <summary>Protocol v2 MessagePack subset reader matching src/shared/ipc/wire/msgpack.ts.</summary>
internal sealed class MsgPackReader
{
    public const long MaxSafeInteger = 9_007_199_254_740_991;
    public const int MaxDepth = 128;
    public const int MaxMapEntries = 32_768;
    public const int MaxArrayLength = 1_048_576;
    public const int MaxKeyBytes = 4096;

    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private readonly byte[] data;
    private readonly int end;
    private int position;

    public MsgPackReader(byte[] data, int offset = 0, int count = -1)
    {
        this.data = data;
        position = offset;
        end = count < 0 ? data.Length : offset + count;
    }

    public int Consumed => position;
    public int Remaining => end - position;

    private void Need(long bytes, int at)
    {
        if (bytes > end - position) throw new ProtocolException("TRUNCATED", at);
    }

    public byte PeekByte()
    {
        Need(1, position);
        return data[position];
    }

    public MsgPackType PeekType()
    {
        var tag = PeekByte();
        if (tag <= 0x7f || tag >= 0xe0 || (tag >= 0xcc && tag <= 0xd3)) return MsgPackType.Integer;
        if (tag <= 0x8f || tag == 0xde || tag == 0xdf) return MsgPackType.Map;
        if (tag <= 0x9f || tag == 0xdc || tag == 0xdd) return MsgPackType.Array;
        if (tag <= 0xbf || tag == 0xd9 || tag == 0xda || tag == 0xdb) return MsgPackType.String;
        if (tag == 0xc0) return MsgPackType.Nil;
        if (tag == 0xc2 || tag == 0xc3) return MsgPackType.Boolean;
        if (tag == 0xc4 || tag == 0xc5 || tag == 0xc6) return MsgPackType.Binary;
        if (tag == 0xcb) return MsgPackType.Float;
        throw new ProtocolException("TYPE", position);
    }

    private byte ReadByte()
    {
        Need(1, position);
        return data[position++];
    }

    private ushort ReadUInt16BE(int at)
    {
        Need(2, at);
        var value = (ushort)((data[position] << 8) | data[position + 1]);
        position += 2;
        return value;
    }

    private uint ReadUInt32BE(int at)
    {
        Need(4, at);
        var value = ((uint)data[position] << 24) | ((uint)data[position + 1] << 16) | ((uint)data[position + 2] << 8) | data[position + 3];
        position += 4;
        return value;
    }

    private ulong ReadUInt64BE(int at)
    {
        Need(8, at);
        var hi = ((uint)data[position] << 24) | ((uint)data[position + 1] << 16) | ((uint)data[position + 2] << 8) | data[position + 3];
        var lo = ((uint)data[position + 4] << 24) | ((uint)data[position + 5] << 16) | ((uint)data[position + 6] << 8) | data[position + 7];
        position += 8;
        return ((ulong)hi << 32) | lo;
    }

    public void ReadNil()
    {
        var at = position;
        if (ReadByte() != 0xc0) throw new ProtocolException("TYPE", at);
    }

    public bool ReadBoolean()
    {
        var at = position;
        var tag = ReadByte();
        if (tag == 0xc2) return false;
        if (tag == 0xc3) return true;
        throw new ProtocolException("TYPE", at);
    }

    public long ReadInt64()
    {
        var at = position;
        var tag = ReadByte();
        long value;
        if (tag <= 0x7f) value = tag;
        else if (tag >= 0xe0) value = (sbyte)tag;
        else if (tag == 0xcc) value = ReadByte();
        else if (tag == 0xcd) value = ReadUInt16BE(at);
        else if (tag == 0xce) value = ReadUInt32BE(at);
        else if (tag == 0xcf)
        {
            var unsigned = ReadUInt64BE(at);
            if (unsigned > MaxSafeInteger) throw new ProtocolException("NUMBER", at);
            value = (long)unsigned;
        }
        else if (tag == 0xd0) value = (sbyte)ReadByte();
        else if (tag == 0xd1) value = (short)ReadUInt16BE(at);
        else if (tag == 0xd2) value = (int)ReadUInt32BE(at);
        else if (tag == 0xd3) value = (long)ReadUInt64BE(at);
        else throw new ProtocolException("TYPE", at);

        if (value > MaxSafeInteger || value < -MaxSafeInteger)
            throw new ProtocolException("NUMBER", at);
        return value;
    }

    public ulong ReadUInt64()
    {
        var at = position;
        var value = ReadInt64();
        if (value < 0) throw new ProtocolException("NUMBER", at);
        return (ulong)value;
    }

    public double ReadDouble()
    {
        var at = position;
        if (ReadByte() != 0xcb) throw new ProtocolException("TYPE", at);
        var value = BitConverter.Int64BitsToDouble((long)ReadUInt64BE(at));
        if (double.IsNaN(value) || double.IsInfinity(value))
            throw new ProtocolException("NUMBER", at);
        return value == 0.0 ? 0.0 : value;
    }

    public uint ReadStringHeader()
    {
        var at = position;
        var tag = ReadByte();
        if (tag >= 0xa0 && tag <= 0xbf) return (uint)(tag & 0x1f);
        if (tag == 0xd9) return ReadByte();
        if (tag == 0xda) return ReadUInt16BE(at);
        if (tag == 0xdb) return ReadUInt32BE(at);
        throw new ProtocolException("TYPE", at);
    }

    public string ReadString(int maxBytes = int.MaxValue)
    {
        var at = position;
        var length = ReadStringHeader();
        if (length > (uint)maxBytes) throw new ProtocolException("KEY_LENGTH", at);
        Need(length, at);
        var len = (int)length;
        try
        {
            var text = StrictUtf8.GetString(data, position, len);
            position += len;
            return text;
        }
        catch (DecoderFallbackException)
        {
            throw new ProtocolException("UTF8", at);
        }
    }

    public uint ReadBinaryHeader()
    {
        var at = position;
        var tag = ReadByte();
        if (tag == 0xc4) return ReadByte();
        if (tag == 0xc5) return ReadUInt16BE(at);
        if (tag == 0xc6) return ReadUInt32BE(at);
        throw new ProtocolException("TYPE", at);
    }

    public void SkipBinary()
    {
        var at = position;
        var length = ReadBinaryHeader();
        Need(length, at);
        position += (int)length;
    }

    public uint ReadArrayHeader()
    {
        var at = position;
        var tag = ReadByte();
        if (tag >= 0x90 && tag <= 0x9f) return (uint)(tag & 0x0f);
        if (tag == 0xdc) return ReadUInt16BE(at);
        if (tag == 0xdd) return ReadUInt32BE(at);
        throw new ProtocolException("TYPE", at);
    }

    public uint ReadMapHeader()
    {
        var at = position;
        var tag = ReadByte();
        if (tag >= 0x80 && tag <= 0x8f) return (uint)(tag & 0x0f);
        if (tag == 0xde) return ReadUInt16BE(at);
        if (tag == 0xdf) return ReadUInt32BE(at);
        throw new ProtocolException("TYPE", at);
    }

    public void EnsureItems(uint count, int minimumBytes, int at) => Need((long)count * minimumBytes, at);

    /// <summary>Skips one value of any supported type without recursion.</summary>
    public void Skip()
    {
        long pending = 1;
        while (pending-- > 0)
        {
            var at = position;
            switch (PeekType())
            {
                case MsgPackType.Nil: ReadNil(); break;
                case MsgPackType.Boolean: ReadBoolean(); break;
                case MsgPackType.Integer: ReadInt64(); break;
                case MsgPackType.Float: ReadDouble(); break;
                case MsgPackType.String: ReadString(); break;
                case MsgPackType.Binary: SkipBinary(); break;
                case MsgPackType.Array:
                    var items = ReadArrayHeader();
                    EnsureItems(items, 1, at);
                    pending += items;
                    break;
                case MsgPackType.Map:
                    var entries = ReadMapHeader();
                    EnsureItems(entries, 2, at);
                    pending += 2L * entries;
                    break;
            }
        }
    }

    /// <summary>Decodes a complete Protocol v2 control body (JSON-shaped: string keys, no bin, no duplicate/prototype keys, bounded depth/counts, fully consumed).</summary>
    public static object? DecodeControl(byte[] body, int offset = 0, int count = -1)
    {
        var reader = new MsgPackReader(body, offset, count);
        var value = reader.ReadControlValue(0);
        if (reader.Remaining > 0) throw new ProtocolException("TRAILING", reader.Consumed);
        return value;
    }

    private object? ReadControlValue(int depth)
    {
        var at = position;
        switch (PeekType())
        {
            case MsgPackType.Nil:
                ReadNil();
                return null;
            case MsgPackType.Boolean:
                return ReadBoolean();
            case MsgPackType.Integer:
                return ReadInt64();
            case MsgPackType.Float:
                return ReadDouble();
            case MsgPackType.String:
                return ReadString();
            case MsgPackType.Binary:
                throw new ProtocolException("TYPE", at);
            case MsgPackType.Array:
            {
                var count = ReadArrayHeader();
                if (depth >= MaxDepth) throw new ProtocolException("DEPTH", at);
                if (count > MaxArrayLength) throw new ProtocolException("LIMIT", at);
                EnsureItems(count, 1, at);
                var list = new List<object?>((int)count);
                for (var i = 0u; i < count; i++)
                    list.Add(ReadControlValue(depth + 1));
                return list;
            }
            default:
            {
                var count = ReadMapHeader();
                if (depth >= MaxDepth) throw new ProtocolException("DEPTH", at);
                if (count > MaxMapEntries) throw new ProtocolException("LIMIT", at);
                EnsureItems(count, 2, at);
                var map = new Dictionary<string, object?>((int)count, StringComparer.Ordinal);
                for (var i = 0u; i < count; i++)
                {
                    var keyAt = position;
                    var tag = PeekByte();
                    if (!((tag >= 0xa0 && tag <= 0xbf) || tag == 0xd9 || tag == 0xda || tag == 0xdb))
                        throw new ProtocolException("KEY_TYPE", keyAt);
                    var key = ReadString(MaxKeyBytes);
                    if (key == "__proto__" || key == "constructor" || key == "prototype")
                        throw new ProtocolException("KEY_FORBIDDEN", keyAt);
                    if (map.ContainsKey(key))
                        throw new ProtocolException("KEY_DUPLICATE", keyAt);
                    map[key] = ReadControlValue(depth + 1);
                }
                return map;
            }
        }
    }
}

/// <summary>Canonical Protocol v2 MessagePack encoder producing bytes identical to src/shared/ipc/wire/msgpack.ts.</summary>
internal sealed class MsgPackWriter : IDisposable
{
    private static readonly UTF8Encoding ReplacementUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);
    private byte[] buffer;
    private int length;
    private readonly bool sensitive;

    public MsgPackWriter(int capacity = 256, bool sensitive = false)
    {
        buffer = new byte[Math.Max(64, capacity)];
        this.sensitive = sensitive;
    }

    public int Length => length;

    public byte[] ToArray()
    {
        var copy = new byte[length];
        if (length > 0) Buffer.BlockCopy(buffer, 0, copy, 0, length);
        return copy;
    }

    private void EnsureCapacity(int additional)
    {
        var needed = length + additional;
        if (needed <= buffer.Length) return;
        var next = Math.Max(needed, buffer.Length * 2);
        var grown = new byte[next];
        if (length > 0) Buffer.BlockCopy(buffer, 0, grown, 0, length);
        if (sensitive) SecureBuffer.Zero(buffer, 0, length);
        buffer = grown;
    }

    private void WriteByte(byte value)
    {
        EnsureCapacity(1);
        buffer[length++] = value;
    }

    private void WriteBytes(byte[] bytes, int offset, int count)
    {
        if (count <= 0) return;
        EnsureCapacity(count);
        Buffer.BlockCopy(bytes, offset, buffer, length, count);
        length += count;
    }

    public void WriteNil() => WriteByte(0xc0);
    public void WriteBoolean(bool value) => WriteByte(value ? (byte)0xc3 : (byte)0xc2);

    private void WriteTagged(byte tag, int bytes, ulong value)
    {
        EnsureCapacity(1 + bytes);
        buffer[length++] = tag;
        for (var shift = (bytes - 1) * 8; shift >= 0; shift -= 8)
            buffer[length++] = (byte)(value >> shift);
    }

    public void WriteInt64(long value)
    {
        if (value > MsgPackReader.MaxSafeInteger || value < -MsgPackReader.MaxSafeInteger)
            throw new ArgumentOutOfRangeException(nameof(value));
        if (value >= 0) WriteUInt64((ulong)value);
        else if (value >= -32) WriteByte((byte)(sbyte)value);
        else if (value >= sbyte.MinValue) WriteTagged(0xd0, 1, (byte)(sbyte)value);
        else if (value >= short.MinValue) WriteTagged(0xd1, 2, (ushort)(short)value);
        else if (value >= int.MinValue) WriteTagged(0xd2, 4, (uint)(int)value);
        else WriteTagged(0xd3, 8, (ulong)value);
    }

    public void WriteUInt64(ulong value)
    {
        if (value > MsgPackReader.MaxSafeInteger)
            throw new ArgumentOutOfRangeException(nameof(value));
        if (value < 0x80) WriteByte((byte)value);
        else if (value <= byte.MaxValue) WriteTagged(0xcc, 1, value);
        else if (value <= ushort.MaxValue) WriteTagged(0xcd, 2, value);
        else if (value <= uint.MaxValue) WriteTagged(0xce, 4, value);
        else WriteTagged(0xcf, 8, value);
    }

    public void WriteDouble(double value)
    {
        if (double.IsNaN(value) || double.IsInfinity(value))
            throw new ArgumentOutOfRangeException(nameof(value));
        WriteTagged(0xcb, 8, (ulong)BitConverter.DoubleToInt64Bits(value));
    }

    public void WriteNumber(double value)
    {
        if (Math.Floor(value) == value && Math.Abs(value) <= MsgPackReader.MaxSafeInteger)
            WriteInt64((long)value);
        else
            WriteDouble(value);
    }

    private void WriteLengthHeader(byte fix, int fixLimit, byte tag8, int count)
    {
        if (count < fixLimit) WriteByte((byte)(fix | count));
        else if (count <= byte.MaxValue) WriteTagged(tag8, 1, (ulong)count);
        else if (count <= ushort.MaxValue) WriteTagged((byte)(tag8 + 1), 2, (ulong)count);
        else WriteTagged((byte)(tag8 + 2), 4, (ulong)count);
    }

    public void WriteString(string value)
    {
        var bytes = ReplacementUtf8.GetBytes(value);
        try
        {
            WriteLengthHeader(0xa0, 32, 0xd9, bytes.Length);
            WriteBytes(bytes, 0, bytes.Length);
        }
        finally
        {
            if (sensitive) SecureBuffer.Zero(bytes);
        }
    }

    public void WriteArrayHeader(int count)
    {
        if (count < 16) WriteByte((byte)(0x90 | count));
        else if (count <= ushort.MaxValue) WriteTagged(0xdc, 2, (ulong)count);
        else WriteTagged(0xdd, 4, (ulong)count);
    }

    public void WriteMapHeader(int count)
    {
        if (count < 16) WriteByte((byte)(0x80 | count));
        else if (count <= ushort.MaxValue) WriteTagged(0xde, 2, (ulong)count);
        else WriteTagged(0xdf, 4, (ulong)count);
    }

    public void WriteValue(object? value, int depth = 0)
    {
        if (value is null)
        {
            WriteNil();
            return;
        }
        switch (value)
        {
            case bool b: WriteBoolean(b); return;
            case int i: WriteInt64(i); return;
            case uint u: WriteUInt64(u); return;
            case long l: WriteInt64(l); return;
            case ulong ul: WriteUInt64(ul); return;
            case short s: WriteInt64(s); return;
            case ushort us: WriteUInt64(us); return;
            case byte by: WriteUInt64(by); return;
            case sbyte sb: WriteInt64(sb); return;
            case double d: WriteNumber(d); return;
            case float f: WriteNumber(f); return;
            case string str: WriteString(str); return;
            case IDictionary<string, object?> dict:
            {
                if (depth >= MsgPackReader.MaxDepth)
                    throw new InvalidOperationException("The value is nested too deeply for the protocol.");
                // Omit null-valued entries to mirror Varia.Backend's WhenWritingNull contract.
                var nonNull = 0;
                foreach (var kvp in dict)
                {
                    if (kvp.Value is null) continue;
                    if (++nonNull > MsgPackReader.MaxMapEntries || Encoding.UTF8.GetByteCount(kvp.Key) > MsgPackReader.MaxKeyBytes)
                        throw new InvalidOperationException("The object cannot be encoded for the protocol.");
                }
                WriteMapHeader(nonNull);
                foreach (var kvp in dict)
                {
                    if (kvp.Value is null) continue;
                    WriteString(kvp.Key);
                    WriteValue(kvp.Value, depth + 1);
                }
                return;
            }
            case IReadOnlyDictionary<string, object?> roDict:
            {
                if (depth >= MsgPackReader.MaxDepth)
                    throw new InvalidOperationException("The value is nested too deeply for the protocol.");
                var nonNull = 0;
                foreach (var kvp in roDict)
                {
                    if (kvp.Value is null) continue;
                    if (++nonNull > MsgPackReader.MaxMapEntries || Encoding.UTF8.GetByteCount(kvp.Key) > MsgPackReader.MaxKeyBytes)
                        throw new InvalidOperationException("The object cannot be encoded for the protocol.");
                }
                WriteMapHeader(nonNull);
                foreach (var kvp in roDict)
                {
                    if (kvp.Value is null) continue;
                    WriteString(kvp.Key);
                    WriteValue(kvp.Value, depth + 1);
                }
                return;
            }
            case ICollection collection:
            {
                if (depth >= MsgPackReader.MaxDepth || collection.Count > MsgPackReader.MaxArrayLength)
                    throw new InvalidOperationException("The array cannot be encoded for the protocol.");
                WriteArrayHeader(collection.Count);
                foreach (var item in collection)
                    WriteValue(item, depth + 1);
                return;
            }
            case IEnumerable enumerable:
            {
                if (depth >= MsgPackReader.MaxDepth)
                    throw new InvalidOperationException("The array cannot be encoded for the protocol.");
                var items = new List<object?>();
                foreach (var item in enumerable)
                {
                    if (items.Count >= MsgPackReader.MaxArrayLength)
                        throw new InvalidOperationException("The array cannot be encoded for the protocol.");
                    items.Add(item);
                }
                WriteArrayHeader(items.Count);
                foreach (var item in items)
                    WriteValue(item, depth + 1);
                return;
            }
            default:
                throw new InvalidOperationException("Unsupported protocol value type: " + value.GetType().Name);
        }
    }

    public static byte[] EncodeControl(object? value, bool sensitive = false)
    {
        using var writer = new MsgPackWriter(256, sensitive);
        writer.WriteValue(value);
        return writer.ToArray();
    }

    public void Dispose()
    {
        if (sensitive) SecureBuffer.Zero(buffer, 0, length);
        length = 0;
    }
}
