using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Text;

namespace Varia.Backend.Search;

/// <summary>
/// Lookup view over stub-only Names entries used by <see cref="ColdSearchSession"/> without touching <see cref="StringPool"/>.
/// Implemented by both the fast in-slot <see cref="InSlotStubNames"/> (backed directly by <see cref="ColdSearchSlot.Scratch"/>
/// for one slice) and the zero-scratch cross-slice <see cref="ResolvedStubNames"/> (produced by <see cref="StubNamesStreamer"/>
/// holding only the specific entries needed by matched Cold ChildNames/Definitions hits).
/// </summary>
internal interface IStubNamesView
{
    ObjectShapes.Shape[] Shapes { get; }
    int NamesCount { get; }
    bool TryGetEntry(int entry, out StubEntryData data);
    bool TextMayMatch(int entry, bool schema, ColdSearchPreFilter filter);
    string GetName(int entry);
    string? GetSchema(int entry);
}

internal readonly record struct StubEntryData(
    byte Flags,
    ushort Shape,
    int Owner,
    uint Modified,
    DateTime? OverflowDate,
    BigQueryShardsDto? Shards);

/// <summary>In-slot stub-only Names view pointing directly into <see cref="ColdSearchSlot.Scratch"/> for a single slice (zero heap stream copy).</summary>
internal sealed class InSlotStubNames : IStubNamesView
{
    public required ObjectShapes.Shape[] Shapes { get; init; }
    public required int NamesCount { get; init; }
    public required byte[] Flags { get; init; }
    public required ushort[] ShapesByEntry { get; init; }
    public required int[] NameId { get; init; }
    public required int[] SchemaId { get; init; }
    public required int[] Owner { get; init; }
    public required uint[] Modified { get; init; }
    public required Dictionary<int, DateTime>? Dates { get; init; }
    public required Dictionary<int, BigQueryShardsDto>? Shards { get; init; }
    public required byte[] RawStream { get; init; }
    public required int RawOffset { get; init; }
    public required int[] TextOffset { get; init; }
    public required int[] TextLength { get; init; }
    public required byte[] TextForm { get; init; }
    private readonly string?[] decoded;

    public InSlotStubNames(int textCount) => decoded = new string?[textCount];

    public bool TryGetEntry(int entry, out StubEntryData data)
    {
        if ((uint)entry >= (uint)NamesCount) { data = default; return false; }
        DateTime? overflow = Modified[entry] == uint.MaxValue && Dates is not null && Dates.TryGetValue(entry, out var dt) ? dt : null;
        BigQueryShardsDto? shard = Shards is not null && Shards.TryGetValue(entry, out var s) ? s : null;
        data = new StubEntryData(Flags[entry], ShapesByEntry[entry], Owner[entry], Modified[entry], overflow, shard);
        return true;
    }

    public bool TextMayMatchId(int id, ColdSearchPreFilter filter)
    {
        if ((uint)id >= (uint)TextForm.Length) return false;
        if (TextForm[id] == 1) return true;
        return filter.MayMatchUtf8(RawStream.AsSpan(RawOffset + TextOffset[id], TextLength[id]));
    }

    public bool TextMayMatch(int entry, bool schema, ColdSearchPreFilter filter)
    {
        if ((uint)entry >= (uint)NamesCount) return false;
        var id = schema ? SchemaId[entry] : NameId[entry];
        return id >= 0 && TextMayMatchId(id, filter);
    }

    public string GetText(int id) =>
        decoded[id] ??= DecodeText(TextForm[id], RawStream.AsSpan(RawOffset + TextOffset[id], TextLength[id]));

    public string GetName(int entry) => GetText(NameId[entry]);
    public string? GetSchema(int entry) => SchemaId[entry] >= 0 ? GetText(SchemaId[entry]) : null;

    internal static string DecodeText(byte form, ReadOnlySpan<byte> bytes) =>
        form == 0 ? Encoding.UTF8.GetString(bytes) : new string(MemoryMarshal.Cast<byte, char>(bytes));

    internal static bool TryUnpackDate(long value, out DateTime result)
    {
        var ticks = value & ((1L << 62) - 1);
        var kind = (int)(value >>> 62);
        if (ticks > DateTime.MaxValue.Ticks || kind > (int)DateTimeKind.Local) { result = default; return false; }
        result = new DateTime(ticks, (DateTimeKind)kind);
        return true;
    }

