using System.Buffers;
using System.Buffers.Binary;
using System.IO.Compression;
using System.Numerics;
using System.Runtime.InteropServices;
using System.Text;

namespace Varia.Backend.Search;

/// <summary>A unit's sections in the saved index (docs/search-index.md, Sections and blocks). Each is stored as blocks, one
/// row each, so any section, range or block is read on its own. The number is part of every block's nonce and associated data.</summary>
internal enum IndexSection : byte
{
    /// <summary>The unit's own fields, the shapes, the Names entries, their dates, BigQuery's lean facts and shard groups, and the
    /// texts the Names tier names. In <c>unit_names</c> when it fits one block, else in <c>parts</c>.</summary>
    Names = 0,
    /// <summary>SQL Server's catalog listing (the read's <see cref="DatabaseIndex.Extra"/>) as the read kept it.</summary>
    Listing = 1,
    /// <summary>Children range 1 (<c>unit_child_names</c>): the detail children's entries, a run of parents per block, each block
    /// with its own string table, so a cold child-name scan resolves a block alone.</summary>
    ChildNames = 2,
    /// <summary>Children range 2: <see cref="ObjectDetails"/>, the Children texts no range-1 block holds (type names), and
    /// BigQuery's table and column descriptions.</summary>
    Children = 3,
    /// <summary>Every text an entry uses as its definition: stored blocks of up to 1 MiB, each with its own ownership map, a
    /// packed text as its own zstd frame; a text larger than a block has a block of its own.</summary>
    Definitions = 4
}

/// <summary>Where an encoder's blocks go: called in order, section by section (Names first, Definitions last), each section's
/// blocks numbered from 0. The payload is only valid during the call. The store seals it and writes it in batches, so the call
/// may block while a batch commits.</summary>
internal interface IIndexBlockSink
{
    void Block(IndexSection section, int number, ReadOnlySpan<byte> payload);
}

/// <summary>Where a decoder reads blocks from: the payload of block <paramref name="number"/> of <paramref name="section"/>
/// (already opened: authenticated and decrypted by the store), or null when the store has no such block. The decoder asks for
/// each block once, in order within a section, and only for blocks the summary says exist. The memory is the decoder's until
/// its next call.</summary>
internal interface IIndexBlockSource
{
    ReadOnlyMemory<byte>? Block(IndexSection section, int number);
}

/// <summary>
/// What a unit's content says of itself, computed by the encoder and kept in the unit's sealed header, so a listing of saved units
/// (and, from T-3a-2, a stub) reads it without any block. The store adds its own fields around it (identity, sync, numbers).
/// <para>Fixed layout, little-endian, <see cref="Bytes"/> long (legacy v1 headers of <see cref="LegacyBytes"/> without trailing
/// <c>needed bytes</c> decode with <see cref="NeededBytes"/> = 0):</para>
/// <code>
/// u16 format | u8 kind | u8 provider | u16 flags | i64 read at (UTC ticks) | i32 objects | i32 names entries | i32 child entries |
/// i32 foreign keys | i64 memory bytes | i64 names bytes | u64 kind mask | i32 blocks[5] (by <see cref="IndexSection"/>) |
/// i64 raw bytes[5] (each section's payload bytes before compression) | i64 needed bytes
/// </code>
/// </summary>
internal sealed record IndexUnitSummary
{
    /// <summary>The codec's own format: a store holding another is incompatible (development builds delete it).</summary>
    public const ushort CurrentFormat = 1;
    public const int Sections = 5;
    /// <summary>Pre-T-2 summary length (without trailing <c>i64 needed bytes</c>), still accepted on decode with <c>NeededBytes = 0</c>.</summary>
    public const int LegacyBytes = 2 + 1 + 1 + 2 + 8 + 4 * 4 + 8 + 8 + 8 + 4 * Sections + 8 * Sections;
    public const int Bytes = LegacyBytes + 8;

    [Flags]
    public enum Flag : ushort
    {
        None = 0,
        /// <summary>The read kept definitions (<see cref="IndexFileHeader.Definitions"/> before T-1b).</summary>
        Definitions = 1,
        /// <summary>The read kept its children (not CHILDREN_LEFT_OUT).</summary>
        Children = 2,
        /// <summary>Some entry has a definition the read held.</summary>
        HasDefinitions = 4,
        /// <summary>Some entry is a detail child.</summary>
        HasChildren = 8,
        Detailed = 16,
        FailedPart = 32,
        CaseKnown = 64,
        CaseSensitive = 128,
        DottedI = 256,
        /// <summary>The read left some definition out for memory (<see cref="DatabaseIndex.LeftOut"/> above 0).</summary>
        LeftOut = 512,
        /// <summary>BigQuery: every object is detailed, whole, and neither stale nor unconfirmed (<see cref="IndexStub.AllWhole"/>).</summary>
        AllWhole = 1024,
        /// <summary>BigQuery: whole except objects left out for memory or put back (<see cref="IndexStub.RoomGatedWhole"/>).</summary>
        RoomGatedWhole = 2048,
        /// <summary>The header carries explicit <see cref="AllWhole"/> and <see cref="RoomGatedWhole"/> bits (T-4).</summary>
        WholenessKnown = 4096,
        /// <summary>BigQuery: Names section includes a trailing high-byte fact-flags array (1 byte per Names entry) right after the 61-byte fact slots.</summary>
        FactExtraFlags = 8192
    }

    public ushort Format { get; init; } = CurrentFormat;
    public IndexUnitKind Kind { get; init; }
    public IndexProvider Provider { get; init; }
    public Flag Flags { get; init; }
    public DateTime ReadAt { get; init; }
    /// <summary>Every entry, Names and detail children.</summary>
    public int Objects { get; init; }
    public int NamesEntries { get; init; }
    public int ChildEntries { get; init; }
    public int ForeignKeys { get; init; }
    /// <summary>The read's charge as a load believes it (<see cref="IndexFileUnit.Plan.Charge"/> before T-1b).</summary>
    public long MemoryBytes { get; init; }
    /// <summary>An upper bound on the Names tier's memory charge, counting every text the Names tier names in full whatever
    /// <see cref="StringPool"/> shares, kept in clear in the unit's row too (<c>names_bytes</c>), where startup sums it.</summary>
    public long NamesBytes { get; init; }
    public ulong KindMask { get; init; }
    /// <summary>Blocks per section, indexed by <see cref="IndexSection"/>; 0 for an empty section (which has no rows).</summary>
    public int[] Blocks { get; init; } = new int[Sections];
    /// <summary>Each section's payload bytes before compression.</summary>
    public long[] RawBytes { get; init; } = new long[Sections];
    /// <summary>Room (in bytes) this unit needed when it came out cut; 0 when read whole.</summary>
    public long NeededBytes { get; init; }

    public bool Definitions => (Flags & Flag.Definitions) != 0;
    public bool Children => (Flags & Flag.Children) != 0;
    public bool? CaseSensitive => (Flags & Flag.CaseKnown) != 0 ? (Flags & Flag.CaseSensitive) != 0 : null;

    public byte[] ToBytes()
    {
        var bytes = new byte[Bytes];
        var span = bytes.AsSpan();
        BinaryPrimitives.WriteUInt16LittleEndian(span, Format);
        span[2] = (byte)Kind;
        span[3] = (byte)Provider;
        BinaryPrimitives.WriteUInt16LittleEndian(span[4..], (ushort)Flags);
        BinaryPrimitives.WriteInt64LittleEndian(span[6..], ReadAt.Ticks);
        BinaryPrimitives.WriteInt32LittleEndian(span[14..], Objects);
        BinaryPrimitives.WriteInt32LittleEndian(span[18..], NamesEntries);
        BinaryPrimitives.WriteInt32LittleEndian(span[22..], ChildEntries);
        BinaryPrimitives.WriteInt32LittleEndian(span[26..], ForeignKeys);
        BinaryPrimitives.WriteInt64LittleEndian(span[30..], MemoryBytes);
        BinaryPrimitives.WriteInt64LittleEndian(span[38..], NamesBytes);
        BinaryPrimitives.WriteUInt64LittleEndian(span[46..], KindMask);
        for (var at = 0; at < Sections; at++)
        {
            BinaryPrimitives.WriteInt32LittleEndian(span[(54 + 4 * at)..], Blocks[at]);
            BinaryPrimitives.WriteInt64LittleEndian(span[(54 + 4 * Sections + 8 * at)..], RawBytes[at]);
        }
        BinaryPrimitives.WriteInt64LittleEndian(span[(54 + 12 * Sections)..], Math.Max(0, NeededBytes));
        return bytes;
    }

    /// <summary>Null for bytes this format did not write, or that break its own rules (a negative count, an unknown flag, a
    /// count no unit could hold).</summary>
    public static IndexUnitSummary? From(ReadOnlySpan<byte> span)
    {
        if (span.Length is not (Bytes or LegacyBytes) || BinaryPrimitives.ReadUInt16LittleEndian(span) != CurrentFormat) return null;
        var kind = (IndexUnitKind)span[2];
        var provider = (IndexProvider)span[3];
        var flags = (Flag)BinaryPrimitives.ReadUInt16LittleEndian(span[4..]);
        var ticks = BinaryPrimitives.ReadInt64LittleEndian(span[6..]);
        if (kind is < IndexUnitKind.Database or > IndexUnitKind.Ssis || provider != IndexFileUnit.ProviderOf(kind) || ((ushort)flags & ~16383) != 0
            || (flags & Flag.CaseSensitive) != 0 && (flags & Flag.CaseKnown) == 0
            || (flags & (Flag.AllWhole | Flag.RoomGatedWhole)) != 0 && (flags & Flag.WholenessKnown) == 0
            || (flags & Flag.FactExtraFlags) != 0 && kind != IndexUnitKind.Dataset
            || ticks < 0 || ticks > DateTime.MaxValue.Ticks) return null;
        var neededBytes = span.Length == Bytes ? BinaryPrimitives.ReadInt64LittleEndian(span[(54 + 12 * Sections)..]) : 0;
        if (neededBytes < 0) return null;
        var summary = new IndexUnitSummary
        {
            Kind = kind, Provider = provider, Flags = flags, ReadAt = new DateTime(ticks, DateTimeKind.Utc),
            Objects = BinaryPrimitives.ReadInt32LittleEndian(span[14..]), NamesEntries = BinaryPrimitives.ReadInt32LittleEndian(span[18..]),
            ChildEntries = BinaryPrimitives.ReadInt32LittleEndian(span[22..]), ForeignKeys = BinaryPrimitives.ReadInt32LittleEndian(span[26..]),
            MemoryBytes = BinaryPrimitives.ReadInt64LittleEndian(span[30..]), NamesBytes = BinaryPrimitives.ReadInt64LittleEndian(span[38..]),
            KindMask = BinaryPrimitives.ReadUInt64LittleEndian(span[46..]), NeededBytes = neededBytes
        };
        for (var at = 0; at < Sections; at++)
        {
            summary.Blocks[at] = BinaryPrimitives.ReadInt32LittleEndian(span[(54 + 4 * at)..]);
            summary.RawBytes[at] = BinaryPrimitives.ReadInt64LittleEndian(span[(54 + 4 * Sections + 8 * at)..]);
            if (summary.Blocks[at] is < 0 or > IndexUnitCodec.MaxBlocks || summary.RawBytes[at] < 0 || summary.RawBytes[at] > (long)summary.Blocks[at] * IndexUnitCodec.MaxBlockBytes) return null;
        }
        var most = kind == IndexUnitKind.Resource ? IndexFileLimits.ResourceObjects : IndexFileLimits.Objects;
        if (summary.Objects is < 0 || summary.Objects > most || summary.NamesEntries < 0 || summary.ChildEntries < 0 || (long)summary.NamesEntries + summary.ChildEntries != summary.Objects
            || summary.ForeignKeys < 0 || summary.ForeignKeys > summary.Objects || summary.MemoryBytes < 0 || summary.NamesBytes < 0) return null;
        return summary;
    }
}

