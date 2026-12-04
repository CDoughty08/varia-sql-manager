using System.Diagnostics;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>The product's Definitions format, stored <see cref="PackedText"/> frames, against text blocks (UTF-8 in one zstd frame per block) (docs/search-index.md, Sections and blocks), run by
/// hand with <see cref="Argument"/>: <see cref="IndexFileBench"/>'s database of about 300,000 objects (procedures and views with
/// distinct bodies) encoded both ways, then decoded whole and its definitions part alone. Prints one JSON line per metric;
/// measures only.</summary>
internal static class IndexUnitCodecBench
{
    public const string Argument = "--index-codec-bench";

    public static void Run()
    {
        var limits = new ObjectIndexLimits { MemoryBytes = 4L << 30, NamesReserveBytes = 1L << 30 };
        var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
        var read = new DatabaseReader("Sales", limits, pool).ReadAsync(IndexFileBench.Batch(), true, CancellationToken.None).GetAwaiter().GetResult()
            ?? throw new InvalidOperationException("The bench's database did not fit.");
        var unit = IndexUnit.Of(read, IndexUnitKind.Database);
        var packed = read.Table.Texts.OfType<PackedText>().ToArray();
        Console.WriteLine($"{{\"objects\":{read.Table.Count},\"packed\":{packed.Length},\"packedUtf8\":{packed.Sum(text => (long)text.ByteLength)},\"packedFrames\":{packed.Sum(text => (long)text.FrameLength)}}}");
        foreach (var stored in new[] { false, true })
        {
            IndexUnitCodec.TextBlocks.Value = !stored;
            try
            {
                var mode = stored ? "stored frames (product)" : "text blocks (bench switch)";
                var (encodes, decodes, parts) = (new List<double>(), new List<double>(), new List<double>());
                (IndexUnitSummary Summary, IndexUnitCodecChecks.Blocks Blocks) encoded = default;
                for (var run = 0; run < 7; run++)
                {
                    var watch = Stopwatch.StartNew();
                    encoded = IndexUnitCodecChecks.Encode(unit);
                    watch.Stop();
                    var own = new StringPool(new IndexBudget(limits.MemoryBytes));
                    var account = new IndexFileUnit.PooledAccount(limits, own, null, false, 0, 0);
                    var held = new IndexFileUnit.Segments<object?>();
                    var decoding = Stopwatch.StartNew();
                    var loaded = IndexUnitCodec.Decode(encoded.Summary!, encoded.Blocks!, account, true, held, CancellationToken.None);
                    decoding.Stop();
                    if (loaded.Table.Count != read.Table.Count) throw new InvalidOperationException("The bench's unit did not decode as it was.");
                    var part = Stopwatch.StartNew();
                    DefinitionsPart(encoded.Blocks!, encoded.Summary!.Blocks[(int)IndexSection.Definitions]);
                    part.Stop();
                    if (run < 2) continue;
                    encodes.Add(watch.Elapsed.TotalMilliseconds);
                    decodes.Add(decoding.Elapsed.TotalMilliseconds);
                    parts.Add(part.Elapsed.TotalMilliseconds);
                }
                var definitions = (int)IndexSection.Definitions;
                var onDisk = encoded.Blocks!.Payloads.Where(pair => pair.Key.Item1 == IndexSection.Definitions).Sum(pair => (long)pair.Value.Length);
                var total = encoded.Blocks.Payloads.Values.Sum(payload => (long)payload.Length);
                static double Median(List<double> values) { values.Sort(); return values[values.Count / 2]; }
                Console.WriteLine(string.Create(CultureInfo.InvariantCulture,
                    $"{{\"mode\":\"{mode}\",\"definitionBlocks\":{encoded.Summary!.Blocks[definitions]},\"definitionRaw\":{encoded.Summary.RawBytes[definitions]},\"definitionBytes\":{onDisk},\"unitBytes\":{total},\"encodeMs\":{Median(encodes):0},\"decodeMs\":{Median(decodes):0},\"definitionsPartMs\":{Median(parts):0}}}"));
            }
            finally { IndexUnitCodec.TextBlocks.Value = false; }
        }
    }

    /// <summary>The definitions part of a load, apart from the rest: each block opened, and each packed text made a
    /// <see cref="PackedText"/> again (form 1 packed from its UTF-8, form 3 checked from its frame), as a decode does.</summary>
    private static void DefinitionsPart(IndexUnitCodecChecks.Blocks blocks, int count)
    {
        var scratch = new PackedText.Scratch();
        for (var number = 0; number < count; number++)
        {
            var raw = blocks.Raw(IndexSection.Definitions, number).AsSpan();
            var n = BitConverter.ToInt32(raw);
            var at = 4;
            var records = new List<(byte Form, int Chars, int Bytes, int Frame)>();
            for (var item = 0; item < n; item++)
            {
                at += 5;
                var form = raw[at++];
                var (chars, bytes) = (BitConverter.ToInt32(raw[at..]), BitConverter.ToInt32(raw[(at + 4)..]));
                at += 8;
                var frame = 0;
                if (form == 3) { frame = BitConverter.ToInt32(raw[at..]); at += 4; }
                var owners = BitConverter.ToInt32(raw[at..]);
                at += 4;
                for (var owner = 0; owner < owners; owner++)
                {
                    at += 4;
                    if (raw[at++] == 1) at += 5 + BitConverter.ToInt32(raw[(at + 1)..]) + 6;
                }
                records.Add((form, chars, bytes, frame));
            }
            foreach (var (form, chars, bytes, frame) in records)
            {
                var length = form == 3 ? frame + IndexFileContainer.Padding((uint)bytes, (uint)frame) : bytes;
                var span = raw.Slice(at, length);
                at += length;
                if (form == 1)
                {
                    var text = scratch.Chars(chars);
                    Encoding.UTF8.GetChars(span, text);
                    _ = PackedText.TryPack(text.AsSpan(0, chars)) ?? throw new InvalidOperationException("A definition did not pack.");
                }
                else if (form == 3) _ = PackedText.FromFrame(span[..frame].ToArray(), chars, bytes, scratch) ?? throw new InvalidOperationException("A frame did not read.");
            }
        }
    }
}
