using System.Buffers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Varia.Backend.Protocol;

/// <summary>Transcodes control bodies between MessagePack and System.Text.Json, so request and result records keep their
/// STJ contracts (unknown members rejected) without MessagePack attributes.</summary>
internal static class JsonBridge
{
    public const int MaxDepth = 128;
    public const int MaxMapEntries = 32_768;
    public const int MaxArrayLength = 1_048_576;
    public const int MaxKeyBytes = 4096;
    private static readonly JsonWriterOptions WriterOptions = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, MaxDepth = MaxDepth };
    private static readonly JsonDocumentOptions ControlDocumentOptions = new() { MaxDepth = MaxDepth };
    [ThreadStatic] private static PooledBufferWriter? jsonScratch;
    [ThreadStatic] private static PooledBufferWriter? msgPackScratch;

    /// <summary>Decodes a control body (JSON-shaped: string keys, no bin, no duplicate or prototype keys, finite numbers,
    /// strict UTF-8, bounded depth and sizes, fully consumed). Throws only <see cref="ProtocolException"/>.
    /// With <paramref name="sensitive"/> (connect requests) the intermediate JSON is sized never to regrow and is zeroed
    /// afterwards; the returned element's own copy and any managed strings cannot be zeroed.</summary>
    public static JsonElement ParseControl(ReadOnlySpan<byte> body, bool sensitive = false) =>
        ParseControl(body, sensitive, sensitivePool: null);

    internal static JsonElement ParseControl(ReadOnlySpan<byte> body, bool sensitive, ArrayPool<byte>? sensitivePool)
    {
        if (sensitive)
        {
            // SensitiveBufferWriter zeroes the entire backing array (including unflushed slack bytes written before a throw)
            // on every growth and on disposal before returning to the pool.
            using var zeroing = new SensitiveBufferWriter(checked(body.Length * 6 + 1024), sensitivePool);
            var reader = new MsgPackReader(body);
            using (var writer = new Utf8JsonWriter(zeroing, WriterOptions)) ToJson(ref reader, writer);
            if (reader.Remaining > 0) throw new ProtocolException("TRAILING", reader.Consumed);
            using var document = JsonDocument.Parse(zeroing.WrittenMemory, ControlDocumentOptions);
            return document.RootElement.Clone();
        }
        var buffer = new ArrayBufferWriter<byte>(Math.Clamp(body.Length * 2, 256, 1 << 20));
        var plainReader = new MsgPackReader(body);
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions)) ToJson(ref plainReader, writer);
        if (plainReader.Remaining > 0) throw new ProtocolException("TRAILING", plainReader.Consumed);
        using var plainDocument = JsonDocument.Parse(buffer.WrittenMemory, ControlDocumentOptions);
        return plainDocument.RootElement.Clone();
    }

    private sealed class SensitiveBufferWriter : IBufferWriter<byte>, IDisposable
    {
        private readonly ArrayPool<byte> pool;
        private byte[]? buffer;
        private int written;

        public SensitiveBufferWriter(int initialCapacity, ArrayPool<byte>? pool)
        {
            this.pool = pool ?? ArrayPool<byte>.Shared;
            buffer = this.pool.Rent(Math.Max(256, initialCapacity));
        }

        public ReadOnlyMemory<byte> WrittenMemory => buffer is null ? ReadOnlyMemory<byte>.Empty : buffer.AsMemory(0, written);

        public void Advance(int count)
        {
            if (count < 0 || buffer is null || count > buffer.Length - written) throw new InvalidOperationException();
            written += count;
        }

        public Memory<byte> GetMemory(int sizeHint = 0) { Ensure(sizeHint); return buffer.AsMemory(written); }
        public Span<byte> GetSpan(int sizeHint = 0) { Ensure(sizeHint); return buffer.AsSpan(written); }

        private void Ensure(int sizeHint)
        {
            if (sizeHint <= 0) sizeHint = 1;
            if (buffer is not null && buffer.Length - written >= sizeHint) return;
            var required = checked(written + sizeHint);
            var current = buffer?.Length ?? 0;
            var doubled = current <= Array.MaxLength / 2 ? current * 2 : Array.MaxLength;
            var next = pool.Rent(Math.Max(required, doubled));
            if (buffer is not null)
            {
                if (written > 0) buffer.AsSpan(0, written).CopyTo(next);
                CryptographicOperations.ZeroMemory(buffer);
                pool.Return(buffer);
            }
            buffer = next;
        }

        public void Dispose()
        {
            if (buffer is not null)
            {
                CryptographicOperations.ZeroMemory(buffer);
                pool.Return(buffer);
                buffer = null;
            }
            written = 0;
        }
    }

    /// <summary>Transcodes one MessagePack value to JSON under the control limits.</summary>
    public static void ToJson(ref MsgPackReader reader, Utf8JsonWriter writer) => Write(ref reader, writer, 0);

    private static void Write(ref MsgPackReader reader, Utf8JsonWriter writer, int depth)
    {
        var at = reader.Consumed;
        switch (reader.PeekType())
        {
            case MsgPackType.Nil: reader.ReadNil(); writer.WriteNullValue(); return;
            case MsgPackType.Boolean: writer.WriteBooleanValue(reader.ReadBoolean()); return;
            case MsgPackType.Integer: writer.WriteNumberValue(reader.ReadInt64()); return;
            case MsgPackType.Float: writer.WriteNumberValue(reader.ReadDouble()); return;
            case MsgPackType.String: writer.WriteStringValue(reader.ReadStringUtf8()); return;
            case MsgPackType.Binary: throw new ProtocolException("TYPE", at);
            case MsgPackType.Array:
            {
                var count = reader.ReadArrayHeader();
                Open(ref reader, depth, count, MaxArrayLength, 1, at);
                writer.WriteStartArray();
                for (var i = 0u; i < count; i++) Write(ref reader, writer, depth + 1);
                writer.WriteEndArray();
                return;
            }
            default:
            {
                var count = reader.ReadMapHeader();
                Open(ref reader, depth, count, MaxMapEntries, 2, at);
                writer.WriteStartObject();
                var keys = count > 1 ? new HashSet<string>(StringComparer.Ordinal) : null;
                for (var i = 0u; i < count; i++)
                {
                    var keyAt = reader.Consumed;
                    if (reader.PeekByte() is not (>= 0xa0 and <= 0xbf or 0xd9 or 0xda or 0xdb)) throw new ProtocolException("KEY_TYPE", keyAt);
                    var length = reader.ReadStringHeader();
                    if (length > MaxKeyBytes) throw new ProtocolException("KEY_LENGTH", keyAt);
                    var key = reader.ReadUtf8Payload(length, keyAt);
                    var name = Encoding.UTF8.GetString(key);
                    // Rejected here too so both decoders accept exactly the same bodies (tests/fixtures/ipc-vectors.json).
                    if (name is "__proto__" or "constructor" or "prototype") throw new ProtocolException("KEY_FORBIDDEN", keyAt);
                    if (keys is not null && !keys.Add(name)) throw new ProtocolException("KEY_DUPLICATE", keyAt);
                    writer.WritePropertyName(key);
                    Write(ref reader, writer, depth + 1);
                }
                writer.WriteEndObject();
                return;
            }
        }
    }

    private static void Open(ref MsgPackReader reader, int depth, uint count, int limit, int minimumBytes, int at)
    {
        if (depth >= MaxDepth) throw new ProtocolException("DEPTH", at);
        if (count > limit) throw new ProtocolException("LIMIT", at);
        reader.EnsureItems(count, minimumBytes, at);
    }

    /// <summary>Serializes a result with STJ into a reusable scratch buffer, then transcodes it to a MessagePack control body.</summary>
    public static byte[] Encode<T>(T value, JsonSerializerOptions options)
    {
        var jsonBuffer = Frames.RentScratch(ref jsonScratch);
        PooledBufferWriter? msgPackBuffer = null;
        try
        {
            SerializeToBuffer(value, options, jsonBuffer);
            using var document = JsonDocument.Parse(jsonBuffer.WrittenMemory, ControlDocumentOptions);
            msgPackBuffer = Frames.RentScratch(ref msgPackScratch, Math.Max(64, jsonBuffer.WrittenCount));
            FromJson(document.RootElement, new MsgPackWriter(msgPackBuffer));
            return msgPackBuffer.WrittenSpan.ToArray();
        }
        finally
        {
            Frames.ReturnScratch(ref jsonScratch, jsonBuffer);
            if (msgPackBuffer is not null) Frames.ReturnScratch(ref msgPackScratch, msgPackBuffer);
        }
    }

    /// <summary>Serializes <paramref name="value"/> with STJ into a reusable pooled scratch buffer, transcodes it to canonical
    /// MessagePack in a pre-sized pooled scratch buffer directly after a reserved 16-byte header (optionally wrapped in a
    /// single-key map such as <c>{ "result": value }</c>), and returns one final frame array. Returns null when the encoded
    /// body exceeds <paramref name="maxBodyBytes"/>.</summary>
    public static byte[]? EncodeFrame<T>(FrameKind kind, uint id, uint arg, T value, JsonSerializerOptions options, int maxBodyBytes, out int bodyLength, string? wrapperKey = null)
    {
        var jsonBuffer = Frames.RentScratch(ref jsonScratch);
        PooledBufferWriter? msgPackBuffer = null;
        try
        {
            SerializeToBuffer(value, options, jsonBuffer);
            using var document = JsonDocument.Parse(jsonBuffer.WrittenMemory, ControlDocumentOptions);
            var estimated = checked(FrameHeader.Size + Math.Max(64, jsonBuffer.WrittenCount + (wrapperKey is null ? 0 : wrapperKey.Length + 4)));
            msgPackBuffer = Frames.RentScratch(ref msgPackScratch, estimated);
            _ = msgPackBuffer.GetSpan(FrameHeader.Size);
            msgPackBuffer.Advance(FrameHeader.Size);
            var writer = new MsgPackWriter(msgPackBuffer);
            var depth = 0;
            if (wrapperKey is not null)
            {
                writer.WriteMapHeader(1);
                writer.WriteString(wrapperKey);
                depth = 1;
            }
            FromJson(document.RootElement, writer, depth);
            bodyLength = msgPackBuffer.WrittenCount - FrameHeader.Size;
            if (bodyLength > maxBodyBytes) return null;
            if ((bodyLength == 0) != FrameHeader.HasEmptyBody(kind)) throw new ArgumentException("Invalid frame body length for its kind.", nameof(kind));
            new FrameHeader(kind, (uint)bodyLength, id, arg).Write(msgPackBuffer.WrittenMutableSpan);
            return msgPackBuffer.WrittenSpan.ToArray();
        }
        finally
        {
            Frames.ReturnScratch(ref jsonScratch, jsonBuffer);
            if (msgPackBuffer is not null) Frames.ReturnScratch(ref msgPackScratch, msgPackBuffer);
        }
    }

    private static void SerializeToBuffer<T>(T value, JsonSerializerOptions options, IBufferWriter<byte> destination)
    {
        var writerOptions = new JsonWriterOptions { Encoder = options.Encoder, Indented = options.WriteIndented, MaxDepth = options.MaxDepth == 0 ? MaxDepth : options.MaxDepth };
        using var jsonWriter = new Utf8JsonWriter(destination, writerOptions);
        JsonSerializer.Serialize(jsonWriter, value, options);
    }

    /// <summary><paramref name="depth"/> is where the value sits in the body: 1 inside a RESPONSE's { result } wrapper.</summary>
    public static void FromJson(ReadOnlyMemory<byte> utf8, MsgPackWriter writer, int depth = 0)
    {
        using var document = JsonDocument.Parse(utf8, ControlDocumentOptions);
        FromJson(document.RootElement, writer, depth);
    }

    /// <summary>Integral numbers within ±(2^53 − 1) become integers and other numbers float64, matching the TypeScript
    /// encoder; output that the TypeScript decoder would reject (depth, sizes, long keys) throws instead.</summary>
    public static void FromJson(JsonElement element, MsgPackWriter writer, int depth = 0)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                if (depth >= MaxDepth) throw new InvalidOperationException("The value is nested too deeply for the protocol.");
                var count = element.GetPropertyCount();
                if (count > MaxMapEntries) throw new InvalidOperationException("The object cannot be encoded for the protocol.");
                writer.WriteMapHeader(count);
                foreach (var property in element.EnumerateObject())
                {
                    var rawName = JsonMarshal.GetRawUtf8PropertyName(property);
                    if (rawName.IndexOf((byte)'\\') < 0)
                    {
                        if (rawName.Length > MaxKeyBytes) throw new InvalidOperationException("The object cannot be encoded for the protocol.");
                        writer.WriteStringUtf8(rawName);
                    }
                    else
                    {
                        var name = property.Name;
                        if (Encoding.UTF8.GetByteCount(name) > MaxKeyBytes) throw new InvalidOperationException("The object cannot be encoded for the protocol.");
                        writer.WriteString(name);
                    }
                    FromJson(property.Value, writer, depth + 1);
                }
                break;
            case JsonValueKind.Array:
                var arrayLength = element.GetArrayLength();
                if (depth >= MaxDepth || arrayLength > MaxArrayLength) throw new InvalidOperationException("The array cannot be encoded for the protocol.");
                writer.WriteArrayHeader(arrayLength);
                foreach (var item in element.EnumerateArray()) FromJson(item, writer, depth + 1);
                break;
            case JsonValueKind.String:
                var raw = JsonMarshal.GetRawUtf8Value(element);
                var inner = raw.Slice(1, raw.Length - 2);
                if (inner.IndexOf((byte)'\\') < 0) writer.WriteStringUtf8(inner);
                else writer.WriteString(element.GetString()!);
                break;
            case JsonValueKind.Number:
                if (element.TryGetInt64(out var integer) && integer is >= -MsgPackReader.MaxSafeInteger and <= MsgPackReader.MaxSafeInteger) writer.WriteInt64(integer);
                else writer.WriteNumber(element.GetDouble());
                break;
            case JsonValueKind.True: writer.WriteBoolean(true); break;
            case JsonValueKind.False: writer.WriteBoolean(false); break;
            default: writer.WriteNil(); break;
        }
    }
}