/// <summary>
/// A unit's content as the saved index's sections and blocks (docs/search-index.md, Sections and blocks): the codec under
/// the store's sealing (<see cref="IndexStore"/>), which replaces the per-unit file format. <see cref="Encode"/> writes the unit's
/// sections in order through an <see cref="IIndexBlockSink"/>; <see cref="Decode"/> reads a whole unit back through an
/// <see cref="IIndexBlockSource"/>, checking everything a search or a lookup relies on before a table exists and charging before
/// it keeps anything, as the file loader did. Until T-3a-2 brings tiers, only whole units are decoded (the whole-unit adapter);
/// the layout already lets a later lane read one section, one range or one block on its own.
/// <para><b>Every block's payload</b> (what the store seals): <c>u8 codec (0 stored, 1 zstd) | u32 raw bytes | stored: raw
/// bytes | zstd: u32 frame bytes | frame | zero padding</c>, the padding bringing the frame to at least a sixty-fourth of the
/// raw bytes, so no block unpacks to more than 64 times what it takes on disk. Raw bytes are 1 to <see cref="MaxBlockBytes"/>;
/// an empty section has no blocks. A block is stored when zstd would not make it smaller.</para>
/// <para><b>Text ids.</b> The encoder numbers the unit's texts afresh in the tier order a loaded table keeps
/// (<see cref="ObjectTable.TextsTiered"/>): the texts Names names first (then, last of that range, the strings nothing names: a
/// SQL Server read's name of a row it then left out, which a load without children drops), then those only Children names
/// (numbered in the order range 1's blocks first hold them, then range 2's), then those only Definitions names (and the packed
/// texts nothing names), each range otherwise in the table's order; a text the table gave back is not written. A text both
/// Children and Definitions name is held twice, once in each range, as <see cref="IndexTiers"/> lays a built table out. Every
/// reference in a section is such a global id, so a whole load fills one texts array, and a loaded table is tiered as a built
/// one is. Each text comes with its use (<see cref="TextUse"/>), which decides how a load charges it and is checked against the
/// entries once all are read, as the file did.</para>
/// <para><b>Names</b> (a stream cut into blocks of <see cref="NamesBlockBytes"/>): <c>u16 flags (the file's) | text name |
/// (text dataset) | i32 modules, cut, left out | (resource: i32 edition | i64 count | u8 has latest | i64 latest | i32 checksum)</c>;
/// the shapes (<c>i32 n</c>, each <c>text kind | text folder | u8 has subtype | (text subtype)</c>); the counts <c>i32 entries |
/// Names entries | name texts | child texts | definition texts | types | typed | keys | key columns | descriptions | i64
/// description bytes | i32 child definitions | child definitions cut</c>; the Names entries column by column <c>(u8 flags, u16
/// shape)[n] | i32 name[n] | schema[n] | owner[n] | definition[n] | u32 modified[n]</c>; <c>i32 n</c> out-of-range dates, each
/// <c>i32 entry | i64 ticks and kind</c> (every entry's, the detail children's too); BigQuery's fact slots (the file's 61 bytes
/// each, plus a trailing 1-byte-per-entry high fact-flags array when <see cref="IndexUnitSummary.Flag.FactExtraFlags"/> is set) and shard groups (<c>i32 n</c>, each <c>i32 entry | text prefix | i32 count | text first | text last</c>); then each
/// name text as <c>u8 use | text</c>. A text on disk is <c>u8 form (0 UTF-8, 1 UTF-16 for one UTF-8 cannot carry, such as an
/// unpaired surrogate) | i32 bytes | bytes</c>.</para>
/// <para><b>Children range 1</b> (self-contained blocks of about <see cref="ChildBlockBytes"/>, never splitting a run of one
/// parent's children unless it passes half of <see cref="MaxBlockBytes"/>): <c>i32 first entry | i32 n | (u8 flags, u16
/// shape)[n] | i32 owner[n] | i32 name[n] | i32 schema[n] | i32 definition[n] | u32 modified[n] | i32 type[n] | i32 m | m × (i32
/// global id | u8 use | text)</c>. Name, schema and type are indexes into the block's own string table (type: a BigQuery
/// column's type name, -1 otherwise), owner an entry index, definition a global id or -1. A text several blocks name is in
/// each, with its global id (a Names text too, so a block resolves alone); a whole load holds it once and checks the others
/// are the same text.</para>
/// <para><b>Children range 2</b> (a stream cut into blocks of <see cref="StreamBlockBytes"/>): the Children texts no range-1
/// block holds (<c>i32 n | n × (i32 global id | u8 use | text)</c>), <see cref="ObjectDetails"/>' arrays in the file's order
/// with global text ids, including SQL Server's extension when <see cref="IndexFileUnit.SqlMetadataFlag"/> is set,
/// then <c>i32 n | n × (i32 entry | text)</c> descriptions. A flagged dataset appends a version byte and
/// <c>i32 n | n × (i32 entry | i32 length | bytes)</c> structured metadata, charged with descriptions. No blocks when empty.</para>
/// <para><b>Definitions</b> (stored blocks of up to <see cref="DefinitionBlockBytes"/>, a larger text in a block of its own;
/// a packed text is already one zstd frame, which a block holds as it is): <c>i32 n | n × (i32 global id | u8 use | u8 form | i32 chars | i32 bytes | (form 3: i32 frame
/// bytes) | i32 owners | owners × (i32 entry | u8 detail child | (text name | u16 shape | i32 parent))) | the texts' bytes</c>,
/// in global id order: first the Names texts some entry uses as its definition (repeated here so the section holds every
/// definition; a whole load checks them against the Names copy), then the Definitions range. Form 0 a string as UTF-8, 2 a
/// string as raw UTF-16 (one UTF-8 cannot carry, so never packed), 3 a definition the index packs (<see cref="PackedText"/>):
/// its frame as it is, padded as a block is, so a load checks the frame and keeps it without packing the text again (its bytes
/// field is the text's UTF-8 length, the frame's its own). Form 1, the text's UTF-8 to be packed again on load, in blocks that
/// are each one zstd frame, is the bench's comparison only (<see cref="TextBlocks"/>): it takes about a sixth of form 3's disk
/// but its Definitions load ran 3.5 times as long on the 300,000-object bench, past the plan's bound of twice. The owners are the block's ownership
/// map: every entry using the text, and for a detail child its name, shape and parent, so a cold scan builds a computed
/// column's hit without Children. A text whose owners do not fit one block goes on as the first record of the next, with the
/// same id, header and bytes and the rest of its owners.</para>
/// <para><b>Listing</b> (a stream cut into blocks of <see cref="StreamBlockBytes"/>): the read's listing bytes as they are.</para>
/// <para><b>Charging.</b> A whole load charges in the file's order but for one change: records, details, facts, descriptions
/// (their total, which the counts state), shard groups, then the names, then the child names, then every definition (the file
/// held short definitions among the names, before the child names). A load without children reads neither Children range: the
/// counts say what it leaves out (the child definitions and how many were cut, checked against the ownership maps and range 1),
/// and the definitions only detail children own are read past.</para>
/// <para>Decoding refuses with <see cref="IndexFileRefused"/>: anything the content's own rules break is
/// <see cref="IndexFileProblem.Corrupt"/> (an exception the bytes provoke too: see <see cref="Decode"/>), a budget that cannot
/// hold it <see cref="IndexFileProblem.Budget"/>, a count past the format's limits <see cref="IndexFileProblem.Limits"/>.</para>
/// </summary>
internal static class IndexUnitCodec
{
    public const int NamesBlockBytes = 256 * 1024;
    public const int ChildBlockBytes = 256 * 1024;
    public const int StreamBlockBytes = 1024 * 1024;
    public const int DefinitionBlockBytes = 1024 * 1024;
    /// <summary>The most raw bytes one block may hold: an oversized definition's block (3 MB of UTF-8 at the definition limit, or 2 MB raw) and its map.</summary>
    public const int MaxBlockBytes = 4 * 1024 * 1024;
    /// <summary>The most blocks one section may have.</summary>
    public const int MaxBlocks = 1 << 20;
    /// <summary>A block never unpacks to more than this many times what it takes on disk (its padding sees to it).</summary>
    public const int MaxRatio = 64;
    /// <summary>zstd's level for a block: as <see cref="PackedText"/> packs a definition.</summary>
    private const int Level = 3;
    private const int Batch = 4096;
    private const byte DefinitionUses = (byte)(TextUse.Definition | TextUse.ChildDefinition);
    /// <summary>What a range-1 block or a Definitions block keeps free below <see cref="MaxBlockBytes"/> for the one record
    /// that may pass its target (the largest owner record, a detail child's, is under 16 KB).</summary>
    private const int BlockMargin = 64 * 1024;

    /// <summary>The bench's comparison only: Definitions blocks hold each packed text's UTF-8 (form 1), each block one zstd frame,
    /// instead of the product's stored frames (form 3). Off in the product, where a decoder refuses form 1. Per async flow, so a
    /// check that turns it on never changes another suite's saves running beside it.</summary>
    internal static readonly AsyncLocal<bool> TextBlocks = new();

    /// <summary>Checks only: called between the account answering a text and the load holding it, as an allocation there
    /// could fail; the decoder still hands that text to <c>held</c>, so a refused load gives back every reference it took. Per async
    /// flow, so the failure it injects never reaches another suite's loads.</summary>
    internal static readonly AsyncLocal<Action<int>?> HoldHook = new();

    private static IndexFileRefused Corrupt() => IndexFileContainer.Refused(IndexFileProblem.Corrupt);
    private static IndexFileRefused Limits() => IndexFileContainer.Refused(IndexFileProblem.Limits);

    /// <summary>A decode's or an encode's failure as the value a store reports: the refusal's own problem, cancellation, memory,
    /// the disk, and anything else the bytes provoked as damage.</summary>
    public static IndexFileProblem Problem(Exception error) => error switch
    {
        IndexFileRefused refused => refused.Problem,
        OperationCanceledException => IndexFileProblem.Cancelled,
        OutOfMemoryException => IndexFileProblem.Limits,
        IOException or UnauthorizedAccessException => IndexFileProblem.Io,
        _ => IndexFileProblem.Corrupt
    };

    /// <summary>What the unit's table needs of the format, worked out once before anything is written; refuses (Limits or
    /// Unsupported) a unit the decoder would refuse, so nothing is saved that cannot be loaded.</summary>
    internal sealed record Plan(IndexUnitSummary Summary, object State);

    /// <summary>A range-1 block: its run of entries and its string table (global ids, in the order its entries first name them).</summary>
    private sealed record ChildBlock(int First, int Count, int[] Strings);

    private sealed class State
    {
        public required IndexFileUnit.Plan File { get; init; }
        /// <summary>The entries as written: shapes by the unit's own numbering, texts by global id.</summary>
        public required ObjectEntry[] Entries { get; init; }
        public required object[] Texts { get; init; }
        public required byte[] Uses { get; init; }
        public required int NameTexts { get; init; }
        public required int ChildTexts { get; init; }
        public required int DefinitionTexts { get; init; }
        /// <summary>Children texts range 1 holds: range 2 holds <c>[NameTexts + RangeOne, NameTexts + ChildTexts)</c>.</summary>
        public required int RangeOne { get; init; }
        public required ObjectDetails.Parts? Details { get; init; }
        public required BigQueryFactSlot[] Facts { get; init; }
        public required ChildBlock[] ChildBlocks { get; init; }
        public required long DescriptionBytes { get; init; }
        public required int ChildDefinitions { get; init; }
        public required int ChildCut { get; init; }
    }

    // ---- Writing ----

    public static Plan Prepare(IndexUnit unit, int listingBytes)
    {
        var file = IndexFileUnit.Prepare(unit, listingBytes);
        try
        {
            return Lay(unit, file, listingBytes);
        }
        catch (IndexFileRefused refused) when (refused.Problem == IndexFileProblem.Corrupt)
        {
            throw IndexFileContainer.Refused(IndexFileProblem.Unsupported);
        }
    }

    private static Plan Lay(IndexUnit unit, IndexFileUnit.Plan file, int listingBytes)
    {
        var table = unit.Table;
        var entries = table.Entries;
        var texts = table.Texts;
        var dataset = unit.Kind == IndexUnitKind.Dataset;
        var resource = unit.Kind == IndexUnitKind.Resource;
        var namesCount = entries.Length - file.DetailEntries;
        var shapes = table.Shapes;

        var tiers = new IndexTier[texts.Count];
        IndexTiers.MarkNames(entries[..namesCount], unit.Facts?.TextIds(), tiers);
        IndexTiers.MarkChildren(entries[namesCount..], table.Details?.TextIds(), tiers);
        IndexTiers.MarkDefinitions(entries, tiers);

        // Names: the texts Names names, then the strings nothing names.
        var nameId = new int[texts.Count];
        var childId = new int[texts.Count];
        var defId = new int[texts.Count];
        Array.Fill(nameId, -1);
        Array.Fill(childId, -1);
        Array.Fill(defId, -1);
        var next = 0;
        for (var id = 0; id < texts.Count; id++)
            if (texts[id] is not null && (tiers[id] & IndexTier.Names) != 0) nameId[id] = next++;
        for (var id = 0; id < texts.Count; id++)
            if (texts[id] is string && tiers[id] == IndexTier.None) nameId[id] = next++;
        var nameTexts = next;
        int NameRef(int id) => nameId[id] >= 0 ? nameId[id] : childId[id];

        // Range 1: the detail children in runs, each block's strings in the order its entries name them; a Children text takes
        // its id from the first block that holds it.
        var details = table.Details?.ToParts();
        int TypeText(int at) => dataset && details is not null && Array.BinarySearch(details.TypedAt, at) is var typed and >= 0 ? details.TypeName[details.TypedType[typed]] : -1;
        var blocks = new List<ChildBlock>();
        {
            var local = new Dictionary<int, int>();
            var strings = new List<int>();
            var (first, size, bound) = (namesCount, 0L, 0L);
            void Close(int end)
            {
                if (end > first) blocks.Add(new(first, end - first, [.. strings]));
                (first, size, bound) = (end, 0, 0);
                local.Clear();
                strings.Clear();
            }
            void Name(int id)
            {
                if (id < 0) return;
                if (nameId[id] < 0 && childId[id] < 0) childId[id] = next++;
                var global = NameRef(id);
                if (local.ContainsKey(global)) return;
                local[global] = strings.Count;
                strings.Add(global);
                var value = (string)texts[id]!;
                size += 9 + Encoding.UTF8.GetByteCount(value);
                bound += 9 + 3L * value.Length;
            }
            for (var at = namesCount; at < entries.Length; at++)
            {
                if (at > first && (size >= ChildBlockBytes && entries[at].Owner != entries[at - 1].Owner || bound >= MaxBlockBytes / 2)) Close(at);
                size += 31;
                bound += 31;
                Name(entries[at].Name);
                Name(entries[at].Schema);
                Name(TypeText(at));
            }
            Close(entries.Length);
        }
        var rangeOne = next - nameTexts;
        // Range 2: the Children texts no block holds (type names), in the table's order.
        for (var id = 0; id < texts.Count; id++)
            if (texts[id] is not null && nameId[id] < 0 && childId[id] < 0 && (tiers[id] & IndexTier.Children) != 0) childId[id] = next++;
        var childEnd = next;
        // Definitions: what only Definitions names, and the packed texts nothing names.
        for (var id = 0; id < texts.Count; id++)
            if (texts[id] is not null && nameId[id] < 0 && ((tiers[id] & IndexTier.Definitions) != 0 || tiers[id] == IndexTier.None && texts[id] is PackedText)) defId[id] = next++;
        var total = next;
        if (total > IndexFileLimits.Texts) throw Limits();
        for (var id = 0; id < texts.Count; id++)
            if (texts[id] is not null && nameId[id] < 0 && childId[id] < 0 && defId[id] < 0) throw Corrupt();

        var all = new object[total];
        for (var id = 0; id < texts.Count; id++)
        {
            if (nameId[id] >= 0) all[nameId[id]] = texts[id]!;
            if (childId[id] >= 0) all[childId[id]] = texts[id]!;
            if (defId[id] >= 0) all[defId[id]] = texts[id]!;
        }
        var written = new ObjectEntry[entries.Length];
        var (childDefinitions, childCut) = (0, 0);
        for (var at = 0; at < entries.Length; at++)
        {
            var entry = entries[at];
            entry.Shape = file.ShapeIds[entry.Shape];
            entry.Name = NameRef(entry.Name);
            if (entry.Schema >= 0) entry.Schema = NameRef(entry.Schema);
            if (entry.Definition >= 0) entry.Definition = nameId[entry.Definition] >= 0 ? nameId[entry.Definition] : defId[entry.Definition];
            if (entry.Name < 0 || entry.Schema < -1 || entry.Definition < -1 || entries[at].Definition >= 0 && entry.Definition < 0) throw Corrupt();
            if (at >= namesCount && entry.Definition >= 0)
            {
                childDefinitions++;
                if ((entry.Flags & ObjectTable.CutFlag) != 0) childCut++;
            }
            written[at] = entry;
        }
        var writtenDetails = details is null ? null : details with
        {
            TypeName = [.. details.TypeName.Select(NameRef)],
            TypeSchema = [.. details.TypeSchema.Select(id => id < 0 ? id : NameRef(id))],
            Sql = details.Sql?.Remap(NameRef)
        };
        var facts = (BigQueryFactSlot[])file.Facts.Clone();
        for (var at = 0; at < facts.Length; at++)
        {
            ref var fact = ref facts[at];
            if (fact.Partitioning >= 0) fact.Partitioning = nameId[fact.Partitioning];
            if (fact.Clustering >= 0) fact.Clustering = nameId[fact.Clustering];
            if (fact.Signature >= 0) fact.Signature = nameId[fact.Signature];
        }
        var localShapes = new bool[file.Shapes.Length];
        for (var shape = 0; shape < localShapes.Length; shape++) localShapes[shape] = IndexFileUnit.DetailChild(file.Shapes[shape].Kind);
        var uses = IndexFileUnit.Uses(written, localShapes, writtenDetails, total, facts);
        // The uses each range may hold, as the decoder checks them.
        for (var id = 0; id < total; id++)
        {
            var use = uses[id];
            var fits = id < nameTexts ? (use & (byte)TextUse.Name) != 0 || use == 0 && all[id] is string
                : id < childEnd ? use == (byte)TextUse.ChildName
                : (use & ~DefinitionUses) == 0 && (use != 0 || all[id] is PackedText);
            if (!fits) throw Corrupt();
        }

        var descriptionBytes = file.Descriptions.Sum(pair => IndexFileUnit.DescriptionBytesOf(pair.Value)) + file.Metadata.Sum(pair => pair.Value.Bytes);
        var shardBytes = file.Shards.Sum(pair => IndexFileUnit.ShardBytesOf(pair.Value));
        var factBytes = dataset ? BigQueryFacts.Bytes(facts.Length) : 0;
        var detailBytes = table.Details?.Bytes ?? 0;
        // What the content costs a whole load: a text both Children and Definitions name takes two slots, as a built table's does.
        var whole = entries.Length * IndexMemory.RecordBytes + total * IndexMemory.SlotBytes + detailBytes + factBytes + descriptionBytes + shardBytes;
        var charge = resource ? file.Charge : Math.Max(whole, Math.Min(unit.Bytes, 2 * whole + IndexFileUnit.ChargeSlack));
        long namesBytes = namesCount * IndexMemory.RecordBytes + factBytes + shardBytes + listingBytes;
        for (var id = 0; id < nameTexts; id++) namesBytes += IndexMemory.SlotBytes + IndexMemory.StringBytes(((string)all[id]).Length);
        var hasDefinitions = false;
        foreach (ref readonly var entry in entries)
            hasDefinitions |= entry.Definition >= 0;
        var foreignKeys = 0;
        if (details is not null)
            foreach (var referenced in details.KeyReferenced)
                if (referenced >= 0) foreignKeys++;

        var wholenessFlags = IndexUnitSummary.Flag.None;
        var extraFactFlags = IndexUnitSummary.Flag.None;
        if (dataset)
        {
            var (allWhole, roomGatedWhole, _) = IndexStub.Wholeness(table, unit.Facts, unit.ChildrenLeftOut, unit.FailedPart);
            wholenessFlags = IndexUnitSummary.Flag.WholenessKnown
                | (allWhole ? IndexUnitSummary.Flag.AllWhole : 0)
                | (roomGatedWhole ? IndexUnitSummary.Flag.RoomGatedWhole : 0);
            for (var at = 0; at < facts.Length; at++)
                if (((ushort)facts[at].Flags >> 8) != 0) { extraFactFlags = IndexUnitSummary.Flag.FactExtraFlags; break; }
        }

        var summary = new IndexUnitSummary
        {
            Kind = unit.Kind, Provider = unit.Provider, ReadAt = unit.ReadAt,
            Flags = (unit.DefinitionsLeftOut ? 0 : IndexUnitSummary.Flag.Definitions) | (unit.ChildrenLeftOut ? 0 : IndexUnitSummary.Flag.Children)
                | (hasDefinitions ? IndexUnitSummary.Flag.HasDefinitions : 0) | (file.DetailEntries > 0 ? IndexUnitSummary.Flag.HasChildren : 0)
                | (unit.Detailed ? IndexUnitSummary.Flag.Detailed : 0) | (unit.FailedPart ? IndexUnitSummary.Flag.FailedPart : 0)
                | (unit.CaseSensitive is not null ? IndexUnitSummary.Flag.CaseKnown : 0) | (unit.CaseSensitive == true ? IndexUnitSummary.Flag.CaseSensitive : 0)
                | (unit.DottedI ? IndexUnitSummary.Flag.DottedI : 0) | (unit.LeftOut > 0 ? IndexUnitSummary.Flag.LeftOut : 0) | wholenessFlags | extraFactFlags,
            Objects = entries.Length, NamesEntries = namesCount, ChildEntries = file.DetailEntries, ForeignKeys = foreignKeys, MemoryBytes = charge, NamesBytes = namesBytes,
            KindMask = IndexTiers.KindMask(table, unit.Provider), NeededBytes = Math.Max(0, unit.NeededBytes)
        };
        return new(summary, new State
        {
            File = file, Entries = written, Texts = all, Uses = uses, NameTexts = nameTexts, ChildTexts = childEnd - nameTexts, DefinitionTexts = total - childEnd, RangeOne = rangeOne,
            Details = writtenDetails, Facts = facts, ChildBlocks = [.. blocks], DescriptionBytes = descriptionBytes, ChildDefinitions = childDefinitions, ChildCut = childCut
        });
    }

