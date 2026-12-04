using System.Buffers.Binary;
using System.Data.Common;
using System.Security.Cryptography;

namespace Varia.Backend.Search;

/// <summary>
/// What a SQL Server database's file says beside its unit (<see cref="DatabaseIndex.Sync"/>): the fingerprint
/// (<see cref="ObjectSearchSql.Fingerprint"/>) taken before the read whose content the file holds, and how that read was made.
/// A later fingerprint whose identity differs means another database (re-created, restored over, another server's of the same
/// name, or its containment changed, which fixes its catalog collation): read whole. One whose login permissions differ means the
/// login now sees other objects: read whole. One whose identity matches but whose digest differs means something changed:
/// compare the listings (<see cref="SqlListing"/>) and read only what changed, unless the read left parts out (children for memory,
/// or definitions below the names' reserve), which is read whole. Equal means the saved read still stands. Empty or unparseable
/// bytes (a file saved before fingerprints, or by another version) say nothing: read whole.
/// <code>u8 2 | u8 flags (1 definitions, 2 children, 4 parts left out) | i32 database_id | i64 create_date ticks | 16 bytes broker GUID
/// | i32 collation checksum | u8 containment | 16 bytes digest | 16 bytes permissions digest</code>
/// </summary>
internal readonly record struct SqlSync(bool Definitions, bool Children, int DatabaseId, long Created, Guid Broker, int Collation, byte[] Digest, byte Containment = 0, byte[]? Permissions = null,
    bool PartsLeftOut = false)
{
    /// <summary>2: the hardened hashes, identity, permissions and post-read check (version 1's files are read whole once).</summary>
    public const byte Version = 2;
    /// <summary>What <see cref="ObjectSearchSql.Batch"/> read when <see cref="Version"/> was last set (the first hex digits of its
    /// SHA-256, pinned by a check): a change to what the batch indexes must raise the version too, or an unchanged fingerprint
    /// would keep files read the old way.</summary>
    public const string BatchShape = "9D89AF9D48F43F56";
    public const int Bytes = 67;
    public const int DigestBytes = 16;

    private byte[] PermissionBytes => Permissions ?? new byte[DigestBytes];

    /// <summary>Whether <paramref name="other"/> is the same database (identity), whatever changed in it.</summary>
    public bool SameDatabase(SqlSync other) => DatabaseId == other.DatabaseId && Created == other.Created && Broker == other.Broker && Collation == other.Collation
        && Containment == other.Containment;

    /// <summary>Whether the login's permissions in the database are as they were in <paramref name="other"/>.</summary>
    public bool SamePermissions(SqlSync other) => PermissionBytes.AsSpan().SequenceEqual(other.PermissionBytes);

    /// <summary>Whether <paramref name="other"/> is the same database with the same objects and permissions, as far as the fingerprint tells.</summary>
    public bool Unchanged(SqlSync other) => SameDatabase(other) && SamePermissions(other) && Digest.AsSpan().SequenceEqual(other.Digest);

    public byte[] ToBytes()
    {
        var bytes = new byte[Bytes];
        bytes[0] = Version;
        bytes[1] = (byte)((Definitions ? 1 : 0) | (Children ? 2 : 0) | (PartsLeftOut ? 4 : 0));
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(2), DatabaseId);
        BinaryPrimitives.WriteInt64LittleEndian(bytes.AsSpan(6), Created);
        Broker.TryWriteBytes(bytes.AsSpan(14, 16));
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(30), Collation);
        bytes[34] = Containment;
        Digest.AsSpan(0, DigestBytes).CopyTo(bytes.AsSpan(35));
        PermissionBytes.AsSpan(0, DigestBytes).CopyTo(bytes.AsSpan(51));
        return bytes;
    }

    /// <summary>The sync state a file holds, or null when it holds none this version reads.</summary>
    public static SqlSync? From(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length != Bytes || bytes[0] != Version || (bytes[1] & ~7) != 0) return null;
        return new((bytes[1] & 1) != 0, (bytes[1] & 2) != 0, BinaryPrimitives.ReadInt32LittleEndian(bytes[2..]), BinaryPrimitives.ReadInt64LittleEndian(bytes[6..]),
            new Guid(bytes.Slice(14, 16)), BinaryPrimitives.ReadInt32LittleEndian(bytes[30..]), bytes.Slice(35, DigestBytes).ToArray(), bytes[34], bytes.Slice(51, DigestBytes).ToArray(),
            (bytes[1] & 4) != 0);
    }
}

