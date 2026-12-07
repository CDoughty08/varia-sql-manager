using System.Buffers;
using System.IO.Compression;

namespace Varia.Backend.Results;

/// <summary>How the store keeps complete results' pages (<see cref="ResultStore.Packing"/>): an internal switch, not a
/// setting. The product's store is <see cref="OnRequest"/>, and the hidden-result policy (<see cref="ResultPacker"/>)
/// decides what to pack; the checks' stores are <see cref="Off"/> unless a check chooses otherwise
/// (docs/page-compression-findings.md).</summary>
internal enum PagePacking
{
    /// <summary>Pages stay as sealed; <see cref="ResultSetBuffer.Pack"/> does nothing.</summary>
    Off,
    /// <summary><see cref="ResultSetBuffer.Pack"/> packs a complete, unpinned, unleased result's pages that save at least
    /// a tenth of their bytes. The product's mode, which the service running the hidden-result policy sets.</summary>
    OnRequest,
    /// <summary>The checks' mode: every complete result is packed at once, and again whenever its last pin or lease ends,
    /// every page whatever it saves, so every reader meets packed pages.</summary>
    EveryComplete,
}

/// <summary>Zstandard at level 2 with a 256 KiB window (one page), one page at a time, over the page's lengths form
/// (PageCodec.Lengths.cs): the codec and settings measured in docs/page-compression-findings.md. Pure functions; the
/// store decides what is packed.</summary>
internal static partial class PageCodec
{
    public const int Quality = 2;
    public const int Window = 18;

    /// <summary>The policy thread's own encoder (<see cref="Pack"/> with a quiet callback): one native context, created and
    /// warmed at normal priority, then reset per page, so compressing at a lowered priority allocates nothing.</summary>
    [ThreadStatic] private static ZstandardEncoder? quietEncoder;
    /// <summary>Bounded lock-free pools of native Zstandard contexts for normal-priority pack/unpack paths, avoiding
    /// per-frame native ZSTD_CCtx/ZSTD_DCtx creation and teardown without leaking across short-lived threads.</summary>
    private static readonly ZstandardEncoder?[] EncoderPool = new ZstandardEncoder?[Math.Clamp(Environment.ProcessorCount, 4, 16)];
    private static readonly ZstandardDecoder?[] DecoderPool = new ZstandardDecoder?[Math.Clamp(Environment.ProcessorCount, 4, 16)];

    /// <summary>A page's packed bytes, or null when Zstandard could not pack it (never expected).</summary>
    /// <param name="quiet">Called with true just before the compressor runs and with false just after: the hidden-result
    /// policy lowers its thread's priority for the compression alone. Never while anything allocates or takes a lock a
    /// starved thread must not hold: the room is rented, the result copied and the room returned outside the window, and
    /// the compression itself runs on this thread's reused encoder (the one-shot TryCompress creates and frees a native
    /// context per call), streamed so its working memory does not change with the page's size (<see cref="Stream"/>).</param>
    /// <param name="typed">False keeps every column's lengths and text (the checks and benchmarks compare both).</param>
    public static byte[]? Pack(ReadOnlySpan<byte> page, Action<bool>? quiet = null, bool typed = true)
    {
        // A page's worst case is above the large object heap's threshold, so the rooms are pooled (bounded per core by the
        // shared pool) rather than allocated per page or kept on every thread that ever packs. The typed values' room is
        // rented only once a column has a shape, and the frames' room once the form is written, the length of the frames'
        // bounds after a prefix written last, so a page with no typed column rents what it did before the typed form.
        byte[]? room = null, values = null;
        var form = Rent(Math.Max(1, page.Length));
        try
        {
            var formLength = ToLengths(page, form, typed, ref values, out var valuesLength);
            var source = formLength < 0 ? page : form.AsSpan(0, formLength);
            var marker = formLength < 0 ? AsSealed : valuesLength > 0 ? AsTyped : AsLengths;
            var valuesBound = marker == AsTyped ? ZstandardEncoder.GetMaxCompressedLength(valuesLength) : 0;
            room = Rent((int)(MaxPrefix + valuesBound + ZstandardEncoder.GetMaxCompressedLength(source.Length)));
            // Made (and warmed in the room) before anything is written there.
            var encoder = quiet is null ? null : QuietEncoder(room);
            var frames = room.AsSpan(MaxPrefix);
            int valuesFrame = 0, formFrame;
            if (encoder is null)
            {
                var pooled = RentEncoder();
                var healthy = true;
                try
                {
                    if (marker == AsTyped && !CompressFrame(pooled, values.AsSpan(0, valuesLength), frames, out valuesFrame)) return null;
                    if (!CompressFrame(pooled, source, frames[valuesFrame..], out formFrame)) return null;
                }
                catch
                {
                    healthy = false;
                    throw;
                }
                finally
                {
                    if (healthy) ReturnEncoder(pooled);
                    else pooled.Dispose();
                }
            }
            else
            {
                quiet!(true);
                try
                {
                    if (marker == AsTyped)
                    {
                        encoder.Reset();
                        valuesFrame = Stream(encoder, values.AsSpan(0, valuesLength), frames);
                    }
                    encoder.Reset();
                    formFrame = valuesFrame < 0 ? -1 : Stream(encoder, source, frames[valuesFrame..]);
                }
                finally { quiet(false); }
                if (formFrame < 0) return null;
            }
            Span<byte> prefix = stackalloc byte[MaxPrefix];
            var prefixLength = 0;
            prefix[prefixLength++] = marker;
            WriteLeb(prefix, ref prefixLength, (uint)source.Length);
            if (marker == AsTyped)
            {
                WriteLeb(prefix, ref prefixLength, (uint)valuesLength);
                WriteLeb(prefix, ref prefixLength, (uint)valuesFrame);
            }
            var packed = new byte[prefixLength + valuesFrame + formFrame];
            prefix[..prefixLength].CopyTo(packed);
            frames[..(valuesFrame + formFrame)].CopyTo(packed.AsSpan(prefixLength));
            return packed;
        }
        finally
        {
            if (values is not null) ArrayPool<byte>.Shared.Return(values);
            ArrayPool<byte>.Shared.Return(form);
            if (room is not null) ArrayPool<byte>.Shared.Return(room);
        }
    }