    /// <summary>Parses a complete in-slot Names stream stored at <paramref name="rawBuffer"/>[<paramref name="rawOffset"/>..<paramref name="rawOffset"/>+<paramref name="rawLength"/>].</summary>
    public static InSlotStubNames? Parse(byte[] rawBuffer, int rawOffset, int rawLength, IndexUnitSummary summary)
    {
        var pos = 0;
        bool Need(long count) => count >= 0 && (long)pos + count <= rawLength;
        ReadOnlySpan<byte> Slice(int at, int len) => rawBuffer.AsSpan(rawOffset + at, len);
        byte ReadByte() => rawBuffer[rawOffset + pos++];
        ushort ReadUInt16() { var v = BinaryPrimitives.ReadUInt16LittleEndian(Slice(pos, 2)); pos += 2; return v; }
        int ReadInt32() { var v = BinaryPrimitives.ReadInt32LittleEndian(Slice(pos, 4)); pos += 4; return v; }
        uint ReadUInt32() { var v = BinaryPrimitives.ReadUInt32LittleEndian(Slice(pos, 4)); pos += 4; return v; }
        long ReadInt64() { var v = BinaryPrimitives.ReadInt64LittleEndian(Slice(pos, 8)); pos += 8; return v; }
        bool TryReadText(out string value)
        {
            value = "";
            if (!Need(5)) return false;
            var form = ReadByte();
            var len = ReadInt32();
            if (form > 1 || len < 0 || (form == 1 && (len & 1) != 0) || !Need(len)) return false;
            value = DecodeText(form, Slice(pos, len));
            pos += len;
            return true;
        }
        bool TrySkipText()
        {
            if (!Need(5)) return false;
            var form = ReadByte();
            var len = ReadInt32();
            if (form > 1 || len < 0 || (form == 1 && (len & 1) != 0) || !Need(len)) return false;
            pos += len;
            return true;
        }

        if (!Need(2)) return null;
        var unitFlags = ReadUInt16();
        var dataset = summary.Kind == IndexUnitKind.Dataset;
        var resource = summary.Kind == IndexUnitKind.Resource;
        if (!TrySkipText()) return null;
        if (dataset && !TrySkipText()) return null;
        if (!Need(12)) return null;
        pos += 12;
        if (resource)
        {
            if (!Need(25)) return null;
            pos += 25;
        }

        if (!Need(4)) return null;
        var shapeCount = ReadInt32();
        if (shapeCount < 0 || shapeCount > IndexFileLimits.Shapes) return null;
        var shapes = new ObjectShapes.Shape[shapeCount];
        for (var i = 0; i < shapeCount; i++)
        {
            if (!TryReadText(out var kind) || !TryReadText(out var folder) || !Need(1)) return null;
            var hasSub = ReadByte();
            string? subtype = null;
            if (hasSub == 1) { if (!TryReadText(out subtype)) return null; }
            else if (hasSub != 0) return null;
            shapes[i] = IndexFileUnit.Shape(kind, folder, subtype);
        }

        if (!Need(56)) return null;
        var totalEntries = ReadInt32();
        var namesCount = ReadInt32();
        var nt = ReadInt32();
        pos += 7 * 4 + 8 + 8;
        if (totalEntries != summary.Objects || namesCount != summary.NamesEntries
            || namesCount < 0 || namesCount > IndexFileLimits.Objects || namesCount > totalEntries
            || nt < 0 || nt > IndexFileLimits.Texts) return null;

        if (!Need((long)namesCount * 3L)) return null;
        var flags = new byte[namesCount];
        var shapesByEntry = new ushort[namesCount];
        for (var i = 0; i < namesCount; i++)
        {
            flags[i] = ReadByte();
            shapesByEntry[i] = ReadUInt16();
            if (shapesByEntry[i] >= shapeCount) return null;
        }

        if (!Need((long)namesCount * 20L)) return null;
        var nameId = new int[namesCount];
        var schemaId = new int[namesCount];
        var owner = new int[namesCount];
        var modified = new uint[namesCount];
        for (var i = 0; i < namesCount; i++) nameId[i] = ReadInt32();
        for (var i = 0; i < namesCount; i++) schemaId[i] = ReadInt32();
        for (var i = 0; i < namesCount; i++) owner[i] = ReadInt32();
        pos += namesCount * 4; // definition ids
        for (var i = 0; i < namesCount; i++) modified[i] = ReadUInt32();

        for (var i = 0; i < namesCount; i++)
        {
            if ((uint)nameId[i] >= (uint)nt) return null;
            if (schemaId[i] < -1 || schemaId[i] >= nt) return null;
            if (owner[i] < -1 || owner[i] >= namesCount) return null;
        }

        if (!Need(4)) return null;
        var dateCount = ReadInt32();
        if (dateCount < 0 || dateCount > IndexFileLimits.Dates || !Need((long)dateCount * 12L)) return null;
        Dictionary<int, DateTime>? dates = dateCount > 0 ? new Dictionary<int, DateTime>(dateCount) : null;
        for (var i = 0; i < dateCount; i++)
        {
            var at = ReadInt32();
            var packed = ReadInt64();
            if (at < 0 || at >= totalEntries || !TryUnpackDate(packed, out var dt)) return null;
            dates![at] = dt;
        }

        Dictionary<int, BigQueryShardsDto>? shards = null;
        if (dataset && (unitFlags & IndexFileUnit.FactsFlag) != 0)
        {
            var factBytes = (long)namesCount * ((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0 ? 62L : 61L);
            if (!Need(factBytes)) return null;
            pos += (int)factBytes;
            if (!Need(4)) return null;
            var shardCount = ReadInt32();
            if (shardCount < 0 || shardCount > namesCount) return null;
            if (shardCount > 0) shards = new Dictionary<int, BigQueryShardsDto>(shardCount);
            for (var i = 0; i < shardCount; i++)
            {
                if (!Need(4)) return null;
                var at = ReadInt32();
                if (at < 0 || at >= namesCount) return null;
                if (!TryReadText(out var prefix) || !Need(4)) return null;
                var cnt = ReadInt32();
                if (!TryReadText(out var first) || !TryReadText(out var last)) return null;
                shards![at] = new BigQueryShardsDto(prefix, cnt, first, last);
            }
        }

        var textOff = new int[nt];
        var textLen = new int[nt];
        var textForm = new byte[nt];
        for (var i = 0; i < nt; i++)
        {
            if (!Need(6)) return null;
            pos++; // use
            var form = ReadByte();
            var len = ReadInt32();
            if (form > 1 || len < 0 || (form == 1 && (len & 1) != 0) || !Need(len)) return null;
            textForm[i] = form;
            textOff[i] = pos;
            textLen[i] = len;
            pos += len;
        }

        if (pos != rawLength) return null;
        return new InSlotStubNames(nt)
        {
            Shapes = shapes,
            NamesCount = namesCount,
            Flags = flags,
            ShapesByEntry = shapesByEntry,
            NameId = nameId,
            SchemaId = schemaId,
            Owner = owner,
            Modified = modified,
            Dates = dates,
            Shards = shards,
            RawStream = rawBuffer,
            RawOffset = rawOffset,
            TextOffset = textOff,
            TextLength = textLen,
            TextForm = textForm
        };
    }
}

/// <summary>Compact resolved Names subset produced by <see cref="StubNamesStreamer"/> — holds ONLY the entries needed by matched hits.</summary>
internal sealed class ResolvedStubNames : IStubNamesView
{
    public required ObjectShapes.Shape[] Shapes { get; init; }
    public required int NamesCount { get; init; }
    public required Dictionary<int, ResolvedEntry> Entries { get; init; }
    public required Dictionary<int, string> Texts { get; init; }
    public Dictionary<int, DateTime>? ChildDates { get; init; }

    internal struct ResolvedEntry
    {
        public byte Flags;
        public ushort Shape;
        public int NameId;
        public int SchemaId;
        public int Owner;
        public uint Modified;
        public DateTime? OverflowDate;
        public BigQueryShardsDto? Shards;
    }

    public bool TryGetEntry(int entry, out StubEntryData data)
    {
        if (!Entries.TryGetValue(entry, out var e)) { data = default; return false; }
        data = new StubEntryData(e.Flags, e.Shape, e.Owner, e.Modified, e.OverflowDate, e.Shards);
        return true;
    }

    public bool TextMayMatch(int entry, bool schema, ColdSearchPreFilter filter)
    {
        if (!Entries.TryGetValue(entry, out var e)) return false;
        var id = schema ? e.SchemaId : e.NameId;
        return id >= 0 && Texts.TryGetValue(id, out var text) && filter.MatchesString(text);
    }