/// <summary>The summed hashes of a set of rows: how many, and the sums of each row's 8-byte hash's high and low 32 bits,
/// each half as a non-negative number, so the sums are exact below 2^31 rows and no two rows cancel out.</summary>
internal readonly record struct SqlHashSum(long Count, long High, long Low)
{
    /// <summary>The sum with one more row of <paramref name="hash"/> (the first 8 bytes of its SHA-256, big-endian as SQL Server converts them).</summary>
    public SqlHashSum Add(long hash) => new(Count + 1, High + (long)((ulong)hash >> 32), Low + (long)((ulong)hash & 0xFFFF_FFFF));
}

/// <summary>
/// What the post-read check compares (<see cref="ObjectSearchSql.Verify"/>): the raw rows of each counted result set of the
/// batch, before any of its reader's filtering, and the capped byte lengths of its texts (<see cref="ObjectSearchSql.Length"/>).
/// <see cref="DatabaseReader"/> counts what its batch streamed; the check reads the committed counts in the same order.
/// </summary>
internal sealed class SqlReadCounts
{
    public long PlanGuides, PlanGuideBytes, Columns, ColumnBytes, Indexes, Parameters, IndexColumns, ForeignKeyColumns, Definitions, DefinitionBytes;

    /// <summary>The check's one row (the reader on it), in <see cref="ObjectSearchSql.Verify"/>'s column order for that mode.</summary>
    public static SqlReadCounts Read(DbDataReader reader, bool definitions, bool children, bool lengths)
    {
        var bytes = definitions && lengths;
        var at = 0;
        long Next() => reader.IsDBNull(at) ? 0 * at++ : Convert.ToInt64(reader.GetValue(at++), System.Globalization.CultureInfo.InvariantCulture);
        var counts = new SqlReadCounts { PlanGuides = Next() };
        if (bytes) counts.PlanGuideBytes = Next();
        if (children)
        {
            counts.Columns = Next();
            if (bytes) counts.ColumnBytes = Next();
            counts.Indexes = Next();
            counts.Parameters = Next();
            counts.IndexColumns = Next();
            counts.ForeignKeyColumns = Next();
        }
        if (definitions)
        {
            counts.Definitions = Next();
            if (bytes) counts.DefinitionBytes = Next();
        }
        return counts;
    }

    /// <summary>Whether a read's own counts are the committed ones, over what a check of this mode compares.</summary>
    public bool Matches(SqlReadCounts committed, bool definitions, bool children, bool lengths)
    {
        var bytes = definitions && lengths;
        return PlanGuides == committed.PlanGuides && (!bytes || PlanGuideBytes == committed.PlanGuideBytes)
            && (!children || Columns == committed.Columns && (!bytes || ColumnBytes == committed.ColumnBytes) && Indexes == committed.Indexes && Parameters == committed.Parameters
                && IndexColumns == committed.IndexColumns && ForeignKeyColumns == committed.ForeignKeyColumns)
            && (!definitions || Definitions == committed.Definitions && (!bytes || DefinitionBytes == committed.DefinitionBytes));
    }

    public override string ToString() => string.Join(",", PlanGuides, PlanGuideBytes, Columns, ColumnBytes, Indexes, Parameters, IndexColumns, ForeignKeyColumns, Definitions, DefinitionBytes);
}