    /// <summary>Writes the unit's sections through <paramref name="sink"/> and answers the summary with its block counts and raw bytes.</summary>
    public static IndexUnitSummary Encode(IndexUnit unit, Plan plan, ReadOnlySpan<byte> listing, IIndexBlockSink sink, CancellationToken token)
    {
        var state = (State)plan.State;
        var file = state.File;
        var summary = plan.Summary with { Blocks = new int[IndexUnitSummary.Sections], RawBytes = new long[IndexUnitSummary.Sections] };
        var sections = new Sections(sink, summary, token);
        var entries = state.Entries;
        var namesCount = summary.NamesEntries;
        var (nt, ct, dt) = (state.NameTexts, state.ChildTexts, state.DefinitionTexts);

        // Names.
        {
            var names = sections.Stream(IndexSection.Names, NamesBlockBytes);
            var output = names.Output;
            output.ReserveEntries(namesCount * 23L);
            output.UInt16((ushort)((unit.ChildrenLeftOut ? IndexFileUnit.ChildrenLeftOutFlag : 0) | (unit.DefinitionsLeftOut ? IndexFileUnit.DefinitionsLeftOutFlag : 0)
                | (unit.Detailed ? IndexFileUnit.DetailedFlag : 0) | (unit.FailedPart ? IndexFileUnit.FailedPartFlag : 0) | (unit.CaseSensitive is not null ? IndexFileUnit.CaseKnownFlag : 0)
                | (unit.CaseSensitive == true ? IndexFileUnit.CaseSensitiveFlag : 0) | (unit.DottedI ? IndexFileUnit.DottedIFlag : 0) | (unit.Facts is not null ? IndexFileUnit.FactsFlag : 0)
                | (unit.Dataset is not null ? IndexFileUnit.DatasetFlag : 0) | (state.Details?.Sql is not null ? IndexFileUnit.SqlMetadataFlag : 0)
                | (file.Metadata.Length > 0 ? IndexFileUnit.BigQueryMetadataFlag : 0)));
            output.Text(unit.Name);
            if (unit.Dataset is { } dataset) output.Text(dataset);
            output.Int32(unit.Modules);
            output.Int32(unit.Cut);
            output.Int32(unit.LeftOut);
            if (unit.Resource is { } key)
            {
                output.Int32(key.Edition);
                output.Int64(key.Count);
                output.Byte(key.Latest is null ? (byte)0 : (byte)1);
                output.Int64(key.Latest is { } latest ? IndexFileUnit.Pack(latest) : 0);
                output.Int32(key.Checksum);
            }
            output.Int32(file.Shapes.Length);
            foreach (var shape in file.Shapes)
            {
                output.Text(shape.Kind);
                output.Text(shape.Folder);
                output.Byte(shape.Subtype is null ? (byte)0 : (byte)1);
                if (shape.Subtype is { } subtype) output.Text(subtype);
            }
            var details = state.Details;
            foreach (var count in (ReadOnlySpan<int>)[entries.Length, namesCount, nt, ct, dt, details?.TypeName.Length ?? 0, details?.TypedAt.Length ?? 0, details?.KeyAt.Length ?? 0,
                details?.KeyColumn.Length ?? 0, file.Descriptions.Length]) output.Int32(count);
            output.Int64(state.DescriptionBytes);
            output.Int32(state.ChildDefinitions);
            output.Int32(state.ChildCut);
            names.Cut();
            for (var from = 0; from < namesCount; from += Batch)
            {
                for (var at = from; at < Math.Min(namesCount, from + Batch); at++)
                {
                    output.Byte(entries[at].Flags);
                    output.UInt16(entries[at].Shape);
                }
                names.Cut();
            }
            for (var column = 0; column < 5; column++)
                for (var from = 0; from < namesCount; from += Batch)
                {
                    token.ThrowIfCancellationRequested();
                    for (var at = from; at < Math.Min(namesCount, from + Batch); at++)
                        output.Int32(column switch { 0 => entries[at].Name, 1 => entries[at].Schema, 2 => entries[at].Owner, 3 => entries[at].Definition, _ => unchecked((int)entries[at].Modified) });
                    names.Cut();
                }
            output.Int32(file.Dates.Length);
            foreach (var (at, date) in file.Dates)
            {
                output.Int32(at);
                output.Int64(IndexFileUnit.Pack(date));
            }
            names.Cut();
            if (unit.Facts is not null)
            {
                foreach (var fact in state.Facts)
                {
                    output.Byte((byte)fact.Flags);
                    output.Int64(fact.Created);
                    output.Int64(fact.Rows);
                    output.Int64(fact.Bytes);
                    output.Int64(fact.Listed);
                    output.Int64(unchecked((long)fact.Digest));
                    output.Int64(fact.DetailFetch);
                    output.Int32(fact.Partitioning);
                    output.Int32(fact.Clustering);
                    output.Int32(fact.Signature);
                    names.Cut();
                }
                if ((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0)
                {
                    for (var from = 0; from < state.Facts.Length; from += Batch)
                    {
                        token.ThrowIfCancellationRequested();
                        for (var at = from; at < Math.Min(state.Facts.Length, from + Batch); at++)
                            output.Byte((byte)((ushort)state.Facts[at].Flags >> 8));
                        names.Cut();
                    }
                }
                output.Int32(file.Shards.Length);
                foreach (var (at, group) in file.Shards)
                {
                    output.Int32(at);
                    output.Text(group.Prefix);
                    output.Int32(group.Count);
                    output.Text(group.First);
                    output.Text(group.Last);
                    names.Cut();
                }
            }
            for (var id = 0; id < nt; id++)
            {
                if ((id & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                output.Byte(state.Uses[id]);
                output.Text((string)state.Texts[id]);
                names.Cut();
            }
            names.Finish();
        }

        // Listing.
        {
            var stream = sections.Stream(IndexSection.Listing, StreamBlockBytes);
            for (var from = 0; from < listing.Length; from += StreamBlockBytes)
            {
                stream.Output.Bytes(listing.Slice(from, Math.Min(StreamBlockBytes, listing.Length - from)));
                stream.Cut();
            }
            stream.Finish();
        }

        // Children range 1.
        {
            var output = new Output();
            var number = 0;
            var details = state.Details;
            foreach (var block in state.ChildBlocks)
            {
                token.ThrowIfCancellationRequested();
                var local = new Dictionary<int, int>(block.Strings.Length);
                for (var item = 0; item < block.Strings.Length; item++) local[block.Strings[item]] = item;
                output.Clear();
                output.ReserveEntries(block.Count * 27L);
                output.Int32(block.First);
                output.Int32(block.Count);
                var run = entries.AsSpan(block.First, block.Count);
                foreach (ref readonly var entry in run)
                {
                    output.Byte(entry.Flags);
                    output.UInt16(entry.Shape);
                }
                foreach (ref readonly var entry in run) output.Int32(entry.Owner);
                foreach (ref readonly var entry in run) output.Int32(local[entry.Name]);
                foreach (ref readonly var entry in run) output.Int32(entry.Schema < 0 ? -1 : local[entry.Schema]);
                foreach (ref readonly var entry in run) output.Int32(entry.Definition);
                foreach (ref readonly var entry in run) output.UInt32(entry.Modified);
                for (var at = block.First; at < block.First + block.Count; at++)
                    output.Int32(unit.Kind == IndexUnitKind.Dataset && details is not null && Array.BinarySearch(details.TypedAt, at) is var typed and >= 0 ? local[details.TypeName[details.TypedType[typed]]] : -1);
                output.Int32(block.Strings.Length);
                foreach (var id in block.Strings)
                {
                    output.Int32(id);
                    output.Byte(state.Uses[id]);
                    output.Text((string)state.Texts[id]);
                }
                sections.Block(IndexSection.ChildNames, number++, output.Written, compress: true);
            }
        }

        // Children range 2.
        {
            var details = state.Details;
            var own = ct - state.RangeOne;
            if (own > 0 || details is not null || file.Descriptions.Length > 0 || file.Metadata.Length > 0)
            {
                var stream = sections.Stream(IndexSection.Children, StreamBlockBytes);
                var output = stream.Output;
                output.Int32(own);
                for (var id = nt + state.RangeOne; id < nt + ct; id++)
                {
                    output.Int32(id);
                    output.Byte(state.Uses[id]);
                    output.Text((string)state.Texts[id]);
                    stream.Cut();
                }
                if (details is not null)
                {
                    void Each<T>(T[] values, Action<T> write)
                    {
                        for (var at = 0; at < values.Length; at++)
                        {
                            write(values[at]);
                            if ((at & (Batch - 1)) == Batch - 1) stream.Cut();
                        }
                        stream.Cut();
                    }
                    Each(details.TypeName, output.Int32);
                    Each(details.TypeSchema, output.Int32);
                    Each(details.TypeId, output.Int32);
                    Each(details.TypeSystem, output.Byte);
                    Each(details.TypeFlags, output.Byte);
                    Each(details.TypedAt, output.Int32);
                    Each(details.TypedType, output.UInt16);
                    Each(details.TypedLength, output.Int16);
                    Each(details.TypedPrecision, output.Byte);
                    Each(details.TypedScale, output.Byte);
                    Each(details.TypedOrdinal, output.Int16);
                    Each(details.TypedFlags, output.Byte);
                    Each(details.KeyAt, output.Int32);
                    Each(details.KeyFrom, output.Int32);
                    Each(details.KeyCount, output.Int16);
                    Each(details.KeyReferenced, output.Int32);
                    Each(details.KeyColumn, output.Int16);
                    Each(details.KeyOther, output.Int16);
                    Each(details.KeyColumnFlags, output.Byte);
                    if (details.Sql is { } sql)
                    {
                        Each(sql.Collation, output.Int32);
                        Each(sql.ColumnFlags, output.Byte);
                        Each(sql.Generated, output.Byte);
                        Each(sql.KeyFlags, output.Byte);
                    }
                }
                output.Int32(file.Descriptions.Length);
                foreach (var (at, description) in file.Descriptions)
                {
                    output.Int32(at);
                    output.Text(description);
                    stream.Cut();
                }
                if (file.Metadata.Length > 0)
                {
                    output.Byte(BigQueryMetadata.Version);
                    output.Int32(file.Metadata.Length);
                    foreach (var (at, schema) in file.Metadata)
                    {
                        token.ThrowIfCancellationRequested();
                        output.Int32(at);
                        output.Int32(schema.Encoded.Length);
                        for (var from = 0; from < schema.Encoded.Length; from += StreamBlockBytes)
                        {
                            output.Bytes(schema.Encoded.Slice(from, Math.Min(StreamBlockBytes, schema.Encoded.Length - from)));
                            stream.Cut();
                        }
                    }
                }
                stream.Finish();
            }
        }

        // An unused packed text still has its own record, and a definition can reuse a Names text.
        // Skip the owner arrays only when neither kind of record can exist.
        if (dt != 0 || (summary.Flags & IndexUnitSummary.Flag.HasDefinitions) != 0)
            WriteDefinitions(state, sections, namesCount, token);
        return summary;
    }

    /// <summary>The Definitions section: every text an entry uses as its definition, with its owners, in global id order.</summary>
    private static void WriteDefinitions(State state, Sections sections, int namesCount, CancellationToken token)
    {
        // The check's switch, read once: one write is laid out one way throughout.
        var textBlocks = TextBlocks.Value;
        var entries = state.Entries;
        var total = state.Texts.Length;
        var (nt, childEnd) = (state.NameTexts, state.NameTexts + state.ChildTexts);
        // The owners of each text, in entry order.
        var start = new int[total + 1];
        foreach (ref readonly var entry in entries.AsSpan())
            if (entry.Definition >= 0) start[entry.Definition + 1]++;
        for (var id = 0; id < total; id++) start[id + 1] += start[id];
        var owners = new int[start[total]];
        var fill = start[..^1];
        for (var at = 0; at < entries.Length; at++)
            if (entries[at].Definition >= 0) owners[fill[entries[at].Definition]++] = at;

        var headers = new Output();
        var bytes = new Output();
        var text = new Output();
        var number = 0;
        var records = 0;
        headers.Int32(0);
        void Flush()
        {
            if (records == 0) return;
            headers.PatchInt32(0, records);
            headers.Bytes(bytes.Written);
            sections.Block(IndexSection.Definitions, number++, headers.Written, compress: textBlocks);
            headers.Clear();
            bytes.Clear();
            headers.Int32(0);
            records = 0;
        }
        long Size() => (long)headers.Length + bytes.Length;
        int OwnerBytes(int at) => at < namesCount ? 5 : 5 + 9 + 3 * ((string)state.Texts[entries[at].Name]).Length + 6;
        for (var id = 0; id < total; id++)
        {
            // A Names text only when an entry uses it as its definition; the Children range never; the Definitions range all.
            if (id >= nt && id < childEnd || id < nt && start[id + 1] == start[id]) continue;
            token.ThrowIfCancellationRequested();
            var value = state.Texts[id];
            text.Clear();
            byte form;
            var chars = DefinitionText.Length(value);
            var utf8 = 0;
            var frameBytes = 0;
            if (value is PackedText packed)
            {
                if (!textBlocks)
                {
                    form = 3;
                    utf8 = packed.ByteLength;
                    frameBytes = packed.FrameLength;
                    text.Bytes(packed.Frame);
                    text.Zeros(IndexFileContainer.Padding((uint)packed.ByteLength, (uint)packed.FrameLength));
                }
                else
                {
                    form = 1;
                    var room = text.Room(packed.ByteLength);
                    if (!ZstandardDecoder.TryDecompress(packed.Frame, room, out var unpacked) || unpacked != packed.ByteLength) throw new InvalidDataException("A packed definition did not unpack.");
                }
            }
            else form = text.Utf8((string)value) ? (byte)0 : (byte)2;
            var (first, last) = (start[id], start[id + 1]);
            var header = 4 + 1 + 1 + 4 + 4 + (form == 3 ? 4 : 0) + 4;
            if (Size() + header + text.Length + (first < last ? OwnerBytes(owners[first]) : 0) > DefinitionBlockBytes) Flush();
            var owner = first;
            do
            {
                // A record: the text, and as many of its owners as fit the block; the rest go on in the next.
                headers.Int32(id);
                headers.Byte(state.Uses[id]);
                headers.Byte(form);
                headers.Int32(chars);
                headers.Int32(form == 3 ? utf8 : text.Length);
                if (form == 3) headers.Int32(frameBytes);
                var countAt = headers.Length;
                headers.Int32(0);
                var listed = 0;
                while (owner < last && (listed == 0 || Size() + text.Length + OwnerBytes(owners[owner]) <= MaxBlockBytes - BlockMargin))
                {
                    var at = owners[owner++];
                    headers.Int32(at);
                    var detail = at >= namesCount;
                    headers.Byte(detail ? (byte)1 : (byte)0);
                    if (detail)
                    {
                        headers.Text((string)state.Texts[entries[at].Name]);
                        headers.UInt16(entries[at].Shape);
                        headers.Int32(entries[at].Owner);
                    }
                    listed++;
                }
                headers.PatchInt32(countAt, listed);
                bytes.Bytes(text.Written);
                records++;
                if (owner < last) Flush();
            }
            while (owner < last);
        }
        Flush();
    }

    // ---- Blocks ----

    /// <summary>A block's payload for its raw bytes: zstd when it makes the block smaller, padded to the format's ratio.</summary>
    internal static ReadOnlySpan<byte> Frame(ReadOnlySpan<byte> raw, bool compress, ref byte[] room)
    {
        if (raw.Length is 0 or > MaxBlockBytes) throw new InvalidOperationException("A block's raw bytes are out of range.");
        var most = 9 + (int)ZstandardEncoder.GetMaxCompressedLength(raw.Length) + raw.Length / MaxRatio + 1;
        if (room.Length < Math.Max(most, 5 + raw.Length)) room = new byte[Math.Max(most, 5 + raw.Length)];
        BinaryPrimitives.WriteUInt32LittleEndian(room.AsSpan(1), (uint)raw.Length);
        if (compress && ZstandardEncoder.TryCompress(raw, room.AsSpan(9), out var frame, Level, 0))
        {
            var padding = IndexFileContainer.Padding((uint)raw.Length, (uint)frame);
            if (9 + frame + padding < 5 + raw.Length)
            {
                room[0] = 1;
                BinaryPrimitives.WriteUInt32LittleEndian(room.AsSpan(5), (uint)frame);
                room.AsSpan(9 + frame, padding).Clear();
                return room.AsSpan(0, 9 + frame + padding);
            }
        }
        room[0] = 0;
        raw.CopyTo(room.AsSpan(5));
        return room.AsSpan(0, 5 + raw.Length);
    }

    /// <summary>Zero-allocation unframing for cold scans: validates the block framing identically to <see cref="Unframe"/>.
    /// When codec == 0 (stored), sets <paramref name="inPlace"/> true (raw bytes are at <c>payload.Slice(5, rawLength)</c>);
    /// when codec == 1 (zstd), decompresses into <paramref name="dest"/>[0..<paramref name="rawLength"/>] and sets <paramref name="inPlace"/> false.</summary>
    internal static bool TryUnframeInto(ReadOnlySpan<byte> payload, Span<byte> dest, out int rawLength, out bool inPlace)
    {
        rawLength = 0;
        inPlace = false;
        if (payload.Length < 5) return false;
        var raw = BinaryPrimitives.ReadUInt32LittleEndian(payload[1..]);
        if (raw is 0 or > MaxBlockBytes) return false;
        switch (payload[0])
        {
            case 0:
                if (payload.Length != 5 + raw) return false;
                rawLength = (int)raw;
                inPlace = true;
                return true;
            case 1:
                if (payload.Length < 9) return false;
                var frame = BinaryPrimitives.ReadUInt32LittleEndian(payload[5..]);
                if (frame is 0 || frame > payload.Length - 9) return false;
                var padding = IndexFileContainer.Padding(raw, frame);
                if (payload.Length != 9 + frame + padding || payload[(9 + (int)frame)..].IndexOfAnyExcept((byte)0) >= 0) return false;
                if (dest.Length < raw) return false;
                if (!ZstandardDecoder.TryDecompress(payload.Slice(9, (int)frame), dest[..(int)raw], out var written) || written != raw) return false;
                rawLength = (int)raw;
                return true;
            default:
                return false;
        }
    }

    /// <summary>A block's raw bytes from its payload, everything about the framing checked: the codec, the sizes, the padding
    /// (zeros, and exactly what the ratio asks), and that the frame unpacks to exactly the raw bytes it states.</summary>
    private static ReadOnlyMemory<byte> Unframe(ReadOnlyMemory<byte> payload, ref byte[] room)
    {
        var span = payload.Span;
        if (span.Length < 5) throw Corrupt();
        var raw = BinaryPrimitives.ReadUInt32LittleEndian(span[1..]);
        if (raw is 0 or > MaxBlockBytes) throw Corrupt();
        switch (span[0])
        {
            case 0:
                if (span.Length != 5 + raw) throw Corrupt();
                return payload[5..];
            case 1:
                if (span.Length < 9) throw Corrupt();
                var frame = BinaryPrimitives.ReadUInt32LittleEndian(span[5..]);
                if (frame is 0 || frame > span.Length - 9) throw Corrupt();
                var padding = IndexFileContainer.Padding(raw, frame);
                if (span.Length != 9 + frame + padding || span[(9 + (int)frame)..].IndexOfAnyExcept((byte)0) >= 0) throw Corrupt();
                if (room.Length < raw) room = new byte[Math.Max(raw, Math.Min(2 * room.Length, MaxBlockBytes))];
                if (!ZstandardDecoder.TryDecompress(span.Slice(9, (int)frame), room.AsSpan(0, (int)raw), out var written) || written != raw) throw Corrupt();
                return room.AsMemory(0, (int)raw);
            default:
                throw Corrupt();
        }
    }

    /// <summary>The encoder's sections: frames each block, numbers it, and counts it in the summary.</summary>
    private sealed class Sections(IIndexBlockSink sink, IndexUnitSummary summary, CancellationToken token)
    {
        private byte[] room = [];

        public void Block(IndexSection section, int number, ReadOnlySpan<byte> raw, bool compress)
        {
            token.ThrowIfCancellationRequested();
            if (number >= MaxBlocks) throw Limits();
            sink.Block(section, number, Frame(raw, compress, ref room));
            summary.Blocks[(int)section] = number + 1;
            summary.RawBytes[(int)section] += raw.Length;
        }

        public StreamOut Stream(IndexSection section, int target) => new(this, section, target);
    }

    /// <summary>A stream section: its bytes cut into blocks of exactly <c>target</c> bytes (the last shorter), wherever the cut falls.</summary>
    private sealed class StreamOut(Sections sections, IndexSection section, int target)
    {
        private int number;
        public Output Output { get; } = new();

        /// <summary>Emits every whole block written so far.</summary>
        public void Cut()
        {
            var from = 0;
            while (Output.Length - from >= target)
            {
                sections.Block(section, number++, Output.Written.Slice(from, target), compress: true);
                from += target;
            }
            Output.Drop(from);
        }

        public void Finish()
        {
            Cut();
            if (Output.Length > 0) sections.Block(section, number++, Output.Written, compress: true);
            Output.Clear();
        }
    }

    /// <summary>A growing buffer of little-endian values and texts.</summary>
    private sealed class Output
    {
        // Each section has its own output. A small dataset leaves several of them completely empty.
        private const int SmallLimit = 64 * 1024;
        private byte[] buffer = [];
        public int Length { get; private set; }
        public ReadOnlySpan<byte> Written => buffer.AsSpan(0, Length);

        // Skip the small growth steps when the fixed fields alone already need that space.
        public void ReserveEntries(long bytes)
        {
            var needed = Math.Min(bytes, SmallLimit);
            if (needed > buffer.Length) Grow(needed);
        }

        private void Grow(long needed)
        {
            // Preserve the first doubling of a 64 KiB buffer even when the first frame skips that size.
            // Otherwise a frame just below 128 KiB can force an almost 2 MiB buffer for a 1 MiB block.
            var size = needed <= 2 * SmallLimit
                ? Math.Max(2048, (int)BitOperations.RoundUpToPowerOf2((uint)needed))
                : Math.Max(2L * buffer.Length, needed);
            Array.Resize(ref buffer, (int)Math.Min(Array.MaxLength, size));
        }

        public Span<byte> Room(int bytes)
        {
            if (buffer.Length - Length < bytes) Grow((long)Length + bytes);
            var room = buffer.AsSpan(Length, bytes);
            Length += bytes;
            return room;
        }

        public void Clear() => Length = 0;

        /// <summary>Drops the first <paramref name="bytes"/> bytes, keeping the rest.</summary>
        public void Drop(int bytes)
        {
            if (bytes == 0) return;
            buffer.AsSpan(bytes, Length - bytes).CopyTo(buffer);
            Length -= bytes;
        }

        public void Byte(byte value) => Room(1)[0] = value;
        public void UInt16(ushort value) => BinaryPrimitives.WriteUInt16LittleEndian(Room(2), value);
        public void Int16(short value) => BinaryPrimitives.WriteInt16LittleEndian(Room(2), value);
        public void Int32(int value) => BinaryPrimitives.WriteInt32LittleEndian(Room(4), value);
        public void UInt32(uint value) => BinaryPrimitives.WriteUInt32LittleEndian(Room(4), value);
        public void Int64(long value) => BinaryPrimitives.WriteInt64LittleEndian(Room(8), value);
        public void Bytes(ReadOnlySpan<byte> bytes) => bytes.CopyTo(Room(bytes.Length));
        public void Zeros(int bytes) => Room(bytes).Clear();
        public void PatchInt32(int at, int value) => BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(at), value);

        /// <summary>Appends <paramref name="value"/> as UTF-8 and answers true, or as raw UTF-16 and false when UTF-8 cannot carry it.</summary>
        public bool Utf8(string value)
        {
            var at = Length;
            var room = Room(3 * value.Length);
            if (System.Text.Unicode.Utf8.FromUtf16(value, room, out _, out var written, replaceInvalidSequences: false) == OperationStatus.Done)
            {
                Length = at + written;
                return true;
            }
            Length = at;
            Bytes(MemoryMarshal.AsBytes(value.AsSpan()));
            return false;
        }

        /// <summary>A text: <c>u8 form | i32 bytes | bytes</c>.</summary>
        public void Text(string value)
        {
            var at = Length;
            Room(5);
            var form = Utf8(value) ? (byte)0 : (byte)1;
            buffer[at] = form;
            BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(at + 1), Length - at - 5);
        }
    }

    /// <summary>What the decoder reads a section through: a stream over its blocks (read across their bounds), or one block at
    /// a time, each read whole. Counts the raw bytes it opens, so a section is exactly what the summary states.</summary>
    private sealed class Input(IIndexBlockSource source, IndexSection section, int blocks, long stated, bool stream, CancellationToken token)
    {
        private ReadOnlyMemory<byte> current;
        private int at;
        private int next;
        private long opened;
        private long consumed;
        private byte[] room = [];
        private byte[] scratch = new byte[256];

        public int Blocks => blocks;
        public bool More => next < blocks;

        /// <summary>Opens the next block (block mode), or the next of a stream when the current one is read.</summary>
        public void Next()
        {
            if (next >= blocks) throw Corrupt();
            token.ThrowIfCancellationRequested();
            current = Unframe(source.Block(section, next) ?? throw Corrupt(), ref room);
            next++;
            at = 0;
            opened += current.Length;
            if (opened > stated) throw Corrupt();
        }

        /// <summary>The current block is read to its end (block mode).</summary>
        public void BlockDone()
        {
            if (at != current.Length) throw Corrupt();
        }

        public int Left => current.Length - at;

        /// <summary>The section is read to its end: every block, every byte, the raw bytes the summary states.</summary>
        public void End()
        {
            if (at != current.Length || next != blocks || opened != stated) throw Corrupt();
        }

        /// <summary>At least <paramref name="bytes"/> more raw bytes are to come, by the summary's count, before anything is
        /// sized by a count read here.</summary>
        public void Backed(long bytes)
        {
            if (bytes < 0 || stated - consumed < bytes) throw Corrupt();
        }

        private ReadOnlySpan<byte> Take(int bytes)
        {
            if (current.Length - at >= bytes)
            {
                var span = current.Span.Slice(at, bytes);
                at += bytes;
                consumed += bytes;
                return span;
            }
            if (!stream) throw Corrupt();
            if (scratch.Length < bytes) scratch = new byte[Math.Max(bytes, 2 * scratch.Length)];
            Read(scratch.AsSpan(0, bytes));
            return scratch.AsSpan(0, bytes);
        }

        public void Read(Span<byte> destination)
        {
            while (destination.Length > 0)
            {
                if (at == current.Length)
                {
                    if (!stream) throw Corrupt();
                    Next();
                }
                var part = Math.Min(destination.Length, current.Length - at);
                current.Span.Slice(at, part).CopyTo(destination);
                at += part;
                consumed += part;
                destination = destination[part..];
            }
        }

        public void Skip(long bytes)
        {
            while (bytes > 0)
            {
                if (at == current.Length)
                {
                    if (!stream) throw Corrupt();
                    Next();
                }
                var part = (int)Math.Min(bytes, current.Length - at);
                at += part;
                consumed += part;
                bytes -= part;
            }
        }

        public byte Byte() => Take(1)[0];
        public ushort UInt16() => BinaryPrimitives.ReadUInt16LittleEndian(Take(2));
        public short Int16() => BinaryPrimitives.ReadInt16LittleEndian(Take(2));
        public int Int32() => BinaryPrimitives.ReadInt32LittleEndian(Take(4));
        public uint UInt32() => BinaryPrimitives.ReadUInt32LittleEndian(Take(4));
        public long Int64() => BinaryPrimitives.ReadInt64LittleEndian(Take(8));

        /// <summary>A count: never negative (Corrupt), at most <paramref name="most"/> (else <paramref name="past"/>).</summary>
        public int Count(int most, IndexFileProblem past = IndexFileProblem.Limits)
        {
            var value = Int32();
            if (value < 0) throw Corrupt();
            if (value > most) throw IndexFileContainer.Refused(past);
            return value;
        }

        public void Int32s(Span<int> values)
        {
            Read(MemoryMarshal.AsBytes(values));
            if (!BitConverter.IsLittleEndian) BinaryPrimitives.ReverseEndianness(values, values);
        }

        public void Int16s(Span<short> values)
        {
            Read(MemoryMarshal.AsBytes(values));
            if (!BitConverter.IsLittleEndian) BinaryPrimitives.ReverseEndianness(values, values);
        }

        public void UInt16s(Span<ushort> values)
        {
            Read(MemoryMarshal.AsBytes(values));
            if (!BitConverter.IsLittleEndian) BinaryPrimitives.ReverseEndianness(values, values);
        }

        /// <summary>A text of at most <paramref name="most"/> UTF-16 code units: <c>u8 form | i32 bytes | bytes</c>.</summary>
        public string Text(int most)
        {
            var form = Byte();
            var bytes = Int32();
            if (form > 1 || bytes < 0 || (form == 0 ? bytes > 3L * most : bytes > 2L * most || (bytes & 1) != 0)) throw Corrupt();
            var value = Decode(form == 0 ? 0 : 2, Take(bytes));
            if (value.Length > most) throw Corrupt();
            return value;
        }

        /// <summary>Reads past a text of at most <paramref name="most"/> code units.</summary>
        public void SkipText(int most)
        {
            var form = Byte();
            var bytes = Int32();
            if (form > 1 || bytes < 0 || (form == 0 ? bytes > 3L * most : bytes > 2L * most || (bytes & 1) != 0)) throw Corrupt();
            Skip(bytes);
        }

        /// <summary>The next <paramref name="bytes"/> bytes, which must lie in the current block (block mode).</summary>
        public ReadOnlySpan<byte> Span(int bytes) => bytes < 0 || bytes > Left ? throw Corrupt() : Take(bytes);
    }

    /// <summary>A string of a text's bytes: form 0 well-formed UTF-8, form 2 raw UTF-16.</summary>
    private static string Decode(int form, ReadOnlySpan<byte> bytes)
    {
        if (form == 0)
        {
            if (!System.Text.Unicode.Utf8.IsValid(bytes)) throw Corrupt();
            return Encoding.UTF8.GetString(bytes);
        }
        if ((bytes.Length & 1) != 0) throw Corrupt();
        return new string(MemoryMarshal.Cast<byte, char>(bytes));
    }

    /// <summary>Text forms by global id while the texts are not all read: Names' (and, past <c>strings</c>, Children's) are
    /// strings, the Definitions range's any text, the rest nothing.</summary>
    private readonly struct RangeForms(int strings, int definitionsFrom, int total) : IndexFileUnit.ITextForms
    {
        public int Form(int id) => id < 0 || id >= total ? IndexFileUnit.ITextForms.None : id < strings ? IndexFileUnit.ITextForms.String
            : id < definitionsFrom ? IndexFileUnit.ITextForms.None : IndexFileUnit.ITextForms.Long;
    }

    // ---- Reading ----

    /// <summary>Reads a whole unit, charging <paramref name="account"/> before it keeps anything; <paramref name="held"/> gets every
    /// text the account answered (a failed decode gives those back). Without <paramref name="children"/> neither Children range is
    /// read, and the definitions only detail children own are skipped, as a read without children keeps none. Anything the
    /// bytes provoke (a frame zstd refuses, a count that sizes nothing sensible) is refused as Corrupt, so no caller maps a
    /// damaged unit as a disk failure; memory, the disk and cancellation stay what they are.</summary>
    public static LoadedUnit Decode(IndexUnitSummary summary, IIndexBlockSource source, IndexFileUnit.Account account, bool children, IndexFileUnit.Segments<object?> held,
        CancellationToken token, bool definitions = true)
    {
        try
        {
            return Read(summary, source, account, children, definitions, held, token);
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or IndexOutOfRangeException or OverflowException or FormatException or InvalidCastException)
        {
            throw Corrupt();
        }
    }

    private static LoadedUnit Read(IndexUnitSummary summary, IIndexBlockSource source, IndexFileUnit.Account account, bool children, bool definitions, IndexFileUnit.Segments<object?> held,
        CancellationToken token)
    {
        // The checks' hooks, read once rather than per record.
        var (textBlocks, holdHook) = (TextBlocks.Value, HoldHook.Value);
        var kind = summary.Kind;
        var resource = kind == IndexUnitKind.Resource;
        var dataset = kind == IndexUnitKind.Dataset;
        if (summary.Format != IndexUnitSummary.CurrentFormat || summary.Provider != IndexFileUnit.ProviderOf(kind) || summary.Blocks.Length != IndexUnitSummary.Sections
            || summary.RawBytes.Length != IndexUnitSummary.Sections || summary.Blocks[(int)IndexSection.Names] == 0) throw Corrupt();
        bool Flag(IndexUnitSummary.Flag flag) => (summary.Flags & flag) != 0;
        var names = new Input(source, IndexSection.Names, summary.Blocks[0], summary.RawBytes[0], stream: true, token);

        // The unit's own fields, checked against the summary that describes them.
        var unitFlags = names.UInt16();
        if ((unitFlags & ~IndexFileUnit.UnitFlags) != 0) throw Corrupt();
        bool Has(ushort flag) => (unitFlags & flag) != 0;
        var hasMetadata = Has(IndexFileUnit.BigQueryMetadataFlag);
        if (hasMetadata && (!dataset || Has(IndexFileUnit.ChildrenLeftOutFlag) || summary.Blocks[(int)IndexSection.Children] == 0)
            || Has(IndexFileUnit.DatasetFlag) != dataset || Has(IndexFileUnit.FactsFlag) != dataset || Has(IndexFileUnit.DetailedFlag) && (!dataset || Has(IndexFileUnit.ChildrenLeftOutFlag))
            || Has(IndexFileUnit.CaseSensitiveFlag) && !Has(IndexFileUnit.CaseKnownFlag) || resource && (unitFlags & ~(IndexFileUnit.DefinitionsLeftOutFlag | IndexFileUnit.SqlMetadataFlag)) != 0
            || summary.Definitions == Has(IndexFileUnit.DefinitionsLeftOutFlag) || summary.Children == Has(IndexFileUnit.ChildrenLeftOutFlag)
            || Flag(IndexUnitSummary.Flag.Detailed) != Has(IndexFileUnit.DetailedFlag) || Flag(IndexUnitSummary.Flag.FailedPart) != Has(IndexFileUnit.FailedPartFlag)
            || Flag(IndexUnitSummary.Flag.CaseKnown) != Has(IndexFileUnit.CaseKnownFlag) || Flag(IndexUnitSummary.Flag.CaseSensitive) != Has(IndexFileUnit.CaseSensitiveFlag)
            || Flag(IndexUnitSummary.Flag.DottedI) != Has(IndexFileUnit.DottedIFlag)) throw Corrupt();
        var definitionsKept = !Has(IndexFileUnit.DefinitionsLeftOutFlag);
        var name = names.Text(IndexFileLimits.NameChars);
        var datasetName = dataset ? names.Text(IndexFileLimits.NameChars) : null;
        var (modules, cut, leftOut) = (names.Int32(), names.Int32(), names.Int32());
        if (Flag(IndexUnitSummary.Flag.LeftOut) != leftOut > 0) throw Corrupt();
        ResourceKey? key = null;
        if (resource)
        {
            var (edition, objectCount, hasLatest, latest, checksum) = (names.Int32(), names.Int64(), names.Byte(), names.Int64(), names.Int32());
            if (hasLatest > 1 || hasLatest == 0 && latest != 0) throw Corrupt();
            key = new(name, edition, objectCount, hasLatest == 1 ? IndexFileUnit.Unpack(latest) : null, checksum, definitionsKept);
        }

        var shapeCount = names.Count(IndexFileLimits.Shapes);
        var shapeList = new ObjectShapes.Shape[shapeCount];
        var detailShape = new bool[shapeCount];
        for (var id = 0; id < shapeCount; id++)
        {
            var shapeKind = names.Text(IndexFileLimits.ShapeChars);
            var folder = names.Text(IndexFileLimits.ShapeChars);
            var subtype = names.Byte() switch { 0 => null, 1 => names.Text(IndexFileLimits.ShapeChars), _ => throw Corrupt() };
            shapeList[id] = IndexFileUnit.Shape(shapeKind, folder, subtype);
            detailShape[id] = IndexFileUnit.DetailChild(shapeKind);
        }

        // The counts: entries, texts by range, details, descriptions, and what a load without children leaves out.
        var count = names.Count(resource ? IndexFileLimits.ResourceObjects : IndexFileLimits.Objects);
        var namesCount = names.Count(count, IndexFileProblem.Corrupt);
        var childEntries = count - namesCount;
        if (count != summary.Objects || namesCount != summary.NamesEntries || childEntries != summary.ChildEntries || Flag(IndexUnitSummary.Flag.HasChildren) != childEntries > 0
            || Has(IndexFileUnit.ChildrenLeftOutFlag) && childEntries != 0) throw Corrupt();
        IndexFileUnit.CheckCounts(modules, cut, leftOut, count);
        var (nt, ct, dt) = (names.Count(IndexFileLimits.Texts), names.Count(IndexFileLimits.Texts), names.Count(IndexFileLimits.Texts));
        if ((long)nt + ct + dt > IndexFileLimits.Texts) throw Limits();
        var (childEnd, total) = (nt + ct, nt + ct + dt);
        var (typeCount, typedCount, keyCount, keyColumnCount) = (names.Count(IndexFileLimits.Types), names.Count(IndexFileLimits.Objects), names.Count(IndexFileLimits.Objects),
            names.Count(IndexFileLimits.KeyColumns));
        var descriptionCount = names.Count(count, IndexFileProblem.Corrupt);
        var descriptionBytes = names.Int64();
        var childDefinitions = names.Count(childEntries, IndexFileProblem.Corrupt);
        var childCut = names.Count(childDefinitions, IndexFileProblem.Corrupt);
        if (descriptionBytes < descriptionCount * (BigQueryFacts.DescriptionBytes + IndexMemory.StringBytes(0))
            || descriptionBytes > descriptionCount * (BigQueryFacts.DescriptionBytes + IndexMemory.StringBytes(IndexFileLimits.FactChars))
                + (hasMetadata ? namesCount * BigQueryMetadata.Charge(BigQueryMetadata.MaxBytes) : 0)
            || hasMetadata && (descriptionBytes < BigQueryMetadata.Charge(1) || descriptionBytes > summary.MemoryBytes) || !dataset && descriptionCount != 0
            || Has(IndexFileUnit.ChildrenLeftOutFlag) && (ct != 0 || typeCount + typedCount + keyCount + keyColumnCount != 0 || descriptionCount != 0)) throw Corrupt();
        var sqlBytes = IndexFileUnit.SqlMetadataBytes(kind, Has(IndexFileUnit.SqlMetadataFlag), typedCount, keyCount);
        var detailBytes = typeCount * IndexMemory.TypeBytes + typedCount * IndexMemory.TypedBytes + keyCount * IndexMemory.KeyBytes + keyColumnCount * IndexMemory.KeyColumnBytes + sqlBytes;

        // Names entries: charged with the detail children this load keeps, before there is anywhere to put them.
        names.Backed(namesCount * 23L);
        account.Records(namesCount, children ? childEntries : 0);
        var entries = new ObjectEntry[children ? count : namesCount];
        for (var at = 0; at < namesCount; at++)
        {
            var (entryFlags, shape) = (names.Byte(), names.UInt16());
            if (shape >= shapeCount || (entryFlags & ObjectTable.ChildFlag) != 0 && detailShape[shape]) throw Corrupt();
            (entries[at].Flags, entries[at].Shape) = (entryFlags, shape);
        }
        for (var column = 0; column < 5; column++)
            for (var at = 0; at < namesCount; at++)
            {
                if ((at & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                var value = names.Int32();
                ref var entry = ref entries[at];
                switch (column)
                {
                    case 0: entry.Name = value; break;
                    case 1: entry.Schema = value; break;
                    case 2: entry.Owner = value; break;
                    case 3: entry.Definition = value; break;
                    default: entry.Modified = unchecked((uint)value); break;
                }
            }
        // Names name only Names texts, and a definition is a Names text or the Definitions range's.
        IndexFileUnit.CheckEntries(entries.AsSpan(0, namesCount), new RangeForms(nt, childEnd, total), shapeCount, detailShape, dataset, definitionsKept);

        // Dates: every entry's, the detail children's checked once range 1 is read.
        var dateCount = names.Count(IndexFileLimits.Dates);
        var dateList = new List<KeyValuePair<int, DateTime>>(dateCount);
        for (int item = 0, last = -1; item < dateCount; item++)
        {
            var (at, date) = (names.Int32(), IndexFileUnit.Unpack(names.Int64()));
            if (at <= last || at >= count) throw Corrupt();
            last = at;
            if (at < namesCount && entries[at].Modified != uint.MaxValue) throw Corrupt();
            dateList.Add(new(at, date));
        }
        var namesElsewhere = 0;
        for (var at = 0; at < namesCount; at++)
            if (entries[at].Modified == uint.MaxValue) namesElsewhere++;
        if (dateList.Count(pair => pair.Key < namesCount) != namesElsewhere) throw Corrupt();

        if (children && detailBytes > 0) account.Details(detailBytes);
        token.ThrowIfCancellationRequested();
        var whole = count * IndexMemory.RecordBytes + detailBytes + total * IndexMemory.SlotBytes + descriptionBytes;
        long namesBytes = namesCount * IndexMemory.RecordBytes;

        BigQueryFactSlot[] slots = [];
        var shards = new Dictionary<int, Varia.Backend.BigQueryShardsDto>();
        int FactText(int id) => id == -1 || (uint)id < (uint)nt ? id : throw Corrupt();
        if (dataset)
        {
            var hasExtraFactFlags = Flag(IndexUnitSummary.Flag.FactExtraFlags);
            names.Backed(namesCount * (hasExtraFactFlags ? 62L : 61L));
            whole += BigQueryFacts.Bytes(namesCount);
            namesBytes += BigQueryFacts.Bytes(namesCount);
            account.Fact(BigQueryFacts.Bytes(namesCount));
            slots = new BigQueryFactSlot[namesCount];
            for (var at = 0; at < namesCount; at++)
            {
                if ((at & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                slots[at] = new BigQueryFactSlot
                {
                    Flags = (BigQueryFactFlags)names.Byte(), Created = names.Int64(), Rows = names.Int64(), Bytes = names.Int64(), Listed = names.Int64(),
                    Digest = unchecked((ulong)names.Int64()), DetailFetch = names.Int64(), Partitioning = FactText(names.Int32()), Clustering = FactText(names.Int32()),
                    Signature = FactText(names.Int32())
                };
            }
            if (hasExtraFactFlags)
            {
                for (var at = 0; at < namesCount; at++)
                {
                    if ((at & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                    var extraByte = names.Byte();
                    if ((extraByte & ~IndexFileUnit.ValidExtraFactFlags) != 0) throw Corrupt();
                    slots[at].Flags |= (BigQueryFactFlags)(extraByte << 8);
                }
            }
            for (var at = 0; at < namesCount; at++)
            {
                if (!IndexFileUnit.FactFits(slots[at], !definitionsKept) || slots[at].Has(BigQueryFactFlags.Present) && (entries[at].Flags & ObjectTable.ChildFlag) != 0) throw Corrupt();
            }
            // The descriptions are the Children tier's, charged here as the file charged them: after the facts, before the shards.
            if (children && descriptionBytes > 0) account.Description(descriptionBytes);
            var shardCount = names.Count(namesCount, IndexFileProblem.Corrupt);
            for (int item = 0, last = -1; item < shardCount; item++)
            {
                var at = names.Int32();
                if (at <= last || at >= namesCount || (entries[at].Flags & ObjectTable.ChildFlag) != 0) throw Corrupt();
                last = at;
                var prefix = names.Text(IndexFileLimits.FactChars);
                var shardTotal = names.Int32();
                var group = new Varia.Backend.BigQueryShardsDto(prefix, shardTotal, names.Text(IndexFileLimits.FactChars), names.Text(IndexFileLimits.FactChars));
                if (shardTotal < 0) throw Corrupt();
                var cost = IndexFileUnit.ShardBytesOf(group);
                whole += cost;
                namesBytes += cost;
                account.Fact(cost);
                shards[at] = group;
            }
        }

        // Texts, each charged its place as it is read. The use each states decides how it is charged, and is checked against
        // the entries once all are read; a text more than one section holds is checked to be the same text each time.
        var compared = children ? IndexFileUnit.Uses5 : IndexFileUnit.OwnUses;
        var stated = new IndexFileUnit.Segments<byte>();
        var leftOutTexts = false;
        void Hold(object value, byte use)
        {
            object? copy = null;
            var added = false;
            try
            {
                copy = account.Text(value, (TextUse)(use & compared));
                holdHook?.Invoke(held.Count);
                held.Add(copy);
                added = true;
            }
            finally
            {
                // Whatever failed between the account answering and the text being held, the reference is held, so a refused
                // load gives it back.
                if (!added && copy is not null) held.Add(copy);
            }
            leftOutTexts |= copy is null;
            stated.Add(use);
        }
        void Same(int id, string value, byte use)
        {
            if (held[id] is not string kept || !string.Equals(kept, value, StringComparison.Ordinal) || stated[id] != use) throw Corrupt();
        }

        names.Backed(nt * 6L);
        var unnamedFrom = -1;
        for (var id = 0; id < nt; id++)
        {
            if ((id & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
            var use = names.Byte();
            if (use == 0)
            {
                // A string nothing names: a SQL Server read's, last of the range.
                if (dataset) throw Corrupt();
                if (unnamedFrom < 0) unnamedFrom = id;
            }
            else if (unnamedFrom >= 0 || use > IndexFileUnit.Uses5 || (use & (byte)TextUse.Name) == 0) throw Corrupt();
            var value = names.Text(use == 0 ? IndexFileLimits.TextChars : IndexFileLimits.NameTextChars);
            namesBytes += IndexMemory.SlotBytes + IndexMemory.StringBytes(value.Length);
            if (use != 0 || children) Hold(value, use);
        }
        names.End();
        var keptNames = children || unnamedFrom < 0 ? nt : unnamedFrom;
        for (var at = 0; at < namesCount; at++)
            if (entries[at].Name >= keptNames || entries[at].Schema >= keptNames) throw Corrupt();
        foreach (ref readonly var slot in slots.AsSpan())
            if (slot.Partitioning >= keptNames || slot.Clustering >= keptNames || slot.Signature >= keptNames) throw Corrupt();

        // Children range 1: the detail children, block by block, each block's strings resolved alone.
        var childBlocks = summary.Blocks[(int)IndexSection.ChildNames];
        var childTypes = children && dataset ? new int[childEntries] : null;
        if (childEntries > 0 != childBlocks > 0) throw Corrupt();
        if (children && childEntries > 0)
        {
            var range = new Input(source, IndexSection.ChildNames, childBlocks, summary.RawBytes[(int)IndexSection.ChildNames], stream: false, token);
            var (at, counted, cutCounted) = (namesCount, 0, 0);
            while (range.More)
            {
                range.Next();
                if (range.Int32() != at) throw Corrupt();
                var n = range.Int32();
                if (n <= 0 || n > count - at || (long)n * 27 + 4 > range.Left) throw Corrupt();
                for (var item = 0; item < n; item++)
                {
                    var (entryFlags, shape) = (range.Byte(), range.UInt16());
                    if (shape >= shapeCount || (entryFlags & ObjectTable.ChildFlag) == 0 || !detailShape[shape]) throw Corrupt();
                    (entries[at + item].Flags, entries[at + item].Shape) = (entryFlags, shape);
                }
                for (var item = 0; item < n; item++) entries[at + item].Owner = range.Int32();
                var localName = new int[n];
                var localSchema = new int[n];
                var localType = new int[n];
                for (var item = 0; item < n; item++) localName[item] = range.Int32();
                for (var item = 0; item < n; item++) localSchema[item] = range.Int32();
                for (var item = 0; item < n; item++)
                {
                    var definition = range.Int32();
                    if (definition != -1 && (definition < 0 || definition >= total || definition >= nt && definition < childEnd)) throw Corrupt();
                    entries[at + item].Definition = definition;
                    if (definition >= 0)
                    {
                        counted++;
                        if ((entries[at + item].Flags & ObjectTable.CutFlag) != 0) cutCounted++;
                    }
                }
                for (var item = 0; item < n; item++) entries[at + item].Modified = range.UInt32();
                for (var item = 0; item < n; item++) localType[item] = range.Int32();
                var m = range.Int32();
                if (m <= 0 || m > 3L * n || 10L * m > range.Left) throw Corrupt();
                var local = new int[m];
                for (var item = 0; item < m; item++)
                {
                    var id = range.Int32();
                    var use = range.Byte();
                    var value = range.Text(IndexFileLimits.NameTextChars);
                    if (id < 0 || id >= childEnd) throw Corrupt();
                    if (id == held.Count && id >= nt)
                    {
                        if (use != (byte)TextUse.ChildName) throw Corrupt();
                        Hold(value, use);
                    }
                    else if (id < held.Count) Same(id, value, use);
                    else throw Corrupt();
                    local[item] = id;
                }
                var named = new bool[m];
                int Local(int index, bool optional)
                {
                    if (index == -1 && optional) return -1;
                    if ((uint)index >= (uint)m) throw Corrupt();
                    named[index] = true;
                    return local[index];
                }
                for (var item = 0; item < n; item++)
                {
                    entries[at + item].Name = Local(localName[item], optional: false);
                    entries[at + item].Schema = Local(localSchema[item], optional: true);
                    var type = Local(localType[item], optional: true);
                    if (type >= 0 && !dataset) throw Corrupt();
                    if (childTypes is not null) childTypes[at + item - namesCount] = type;
                }
                if (Array.IndexOf(named, false) >= 0) throw Corrupt();
                range.BlockDone();
                at += n;
            }
            range.End();
            if (at != count || counted != childDefinitions || cutCounted != childCut) throw Corrupt();
            IndexFileUnit.CheckEntries(entries, new RangeForms(childEnd, childEnd, total), shapeCount, detailShape, dataset, definitionsKept);
            for (var child = namesCount; child < count; child++)
                if (entries[child].Modified == uint.MaxValue) namesElsewhere++;
            if (dateList.Count != namesElsewhere) throw Corrupt();
            foreach (var (dated, _) in dateList)
                if (entries[dated].Modified != uint.MaxValue) throw Corrupt();
        }
        Dictionary<int, DateTime>? dates = null;
        foreach (var (at, date) in dateList)
            if (at < entries.Length) (dates ??= [])[at] = date;

        // Children range 2: the Children texts no block holds, the details, the descriptions.
        ObjectDetails.Parts? parts = null;
        var descriptions = new Dictionary<int, string>();
        Dictionary<int, BigQueryMetadata>? metadata = null;
        if (children)
        {
            var blocks = summary.Blocks[(int)IndexSection.Children];
            if (blocks == 0)
            {
                if (held.Count != childEnd || detailBytes != 0 || descriptionCount != 0) throw Corrupt();
            }
            else
            {
                var range = new Input(source, IndexSection.Children, blocks, summary.RawBytes[(int)IndexSection.Children], stream: true, token);
                var own = range.Count(IndexFileLimits.Texts, IndexFileProblem.Corrupt);
                if (own != childEnd - held.Count) throw Corrupt();
                range.Backed(own * 10L);
                for (var item = 0; item < own; item++)
                {
                    if ((item & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                    var (id, use) = (range.Int32(), range.Byte());
                    if (id != held.Count || use != (byte)TextUse.ChildName) throw Corrupt();
                    Hold(range.Text(IndexFileLimits.NameTextChars), use);
                }
                // On disk a type is 14 bytes, a typed entry 13, a key 14 and a key column 5.
                range.Backed(typeCount * 14L + typedCount * 13L + keyCount * 14L + keyColumnCount * 5L + sqlBytes);
                if (detailBytes > 0)
                {
                    parts = new(new int[typeCount], new int[typeCount], new int[typeCount], new byte[typeCount], new byte[typeCount], new int[typedCount], new ushort[typedCount],
                        new short[typedCount], new byte[typedCount], new byte[typedCount], new short[typedCount], new byte[typedCount], new int[keyCount], new int[keyCount],
                        new short[keyCount], new int[keyCount], new short[keyColumnCount], new short[keyColumnCount], new byte[keyColumnCount],
                        sqlBytes > 0 ? ObjectDetails.SqlMetadata.Allocate(typedCount, keyCount) : null);
                    range.Int32s(parts.TypeName);
                    range.Int32s(parts.TypeSchema);
                    range.Int32s(parts.TypeId);
                    range.Read(parts.TypeSystem);
                    range.Read(parts.TypeFlags);
                    range.Int32s(parts.TypedAt);
                    range.UInt16s(parts.TypedType);
                    range.Int16s(parts.TypedLength);
                    range.Read(parts.TypedPrecision);
                    range.Read(parts.TypedScale);
                    range.Int16s(parts.TypedOrdinal);
                    range.Read(parts.TypedFlags);
                    range.Int32s(parts.KeyAt);
                    range.Int32s(parts.KeyFrom);
                    range.Int16s(parts.KeyCount);
                    range.Int32s(parts.KeyReferenced);
                    range.Int16s(parts.KeyColumn);
                    range.Int16s(parts.KeyOther);
                    range.Read(parts.KeyColumnFlags);
                    if (parts.Sql is { } sql)
                    {
                        range.Int32s(sql.Collation);
                        range.Read(sql.ColumnFlags);
                        range.Read(sql.Generated);
                        range.Read(sql.KeyFlags);
                    }
                    // A type's name and schema are strings of Names or Children, never a definition's.
                    IndexFileUnit.CheckDetails(parts, entries, new RangeForms(childEnd, total, total), shapeList);
                }
                if (range.Count(count, IndexFileProblem.Corrupt) != descriptionCount) throw Corrupt();
                long described = 0;
                for (int item = 0, last = -1; item < descriptionCount; item++)
                {
                    if ((item & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                    var at = range.Int32();
                    if (at <= last || at >= count || !IndexFileUnit.Describable(entries[at], at, detailShape, slots)) throw Corrupt();
                    last = at;
                    var description = range.Text(IndexFileLimits.FactChars);
                    described += IndexFileUnit.DescriptionBytesOf(description);
                    descriptions[at] = description;
                }
                if (hasMetadata)
                    metadata = BigQueryMetadata.ReadSection(slots, at => shapeList[entries[at].Shape].Kind, range.Byte(), range.Int32(), range.Int32,
                        bytes => range.Read(bytes), length =>
                        {
                            range.Backed(length);
                            described += BigQueryMetadata.Charge(length);
                            if (described > descriptionBytes) throw Corrupt();
                        }, token);
                if (described != descriptionBytes) throw Corrupt();
                range.End();
            }
            // A BigQuery column's type in its block is the type the details give it.
            for (var child = 0; childTypes is not null && child < childEntries; child++)
            {
                var typed = parts is null ? -1 : Array.BinarySearch(parts.TypedAt, namesCount + child);
                var type = typed >= 0 ? parts!.TypeName[parts.TypedType[typed]] : -1;
                if (type != childTypes[child]) throw Corrupt();
            }
        }

        // Definitions, in global id order, each with its owners. When definitions == false (tiered Children-only part load),
        // skip decoding/pooling Definitions and Listing sections completely so unrequested definitions are neither charged nor
        // dropped under budget pressure (preserving Modules/Cut/LeftOut and BigQueryFacts from disk).
        var definitionBlocks = summary.Blocks[(int)IndexSection.Definitions];
        if (!definitions)
        {
            if (definitionBlocks == 0 && summary.RawBytes[(int)IndexSection.Definitions] != 0) throw Corrupt();
            foreach (ref readonly var slot in slots.AsSpan())
                foreach (var id in (ReadOnlySpan<int>)[slot.Partitioning, slot.Clustering, slot.Signature])
                    if (id >= 0 && ((string)held[id]!).Length > IndexFileLimits.FactChars) throw Limits();

            var listingBytesSkip = summary.RawBytes[(int)IndexSection.Listing];
            if (listingBytesSkip < 0 || listingBytesSkip > IndexFileLimits.ExtraBytes) throw Limits();
            if (summary.Blocks[(int)IndexSection.Listing] == 0 && listingBytesSkip != 0) throw Corrupt();
            if (namesBytes + listingBytesSkip != summary.NamesBytes) throw Corrupt();

            var childrenColdSkip = !children && (summary.Blocks[(int)IndexSection.ChildNames] > 0 || summary.Blocks[(int)IndexSection.Children] > 0);
            var definitionsColdSkip = definitionBlocks > 0;
            if (!definitionsColdSkip)
            {
                for (var at = 0; at < entries.Length; at++)
                    if (entries[at].Definition >= held.Count) { definitionsColdSkip = true; break; }
            }
            if (definitionsColdSkip)
            {
                for (var at = 0; at < entries.Length; at++)
                {
                    entries[at].Definition = -1;
                    entries[at].Flags &= unchecked((byte)~ObjectTable.CutFlag);
                }
            }
            if (!children) (modules, cut) = (modules - childDefinitions, cut - childCut);
            (modules, cut) = (Math.Max(0, modules), Math.Max(0, cut));
            if (!children) (modules, cut) = (Math.Min(modules, IndexFileUnit.CountsFor(entries.Length)), Math.Min(cut, IndexFileUnit.CountsFor(entries.Length)));
            leftOut = Math.Min(leftOut, cut);

            var partTable = ObjectTable.FromParts(entries, held.ToArray(), shapeList, dates, parts is null ? null : ObjectDetails.FromParts(parts),
                keptNames, children ? childEnd : keptNames, childrenCold: childrenColdSkip, definitionsCold: definitionsColdSkip);
            var partMask = IndexTiers.KindMask(partTable, summary.Provider);
            if (children ? partMask != summary.KindMask : (partMask & ~summary.KindMask) != 0) throw Corrupt();
            if (children && (parts?.KeyReferenced.Count(referenced => referenced >= 0) ?? 0) != summary.ForeignKeys) throw Corrupt();
            return new(name, datasetName, partTable, dataset ? new BigQueryFacts(partTable, slots, descriptions, shards, metadata) : null, modules, cut, leftOut,
                Has(IndexFileUnit.ChildrenLeftOutFlag) || !children, !definitionsKept, Has(IndexFileUnit.DetailedFlag) && children, Has(IndexFileUnit.FailedPartFlag),
                Has(IndexFileUnit.CaseKnownFlag) ? Has(IndexFileUnit.CaseSensitiveFlag) : null, Has(IndexFileUnit.DottedIFlag), key, [], ExtraLeftOut: false);
        }

        var kept = children ? null : new IndexFileUnit.Places(dt);
        var listed = new ulong[(count + 63) / 64];
        var (listedNames, listedChildren) = (0, 0);
        var scratch = new PackedText.Scratch();
        {
            var range = new Input(source, IndexSection.Definitions, definitionBlocks, summary.RawBytes[(int)IndexSection.Definitions], stream: false, token);
            var (last, nextId) = (-1, childEnd);
            var (lastUse, lastForm, lastChars, lastBytes, lastFrame) = ((byte)0, (byte)0, 0, 0, 0);
            var (namesOwner, childOwner) = (false, false);
            var previous = Array.Empty<byte>();
            var previousLength = 0;
            void Finish(int id)
            {
                if (id < 0) return;
                var use = id < nt ? stated[id] : lastUse;
                if (((use & (byte)TextUse.Definition) != 0) != namesOwner || ((use & (byte)TextUse.ChildDefinition) != 0) != childOwner) throw Corrupt();
            }
            var records = new List<(int Id, byte Use, byte Form, int Chars, int Bytes, int Frame, bool Continued)>();
            while (range.More)
            {
                range.Next();
                var n = range.Int32();
                if (n <= 0 || 18L * n > range.Left) throw Corrupt();
                records.Clear();
                for (var item = 0; item < n; item++)
                {
                    var (id, use, form, chars, bytes) = (range.Int32(), range.Byte(), range.Byte(), range.Int32(), range.Int32());
                    var frame = form == 3 ? range.Int32() : 0;
                    var owners = range.Int32();
                    if (owners < 0 || owners > count || 5L * owners > range.Left) throw Corrupt();
                    var continued = id == last;
                    if (continued)
                    {
                        // Only the first record of a block goes on with the last text of the one before.
                        if (item != 0 || owners == 0 || use != lastUse || form != lastForm || chars != lastChars || bytes != lastBytes || frame != lastFrame) throw Corrupt();
                    }
                    else
                    {
                        if (id <= last) throw Corrupt();
                        Finish(last);
                        (namesOwner, childOwner) = (false, false);
                        if (id < nt)
                        {
                            // A Names text some entry uses as its definition: the same text, held once.
                            if (form is not (0 or 2) || id >= keptNames || stated[id] != use || (use & DefinitionUses) == 0) throw Corrupt();
                        }
                        else if (id != nextId++ || id >= total) throw Corrupt();
                        else if ((use & ~DefinitionUses) != 0 || use == 0 && (dataset || owners != 0 || form is not (1 or 3))) throw Corrupt();
                        if (form > 3 || form == 1 && !textBlocks || chars < 0 || chars > IndexFileLimits.TextChars
                            || form switch
                            {
                                0 => bytes < chars || bytes > 3L * chars,
                                1 => chars < PackedText.MinChars || bytes < chars || bytes > 3L * chars,
                                2 => bytes != 2L * chars,
                                _ => chars < PackedText.MinChars || bytes < chars || bytes > 3L * chars || frame <= 0 || frame > PackedText.MaxFrameLength(bytes)
                            }) throw Corrupt();
                        (last, lastUse, lastForm, lastChars, lastBytes, lastFrame) = (id, use, form, chars, bytes, frame);
                    }
                    for (var owner = 0; owner < owners; owner++)
                    {
                        var at = range.Int32();
                        var detail = range.Byte();
                        if ((uint)at >= (uint)count || detail > 1 || (detail == 1) != at >= namesCount || (listed[at >> 6] & 1UL << (at & 63)) != 0) throw Corrupt();
                        listed[at >> 6] |= 1UL << (at & 63);
                        if (detail == 0)
                        {
                            if (entries[at].Definition != id) throw Corrupt();
                            listedNames++;
                            namesOwner = true;
                            continue;
                        }
                        listedChildren++;
                        childOwner = true;
                        if (!children)
                        {
                            range.SkipText(IndexFileLimits.NameTextChars);
                            range.Skip(6);
                            continue;
                        }
                        // A detail child's place in the map is what range 1 says of it.
                        var childName = range.Text(IndexFileLimits.NameTextChars);
                        var (shape, parent) = (range.UInt16(), range.Int32());
                        ref readonly var entry = ref entries[at];
                        if (entry.Definition != id || shape != entry.Shape || parent != entry.Owner || !string.Equals((string)held[entry.Name]!, childName, StringComparison.Ordinal)) throw Corrupt();
                    }
                    records.Add((id, use, form, chars, bytes, frame, continued));
                }
                // The texts' bytes, record by record, to the end of the block.
                for (var item = 0; item < records.Count; item++)
                {
                    var (id, use, form, chars, bytes, frame, continued) = records[item];
                    var length = form == 3 ? frame + IndexFileContainer.Padding((uint)bytes, (uint)frame) : bytes;
                    var span = range.Span(length);
                    if (item == records.Count - 1)
                    {
                        if (previous.Length < length) previous = new byte[Math.Max(length, 2 * previous.Length)];
                        if (!continued) span.CopyTo(previous);
                        previousLength = length;
                    }
                    if (continued)
                    {
                        if (!span.SequenceEqual(previous.AsSpan(0, previousLength))) throw Corrupt();
                        continue;
                    }
                    if (id < nt)
                    {
                        Same(id, Decode(form == 0 ? 0 : 2, span), use);
                        continue;
                    }
                    // Without children, a text only detail children own is read past, as a read without children keeps none.
                    if (!children && (use & (byte)TextUse.Definition) == 0) continue;
                    object value;
                    switch (form)
                    {
                        case 0:
                        case 2:
                            var text = Decode(form, span);
                            if (text.Length != chars) throw Corrupt();
                            value = text;
                            break;
                        case 1:
                            if (!System.Text.Unicode.Utf8.IsValid(span)) throw Corrupt();
                            var unpacked = scratch.Chars(chars);
                            if (Encoding.UTF8.GetCharCount(span) != chars) throw Corrupt();
                            Encoding.UTF8.GetChars(span, unpacked);
                            var packed = PackedText.TryPack(unpacked.AsSpan(0, chars)) ?? throw Corrupt();
                            if (packed.ByteLength != bytes) throw Corrupt();
                            value = packed;
                            break;
                        default:
                            if (span[frame..].IndexOfAnyExcept((byte)0) >= 0) throw Corrupt();
                            value = PackedText.FromFrame(span[..frame].ToArray(), chars, bytes, scratch) ?? throw Corrupt();
                            break;
                    }
                    Hold(value, use);
                    kept?.Keep(id - childEnd);
                }
                range.BlockDone();
            }
            Finish(last);
            range.End();
            if (nextId != total) throw Corrupt();
        }
        var withDefinitions = 0;
        for (var at = 0; at < entries.Length; at++)
            if (entries[at].Definition >= 0) withDefinitions++;
        if (children ? listedNames + listedChildren != withDefinitions : listedNames != withDefinitions || listedChildren != childDefinitions) throw Corrupt();
        if (Flag(IndexUnitSummary.Flag.HasDefinitions) != withDefinitions + (children ? 0 : childDefinitions) > 0) throw Corrupt();
        if (kept is not null)
        {
            // Without children the Definitions range follows the names directly, without what only detail children owned.
            kept.Number();
            for (var at = 0; at < entries.Length; at++)
            {
                ref var entry = ref entries[at];
                if (entry.Definition < childEnd) continue;
                var place = kept.Of(entry.Definition - childEnd);
                if (place < 0) throw Corrupt();
                entry.Definition = keptNames + place;
            }
        }
        if (held.Count != (children ? total : stated.Count)) throw Corrupt();

        // The uses the content stated decided how each text was charged, so they must be the entries' own.
        var uses = IndexFileUnit.Uses(entries, detailShape, parts, held.Count, slots);
        for (var id = 0; id < uses.Length; id++)
            if ((stated[id] & compared) != (uses[id] & compared)) throw Corrupt();
        foreach (ref readonly var slot in slots.AsSpan())
            foreach (var id in (ReadOnlySpan<int>)[slot.Partitioning, slot.Clustering, slot.Signature])
                if (id >= 0 && ((string)held[id]!).Length > IndexFileLimits.FactChars) throw Limits();

        // An entry whose definition was left out for memory loses it, as the file's load did.
        for (var at = 0; leftOutTexts && at < entries.Length; at++)
        {
            ref var entry = ref entries[at];
            if (entry.Definition < 0 || held[entry.Definition] is not null) continue;
            if ((entry.Flags & ObjectTable.CutFlag) == 0) cut++;
            entry.Flags &= unchecked((byte)~ObjectTable.CutFlag);
            entry.Definition = -1;
            modules--;
            leftOut++;
            if (at < slots.Length && slots[at].Has(BigQueryFactFlags.Present))
                slots[at].Flags = slots[at].Flags & ~(BigQueryFactFlags.Whole | BigQueryFactFlags.TextLeftOut) | (slots[at].Has(BigQueryFactFlags.Detailed) ? BigQueryFactFlags.TextLeftOut : 0);
        }
        // Without children a column's expression goes with the column: no longer a module, nor cut.
        if (!children) (modules, cut) = (modules - childDefinitions, cut - childCut);
        (modules, cut) = (Math.Max(0, modules), Math.Max(0, cut));
        if (!children) (modules, cut) = (Math.Min(modules, IndexFileUnit.CountsFor(entries.Length)), Math.Min(cut, IndexFileUnit.CountsFor(entries.Length)));
        leftOut = Math.Min(leftOut, cut);

        // Listing: the read's own bytes, held whatever the load keeps.
        var listingBytes = summary.RawBytes[(int)IndexSection.Listing];
        if (listingBytes > IndexFileLimits.ExtraBytes) throw Limits();
        var extra = new byte[listingBytes];
        if (summary.Blocks[(int)IndexSection.Listing] > 0)
        {
            var listing = new Input(source, IndexSection.Listing, summary.Blocks[(int)IndexSection.Listing], listingBytes, stream: true, token);
            listing.Read(extra);
            listing.End();
        }
        else if (listingBytes != 0) throw Corrupt();
        namesBytes += listingBytes;

        var charge = summary.MemoryBytes;
        if (resource ? charge != count * IndexMemory.RecordBytes + detailBytes : charge < whole || charge - whole > whole + IndexFileUnit.ChargeSlack) throw Corrupt();
        if (namesBytes != summary.NamesBytes) throw Corrupt();
        if (!resource) account.Rest(children ? charge - whole : extra.Length);

        var table = ObjectTable.FromParts(entries, held.ToArray(), shapeList, dates, parts is null ? null : ObjectDetails.FromParts(parts), keptNames, children ? childEnd : keptNames);
        // What the summary says of the kinds and keys, where this load can tell.
        var mask = IndexTiers.KindMask(table, summary.Provider);
        if (children ? mask != summary.KindMask : (mask & ~summary.KindMask) != 0) throw Corrupt();
        if (children && (parts?.KeyReferenced.Count(referenced => referenced >= 0) ?? 0) != summary.ForeignKeys) throw Corrupt();
        return new(name, datasetName, table, dataset ? new BigQueryFacts(table, slots, descriptions, shards, metadata) : null, modules, cut, leftOut,
            Has(IndexFileUnit.ChildrenLeftOutFlag) || !children, !definitionsKept, Has(IndexFileUnit.DetailedFlag) && children, Has(IndexFileUnit.FailedPartFlag),
            Has(IndexFileUnit.CaseKnownFlag) ? Has(IndexFileUnit.CaseSensitiveFlag) : null, Has(IndexFileUnit.DottedIFlag), key, extra, ExtraLeftOut: leftOutTexts);
    }

    /// <summary>Decodes only the saved <see cref="IndexSection.Listing"/> section (K22), so a selective re-read merges listings and
    /// checks <see cref="SqlReloadPlan.Worth"/> before loading Names, Children or Definitions.</summary>
    public static byte[]? DecodeListing(IndexUnitSummary summary, IIndexBlockSource source, CancellationToken token = default)
    {
        if (summary.Format != IndexUnitSummary.CurrentFormat || summary.Blocks.Length != IndexUnitSummary.Sections || summary.RawBytes.Length != IndexUnitSummary.Sections)
            throw Corrupt();
        var listingBytes = summary.RawBytes[(int)IndexSection.Listing];
        if (listingBytes < 0 || listingBytes > IndexFileLimits.ExtraBytes) throw Limits();
        if (summary.Blocks[(int)IndexSection.Listing] == 0)
        {
            if (listingBytes != 0) throw Corrupt();
            return null;
        }
        var extra = new byte[listingBytes];
        var listing = new Input(source, IndexSection.Listing, summary.Blocks[(int)IndexSection.Listing], listingBytes, stream: true, token);
        listing.Read(extra);
        listing.End();
        return extra;
    }

    /// <summary>The upper bound on Names-tier memory alone (excluding SQL Server's cold Listing tier, which is never loaded at startup).</summary>
    public static long PureNamesBytes(IndexUnitSummary summary) =>
        Math.Max(0, summary.NamesBytes - Math.Max(0, summary.RawBytes[(int)IndexSection.Listing]));

    /// <summary>Conservative startup Names-tier memory estimate including <see cref="StringPool.EntryBytes"/> per Names entry
    /// (at least <see cref="IndexStub.Bytes"/>), used for over-cap prefix selection and lower-tier eviction sizing.</summary>
    public static long StartupNamesEstimate(IndexUnitSummary summary) =>
        Math.Max(PureNamesBytes(summary) + (long)summary.NamesEntries * StringPool.EntryBytes, IndexStub.Bytes);

    /// <summary>Decodes ONLY the <see cref="IndexSection.Names"/> section of a saved unit (T-4 startup reload by tier): never reads
    /// <see cref="IndexSection.ChildNames"/>, <see cref="IndexSection.Children"/>, <see cref="IndexSection.Definitions"/>, or
    /// <see cref="IndexSection.Listing"/>. Charges only Names records, BigQuery lean facts/shards, and Names texts to
    /// <paramref name="account"/>. The returned table has <c>ChildrenCold</c> and <c>DefinitionsCold</c> set wherever those sections
    /// hold blocks on disk, so lookups and cold search load/scan them on demand.</summary>
    public static LoadedUnit DecodeNames(IndexUnitSummary summary, IIndexBlockSource source, IndexFileUnit.Account account, IndexFileUnit.Segments<object?> held,
        CancellationToken token)
    {
        try
        {
            return ReadNames(summary, source, account, held, token);
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or IndexOutOfRangeException or OverflowException or FormatException or InvalidCastException)
        {
            throw Corrupt();
        }
    }

    private static LoadedUnit ReadNames(IndexUnitSummary summary, IIndexBlockSource source, IndexFileUnit.Account account, IndexFileUnit.Segments<object?> held,
        CancellationToken token)
    {
        var kind = summary.Kind;
        var resource = kind == IndexUnitKind.Resource;
        var dataset = kind == IndexUnitKind.Dataset;
        if (resource || summary.Format != IndexUnitSummary.CurrentFormat || summary.Provider != IndexFileUnit.ProviderOf(kind) || summary.Blocks.Length != IndexUnitSummary.Sections
            || summary.RawBytes.Length != IndexUnitSummary.Sections || summary.Blocks[(int)IndexSection.Names] == 0) throw Corrupt();
        bool Flag(IndexUnitSummary.Flag flag) => (summary.Flags & flag) != 0;
        var names = new Input(source, IndexSection.Names, summary.Blocks[0], summary.RawBytes[0], stream: true, token);

        var unitFlags = names.UInt16();
        if ((unitFlags & ~IndexFileUnit.UnitFlags) != 0) throw Corrupt();
        bool Has(ushort flag) => (unitFlags & flag) != 0;
        var hasMetadata = Has(IndexFileUnit.BigQueryMetadataFlag);
        if (hasMetadata && (!dataset || Has(IndexFileUnit.ChildrenLeftOutFlag) || summary.Blocks[(int)IndexSection.Children] == 0)
            || Has(IndexFileUnit.DatasetFlag) != dataset || Has(IndexFileUnit.FactsFlag) != dataset || Has(IndexFileUnit.DetailedFlag) && (!dataset || Has(IndexFileUnit.ChildrenLeftOutFlag))
            || Has(IndexFileUnit.CaseSensitiveFlag) && !Has(IndexFileUnit.CaseKnownFlag)
            || summary.Definitions == Has(IndexFileUnit.DefinitionsLeftOutFlag) || summary.Children == Has(IndexFileUnit.ChildrenLeftOutFlag)
            || Flag(IndexUnitSummary.Flag.Detailed) != Has(IndexFileUnit.DetailedFlag) || Flag(IndexUnitSummary.Flag.FailedPart) != Has(IndexFileUnit.FailedPartFlag)
            || Flag(IndexUnitSummary.Flag.CaseKnown) != Has(IndexFileUnit.CaseKnownFlag) || Flag(IndexUnitSummary.Flag.CaseSensitive) != Has(IndexFileUnit.CaseSensitiveFlag)
            || Flag(IndexUnitSummary.Flag.DottedI) != Has(IndexFileUnit.DottedIFlag)) throw Corrupt();
        var definitionsKept = !Has(IndexFileUnit.DefinitionsLeftOutFlag);
        var name = names.Text(IndexFileLimits.NameChars);
        var datasetName = dataset ? names.Text(IndexFileLimits.NameChars) : null;
        var (modules, cut, leftOut) = (names.Int32(), names.Int32(), names.Int32());
        if (Flag(IndexUnitSummary.Flag.LeftOut) != leftOut > 0) throw Corrupt();

        var shapeCount = names.Count(IndexFileLimits.Shapes);
        var shapeList = new ObjectShapes.Shape[shapeCount];
        var detailShape = new bool[shapeCount];
        for (var id = 0; id < shapeCount; id++)
        {
            var shapeKind = names.Text(IndexFileLimits.ShapeChars);
            var folder = names.Text(IndexFileLimits.ShapeChars);
            var subtype = names.Byte() switch { 0 => null, 1 => names.Text(IndexFileLimits.ShapeChars), _ => throw Corrupt() };
            shapeList[id] = IndexFileUnit.Shape(shapeKind, folder, subtype);
            detailShape[id] = IndexFileUnit.DetailChild(shapeKind);
        }

        var count = names.Count(IndexFileLimits.Objects);
        var namesCount = names.Count(count, IndexFileProblem.Corrupt);
        var childEntries = count - namesCount;
        if (count != summary.Objects || namesCount != summary.NamesEntries || childEntries != summary.ChildEntries || Flag(IndexUnitSummary.Flag.HasChildren) != childEntries > 0
            || Has(IndexFileUnit.ChildrenLeftOutFlag) && childEntries != 0) throw Corrupt();
        IndexFileUnit.CheckCounts(modules, cut, leftOut, count);
        var (nt, ct, dt) = (names.Count(IndexFileLimits.Texts), names.Count(IndexFileLimits.Texts), names.Count(IndexFileLimits.Texts));
        if ((long)nt + ct + dt > IndexFileLimits.Texts) throw Limits();
        var (childEnd, total) = (nt + ct, nt + ct + dt);
        var (typeCount, typedCount, keyCount, keyColumnCount) = (names.Count(IndexFileLimits.Types), names.Count(IndexFileLimits.Objects), names.Count(IndexFileLimits.Objects),
            names.Count(IndexFileLimits.KeyColumns));
        var descriptionCount = names.Count(count, IndexFileProblem.Corrupt);
        var descriptionBytes = names.Int64();
        var childDefinitions = names.Count(childEntries, IndexFileProblem.Corrupt);
        _ = names.Count(childDefinitions, IndexFileProblem.Corrupt);
        if (descriptionBytes < descriptionCount * (BigQueryFacts.DescriptionBytes + IndexMemory.StringBytes(0))
            || descriptionBytes > descriptionCount * (BigQueryFacts.DescriptionBytes + IndexMemory.StringBytes(IndexFileLimits.FactChars))
                + (hasMetadata ? namesCount * BigQueryMetadata.Charge(BigQueryMetadata.MaxBytes) : 0)
            || hasMetadata && (descriptionBytes < BigQueryMetadata.Charge(1) || descriptionBytes > summary.MemoryBytes) || !dataset && descriptionCount != 0
            || Has(IndexFileUnit.ChildrenLeftOutFlag) && (ct != 0 || typeCount + typedCount + keyCount + keyColumnCount != 0 || descriptionCount != 0)) throw Corrupt();
        IndexFileUnit.SqlMetadataBytes(kind, Has(IndexFileUnit.SqlMetadataFlag), typedCount, keyCount);

        names.Backed(namesCount * 23L);
        account.Records(namesCount, 0);
        var entries = new ObjectEntry[namesCount];
        for (var at = 0; at < namesCount; at++)
        {
            var (entryFlags, shape) = (names.Byte(), names.UInt16());
            if (shape >= shapeCount || (entryFlags & ObjectTable.ChildFlag) != 0 && detailShape[shape]) throw Corrupt();
            (entries[at].Flags, entries[at].Shape) = (entryFlags, shape);
        }
        for (var column = 0; column < 5; column++)
            for (var at = 0; at < namesCount; at++)
            {
                if ((at & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                var value = names.Int32();
                ref var entry = ref entries[at];
                switch (column)
                {
                    case 0: entry.Name = value; break;
                    case 1: entry.Schema = value; break;
                    case 2: entry.Owner = value; break;
                    case 3: entry.Definition = value; break;
                    default: entry.Modified = unchecked((uint)value); break;
                }
            }
        IndexFileUnit.CheckEntries(entries, new RangeForms(nt, childEnd, total), shapeCount, detailShape, dataset, definitionsKept);

        var dateCount = names.Count(IndexFileLimits.Dates);
        Dictionary<int, DateTime>? dates = null;
        var keptDatesCount = 0;
        for (int item = 0, last = -1; item < dateCount; item++)
        {
            var (at, date) = (names.Int32(), IndexFileUnit.Unpack(names.Int64()));
            if (at <= last || at >= count) throw Corrupt();
            last = at;
            if (at < namesCount)
            {
                if (entries[at].Modified != uint.MaxValue) throw Corrupt();
                (dates ??= [])[at] = date;
                keptDatesCount++;
            }
        }
        var namesElsewhere = 0;
        for (var at = 0; at < namesCount; at++)
            if (entries[at].Modified == uint.MaxValue) namesElsewhere++;
        if (keptDatesCount != namesElsewhere) throw Corrupt();

        token.ThrowIfCancellationRequested();
        long namesBytes = namesCount * IndexMemory.RecordBytes;

        BigQueryFactSlot[] slots = [];
        var shards = new Dictionary<int, Varia.Backend.BigQueryShardsDto>();
        int FactText(int id) => id == -1 || (uint)id < (uint)nt ? id : throw Corrupt();
        if (dataset)
        {
            var hasExtraFactFlags = Flag(IndexUnitSummary.Flag.FactExtraFlags);
            names.Backed(namesCount * (hasExtraFactFlags ? 62L : 61L));
            namesBytes += BigQueryFacts.Bytes(namesCount);
            account.Fact(BigQueryFacts.Bytes(namesCount));
            slots = new BigQueryFactSlot[namesCount];
            for (var at = 0; at < namesCount; at++)
            {
                if ((at & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                slots[at] = new BigQueryFactSlot
                {
                    Flags = (BigQueryFactFlags)names.Byte(), Created = names.Int64(), Rows = names.Int64(), Bytes = names.Int64(), Listed = names.Int64(),
                    Digest = unchecked((ulong)names.Int64()), DetailFetch = names.Int64(), Partitioning = FactText(names.Int32()), Clustering = FactText(names.Int32()),
                    Signature = FactText(names.Int32())
                };
            }
            if (hasExtraFactFlags)
            {
                for (var at = 0; at < namesCount; at++)
                {
                    if ((at & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
                    var extraByte = names.Byte();
                    if ((extraByte & ~IndexFileUnit.ValidExtraFactFlags) != 0) throw Corrupt();
                    slots[at].Flags |= (BigQueryFactFlags)(extraByte << 8);
                }
            }
            for (var at = 0; at < namesCount; at++)
            {
                if (!IndexFileUnit.FactFits(slots[at], !definitionsKept) || slots[at].Has(BigQueryFactFlags.Present) && (entries[at].Flags & ObjectTable.ChildFlag) != 0) throw Corrupt();
            }
            var shardCount = names.Count(namesCount, IndexFileProblem.Corrupt);
            for (int item = 0, last = -1; item < shardCount; item++)
            {
                var at = names.Int32();
                if (at <= last || at >= namesCount || (entries[at].Flags & ObjectTable.ChildFlag) != 0) throw Corrupt();
                last = at;
                var prefix = names.Text(IndexFileLimits.FactChars);
                var shardTotal = names.Int32();
                var group = new Varia.Backend.BigQueryShardsDto(prefix, shardTotal, names.Text(IndexFileLimits.FactChars), names.Text(IndexFileLimits.FactChars));
                if (shardTotal < 0) throw Corrupt();
                var cost = IndexFileUnit.ShardBytesOf(group);
                namesBytes += cost;
                account.Fact(cost);
                shards[at] = group;
            }
        }

        var holdHook = HoldHook.Value;
        var stated = new IndexFileUnit.Segments<byte>();
        void Hold(object value, byte use)
        {
            object? copy = null;
            var added = false;
            try
            {
                copy = account.Text(value, (TextUse)(use & IndexFileUnit.OwnUses));
                holdHook?.Invoke(held.Count);
                held.Add(copy);
                added = true;
            }
            finally
            {
                if (!added && copy is not null) held.Add(copy);
            }
            stated.Add(use);
        }

        names.Backed(nt * 6L);
        var unnamedFrom = -1;
        for (var id = 0; id < nt; id++)
        {
            if ((id & (Batch - 1)) == 0) token.ThrowIfCancellationRequested();
            var use = names.Byte();
            if (use == 0)
            {
                if (dataset) throw Corrupt();
                if (unnamedFrom < 0) unnamedFrom = id;
            }
            else if (unnamedFrom >= 0 || use > IndexFileUnit.Uses5 || (use & (byte)TextUse.Name) == 0) throw Corrupt();
            var value = names.Text(use == 0 ? IndexFileLimits.TextChars : IndexFileLimits.NameTextChars);
            namesBytes += IndexMemory.SlotBytes + IndexMemory.StringBytes(value.Length);
            if (use != 0) Hold(value, use);
        }
        names.End();
        var keptNames = unnamedFrom < 0 ? nt : unnamedFrom;

        // Verify Names text references and uses before clearing definitions for the cold Definitions tier.
        var usedFlags = new byte[keptNames];
        for (var at = 0; at < namesCount; at++)
        {
            ref readonly var entry = ref entries[at];
            if (entry.Name >= keptNames || entry.Schema >= keptNames) throw Corrupt();
            usedFlags[entry.Name] |= (byte)TextUse.Name;
            if (entry.Schema >= 0) usedFlags[entry.Schema] |= (byte)TextUse.Name;
            if (entry.Definition >= 0 && entry.Definition < keptNames) usedFlags[entry.Definition] |= (byte)TextUse.Definition;
        }
        foreach (ref readonly var slot in slots.AsSpan())
            foreach (var id in (ReadOnlySpan<int>)[slot.Partitioning, slot.Clustering, slot.Signature])
                if (id >= 0)
                {
                    if (id >= keptNames) throw Corrupt();
                    if (((string)held[id]!).Length > IndexFileLimits.FactChars) throw Limits();
                    usedFlags[id] |= (byte)TextUse.Name;
                }
        for (var id = 0; id < keptNames; id++)
            if ((stated[id] & IndexFileUnit.OwnUses) != usedFlags[id]) throw Corrupt();

        var listingBytes = summary.RawBytes[(int)IndexSection.Listing];
        if (listingBytes < 0 || listingBytes > IndexFileLimits.ExtraBytes) throw Limits();
        if (summary.Blocks[(int)IndexSection.Listing] == 0 && listingBytes != 0) throw Corrupt();
        if (namesBytes + listingBytes != summary.NamesBytes) throw Corrupt();
        if (childEntries > 0 != summary.Blocks[(int)IndexSection.ChildNames] > 0) throw Corrupt();

        var childrenCold = summary.Blocks[(int)IndexSection.ChildNames] > 0 || summary.Blocks[(int)IndexSection.Children] > 0;
        var definitionsCold = summary.Blocks[(int)IndexSection.Definitions] > 0;
        if (!definitionsCold)
        {
            for (var at = 0; at < namesCount; at++)
                if (entries[at].Definition >= keptNames) { definitionsCold = true; break; }
        }
        if (definitionsCold)
        {
            for (var at = 0; at < namesCount; at++)
            {
                entries[at].Definition = -1;
                entries[at].Flags &= unchecked((byte)~ObjectTable.CutFlag);
            }
        }

        var table = ObjectTable.FromParts(entries, held.ToArray(), shapeList, dates, details: null, nameTexts: keptNames, childTextEnd: keptNames,
            childrenCold: childrenCold, definitionsCold: definitionsCold);
        var mask = IndexTiers.KindMask(table, summary.Provider);
        if ((mask & ~summary.KindMask) != 0) throw Corrupt();
        var factsObj = dataset ? new BigQueryFacts(table, slots, [], shards) : null;
        if (dataset && Flag(IndexUnitSummary.Flag.WholenessKnown))
        {
            var (allWhole, roomGated, _) = IndexStub.Wholeness(table, factsObj, Has(IndexFileUnit.ChildrenLeftOutFlag), Has(IndexFileUnit.FailedPartFlag));
            if (allWhole != Flag(IndexUnitSummary.Flag.AllWhole) || roomGated != Flag(IndexUnitSummary.Flag.RoomGatedWhole)) throw Corrupt();
        }
        return new(name, datasetName, table, factsObj, modules, cut, leftOut,
            Has(IndexFileUnit.ChildrenLeftOutFlag), !definitionsKept, Has(IndexFileUnit.DetailedFlag), Has(IndexFileUnit.FailedPartFlag),
            Has(IndexFileUnit.CaseKnownFlag) ? Has(IndexFileUnit.CaseSensitiveFlag) : null, Has(IndexFileUnit.DottedIFlag), null, []);
    }
}