    public string GetName(int entry) => Texts[Entries[entry].NameId];
    public string? GetSchema(int entry) => Entries[entry].SchemaId is var id && id >= 0 ? Texts[id] : null;
}

/// <summary>
/// Streaming cross-slice parser for <see cref="IndexSection.Names"/> that resolves ONLY a requested subset of entry indices
/// (plus their parent and via chain) without retaining any multi-MiB raw stream across slices or IPC calls.
/// Between slices it holds only tiny cursor state, the compact resolved entries, and at most one split-field carry fragment.
/// </summary>
internal sealed class StubNamesStreamer
{
    private const int MaxSingleTextBytes = 256 * 1024;
    private enum Phase : byte
    {
        UnitFlags, UnitName, DatasetName, HeaderCounts, ResourceSkip,
        ShapeCount, ShapeKind, ShapeFolder, ShapeHasSub, ShapeSub,
        SectionCounts, FlagsShapes, NameIds, SchemaIds, Owners, DefIdsSkip, Modifieds,
        DateCount, Dates, FactsSkip, ShardCount, ShardEntry, ShardPrefix, ShardCnt, ShardFirst, ShardLast,
        TextHeader, TextPayload, Done
    }

    private readonly IndexUnitSummary summary;
    private readonly HashSet<int> wantedEntries;
    private readonly HashSet<int> followUpEntries = [];
    private readonly Dictionary<int, ResolvedStubNames.ResolvedEntry> entries = [];
    private readonly HashSet<int> wantedTexts = [];
    private readonly Dictionary<int, string> texts = [];
    private Dictionary<int, DateTime>? childDates;
    private readonly bool captureChildDates;

    private Phase phase;
    private int pass;
    private ushort unitFlags;
    private ObjectShapes.Shape[] shapes = [];
    private int shapeCount;
    private int totalEntries;
    private int namesCount;
    private int textCount;
    private int itemIndex;
    private long skipBytes;

    // Temporary fields for multi-step items across block boundaries:
    private string? pendingKind;
    private string? pendingFolder;
    private int shardCount;
    private int pendingShardAt;
    private string? pendingShardPrefix;
    private int pendingShardCnt;
    private string? pendingShardFirst;
    private int pendingTextLen;
    private byte pendingTextForm;
    private bool pendingTextKeep;
    private bool textHeaderRead;

    // Tiny carry buffer strictly for a single field/string straddling a 256 KiB block boundary (never holds the section!).
    private byte[] carry = [];
    private int carryLen;

    public int NextBlock { get; set; }
    public bool Finished => phase == Phase.Done && followUpEntries.Count == 0;

    public StubNamesStreamer(IndexUnitSummary summary, IEnumerable<int> neededEntries, bool captureChildDates = false)
    {
        this.summary = summary;
        wantedEntries = [.. neededEntries];
        this.captureChildDates = captureChildDates;
        ResetForPass();
    }

    private void ResetForPass()
    {
        NextBlock = 0;
        phase = Phase.UnitFlags;
        itemIndex = 0;
        skipBytes = 0;
        carryLen = 0;
        textHeaderRead = false;
    }

    public ResolvedStubNames BuildResult() => new()
    {
        Shapes = shapes,
        NamesCount = namesCount,
        Entries = entries,
        Texts = texts,
        ChildDates = childDates
    };

    private bool TryConsumeBytes(ReadOnlySpan<byte> block, ref int pos, int need, out ReadOnlySpan<byte> data)
    {
        if (carryLen == 0)
        {
            if (block.Length - pos >= need)
            {
                data = block.Slice(pos, need);
                pos += need;
                return true;
            }
            if (block.Length > pos) AppendCarry(block[pos..]);
            pos = block.Length;
            data = default;
            return false;
        }
        var missing = need - carryLen;
        if (block.Length - pos < missing)
        {
            if (block.Length > pos) AppendCarry(block[pos..]);
            pos = block.Length;
            data = default;
            return false;
        }
        if (missing > 0)
        {
            AppendCarry(block.Slice(pos, missing));
            pos += missing;
        }
        data = carry.AsSpan(0, need);
        carryLen = 0;
        return true;
    }

    private bool TrySkip(ReadOnlySpan<byte> block, ref int pos, ref long remaining)
    {
        if (carryLen > 0)
        {
            var take = (int)Math.Min(remaining, carryLen);
            remaining -= take;
            carryLen -= take;
            if (carryLen > 0) Buffer.BlockCopy(carry, take, carry, 0, carryLen);
        }
        if (remaining > 0 && pos < block.Length)
        {
            var take = (int)Math.Min(remaining, block.Length - pos);
            remaining -= take;
            pos += take;
        }
        return remaining == 0;
    }

    private bool TryReadOrSkipText(ReadOnlySpan<byte> block, ref int pos, bool keep, out string? value, out bool corrupt)
    {
        value = null;
        corrupt = false;
        if (!textHeaderRead)
        {
            if (!TryConsumeBytes(block, ref pos, 5, out var hdr)) return false;
            pendingTextForm = hdr[0];
            pendingTextLen = BinaryPrimitives.ReadInt32LittleEndian(hdr[1..]);
            if (pendingTextForm > 1 || pendingTextLen < 0 || (pendingTextForm == 1 && (pendingTextLen & 1) != 0) || (keep && pendingTextLen > MaxSingleTextBytes)) { corrupt = true; return false; }
            skipBytes = pendingTextLen;
            textHeaderRead = true;
        }
        if (!keep)
        {
            if (!TrySkip(block, ref pos, ref skipBytes)) return false;
            textHeaderRead = false;
            return true;
        }
        if (!TryConsumeBytes(block, ref pos, pendingTextLen, out var payload)) return false;
        value = InSlotStubNames.DecodeText(pendingTextForm, payload);
        textHeaderRead = false;
        return true;
    }

    /// <summary>Feeds one unframed Names block into the streaming state machine. Returns false on corruption.</summary>
    public bool FeedBlock(ReadOnlySpan<byte> block, bool isLastBlock)
    {
        var pos = 0;
        while (true)
        {
            switch (phase)
            {
                case Phase.UnitFlags:
                    if (!TryConsumeBytes(block, ref pos, 2, out var uf)) goto needMore;
                    unitFlags = BinaryPrimitives.ReadUInt16LittleEndian(uf);
                    phase = Phase.UnitName;
                    break;

                case Phase.UnitName:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c1)) { if (c1) return false; goto needMore; }
                    phase = summary.Kind == IndexUnitKind.Dataset ? Phase.DatasetName : Phase.HeaderCounts;
                    break;

                case Phase.DatasetName:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c2)) { if (c2) return false; goto needMore; }
                    phase = Phase.HeaderCounts;
                    break;

                case Phase.HeaderCounts:
                    if (!TryConsumeBytes(block, ref pos, 12, out _)) goto needMore;
                    phase = summary.Kind == IndexUnitKind.Resource ? Phase.ResourceSkip : Phase.ShapeCount;
                    break;