/// <summary>A fingerprint row as read (<see cref="ObjectSearchSql.Fingerprint"/>): the database's identity, its compatibility
/// level, a digest of every count, latest date and summed hash after them but the permissions', the indexed objects' summed
/// hashes (the post-read check compares a read's own with them), and a digest of the login's permissions.</summary>
internal readonly record struct SqlFingerprint(int DatabaseId, long Created, Guid Broker, int Collation, int Compatibility, byte Containment, byte[] Digest, SqlHashSum Objects, byte[] Permissions)
{
    /// <summary>The aggregate columns after the identity and the compatibility level, the permissions' three last.</summary>
    public const int Aggregates = 21;
    private const int PermissionAggregates = 3;

    /// <summary>The sync state a read made after this fingerprint, in this mode, saves.</summary>
    public SqlSync Sync(bool definitions, bool children, bool partsLeftOut = false) =>
        new(definitions, children, DatabaseId, Created, Broker, Collation, Digest, Containment, Permissions, partsLeftOut);

    /// <summary>The sync state a verified read saves: marked as having left parts out when it read no children or left definitions
    /// out for memory (<paramref name="leftOut"/>), since its check verified only what it read.</summary>
    public SqlSync Verified(bool definitions, bool children, int leftOut) => Sync(definitions, children, partsLeftOut: !children || leftOut > 0);

    /// <summary>What this fingerprint says of a saved read, before anything is loaded: "identity" (another database under the name),
    /// "permissions" (the login sees other objects), "unchanged", "whole" (changed, and no selective re-read can serve it: the
    /// version lacks OPENJSON, or the read left parts out and verified only what it read), or "changed" (a selective re-read may).</summary>
    public string Compare(SqlSync saved, bool definitions, bool children)
    {
        var current = Sync(definitions, children);
        if (!current.SameDatabase(saved)) return "identity";
        if (!current.SamePermissions(saved)) return "permissions";
        if (current.Unchanged(saved)) return "unchanged";
        return !Selective || saved.PartsLeftOut ? "whole" : "changed";
    }

    /// <summary>A selective re-read names its ids through OPENJSON, which needs compatibility level 130.</summary>
    public bool Selective => Compatibility >= 130;

    /// <summary>Reads the fingerprint's one row, in column order (sequential access); null when there is none. The reader is left
    /// on the fingerprint's result set, its row read.</summary>
    public static async Task<SqlFingerprint?> ReadAsync(DbDataReader reader, CancellationToken token)
    {
        if (!await reader.ReadAsync(token)) return null;
        var id = reader.GetInt32(0);
        var created = reader.GetDateTime(1).Ticks;
        var broker = reader.IsDBNull(2) ? Guid.Empty : reader.GetGuid(2);
        var collation = reader.IsDBNull(3) ? 0 : reader.GetInt32(3);
        var compatibility = reader.IsDBNull(4) ? 0 : Convert.ToInt32(reader.GetValue(4), System.Globalization.CultureInfo.InvariantCulture);
        var containment = reader.IsDBNull(5) ? (byte)0 : Convert.ToByte(reader.GetValue(5), System.Globalization.CultureInfo.InvariantCulture);
        var values = new object?[Aggregates];
        for (var at = 0; at < Aggregates; at++) values[at] = reader.IsDBNull(6 + at) ? null : reader.GetValue(6 + at);
        while (await reader.ReadAsync(token)) { }
        long Long(object? value) => value is long number ? number : 0;
        var objects = new SqlHashSum(Long(values[0]), Long(values[2]), Long(values[3]));
        return new(id, created, broker, collation, compatibility, containment, DigestOf(values[..(Aggregates - PermissionAggregates)]), objects, DigestOf(values[(Aggregates - PermissionAggregates)..]));
    }

    /// <summary>A digest of the aggregate values, each written in a fixed form (null, a long, a date's ticks or an int), so it is
    /// the same on every platform, culture and time zone.</summary>
    internal static byte[] DigestOf(IReadOnlyList<object?> values)
    {
        var bytes = new byte[values.Count * 9];
        for (var at = 0; at < values.Count; at++)
        {
            var slot = bytes.AsSpan(at * 9, 9);
            switch (values[at])
            {
                case null: slot[0] = 0; break;
                case long number: slot[0] = 1; BinaryPrimitives.WriteInt64LittleEndian(slot[1..], number); break;
                case int number: slot[0] = 2; BinaryPrimitives.WriteInt64LittleEndian(slot[1..], number); break;
                case DateTime date: slot[0] = 3; BinaryPrimitives.WriteInt64LittleEndian(slot[1..], date.Ticks); break;
                default: throw new InvalidOperationException("A fingerprint column of an unexpected type.");
            }
        }
        return SHA256.HashData(bytes)[..SqlSync.DigestBytes];
    }
}