    /// <summary>Bytes the calling thread asked the shared pool for while packing (<see cref="Rent"/>), for the checks.</summary>
    [ThreadStatic] internal static long Rented;

    /// <summary>A packing room from the shared pool, counted in <see cref="Rented"/>.</summary>
    private static byte[] Rent(int length)
    {
        Rented += length;
        return ArrayPool<byte>.Shared.Rent(length);
    }

    /// <summary>Compresses a page as a stream of unknown length, then ends the frame: given the whole input at once with
    /// the frame's end, zstd would choose its tables from the page's size and resize its working memory when the size
    /// changes, which the policy must not do while lowered. With the length unknown every page uses the same tables (the
    /// window caps them), so the working memory made by the warm-up serves every page. Returns the bytes written, or -1
    /// when the room was too small (the page then stays raw).</summary>
    private static int Stream(ZstandardEncoder encoder, ReadOnlySpan<byte> page, Span<byte> room)
    {
        if (encoder.Compress(page, room, out var consumed, out var written, isFinalBlock: false) != OperationStatus.Done || consumed != page.Length) return -1;
        if (encoder.Compress(ReadOnlySpan<byte>.Empty, room[written..], out _, out var tail, isFinalBlock: true) != OperationStatus.Done) return -1;
        return written + tail;
    }

    /// <summary>This thread's encoder for the policy, made on first use and warmed with one window of zeros the same way
    /// pages are compressed, so its working memory exists before any compression runs lowered.</summary>
    private static ZstandardEncoder QuietEncoder(byte[] room)
    {
        if (quietEncoder is { } ready) return ready;
        var encoder = new ZstandardEncoder(Quality, Window);
        Stream(encoder, new byte[1 << Window], room);
        return quietEncoder = encoder;
    }

    /// <summary>Frees this thread's policy encoder (the policy's thread, as it ends).</summary>
    public static void ReleaseQuietEncoder()
    {
        quietEncoder?.Dispose();
        quietEncoder = null;
    }

    /// <summary>The page packed into <paramref name="packed"/>, of <paramref name="length"/> bytes as sealed.</summary>
    public static byte[] Unpack(byte[] packed, int length)
    {
        var page = new byte[length];
        UnpackInto(packed, page);
        return page;
    }