                case Phase.ResourceSkip:
                    if (!TryConsumeBytes(block, ref pos, 25, out _)) goto needMore;
                    phase = Phase.ShapeCount;
                    break;

                case Phase.ShapeCount:
                    if (!TryConsumeBytes(block, ref pos, 4, out var sc)) goto needMore;
                    shapeCount = BinaryPrimitives.ReadInt32LittleEndian(sc);
                    if (shapeCount < 0 || shapeCount > IndexFileLimits.Shapes) return false;
                    if (pass == 0) shapes = new ObjectShapes.Shape[shapeCount];
                    itemIndex = 0;
                    phase = shapeCount > 0 ? Phase.ShapeKind : Phase.SectionCounts;
                    break;

                case Phase.ShapeKind:
                    if (!TryReadOrSkipText(block, ref pos, pass == 0, out pendingKind, out var c3)) { if (c3) return false; goto needMore; }
                    phase = Phase.ShapeFolder;
                    break;

                case Phase.ShapeFolder:
                    if (!TryReadOrSkipText(block, ref pos, pass == 0, out pendingFolder, out var c4)) { if (c4) return false; goto needMore; }
                    phase = Phase.ShapeHasSub;
                    break;

                case Phase.ShapeHasSub:
                    if (!TryConsumeBytes(block, ref pos, 1, out var hs)) goto needMore;
                    if (hs[0] == 1) { phase = Phase.ShapeSub; break; }
                    if (hs[0] != 0) return false;
                    if (pass == 0) shapes[itemIndex] = IndexFileUnit.Shape(pendingKind!, pendingFolder!, null);
                    itemIndex++;
                    phase = itemIndex < shapeCount ? Phase.ShapeKind : Phase.SectionCounts;
                    break;

                case Phase.ShapeSub:
                    if (!TryReadOrSkipText(block, ref pos, pass == 0, out var sub, out var c5)) { if (c5) return false; goto needMore; }
                    if (pass == 0) shapes[itemIndex] = IndexFileUnit.Shape(pendingKind!, pendingFolder!, sub);
                    itemIndex++;
                    phase = itemIndex < shapeCount ? Phase.ShapeKind : Phase.SectionCounts;
                    break;

                case Phase.SectionCounts:
                    if (!TryConsumeBytes(block, ref pos, 56, out var cnts)) goto needMore;
                    totalEntries = BinaryPrimitives.ReadInt32LittleEndian(cnts);
                    namesCount = BinaryPrimitives.ReadInt32LittleEndian(cnts[4..]);
                    textCount = BinaryPrimitives.ReadInt32LittleEndian(cnts[8..]);
                    if (totalEntries != summary.Objects || namesCount != summary.NamesEntries
                        || namesCount < 0 || namesCount > IndexFileLimits.Objects || namesCount > totalEntries
                        || textCount < 0 || textCount > IndexFileLimits.Texts) return false;
                    itemIndex = 0;
                    phase = namesCount > 0 ? Phase.FlagsShapes : Phase.DateCount;
                    break;