/// <summary>One indexed sys.objects row as a read saw it: its id, parent (0 for none), date ticks, <see cref="ObjectSearchSql.ObjectHash"/>,
/// and the entry it is in the read's table (-1 where the read kept no entry for it).</summary>
internal readonly record struct SqlListingRow(int Id, int Parent, long Modified, long Checksum, int Entry)
{
    /// <summary>Whether the row is as <paramref name="other"/> was: same date and checksum (the id is the key).</summary>
    public bool Same(SqlListingRow other) => Modified == other.Modified && Checksum == other.Checksum && Parent == other.Parent;
}

/// <summary>Zero-copy view over a saved SQL Server listing (<see cref="SqlListing.ToBytes"/>), verified to be strictly in
/// ascending object_id order with every entry in <c>[-1, entries)</c>. Avoids building a <c>Dictionary&lt;int, SqlListingRow&gt;</c>
/// (about 64 MiB at 1.2M rows; K22).</summary>
internal readonly struct SqlListingView(ReadOnlyMemory<byte> bytes, int count)
{
    public int Count { get; } = count;
    public ReadOnlyMemory<byte> Bytes { get; } = bytes;

    public SqlListingRow this[int index]
    {
        get
        {
            var slot = Bytes.Span.Slice(5 + index * SqlListing.RowBytes, SqlListing.RowBytes);
            return new SqlListingRow(
                BinaryPrimitives.ReadInt32LittleEndian(slot),
                BinaryPrimitives.ReadInt32LittleEndian(slot[4..]),
                BinaryPrimitives.ReadInt64LittleEndian(slot[8..]),
                BinaryPrimitives.ReadInt64LittleEndian(slot[16..]),
                BinaryPrimitives.ReadInt32LittleEndian(slot[24..]));
        }
    }

    public bool TryGetValue(int id, out SqlListingRow row)
    {
        int low = 0, high = Count - 1;
        while (low <= high)
        {
            var mid = low + (high - low) / 2;
            var current = this[mid];
            if (current.Id == id) { row = current; return true; }
            if (current.Id < id) low = mid + 1;
            else high = mid - 1;
        }
        row = default;
        return false;
    }
}

/// <summary>
/// A SQL Server read's listing of its sys.objects rows, kept in its file's body (<see cref="DatabaseIndex.Extra"/>): what a
/// later listing is compared with to find what changed, and which entry each saved object is.
/// <code>u8 2 | i32 count | count × (i32 id | i32 parent | i64 date ticks | i64 hash | i32 entry), by id</code>
/// </summary>
internal static class SqlListing
{
    /// <summary>2: each row's 8-byte <see cref="ObjectSearchSql.ObjectHash"/>.</summary>
    public const byte Version = 2;
    public const int RowBytes = 28;
    /// <summary>In-memory size of one <see cref="SqlListingRow"/> (28 bytes padded to 32) charged while a selective re-read holds the current listing (K22).</summary>
    public const long MemoryRowBytes = 32;
    /// <summary>The most rows a listing holds: as many as a file's extra bytes (<see cref="IndexFileLimits.ExtraBytes"/>) fit, so a
    /// listing read is never longer than one a file can save.</summary>
    public const int MostRows = (IndexFileLimits.ExtraBytes - 5) / RowBytes < IndexFileLimits.Objects ? (IndexFileLimits.ExtraBytes - 5) / RowBytes : IndexFileLimits.Objects;

    public static long BytesFor(int rows) => 5 + (long)rows * RowBytes;