    private static ZstandardEncoder RentEncoder()
    {
        for (var i = 0; i < EncoderPool.Length; i++)
        {
            if (EncoderPool[i] is not null)
            {
                var found = Interlocked.Exchange(ref EncoderPool[i], null);
                if (found is not null) return found;
            }
        }
        return new ZstandardEncoder(Quality, Window);
    }

    private static void ReturnEncoder(ZstandardEncoder encoder)
    {
        for (var i = 0; i < EncoderPool.Length; i++)
        {
            if (EncoderPool[i] is null && Interlocked.CompareExchange(ref EncoderPool[i], encoder, null) is null)
                return;
        }
        encoder.Dispose();
    }

    private static ZstandardDecoder RentDecoder()
    {
        for (var i = 0; i < DecoderPool.Length; i++)
        {
            if (DecoderPool[i] is not null)
            {
                var found = Interlocked.Exchange(ref DecoderPool[i], null);
                if (found is not null) return found;
            }
        }
        return new ZstandardDecoder();
    }

    private static void ReturnDecoder(ZstandardDecoder decoder)
    {
        for (var i = 0; i < DecoderPool.Length; i++)
        {
            if (DecoderPool[i] is null && Interlocked.CompareExchange(ref DecoderPool[i], decoder, null) is null)
                return;
        }
        decoder.Dispose();
    }

    private static bool CompressFrame(ZstandardEncoder encoder, ReadOnlySpan<byte> source, Span<byte> destination, out int written)
    {
        encoder.Reset();
        var status = encoder.Compress(source, destination, out var consumed, out written, isFinalBlock: true);
        return status == OperationStatus.Done && consumed == source.Length;
    }

    private static bool DecompressFrame(ZstandardDecoder decoder, ReadOnlySpan<byte> source, Span<byte> destination, out int written)
    {
        decoder.Reset();
        if (destination.IsEmpty)
        {
            Span<byte> probe = stackalloc byte[1];
            var emptyStatus = decoder.Decompress(source, probe, out var emptyConsumed, out written);
            return emptyStatus == OperationStatus.Done && emptyConsumed == source.Length && written == 0;
        }
        var status = decoder.Decompress(source, destination, out var consumed, out written);
        return status == OperationStatus.Done && consumed == source.Length;
    }

    /// <summary>The page packed into <paramref name="packed"/> unpacked into <paramref name="room"/>, which is exactly its
    /// length as sealed: a fused read's own room, reused page after page (ViewSorter.PageRooms).</summary>
    public static void UnpackInto(byte[] packed, Span<byte> room)
    {
        if (packed.Length < 2 || packed[0] is not (AsSealed or AsLengths or AsTyped)) throw Unreadable();
        var prefix = 1;
        var formLength = ReadLeb(packed, ref prefix);
        if (formLength > room.Length || (packed[0] == AsSealed && formLength != room.Length)) throw Unreadable();
        var at = room.Length - (int)formLength;
        var decoder = RentDecoder();
        var healthy = true;
        try
        {
            if (packed[0] != AsTyped)
            {
                if (!DecompressFrame(decoder, packed.AsSpan(prefix), room[at..], out var written) || written != formLength) throw Unreadable();
                if (packed[0] == AsLengths) FromLengths(room, at);
                return;
            }
            // A typed page's values are unpacked first into a room of their own: the form is expanded in place, over bytes the
            // values' frame would otherwise share.
            var valuesLength = ReadLeb(packed, ref prefix);
            var valuesFrame = ReadLeb(packed, ref prefix);
            if (valuesLength is 0 || valuesLength > room.Length || valuesFrame > packed.Length - prefix) throw Unreadable();
            var values = ArrayPool<byte>.Shared.Rent((int)valuesLength);
            try
            {
                if (!DecompressFrame(decoder, packed.AsSpan(prefix, (int)valuesFrame), values.AsSpan(0, (int)valuesLength), out var valuesWritten) || valuesWritten != valuesLength) throw Unreadable();
                if (!DecompressFrame(decoder, packed.AsSpan(prefix + (int)valuesFrame), room[at..], out var written) || written != formLength) throw Unreadable();
                FromLengths(room, at, values.AsSpan(0, (int)valuesLength));
            }
            finally { ArrayPool<byte>.Shared.Return(values); }
        }
        catch (Exception error) when (error is not InvalidDataException)
        {
            healthy = false;
            throw;
        }
        finally
        {
            if (healthy) ReturnDecoder(decoder);
            else decoder.Dispose();
        }
    }
}