                case Phase.FlagsShapes:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 3, out var fs)) goto needMore;
                        var sh = BinaryPrimitives.ReadUInt16LittleEndian(fs[1..]);
                        if (sh >= shapeCount) return false;
                        if (wantedEntries.Contains(itemIndex))
                        {
                            entries.TryGetValue(itemIndex, out var e);
                            e.Flags = fs[0];
                            e.Shape = sh;
                            entries[itemIndex] = e;
                        }
                        itemIndex++;
                    }
                    itemIndex = 0;
                    phase = Phase.NameIds;
                    break;

                case Phase.NameIds:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var nid)) goto needMore;
                        var id = BinaryPrimitives.ReadInt32LittleEndian(nid);
                        if ((uint)id >= (uint)textCount) return false;
                        if (wantedEntries.Contains(itemIndex))
                        {
                            var e = entries[itemIndex];
                            e.NameId = id;
                            entries[itemIndex] = e;
                            wantedTexts.Add(id);
                        }
                        itemIndex++;
                    }
                    itemIndex = 0;
                    phase = Phase.SchemaIds;
                    break;

                case Phase.SchemaIds:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var sid)) goto needMore;
                        var id = BinaryPrimitives.ReadInt32LittleEndian(sid);
                        if (id < -1 || id >= textCount) return false;
                        if (wantedEntries.Contains(itemIndex))
                        {
                            var e = entries[itemIndex];
                            e.SchemaId = id;
                            entries[itemIndex] = e;
                            if (id >= 0) wantedTexts.Add(id);
                        }
                        itemIndex++;
                    }
                    itemIndex = 0;
                    phase = Phase.Owners;
                    break;

                case Phase.Owners:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var oid)) goto needMore;
                        var ow = BinaryPrimitives.ReadInt32LittleEndian(oid);
                        if (ow < -1 || ow >= namesCount) return false;
                        if (wantedEntries.Contains(itemIndex))
                        {
                            var e = entries[itemIndex];
                            e.Owner = ow;
                            entries[itemIndex] = e;
                            if (ow >= 0 && !wantedEntries.Contains(ow) && !entries.ContainsKey(ow))
                                followUpEntries.Add(ow);
                        }
                        itemIndex++;
                    }
                    skipBytes = (long)namesCount * 4L;
                    phase = Phase.DefIdsSkip;
                    break;

                case Phase.DefIdsSkip:
                    if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    itemIndex = 0;
                    phase = Phase.Modifieds;
                    break;

                case Phase.Modifieds:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var mod)) goto needMore;
                        if (wantedEntries.Contains(itemIndex))
                        {
                            var e = entries[itemIndex];
                            e.Modified = BinaryPrimitives.ReadUInt32LittleEndian(mod);
                            entries[itemIndex] = e;
                        }
                        itemIndex++;
                    }
                    phase = Phase.DateCount;
                    break;

                case Phase.DateCount:
                    if (!TryConsumeBytes(block, ref pos, 4, out var dc)) goto needMore;
                    var dateCount = BinaryPrimitives.ReadInt32LittleEndian(dc);
                    if (dateCount < 0 || dateCount > IndexFileLimits.Dates) return false;
                    shardCount = dateCount; // reuse counter field for dates loop
                    itemIndex = 0;
                    phase = dateCount > 0 ? Phase.Dates : (summary.Kind == IndexUnitKind.Dataset && (unitFlags & IndexFileUnit.FactsFlag) != 0 ? Phase.FactsSkip : Phase.TextHeader);
                    if (phase == Phase.FactsSkip) skipBytes = (long)namesCount * ((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0 ? 62L : 61L);
                    break;

                case Phase.Dates:
                    while (itemIndex < shardCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 12, out var d)) goto needMore;
                        var at = BinaryPrimitives.ReadInt32LittleEndian(d);
                        var packed = BinaryPrimitives.ReadInt64LittleEndian(d[4..]);
                        if (at < 0 || at >= totalEntries || !InSlotStubNames.TryUnpackDate(packed, out var dt)) return false;
                        if (at < namesCount && wantedEntries.Contains(at))
                        {
                            var e = entries[at];
                            e.OverflowDate = dt;
                            entries[at] = e;
                        }
                        else if (captureChildDates && at >= namesCount && pass == 0)
                        {
                            (childDates ??= [])[at] = dt;
                        }
                        itemIndex++;
                    }
                    if (summary.Kind == IndexUnitKind.Dataset && (unitFlags & IndexFileUnit.FactsFlag) != 0)
                    {
                        skipBytes = (long)namesCount * ((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0 ? 62L : 61L);
                        phase = Phase.FactsSkip;
                    }
                    else
                    {
                        itemIndex = 0;
                        phase = textCount > 0 ? Phase.TextHeader : Phase.Done;
                    }
                    break;

                case Phase.FactsSkip:
                    if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    phase = Phase.ShardCount;
                    break;

                case Phase.ShardCount:
                    if (!TryConsumeBytes(block, ref pos, 4, out var shc)) goto needMore;
                    shardCount = BinaryPrimitives.ReadInt32LittleEndian(shc);
                    if (shardCount < 0 || shardCount > namesCount) return false;
                    itemIndex = 0;
                    phase = shardCount > 0 ? Phase.ShardEntry : (textCount > 0 ? Phase.TextHeader : Phase.Done);
                    break;

                case Phase.ShardEntry:
                    if (!TryConsumeBytes(block, ref pos, 4, out var se)) goto needMore;
                    pendingShardAt = BinaryPrimitives.ReadInt32LittleEndian(se);
                    if (pendingShardAt < 0 || pendingShardAt >= namesCount) return false;
                    phase = Phase.ShardPrefix;
                    break;

                case Phase.ShardPrefix:
                    if (!TryReadOrSkipText(block, ref pos, wantedEntries.Contains(pendingShardAt), out pendingShardPrefix, out var c6)) { if (c6) return false; goto needMore; }
                    phase = Phase.ShardCnt;
                    break;

                case Phase.ShardCnt:
                    if (!TryConsumeBytes(block, ref pos, 4, out var scnt)) goto needMore;
                    pendingShardCnt = BinaryPrimitives.ReadInt32LittleEndian(scnt);
                    phase = Phase.ShardFirst;
                    break;

                case Phase.ShardFirst:
                    if (!TryReadOrSkipText(block, ref pos, wantedEntries.Contains(pendingShardAt), out pendingShardFirst, out var c7)) { if (c7) return false; goto needMore; }
                    phase = Phase.ShardLast;
                    break;

                case Phase.ShardLast:
                    var keepShard = wantedEntries.Contains(pendingShardAt);
                    if (!TryReadOrSkipText(block, ref pos, keepShard, out var last, out var c8)) { if (c8) return false; goto needMore; }
                    if (keepShard)
                    {
                        var e = entries[pendingShardAt];
                        e.Shards = new BigQueryShardsDto(pendingShardPrefix!, pendingShardCnt, pendingShardFirst!, last!);
                        entries[pendingShardAt] = e;
                    }
                    itemIndex++;
                    phase = itemIndex < shardCount ? Phase.ShardEntry : (textCount > 0 ? Phase.TextHeader : Phase.Done);
                    break;

                case Phase.TextHeader:
                    if (itemIndex >= textCount) { phase = Phase.Done; break; }
                    if (!TryConsumeBytes(block, ref pos, 6, out var th)) goto needMore;
                    pendingTextForm = th[1];
                    pendingTextLen = BinaryPrimitives.ReadInt32LittleEndian(th[2..]);
                    if (pendingTextForm > 1 || pendingTextLen < 0 || (pendingTextForm == 1 && (pendingTextLen & 1) != 0)) return false;
                    pendingTextKeep = wantedTexts.Contains(itemIndex) && !texts.ContainsKey(itemIndex);
                    if (pendingTextKeep && pendingTextLen > MaxSingleTextBytes) return false;
                    skipBytes = pendingTextLen;
                    phase = Phase.TextPayload;
                    break;

                case Phase.TextPayload:
                    if (pendingTextKeep)
                    {
                        if (!TryConsumeBytes(block, ref pos, pendingTextLen, out var tp)) goto needMore;
                        texts[itemIndex] = InSlotStubNames.DecodeText(pendingTextForm, tp);
                    }
                    else
                    {
                        if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    }
                    itemIndex++;
                    phase = itemIndex < textCount ? Phase.TextHeader : Phase.Done;
                    break;

                case Phase.Done:
                    if (pos != block.Length || carryLen != 0) return false;
                    if (!isLastBlock) return false;
                    if (followUpEntries.Count > 0 && pass < 2)
                    {
                        wantedEntries.Clear();
                        foreach (var f in followUpEntries) wantedEntries.Add(f);
                        followUpEntries.Clear();
                        pass++;
                        ResetForPass();
                    }
                    else
                    {
                        followUpEntries.Clear();
                    }
                    return true;
            }
        }

    needMore:
        if (isLastBlock) return false;
        return true;
    }

    private void AppendCarry(ReadOnlySpan<byte> bytes)
    {
        var needed = carryLen + bytes.Length;
        if (carry.Length < needed)
        {
            var next = Math.Max(needed, carry.Length == 0 ? 64 : carry.Length * 2);
            Array.Resize(ref carry, next);
        }
        bytes.CopyTo(carry.AsSpan(carryLen));
        carryLen += bytes.Length;
    }
}

/// <summary>
/// Streaming cross-slice pre-filter for large <see cref="IndexSection.Names"/> sections that exceed
/// <see cref="ColdSearchPool.SlotScratchBytes"/> (~7.5 MiB). Keeps only compact bitsets (~<c>textCount/8 + namesCount/4</c> bytes)
/// and never retains any multi-MiB raw stream across slices; candidate entries are then resolved in bounded batches by
/// <see cref="StubNamesStreamer"/>.
/// </summary>
internal sealed class StubNamesScanFilter
{
    private const int MaxSingleTextBytes = 256 * 1024;
    private enum Phase : byte
    {
        UnitFlags, UnitName, DatasetName, HeaderCounts, ResourceSkip,
        ShapeCount, ShapeKind, ShapeFolder, ShapeHasSub, ShapeSub,
        SectionCounts,
        // Pass 0 (text pre-filter) skips all entry arrays in one jump, then dates/facts/shards, then scans the string table:
        EntriesBulkSkip, DateCount, DatesSkip, FactsSkip, ShardCount, ShardEntry, ShardPrefix, ShardCnt, ShardFirst, ShardLast,
        TextHeader, TextPayload,
        // Pass 1 (entry selection) reads FlagsShapes (and NameIds/SchemaIds/Owners when pre-filtering):
        FlagsShapes, NameIds, SchemaIds, Owners,
        Done
    }