    /// <summary>The listing's bytes, its rows by id; null when they are too many.</summary>
    public static byte[]? ToBytes(IReadOnlyList<SqlListingRow> rows)
    {
        if (rows.Count > MostRows || BytesFor(rows.Count) > IndexFileLimits.ExtraBytes) return null;
        var sorted = rows.OrderBy(row => row.Id).ToArray();
        var bytes = new byte[BytesFor(sorted.Length)];
        bytes[0] = Version;
        BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(1), sorted.Length);
        for (var at = 0; at < sorted.Length; at++)
        {
            var slot = bytes.AsSpan(5 + at * RowBytes, RowBytes);
            BinaryPrimitives.WriteInt32LittleEndian(slot, sorted[at].Id);
            BinaryPrimitives.WriteInt32LittleEndian(slot[4..], sorted[at].Parent);
            BinaryPrimitives.WriteInt64LittleEndian(slot[8..], sorted[at].Modified);
            BinaryPrimitives.WriteInt64LittleEndian(slot[16..], sorted[at].Checksum);
            BinaryPrimitives.WriteInt32LittleEndian(slot[24..], sorted[at].Entry);
        }
        return bytes;
    }

    /// <summary>Zero-copy view over a saved listing's bytes, validated to have strictly ascending ids and entries within
    /// <paramref name="entries"/>; null when corrupt, unsorted, duplicated, or out of range (K22).</summary>
    public static SqlListingView? View(ReadOnlyMemory<byte> bytes, int entries)
    {
        var span = bytes.Span;
        if (span.Length < 5 || span[0] != Version) return null;
        var count = BinaryPrimitives.ReadInt32LittleEndian(span[1..]);
        if (count < 0 || count > MostRows || span.Length != BytesFor(count)) return null;
        var prevId = 0;
        for (var at = 0; at < count; at++)
        {
            var slot = span.Slice(5 + at * RowBytes, RowBytes);
            var id = BinaryPrimitives.ReadInt32LittleEndian(slot);
            var entry = BinaryPrimitives.ReadInt32LittleEndian(slot[24..]);
            if (entry < -1 || entry >= entries || (at > 0 && id <= prevId)) return null;
            prevId = id;
        }
        return new SqlListingView(bytes, count);
    }
}

/// <summary>
/// What a selective re-read reads and keeps (<see cref="Of"/>): an object changed when it is new, gone, or its date or checksum
/// differs; a changed child (a trigger, key or constraint) changes its parent; each changed top-level object is read again with
/// every child the listing gives it now, and every other saved object is kept as it was.
/// </summary>
internal sealed record SqlReloadPlan(HashSet<int> Units, HashSet<int> Reread, IReadOnlyList<SqlListingRow> CurrentRows, int Changed, bool Overflow = false)
{
    /// <summary>Whether reading <see cref="Reread"/> costs little enough against a whole read of <paramref name="objects"/>.</summary>
    public bool Worth(int objects) => !Overflow && Reread.Count <= MostReread && Reread.Count <= Math.Max(MinShare, objects / 4);

    /// <summary>The most ids one selective re-read names (its JSON parameter stays a few hundred KB).</summary>
    public const int MostReread = 20_000;
    /// <summary>A database this small is read selectively whatever share of it changed.</summary>
    public const int MinShare = 256;

    /// <summary>Whether the saved object <paramref name="id"/> is kept as it was: the listing still has it, and it is not read again.</summary>
    public bool Keeps(int id) => BinarySearch(CurrentRows, id) >= 0 && !Reread.Contains(id);

    /// <summary>Direct two-pointer merge of the two sorted listings (K22), stopping as soon as <see cref="Units"/> passes
    /// <see cref="MostReread"/>, followed by one pass over <paramref name="current"/> adding changed units' children to
    /// <see cref="Reread"/>.</summary>
    public static SqlReloadPlan Of(SqlListingView saved, IReadOnlyList<SqlListingRow> current)
    {
        var sortedCurrent = EnsureSorted(current);
        var units = new HashSet<int>();
        var changed = 0;
        void Change(SqlListingRow row) => units.Add(row.Parent != 0 ? row.Parent : row.Id);
        int s = 0, c = 0;
        while (s < saved.Count || c < sortedCurrent.Count)
        {
            if (s < saved.Count && c < sortedCurrent.Count)
            {
                var sRow = saved[s];
                var cRow = sortedCurrent[c];
                if (sRow.Id == cRow.Id)
                {
                    if (!sRow.Same(cRow))
                    {
                        changed++;
                        Change(cRow);
                        Change(sRow);
                    }
                    s++;
                    c++;
                }
                else if (cRow.Id < sRow.Id)
                {
                    changed++;
                    Change(cRow);
                    c++;
                }
                else
                {
                    changed++;
                    Change(sRow);
                    s++;
                }
            }
            else if (c < sortedCurrent.Count)
            {
                changed++;
                Change(sortedCurrent[c++]);
            }
            else
            {
                changed++;
                Change(saved[s++]);
            }
            if (units.Count > MostReread)
                return new(units, new HashSet<int>(units), sortedCurrent, changed, Overflow: true);
        }
        return new(units, Children(units, sortedCurrent), sortedCurrent, changed);
    }

