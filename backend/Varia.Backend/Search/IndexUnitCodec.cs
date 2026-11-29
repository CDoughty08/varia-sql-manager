using System.Buffers.Binary;

namespace Varia.Backend.Search;

/// <summary>A unit's sections in the saved index (docs/index-tiering-plan.md, Sections and blocks). Each is stored as blocks, one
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
    /// <summary>Every text an entry uses as its definition: blocks of up to 1 MiB of UTF-8, each one zstd frame with its own
    /// ownership map; a text larger than a block has a block of its own.</summary>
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
/// <para>Fixed layout, little-endian, <see cref="Bytes"/> long:</para>
/// <code>
/// u16 format | u8 kind | u8 provider | u16 flags | i64 read at (UTC ticks) | i32 objects | i32 names entries | i32 child entries |
/// i32 foreign keys | i64 memory bytes | i64 names bytes | u64 kind mask | i32 blocks[5] (by <see cref="IndexSection"/>) |
/// i64 raw bytes[5] (each section's payload bytes before compression)
/// </code>
/// </summary>
internal sealed record IndexUnitSummary
{
    /// <summary>The codec's own format: a store holding another is incompatible (development builds delete it).</summary>
    public const ushort CurrentFormat = 1;
    public const int Sections = 5;
    public const int Bytes = 2 + 1 + 1 + 2 + 8 + 4 * 4 + 8 + 8 + 8 + 4 * Sections + 8 * Sections;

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
        LeftOut = 512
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
        return bytes;
    }

    /// <summary>Null for bytes this format did not write, or that break its own rules (a negative count, an unknown flag, a
    /// count no unit could hold).</summary>
    public static IndexUnitSummary? From(ReadOnlySpan<byte> span)
    {
        if (span.Length != Bytes || BinaryPrimitives.ReadUInt16LittleEndian(span) != CurrentFormat) return null;
        var kind = (IndexUnitKind)span[2];
        var provider = (IndexProvider)span[3];
        var flags = (Flag)BinaryPrimitives.ReadUInt16LittleEndian(span[4..]);
        var ticks = BinaryPrimitives.ReadInt64LittleEndian(span[6..]);
        if (kind is < IndexUnitKind.Database or > IndexUnitKind.Resource || provider != IndexFileUnit.ProviderOf(kind) || ((ushort)flags & ~1023) != 0
            || (flags & Flag.CaseSensitive) != 0 && (flags & Flag.CaseKnown) == 0 || ticks < 0 || ticks > DateTime.MaxValue.Ticks) return null;
        var summary = new IndexUnitSummary
        {
            Kind = kind, Provider = provider, Flags = flags, ReadAt = new DateTime(ticks, DateTimeKind.Utc),
            Objects = BinaryPrimitives.ReadInt32LittleEndian(span[14..]), NamesEntries = BinaryPrimitives.ReadInt32LittleEndian(span[18..]),
            ChildEntries = BinaryPrimitives.ReadInt32LittleEndian(span[22..]), ForeignKeys = BinaryPrimitives.ReadInt32LittleEndian(span[26..]),
            MemoryBytes = BinaryPrimitives.ReadInt64LittleEndian(span[30..]), NamesBytes = BinaryPrimitives.ReadInt64LittleEndian(span[38..]),
            KindMask = BinaryPrimitives.ReadUInt64LittleEndian(span[46..])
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
/// A unit's content as the saved index's sections and blocks (docs/index-tiering-plan.md, Sections and blocks): the codec under
/// the store's sealing (<see cref="IndexStore"/>), which replaces the per-unit file format. <see cref="Encode"/> writes the unit's
/// sections in order through an <see cref="IIndexBlockSink"/>; <see cref="Decode"/> reads a whole unit back through an
/// <see cref="IIndexBlockSource"/>, checking everything a search or a lookup relies on before a table exists and charging before
/// it keeps anything, as the file loader did. Until T-3a-2 brings tiers, only whole units are decoded (the whole-unit adapter);
/// the layout already lets a later lane read one section, one range or one block on its own.
/// <para><b>Every block's payload</b> (what the store seals): <c>u8 codec (0 stored, 1 zstd) | u32 raw bytes | stored: raw
/// bytes | zstd: u32 frame bytes | frame | zero padding</c>, the padding bringing the frame to at least a sixty-fourth of the
/// raw bytes, so no block unpacks to more than 64 times what it takes on disk. Raw bytes are at most <see cref="MaxBlockBytes"/>.</para>
/// <para><b>Text ids.</b> The encoder numbers the unit's texts afresh in the tier order a loaded table keeps
/// (<see cref="ObjectTable.TextsTiered"/>): the texts Names names first, then those only Children names, then those only
/// Definitions names; a text the table gave back is not written. Every reference in a section is such a global id, so a whole
/// load fills one texts array, and a loaded table is tiered as a built one is.</para>
/// <para><b>Names</b> (a stream cut into blocks of about <see cref="NamesBlockBytes"/>): the unit's fields as the file wrote
/// them (flags, name, dataset, modules, cut, left out, the resource key), the shapes, the counts (entries, Names entries, name
/// texts, child texts, definition texts, the details' four counts, descriptions), the Names entries column by column (flags and
/// shape, name, schema, owner, definition, modified), every entry's out-of-range date, BigQuery's fact slots and shard groups,
/// then each name text as <c>u8 use | text</c>. A text on disk is <c>u8 form (0 UTF-8, 1 UTF-16 for one UTF-8 cannot carry,
/// such as an unpaired surrogate) | i32 bytes | bytes</c>.</para>
/// <para><b>Children range 1</b> (self-contained blocks of about <see cref="ChildBlockBytes"/>, a whole parent's children per
/// block): <c>i32 first entry | i32 n | (u8 flags, u16 shape)[n] | i32 owner[n] | i32 name[n] | i32 schema[n] | i32 definition[n]
/// | u32 modified[n] | i32 type[n] | i32 m | m × (i32 global id | u8 use | text)</c>. Name, schema and type are indexes into the
/// block's own string table (type: a BigQuery column's type text, -1 otherwise), owner an entry index, definition a global id
/// or -1. A text several blocks name is in each, with its global id; a whole load holds it once.</para>
/// <para><b>Children range 2</b> (a stream cut into blocks of about <see cref="StreamBlockBytes"/>): the Children texts no
/// range-1 block holds (<c>i32 n | n × (i32 global id | u8 use | text)</c>), <see cref="ObjectDetails"/>' arrays in the file's
/// order with global text ids, then <c>i32 n | n × (i32 entry | text)</c> descriptions.</para>
/// <para><b>Definitions</b> (one zstd frame per block, up to <see cref="DefinitionBlockBytes"/> of text before compression, a
/// larger text in a block of its own): <c>i32 n | n × (i32 global id | u8 use | u8 form | i32 chars | i32 bytes | i32 owners |
/// owners × (i32 entry | u8 detail child | (text name | u16 shape | i32 parent))) | the texts' bytes</c>, form 0 a string, 1 a
/// definition the index packs (<see cref="PackedText"/>), 2 raw UTF-16 PackedText can't pack. The owners are the block's
/// ownership map: every entry using the text, and for a detail child its name, shape and parent, so a cold scan builds a
/// computed column's hit without Children.</para>
/// <para><b>Listing</b> (a stream cut into blocks of about <see cref="StreamBlockBytes"/>): the read's listing bytes as they are.</para>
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

    /// <summary>What the unit's table needs of the format, worked out once before anything is written; refuses (Limits or
    /// Unsupported) a unit the decoder would refuse, so nothing is saved that cannot be loaded.</summary>
    internal sealed record Plan(IndexUnitSummary Summary, object State);

    public static Plan Prepare(IndexUnit unit, int listingBytes) => throw new NotImplementedException("T-1b codec: in progress");

    /// <summary>Writes the unit's sections through <paramref name="sink"/> and answers the summary with its block counts and raw bytes.</summary>
    public static IndexUnitSummary Encode(IndexUnit unit, Plan plan, ReadOnlySpan<byte> listing, IIndexBlockSink sink, CancellationToken token) =>
        throw new NotImplementedException("T-1b codec: in progress");

    /// <summary>Reads a whole unit, charging <paramref name="account"/> before it keeps anything; <paramref name="held"/> gets every
    /// text the account answered (a failed decode gives those back). Without <paramref name="children"/> neither Children range is
    /// read, and the definitions only detail children own are skipped, as a read without children keeps none.</summary>
    public static LoadedUnit Decode(IndexUnitSummary summary, IIndexBlockSource source, IndexFileUnit.Account account, bool children, IndexFileUnit.Segments<object?> held,
        CancellationToken token) => throw new NotImplementedException("T-1b codec: in progress");
}