    private readonly IndexUnitSummary summary;
    private readonly ColdSearchPreFilter preFilter;
    private readonly bool usePreFilter;
    private readonly SearchQuery query;
    private readonly int hotScannedEntries;

    private Phase phase;
    private int pass; // 0 = string table pre-filter (skipped when !usePreFilter), 1 = entry selection
    private ushort unitFlags;
    private ObjectShapes.Shape[] shapes = [];
    private bool[]? keptShapes;
    private int shapeCount;
    private int totalEntries;
    private int namesCount;
    private int textCount;
    private int itemIndex;
    private long skipBytes;

    // Compact bitsets (never multi-MiB raw buffers):
    private ulong[]? matchingTexts;
    private int matchedTextCount;
    private ulong[]? entryKept;
    private ulong[]? entryIsChild;
    private ulong[]? entryTextMatch;
    private ulong[]? candidateEntries;

    // Temporary fields for multi-step items across block boundaries:
    private string? pendingKind;
    private string? pendingFolder;
    private int shardCount;
    private int pendingTextLen;
    private byte pendingTextForm;
    private bool pendingTextCheck;
    private bool textHeaderRead;

    // Tiny carry buffer strictly for a single field/string straddling a block boundary:
    private byte[] carry = [];
    private int carryLen;

    public int NextBlock { get; set; }
    public bool Finished { get; private set; }
    public int CandidateCount { get; private set; }
    public int NamesCount => namesCount;
    public ObjectShapes.Shape[] Shapes => shapes;

    public StubNamesScanFilter(IndexUnitSummary summary, ColdSearchPreFilter preFilter, bool dbNameMatchesPreFilter, SearchQuery query, int hotScannedEntries)
    {
        this.summary = summary;
        this.preFilter = preFilter;
        usePreFilter = preFilter.Active && !dbNameMatchesPreFilter;
        this.query = query;
        this.hotScannedEntries = hotScannedEntries;
        pass = usePreFilter ? 0 : 1;
        ResetForPass();
    }

    private void ResetForPass()
    {
        NextBlock = 0;
        phase = Phase.UnitFlags;
        itemIndex = 0;
        skipBytes = 0;
        carryLen = 0;
        textHeaderRead = false;
    }

    private static void SetBit(ulong[] bits, int index) => bits[index >> 6] |= 1UL << (index & 63);
    private static bool HasBit(ulong[] bits, int index) => (bits[index >> 6] & (1UL << (index & 63))) != 0;

    /// <summary>Collects up to <paramref name="maxCount"/> candidate entry indices in ascending order from <paramref name="cursor"/>.</summary>
    public int CollectNextBatch(ref int cursor, List<int> destination, int maxCount)
    {
        destination.Clear();
        if (candidateEntries is null || cursor >= namesCount || maxCount <= 0) return 0;
        var added = 0;
        while (cursor < namesCount && added < maxCount)
        {
            var wordIdx = cursor >> 6;
            var word = candidateEntries[wordIdx] >> (cursor & 63);
            if (word == 0)
            {
                cursor = (wordIdx + 1) << 6;
                continue;
            }
            var tz = System.Numerics.BitOperations.TrailingZeroCount(word);
            var entry = cursor + tz;
            if (entry >= namesCount) { cursor = namesCount; break; }
            destination.Add(entry);
            added++;
            cursor = entry + 1;
        }
        return added;
    }

    private bool TryConsumeBytes(ReadOnlySpan<byte> block, ref int pos, int need, out ReadOnlySpan<byte> data)
    {
        if (carryLen == 0)
        {
            if (block.Length - pos >= need)
            {
                data = block.Slice(pos, need);
                pos += need;
                return true;
            }
            if (block.Length > pos) AppendCarry(block[pos..]);
            pos = block.Length;
            data = default;
            return false;
        }
        var missing = need - carryLen;
        if (block.Length - pos < missing)
        {
            if (block.Length > pos) AppendCarry(block[pos..]);
            pos = block.Length;
            data = default;
            return false;
        }
        if (missing > 0)
        {
            AppendCarry(block.Slice(pos, missing));
            pos += missing;
        }
        data = carry.AsSpan(0, need);
        carryLen = 0;
        return true;
    }

    private bool TrySkip(ReadOnlySpan<byte> block, ref int pos, ref long remaining)
    {
        if (carryLen > 0)
        {
            var take = (int)Math.Min(remaining, carryLen);
            remaining -= take;
            carryLen -= take;
            if (carryLen > 0) Buffer.BlockCopy(carry, take, carry, 0, carryLen);
        }
        if (remaining > 0 && pos < block.Length)
        {
            var take = (int)Math.Min(remaining, block.Length - pos);
            remaining -= take;
            pos += take;
        }
        return remaining == 0;
    }

    private bool TryReadOrSkipText(ReadOnlySpan<byte> block, ref int pos, bool keep, out string? value, out bool corrupt)
    {
        value = null;
        corrupt = false;
        if (!textHeaderRead)
        {
            if (!TryConsumeBytes(block, ref pos, 5, out var hdr)) return false;
            pendingTextForm = hdr[0];
            pendingTextLen = BinaryPrimitives.ReadInt32LittleEndian(hdr[1..]);
            if (pendingTextForm > 1 || pendingTextLen < 0 || (pendingTextForm == 1 && (pendingTextLen & 1) != 0) || (keep && pendingTextLen > MaxSingleTextBytes)) { corrupt = true; return false; }
            skipBytes = pendingTextLen;
            textHeaderRead = true;
        }
        if (!keep)
        {
            if (!TrySkip(block, ref pos, ref skipBytes)) return false;
            textHeaderRead = false;
            return true;
        }
        if (!TryConsumeBytes(block, ref pos, pendingTextLen, out var payload)) return false;
        value = InSlotStubNames.DecodeText(pendingTextForm, payload);
        textHeaderRead = false;
        return true;
    }