    private static IReadOnlyList<SqlListingRow> EnsureSorted(IReadOnlyList<SqlListingRow> rows)
    {
        for (var i = 1; i < rows.Count; i++)
            if (rows[i].Id < rows[i - 1].Id) return rows.OrderBy(row => row.Id).ToArray();
        return rows;
    }

    /// <summary>The index of the row with <paramref name="id"/> in a listing in id order, or a negative number when it has none.</summary>
    internal static int BinarySearch(IReadOnlyList<SqlListingRow> rows, int id)
    {
        int low = 0, high = rows.Count - 1;
        while (low <= high)
        {
            var middle = low + (high - low) / 2;
            var at = rows[middle].Id;
            if (at == id) return middle;
            if (at < id) low = middle + 1;
            else high = middle - 1;
        }
        return -1;
    }

    /// <summary>The units with every child the listing gives them now.</summary>
    private static HashSet<int> Children(HashSet<int> units, IReadOnlyList<SqlListingRow> current)
    {
        var reread = new HashSet<int>(units);
        foreach (var row in current)
            if (row.Parent != 0 && units.Contains(row.Parent)) reread.Add(row.Id);
        return reread;
    }

    /// <summary>
    /// The plan with the objects whose visibility follows one it reads again: <paramref name="related"/>, what the server
    /// reports (<see cref="ObjectSearchSql.Related"/>: the tables whose foreign keys reference a re-read table, the history tables
    /// of re-read current tables), and the saved history tables that <paramref name="table"/> shows below a re-read table, which the
    /// server no longer reports once a table's history was dropped or swapped. Each joins the units, and <see cref="Reread"/> is
    /// derived again, so an added table's children are read again too (check <see cref="Worth"/> again).
    /// </summary>
    public SqlReloadPlan Widen(IEnumerable<int> related, SqlListingView saved, ObjectTable table, IReadOnlyList<SqlListingRow> current)
    {
        var sortedCurrent = ReferenceEquals(current, CurrentRows) ? CurrentRows : EnsureSorted(current);
        var units = new HashSet<int>(Units);
        // The related ids' parents, found by binary search: the listing is in id order, so nothing the size of the database is built.
        foreach (var id in related)
        {
            var at = BinarySearch(sortedCurrent, id);
            units.Add(at >= 0 && sortedCurrent[at].Parent != 0 ? sortedCurrent[at].Parent : id);
        }
        // Saved history tables shown below a re-read table: an entry's id only for the entries some saved row is shown below.
        List<(int Id, int Via)>? shown = null;
        for (var i = 0; i < saved.Count; i++)
        {
            var row = saved[i];
            if (row.Entry >= 0 && row.Entry < table.Count && table.Via(row.Entry) is var via and >= 0) (shown ??= []).Add((row.Id, via));
        }
        if (shown is not null)
        {
            var below = new Dictionary<int, int>(shown.Count);
            foreach (var (_, via) in shown) below[via] = 0;
            for (var i = 0; i < saved.Count; i++)
            {
                var row = saved[i];
                if (row.Entry >= 0 && below.ContainsKey(row.Entry)) below[row.Entry] = row.Id;
            }
            foreach (var (id, via) in shown)
                if (below.TryGetValue(via, out var shownBelow) && shownBelow != 0 && Reread.Contains(shownBelow)) units.Add(id);
        }
        return units.Count == Units.Count ? this : this with { Units = units, Reread = Children(units, sortedCurrent), CurrentRows = sortedCurrent };
    }
}