    /// <summary>Feeds one unframed Names block into the streaming filter. Returns false on corruption.</summary>
    public bool FeedBlock(ReadOnlySpan<byte> block, bool isLastBlock)
    {
        var pos = 0;
        var readShapes = pass == 0 || !usePreFilter;
        while (true)
        {
            switch (phase)
            {
                case Phase.UnitFlags:
                    if (!TryConsumeBytes(block, ref pos, 2, out var uf)) goto needMore;
                    unitFlags = BinaryPrimitives.ReadUInt16LittleEndian(uf);
                    phase = Phase.UnitName;
                    break;

                case Phase.UnitName:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c1)) { if (c1) return false; goto needMore; }
                    phase = summary.Kind == IndexUnitKind.Dataset ? Phase.DatasetName : Phase.HeaderCounts;
                    break;

                case Phase.DatasetName:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c2)) { if (c2) return false; goto needMore; }
                    phase = Phase.HeaderCounts;
                    break;

                case Phase.HeaderCounts:
                    if (!TryConsumeBytes(block, ref pos, 12, out _)) goto needMore;
                    phase = summary.Kind == IndexUnitKind.Resource ? Phase.ResourceSkip : Phase.ShapeCount;
                    break;

                case Phase.ResourceSkip:
                    if (!TryConsumeBytes(block, ref pos, 25, out _)) goto needMore;
                    phase = Phase.ShapeCount;
                    break;

                case Phase.ShapeCount:
                    if (!TryConsumeBytes(block, ref pos, 4, out var sc)) goto needMore;
                    shapeCount = BinaryPrimitives.ReadInt32LittleEndian(sc);
                    if (shapeCount < 0 || shapeCount > IndexFileLimits.Shapes) return false;
                    if (readShapes) shapes = new ObjectShapes.Shape[shapeCount];
                    else if (shapeCount != shapes.Length) return false;
                    itemIndex = 0;
                    phase = shapeCount > 0 ? Phase.ShapeKind : Phase.SectionCounts;
                    break;

                case Phase.ShapeKind:
                    if (!TryReadOrSkipText(block, ref pos, readShapes, out pendingKind, out var c3)) { if (c3) return false; goto needMore; }
                    phase = Phase.ShapeFolder;
                    break;

                case Phase.ShapeFolder:
                    if (!TryReadOrSkipText(block, ref pos, readShapes, out pendingFolder, out var c4)) { if (c4) return false; goto needMore; }
                    phase = Phase.ShapeHasSub;
                    break;

                case Phase.ShapeHasSub:
                    if (!TryConsumeBytes(block, ref pos, 1, out var hs)) goto needMore;
                    if (hs[0] == 1) { phase = Phase.ShapeSub; break; }
                    if (hs[0] != 0) return false;
                    if (readShapes) shapes[itemIndex] = IndexFileUnit.Shape(pendingKind!, pendingFolder!, null);
                    itemIndex++;
                    phase = itemIndex < shapeCount ? Phase.ShapeKind : Phase.SectionCounts;
                    break;

                case Phase.ShapeSub:
                    if (!TryReadOrSkipText(block, ref pos, readShapes, out var sub, out var c5)) { if (c5) return false; goto needMore; }
                    if (readShapes) shapes[itemIndex] = IndexFileUnit.Shape(pendingKind!, pendingFolder!, sub);
                    itemIndex++;
                    phase = itemIndex < shapeCount ? Phase.ShapeKind : Phase.SectionCounts;
                    break;

                case Phase.SectionCounts:
                    if (!TryConsumeBytes(block, ref pos, 56, out var cnts)) goto needMore;
                    totalEntries = BinaryPrimitives.ReadInt32LittleEndian(cnts);
                    namesCount = BinaryPrimitives.ReadInt32LittleEndian(cnts[4..]);
                    textCount = BinaryPrimitives.ReadInt32LittleEndian(cnts[8..]);
                    if (totalEntries != summary.Objects || namesCount != summary.NamesEntries
                        || namesCount < 0 || namesCount > IndexFileLimits.Objects || namesCount > totalEntries
                        || textCount < 0 || textCount > IndexFileLimits.Texts) return false;
                    if (readShapes)
                    {
                        keptShapes = query.Kinds is null ? null : [.. shapes.Select(query.Keeps)];
                        // If a kind filter eliminates every shape in this unit, no entry can match.
                        if (keptShapes is not null && !keptShapes.Any(k => k))
                        {
                            Finished = true;
                            return true;
                        }
                    }
                    if (namesCount == 0)
                    {
                        if (pass == 0) { phase = Phase.DateCount; break; }
                        Finished = true;
                        return true;
                    }
                    itemIndex = 0;
                    if (pass == 0)
                    {
                        matchingTexts = new ulong[(textCount + 63) >> 6];
                        // Skip FlagsShapes(3) + NameIds(4) + SchemaIds(4) + Owners(4) + DefIds(4) + Modifieds(4) = 23 bytes per entry.
                        skipBytes = (long)namesCount * 23L;
                        phase = Phase.EntriesBulkSkip;
                    }
                    else
                    {
                        var words = (namesCount + 63) >> 6;
                        candidateEntries = new ulong[words];
                        if (usePreFilter)
                        {
                            entryKept = new ulong[words];
                            entryIsChild = new ulong[words];
                            entryTextMatch = new ulong[words];
                        }
                        phase = Phase.FlagsShapes;
                    }
                    break;

                case Phase.EntriesBulkSkip:
                    if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    phase = Phase.DateCount;
                    break;

                case Phase.DateCount:
                    if (!TryConsumeBytes(block, ref pos, 4, out var dc)) goto needMore;
                    var dateCount = BinaryPrimitives.ReadInt32LittleEndian(dc);
                    if (dateCount < 0 || dateCount > IndexFileLimits.Dates) return false;
                    if (dateCount > 0)
                    {
                        skipBytes = (long)dateCount * 12L;
                        phase = Phase.DatesSkip;
                    }
                    else if (summary.Kind == IndexUnitKind.Dataset && (unitFlags & IndexFileUnit.FactsFlag) != 0)
                    {
                        skipBytes = (long)namesCount * ((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0 ? 62L : 61L);
                        phase = Phase.FactsSkip;
                    }
                    else
                    {
                        itemIndex = 0;
                        phase = textCount > 0 ? Phase.TextHeader : Phase.Done;
                    }
                    break;

                case Phase.DatesSkip:
                    if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    if (summary.Kind == IndexUnitKind.Dataset && (unitFlags & IndexFileUnit.FactsFlag) != 0)
                    {
                        skipBytes = (long)namesCount * ((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0 ? 62L : 61L);
                        phase = Phase.FactsSkip;
                    }
                    else
                    {
                        itemIndex = 0;
                        phase = textCount > 0 ? Phase.TextHeader : Phase.Done;
                    }
                    break;

                case Phase.FactsSkip:
                    if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    phase = Phase.ShardCount;
                    break;

                case Phase.ShardCount:
                    if (!TryConsumeBytes(block, ref pos, 4, out var shc)) goto needMore;
                    shardCount = BinaryPrimitives.ReadInt32LittleEndian(shc);
                    if (shardCount < 0 || shardCount > namesCount) return false;
                    itemIndex = 0;
                    phase = shardCount > 0 ? Phase.ShardEntry : (textCount > 0 ? Phase.TextHeader : Phase.Done);
                    break;

                case Phase.ShardEntry:
                    if (!TryConsumeBytes(block, ref pos, 4, out var se)) goto needMore;
                    var shardAt = BinaryPrimitives.ReadInt32LittleEndian(se);
                    if (shardAt < 0 || shardAt >= namesCount) return false;
                    phase = Phase.ShardPrefix;
                    break;

                case Phase.ShardPrefix:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c6)) { if (c6) return false; goto needMore; }
                    phase = Phase.ShardCnt;
                    break;

                case Phase.ShardCnt:
                    if (!TryConsumeBytes(block, ref pos, 4, out _)) goto needMore;
                    phase = Phase.ShardFirst;
                    break;

                case Phase.ShardFirst:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c7)) { if (c7) return false; goto needMore; }
                    phase = Phase.ShardLast;
                    break;

                case Phase.ShardLast:
                    if (!TryReadOrSkipText(block, ref pos, false, out _, out var c8)) { if (c8) return false; goto needMore; }
                    itemIndex++;
                    phase = itemIndex < shardCount ? Phase.ShardEntry : (textCount > 0 ? Phase.TextHeader : Phase.Done);
                    break;

                case Phase.TextHeader:
                    if (itemIndex >= textCount) { phase = Phase.Done; break; }
                    if (!TryConsumeBytes(block, ref pos, 6, out var th)) goto needMore;
                    pendingTextForm = th[1];
                    pendingTextLen = BinaryPrimitives.ReadInt32LittleEndian(th[2..]);
                    if (pendingTextForm > 1 || pendingTextLen < 0 || (pendingTextForm == 1 && (pendingTextLen & 1) != 0)) return false;
                    if (pendingTextForm == 1 || pendingTextLen > MaxSingleTextBytes)
                    {
                        SetBit(matchingTexts!, itemIndex);
                        matchedTextCount++;
                        pendingTextCheck = false;
                    }
                    else
                    {
                        pendingTextCheck = true;
                    }
                    skipBytes = pendingTextLen;
                    phase = Phase.TextPayload;
                    break;

                case Phase.TextPayload:
                    if (pendingTextCheck)
                    {
                        if (!TryConsumeBytes(block, ref pos, pendingTextLen, out var tp)) goto needMore;
                        if (preFilter.MayMatchUtf8(tp))
                        {
                            SetBit(matchingTexts!, itemIndex);
                            matchedTextCount++;
                        }
                    }
                    else
                    {
                        if (!TrySkip(block, ref pos, ref skipBytes)) goto needMore;
                    }
                    itemIndex++;
                    phase = itemIndex < textCount ? Phase.TextHeader : Phase.Done;
                    break;

                case Phase.FlagsShapes:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 3, out var fs)) goto needMore;
                        var sh = BinaryPrimitives.ReadUInt16LittleEndian(fs[1..]);
                        if (sh >= shapeCount) return false;
                        var keep = itemIndex >= hotScannedEntries && (keptShapes is null || keptShapes[sh]);
                        if (usePreFilter)
                        {
                            if (keep) SetBit(entryKept!, itemIndex);
                            if ((fs[0] & ObjectTable.ChildFlag) != 0) SetBit(entryIsChild!, itemIndex);
                        }
                        else if (keep)
                        {
                            SetBit(candidateEntries!, itemIndex);
                            CandidateCount++;
                        }
                        itemIndex++;
                    }
                    if (!usePreFilter)
                    {
                        // Without a pre-filter every kept entry is a candidate; StubNamesStreamer will read/validate the rest.
                        Finished = true;
                        return true;
                    }
                    itemIndex = 0;
                    phase = Phase.NameIds;
                    break;

                case Phase.NameIds:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var nid)) goto needMore;
                        var id = BinaryPrimitives.ReadInt32LittleEndian(nid);
                        if ((uint)id >= (uint)textCount) return false;
                        if (HasBit(matchingTexts!, id)) SetBit(entryTextMatch!, itemIndex);
                        itemIndex++;
                    }
                    itemIndex = 0;
                    phase = Phase.SchemaIds;
                    break;

                case Phase.SchemaIds:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var sid)) goto needMore;
                        var id = BinaryPrimitives.ReadInt32LittleEndian(sid);
                        if (id < -1 || id >= textCount) return false;
                        if (id >= 0 && HasBit(matchingTexts!, id)) SetBit(entryTextMatch!, itemIndex);
                        itemIndex++;
                    }
                    itemIndex = 0;
                    phase = Phase.Owners;
                    break;

                case Phase.Owners:
                    while (itemIndex < namesCount)
                    {
                        if (!TryConsumeBytes(block, ref pos, 4, out var oid)) goto needMore;
                        var ow = BinaryPrimitives.ReadInt32LittleEndian(oid);
                        if (ow < -1 || ow >= namesCount) return false;
                        if (HasBit(entryKept!, itemIndex)
                            && (HasBit(entryTextMatch!, itemIndex) || (HasBit(entryIsChild!, itemIndex) && ow >= 0 && HasBit(entryTextMatch!, ow))))
                        {
                            SetBit(candidateEntries!, itemIndex);
                            CandidateCount++;
                        }
                        itemIndex++;
                    }
                    // Pass 0 already validated the whole Names stream; free temporary bitsets and finish immediately.
                    matchingTexts = null;
                    entryKept = null;
                    entryIsChild = null;
                    entryTextMatch = null;
                    Finished = true;
                    return true;

                case Phase.Done:
                    if (pos != block.Length || carryLen != 0 || !isLastBlock) return false;
                    if (matchedTextCount == 0)
                    {
                        matchingTexts = null;
                        Finished = true;
                        return true;
                    }
                    pass = 1;
                    ResetForPass();
                    return true;
            }
        }

    needMore:
        if (isLastBlock) return false;
        return true;
    }

    private void AppendCarry(ReadOnlySpan<byte> bytes)
    {
        var needed = carryLen + bytes.Length;
        if (carry.Length < needed)
        {
            var next = Math.Max(needed, carry.Length == 0 ? 64 : carry.Length * 2);
            Array.Resize(ref carry, next);
        }
        bytes.CopyTo(carry.AsSpan(carryLen));
        carryLen += bytes.Length;
    }
}
