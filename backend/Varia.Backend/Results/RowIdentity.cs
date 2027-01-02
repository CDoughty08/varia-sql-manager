using System.Buffers.Binary;
using System.Globalization;
using System.Text;

namespace Varia.Backend.Results;

/// <summary>How a result's rows are told apart (results.identify): by one column's value, or by every value in the row.</summary>
internal enum IdentityBy { Auto, Column, Row }

/// <summary>A result's row identities: one 53-bit number per row, a hash of the key column's value (Column ≥ 0) or of the
/// whole row (Column -1), equal for values SQL Server compares equal (CellHasher). The same value hashes the same in any
/// result, so the renderer's highlights find their rows again after a sort or a re-run. Unique says no two rows share an
/// identity. Its array is charged to the result's query budget and returned when it is replaced or its result released.</summary>
internal sealed class ResultIdentity(ResultSetBuffer set, int column, bool unique, bool approximate, long[] ids, long charged)
{
    public ResultSetBuffer Set { get; } = set;
    public int Column { get; } = column;
    public bool Unique { get; } = unique;
    /// <summary>An identity hashed a truncated value's stored prefix.</summary>
    public bool Approximate { get; } = approximate;
    /// <summary>Each base row's identity.</summary>
    public long[] Ids { get; } = ids;
    internal long Charged { get; } = charged;
    public long Rows => Ids.Length;
}

/// <summary>Builds row identities. Auto picks the first unique, NULL-free column among the likeliest keys (a name ending in
/// id, key or guid, then integer and uniqueidentifier columns, then other short character and date columns), checking at most
/// <see cref="MaxCandidates"/>, and falls back to the whole row.</summary>
internal static class RowIdentity
{
    public const int MaxCandidates = 16;
    /// <summary>Identities are masked to 53 bits, so JavaScript numbers hold them exactly.</summary>
    public const long Mask = (1L << 53) - 1;
    private const int CancelEvery = 1 << 12;

    /// <summary>Bytes the check for uniqueness holds while it runs (the identities again, spread into parts that are each
    /// sorted, and a set of the first rows'), on top of the one ids array every column Auto tries and the whole-row
    /// fallback fill.</summary>
    public static long WorkingBytes(long rows) => rows * 8 + Math.Min(rows, Probe) * 24;

    /// <summary>What the check for uniqueness holds, made once and used by every pass over a result.</summary>
    internal sealed class Working(int rows)
    {
        public readonly HashSet<long> Seen = new(Math.Min(rows, Probe));
        public readonly long[] Spread = new long[rows];
    }

    /// <summary>What results.identify answers (TOO_LARGE) when the budget has no room for its working memory or for the
    /// rooms a packed result is read through.</summary>
    public const string TooLarge = "There is not enough result memory to tell these rows apart. Close other results and try again.";

    /// <summary>Hashes each row's identity. A packed result is read fused (<see cref="PageRooms"/>): each worker unpacks the
    /// page it reads into a room of its own, so the result stays packed.</summary>
    public static (int Column, bool Unique, bool Approximate, long[] Ids) Build(ResultSetBuffer set, StoredPage[] pages, IdentityBy by, int column, CancellationToken token)
    {
        using var pin = set.Pin();
        using var rooms = PageRooms.Over(pages, set.Wires.Count, () => new RequestException("TOO_LARGE", TooLarge));
        long total = 0;
        foreach (var page in pages) total += page.Rows;
        if (total > Array.MaxLength) throw new RequestException("TOO_LARGE", "This result has too many rows to tell apart.");
        var rows = (int)total;
        var hasher = new CellHasher(set.Columns, set.Wires);
        if (set.Kind == "diff" && set.DiffInputs is { } inputs) return Entries(set, hasher, pages, inputs, rows, token, rooms);
        // One array and one working set serve every pass, so Auto's candidates and fallback hold no more than WorkingBytes and the ids.
        var ids = new long[rows];
        var working = new Working(rows);
        if (by == IdentityBy.Column)
        {
            var (unique, approximate) = Fill(hasher, pages, column, ids, stopEarly: false, token, working, rooms);
            return (column, unique, approximate, ids);
        }
        if (by == IdentityBy.Auto)
        {
            foreach (var candidate in Candidates(set.Columns, set.Wires).Take(MaxCandidates))
            {
                var (unique, approximate) = Fill(hasher, pages, candidate, ids, stopEarly: true, token, working, rooms);
                if (unique && !approximate) return (candidate, true, false, ids);
            }
        }
        var (rowsUnique, rowsApproximate) = Fill(hasher, pages, -1, ids, stopEarly: false, token, working, rooms);
        return (-1, rowsUnique, rowsApproximate, ids);
    }

    /// <summary>A diff's row identities (row and auto alike): each entry's (input result id, 1-based row) pairs for the sides
    /// it has, read from its leftRow and rightRow columns and ordered by input result id, not by old and new, so an entry
    /// keeps its identity through a layout switch or a swap of the same two inputs. Both halves of a changed entry share it.
    /// Unique counts entries: two adjacent rows sharing an identity are one entry's halves, not repeated rows.</summary>
    private static (int Column, bool Unique, bool Approximate, long[] Ids) Entries(ResultSetBuffer set, CellHasher hasher, StoredPage[] pages, (uint Left, uint Right) inputs, int rows,
        CancellationToken token, PageRooms? rooms)
    {
        int leftColumn = -1, rightColumn = -1;
        for (var c = 0; c < set.Columns.Count; c++)
        {
            if (set.Columns[c].Role == "leftRow") leftColumn = c;
            else if (set.Columns[c].Role == "rightRow") rightColumn = c;
        }
        if (leftColumn < 0 || rightColumn < 0) throw new InvalidOperationException("A diff has its row number columns.");
        var leftFirst = inputs.Left < inputs.Right;
        var ids = new long[rows];
        EachPage(hasher, pages, rows, token, (_, page, view) =>
        {
            var first = (int)page.FirstRow;
            for (var r = 0; r < page.Rows; r++)
            {
                long left = Number(view, leftColumn, r), right = Number(view, rightColumn, r);
                ids[first + r] = leftFirst ? EntryId(inputs.Left, left, inputs.Right, right) : EntryId(inputs.Right, right, inputs.Left, left);
            }
        }, rooms);
        token.ThrowIfCancellationRequested();
        // Equal identities side by side in stored order are halves; any other repeat (a hash collision) is not unique.
        long halves = 0;
        for (var i = 1; i < rows; i++) if (ids[i] == ids[i - 1]) halves++;
        var sorted = (long[])ids.Clone();
        Array.Sort(sorted);
        long repeats = 0;
        for (var i = 1; i < rows; i++) if (sorted[i] == sorted[i - 1]) repeats++;
        return (-1, repeats == halves, false, ids);
    }

    /// <summary>A 1-based row number cell (bigint text), or 0 for NULL.</summary>
    private static long Number(PageView view, int column, int row) =>
        !view.IsNull(column, row) && System.Buffers.Text.Utf8Parser.TryParse(view.Span(column, row), out long value, out _) ? value : 0;

    /// <summary>An entry's identity from its (input, row) pairs, the lower input id first; row 0 for a side it has none.</summary>
    internal static long EntryId(uint firstInput, long firstRow, uint secondInput, long secondRow)
    {
        static ulong Mix(ulong z)
        {
            z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9UL;
            z = (z ^ (z >> 27)) * 0x94d049bb133111ebUL;
            return z ^ (z >> 31);
        }
        var hash = Mix(((ulong)firstInput << 32) ^ secondInput);
        hash = Mix(hash ^ (ulong)firstRow);
        hash = Mix(hash ^ ((ulong)secondRow * 0x9e3779b97f4a7c15UL));
        return (long)hash & Mask;
    }

    /// <summary>The fewest rows a thread hashing a result reads; a smaller result is hashed on one.</summary>
    internal const int MinSlice = 1 << 15;
    /// <summary>Rows a column is tried on, on one thread, before all of them are hashed: most columns that are no key say
    /// so within these.</summary>
    internal const int Probe = 1 << 15;

    internal delegate void PageRead(CellHasher hasher, StoredPage page, PageView view);

    /// <summary>Reads the pages on several threads (one per <see cref="MinSlice"/> rows, up to the sort's threads), each
    /// thread with a hasher of its own. Each page is an item, so the threads move between this and other operations
    /// between pages; what a page writes is its own rows', so the order they are read in changes nothing. With
    /// <paramref name="rooms"/>, a packed page is unpacked into the thread's own room (fused), which goes back when the
    /// thread stops.</summary>
    internal static void EachPage(CellHasher hasher, StoredPage[] pages, long rows, CancellationToken token, PageRead read, PageRooms? rooms = null)
    {
        using var threads = ViewSorter.Gate.Take((int)Math.Clamp(Math.Min(rows / MinSlice, pages.Length), 1, ViewSorter.Workers));
        // The first thread to start uses the caller's hasher (results.identify reserves for no more), the others forks.
        var given = 0;
        threads.For(pages.Length, () => new Own(Interlocked.Exchange(ref given, 1) == 0 ? hasher : hasher.Fork(), new RoomReader(rooms, hasher.Count)),
            (index, own) => read(own.Hasher, pages[index], own.Reader.Read(pages[index])), token);
    }

    /// <summary>A thread's hasher and page reader; disposing it gives the reader's room back.</summary>
    private sealed class Own(CellHasher hasher, RoomReader reader) : IDisposable
    {
        public CellHasher Hasher { get; } = hasher;
        public RoomReader Reader { get; } = reader;
        public void Dispose() => Reader.Dispose();
    }

    /// <summary>Hashes each row's identity into <paramref name="ids"/> (column -1: the whole row), the pages in runs on
    /// several threads; whether they were all distinct (a key column also needs no NULL), and whether a truncated value was
    /// hashed. With <paramref name="stopEarly"/> it stops at a NULL, a truncated value or, among the first
    /// <see cref="Probe"/> rows, a repeat, leaving the array partly set: such a column is no key. With
    /// <paramref name="rooms"/>, packed pages are read fused.</summary>
    internal static (bool Unique, bool Approximate) Fill(CellHasher hasher, StoredPage[] pages, int column, long[] ids, bool stopEarly, CancellationToken token, Working? working = null,
        PageRooms? rooms = null)
    {
        working ??= new Working(ids.Length);
        if (stopEarly)
        {
            var unique = true;
            var approximate = false;
            var seen = working.Seen;
            seen.Clear();
            using var reader = new RoomReader(rooms, hasher.Count);
            var probed = 0;
            foreach (var page in pages)
            {
                token.ThrowIfCancellationRequested();
                var view = reader.Read(page);
                var first = (int)page.FirstRow;
                for (var r = 0; r < page.Rows && probed < Probe; r++, probed++)
                {
                    long id;
                    if (column < 0) id = hasher.Row(view, r, ref approximate);
                    else
                    {
                        if (view.IsNull(column, r)) unique = false;
                        if (view.IsTruncated(column, r)) approximate = true;
                        id = hasher.Cell(view, column, r);
                    }
                    id &= Mask;
                    ids[first + r] = id;
                    if (!seen.Add(id)) unique = false;
                    if (!unique || approximate) return (unique, approximate);
                }
                if (probed == Probe) break;
            }
            if (probed == ids.Length) return (true, false);
        }
        int nulls = 0, cut = 0, stop = 0;
        EachPage(hasher, pages, ids.Length, token, (own, page, view) =>
        {
            if (stopEarly && Volatile.Read(ref stop) != 0) return;
            var first = (int)page.FirstRow;
            bool isNull = false, inexact = false;
            for (var r = 0; r < page.Rows; r++)
            {
                long id;
                if (column < 0) id = own.Row(view, r, ref inexact);
                else
                {
                    if (view.IsNull(column, r)) isNull = true;
                    if (view.IsTruncated(column, r)) inexact = true;
                    id = own.Cell(view, column, r);
                }
                ids[first + r] = id & Mask;
            }
            if (isNull) Volatile.Write(ref nulls, 1);
            if (inexact) Volatile.Write(ref cut, 1);
            if (stopEarly && (isNull || inexact)) Volatile.Write(ref stop, 1);
        }, rooms);
        if (nulls != 0 || (stopEarly && cut != 0)) return (false, cut != 0);
        return (Distinct(ids, working.Spread, token), cut != 0);
    }

    /// <summary>Whether no two identities are equal. They are hashes, so their high bits spread them evenly over up to four
    /// parts a thread (more items than threads, so threads move between operations between parts); each part is sorted on
    /// its own, and equal ones end side by side.</summary>
    internal static bool Distinct(long[] ids, long[] spread, CancellationToken token)
    {
        if (ids.Length < 2) return true;
        var wanted = Math.Max(1, Math.Min(ViewSorter.Workers, ids.Length / MinSlice));
        var bits = 0;
        while (2 << bits <= 4 * wanted && ids.Length >> (bits + 1) >= MinSlice) bits++;
        var parts = 1 << bits;
        var shift = 53 - bits;
        var starts = new int[parts + 1];
        foreach (var id in ids) starts[(id >> shift) + 1]++;
        for (var part = 0; part < parts; part++) starts[part + 1] += starts[part];
        token.ThrowIfCancellationRequested();
        var places = starts.AsSpan(0, parts).ToArray();
        foreach (var id in ids) spread[places[id >> shift]++] = id;
        var repeated = 0;
        void Part(int part)
        {
            if (Volatile.Read(ref repeated) != 0) return;
            token.ThrowIfCancellationRequested();
            var span = spread.AsSpan(starts[part], starts[part + 1] - starts[part]);
            span.Sort();
            for (var i = 1; i < span.Length; i++)
                if (span[i] == span[i - 1]) { Volatile.Write(ref repeated, 1); return; }
        }
        // Taken only now: the passes above run on this thread alone, and threads held through them would sit idle.
        using (var threads = ViewSorter.Gate.Take(wanted)) threads.For(parts, Part);
        return repeated == 0;
    }

    /// <summary>The columns Auto tries, likeliest key first: names ending in id, key or guid, then integer and
    /// uniqueidentifier types, then character (up to 450 characters) and date types; never floats, binary, xml, json,
    /// large values or hidden columns.</summary>
    internal static IEnumerable<int> Candidates(IReadOnlyList<ResultColumn> columns, IReadOnlyList<WireKind> wires)
    {
        var ranked = new List<(int Rank, int Column)>();
        for (var c = 0; c < columns.Count; c++)
        {
            var column = columns[c];
            if (wires[c] == WireKind.Binary || ResultTextWriter.Hidden(column) || column.Role is not null) continue;
            var keyType = column.SortKind == ColumnTypes.Integer || ColumnTypes.IsGuid(column) || (column.SortKind == ColumnTypes.Decimal && !ColumnTypes.IsMoney(column));
            var other = ((column.SortKind == ColumnTypes.Text && !ColumnTypes.IsLargeText(column)) || ColumnTypes.IsTemporal(column))
                && (column.MaxLength is null or > 0 and <= 900);
            if (!keyType && !other) continue;
            var name = column.Name.Trim();
            var named = name.Equals("id", StringComparison.OrdinalIgnoreCase) || name.EndsWith("id", StringComparison.OrdinalIgnoreCase)
                || name.EndsWith("key", StringComparison.OrdinalIgnoreCase) || name.EndsWith("guid", StringComparison.OrdinalIgnoreCase);
            ranked.Add((named ? 0 : keyType ? 1 : 2, c));
        }
        return ranked.OrderBy(item => item.Rank).ThenBy(item => item.Column).Select(item => item.Column);
    }
}

/// <summary>Hashes cells so that values SQL Server compares equal hash equal: character columns by their collation's sort
/// key without trailing spaces (code points for _BIN and _BIN2), exact numerics by their numeric value, uniqueidentifier by
/// its 16 bytes, datetimeoffset by its UTC instant, every other type by its stored bytes. NULL and a cell that could not be
/// read hash alike. 64-bit FNV-1a, then a SplitMix64 finish; collisions are possible but vanishingly rare.</summary>
internal sealed class CellHasher
{
    internal enum Kind { Bytes, Collated, Trimmed, Exact, Float, Guid, Ticks, DateTime, Time }

    private readonly Kind[] kinds;
    private readonly (CompareInfo Info, CompareOptions Options)?[] cultures;
    private readonly ViewSorter.TextOrder[] textOrders;
    private readonly bool[] hidden;
    // Columns whose cells may keep an exact value beside their text (float and real).
    private readonly bool[] exacts;
    private readonly bool[] booleans;
    private char[] chars = new char[256];
    private byte[] sortKey = new byte[512];
    private const ulong Offset = 14695981039346656037UL, Prime = 1099511628211UL;
    private const ulong NullHash = 0x9e3779b97f4a7c15UL;

    private CellHasher(CellHasher other)
    {
        Count = other.Count;
        kinds = other.kinds;
        cultures = other.cultures;
        textOrders = other.textOrders;
        hidden = other.hidden;
        exacts = other.exacts;
        booleans = other.booleans;
    }

    /// <summary>A hasher of the same columns with buffers of its own, for another thread.</summary>
    public CellHasher Fork() => new(this);

    public CellHasher(IReadOnlyList<ResultColumn> columns, IReadOnlyList<WireKind> wires)
    {
        Count = columns.Count;
        kinds = new Kind[Count];
        cultures = new (CompareInfo, CompareOptions)?[Count];
        textOrders = new ViewSorter.TextOrder[Count];
        hidden = new bool[Count];
        exacts = new bool[Count];
        booleans = new bool[Count];
        for (var c = 0; c < Count; c++)
        {
            var column = columns[c];
            hidden[c] = ResultTextWriter.Hidden(column);
            exacts[c] = wires[c] != WireKind.Binary && ColumnTypes.HoldsExact(column);
            booleans[c] = column.SortKind == ColumnTypes.Boolean;
            if (wires[c] == WireKind.Binary) { kinds[c] = Kind.Bytes; continue; }
            if (column.Collation is not null && column.SortKind == ColumnTypes.Text)
            {
                cultures[c] = ViewSorter.Culture(column.Collation);
                textOrders[c] = ViewSorter.OrderFor(column);
                if (OperatingSystem.IsWindows() && cultures[c] is { } culture && !ViewSorter.UseWordSort(column))
                    cultures[c] = (culture.Info, culture.Options | CompareOptions.StringSort);
                kinds[c] = cultures[c] is null ? Kind.Trimmed : Kind.Collated;
                continue;
            }
            kinds[c] = ColumnTypes.IsExact(column) ? Kind.Exact
                : column.SortKind == ColumnTypes.Float ? Kind.Float
                : ColumnTypes.IsGuid(column) ? Kind.Guid
                : column.SortKind == ColumnTypes.Timestamp ? Kind.Ticks
                : column.SortKind is ColumnTypes.Date or ColumnTypes.DateTime ? Kind.DateTime
                : column.SortKind == ColumnTypes.Time ? Kind.Time
                : Kind.Bytes;
        }
    }

    public int Count { get; }

    /// <summary>How a column's cells hash.</summary>
    internal Kind KindOf(int column) => kinds[column];

    /// <summary>A character column, whose equal values may differ in case or trailing spaces (a diff's soft difference).</summary>
    public bool IsText(int column) => kinds[column] is Kind.Collated or Kind.Trimmed;

    /// <summary>Whether a column's cells are read with their exact values (float and real, by this hasher's types: a second
    /// result's columns take the first's).</summary>
    public bool ReadsExact(int column) => exacts[column];

    private const NumberStyles FloatStyles = NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint | NumberStyles.AllowExponent;

    /// <summary>Whether a non-NULL cell's characters count beyond its value, as <see cref="Same"/>'s <c>text</c> says: a
    /// character column's, an exact numeric cell with trailing spaces or that is not a number, or a float cell with trailing
    /// spaces or that is not a parseable number. Exact text compares such cells character for character.</summary>
    public bool Literal(int column, ReadOnlySpan<byte> cell)
    {
        if (IsText(column)) return true;
        if (kinds[column] == Kind.Exact)
        {
            var trimmed = ViewSorter.TrimEnd(cell);
            var normalized = booleans[column] ? ColumnTypes.BooleanNumber(trimmed) : trimmed;
            return trimmed.Length != cell.Length || !NumericParts(normalized, out _, out _, out _);
        }
        if (kinds[column] == Kind.Float)
        {
            var trimmed = ViewSorter.TrimEnd(cell);
            return trimmed.Length != cell.Length || !double.TryParse(trimmed, FloatStyles, CultureInfo.InvariantCulture, out _);
        }
        return false;
    }

    /// <summary>One cell's hash (not masked).</summary>
    public long Cell(PageView view, int column, int row) =>
        view.IsNull(column, row) ? (long)Finish(NullHash) : (long)Finish(HashCell(view, column, row, Offset));

    /// <summary>A cell's hash, and whether the cell is NULL or unreadable: what the diff compares per cell.</summary>
    public ulong CellValue(PageView view, int column, int row) =>
        view.IsNull(column, row) ? NullHash : Finish(HashCell(view, column, row, Offset));

    private ulong HashCell(PageView view, int column, int row, ulong hash) =>
        kinds[column] == Kind.Float
            ? Float(view, column, row, hash)
            : Value(view.Span(column, row), column, hash);

    /// <summary>Canonical IEEE-754 bits for float hashing and equality: -0.0 maps to +0.0 and every NaN maps to
    /// <see cref="double.NaN"/> so hash and equality stay in exact parity.</summary>
    internal static long CanonicalFloatBits(double value) =>
        BitConverter.DoubleToInt64Bits(value == 0d ? 0d : double.IsNaN(value) ? double.NaN : value);

    private static bool TryFloat(PageView view, int column, int row, bool readsExact, ReadOnlySpan<byte> trimmed, out long bits)
    {
        if (readsExact && view.TryExact(column, row, out var exact))
        {
            bits = CanonicalFloatBits(exact);
            return true;
        }
        if (double.TryParse(trimmed, FloatStyles, CultureInfo.InvariantCulture, out var parsed))
        {
            bits = CanonicalFloatBits(parsed);
            return true;
        }
        bits = 0;
        return false;
    }

    private ulong Float(PageView view, int column, int row, ulong hash)
    {
        var trimmed = ViewSorter.TrimEnd(view.Span(column, row));
        if (!TryFloat(view, column, row, exacts[column], trimmed, out var bits))
            return Bytes(Step(hash, (byte)'!'), trimmed);
        Span<byte> bytes = stackalloc byte[8];
        BinaryPrimitives.WriteInt64LittleEndian(bytes, bits);
        return Bytes(Step(hash, (byte)'#'), bytes);
    }

    /// <summary>Whether two non-NULL cells hold the same value by this column's rules (<paramref name="other"/> hashes its
    /// column the same way, and is another hasher, whose buffers it decodes into): what a diff checks rather than trusting
    /// two hashes, which can collide.</summary>
    public bool Same(PageView view, int column, int row, CellHasher other, PageView otherView, int otherColumn, int otherRow) =>
        Same(view, column, row, other, otherView, otherColumn, otherRow, out _);

    /// <summary>As above, and whether the two compared as text, whose equal values may still differ in characters (a diff's
    /// soft difference, or a change under Exact): a character column's, exact numerics either of which has trailing
    /// spaces or is not a number, or a float cell that is not a number (<see cref="Literal"/>).</summary>
    public bool Same(PageView view, int column, int row, CellHasher other, PageView otherView, int otherColumn, int otherRow, out bool text)
    {
        var a = view.Span(column, row);
        var b = otherView.Span(otherColumn, otherRow);
        text = IsText(column);
        switch (kinds[column])
        {
            case Kind.Collated:
            {
                var (info, options) = cultures[column]!.Value;
                var order = textOrders[column];
                if (OperatingSystem.IsWindows() || order == ViewSorter.TextOrder.SqlLatin)
                {
                    var left = ViewSorter.SortKey(info, options, Decode(ViewSorter.TrimEnd(a)), ref sortKey, order: order);
                    var right = ViewSorter.SortKey(info, options, other.Decode(ViewSorter.TrimEnd(b)), ref other.sortKey, order: order);
                    return sortKey.AsSpan(0, left).SequenceEqual(other.sortKey.AsSpan(0, right));
                }
                return info.Compare(Decode(ViewSorter.TrimEnd(a)), other.Decode(ViewSorter.TrimEnd(b)), options) == 0;
            }
            case Kind.Trimmed: return ViewSorter.TrimEnd(a).SequenceEqual(ViewSorter.TrimEnd(b));
            case Kind.Exact:
            {
                // A second result's text compares by the first's kind: trailing spaces never count (as in text) but are a
                // difference of characters, numbers compare by value, and text that is not a number only to the same text.
                var trimmedA = ViewSorter.TrimEnd(a);
                var trimmedB = ViewSorter.TrimEnd(b);
                text = trimmedA.Length != a.Length || trimmedB.Length != b.Length;
                var normA = booleans[column] ? ColumnTypes.BooleanNumber(trimmedA) : trimmedA;
                var normB = booleans[column] ? ColumnTypes.BooleanNumber(trimmedB) : trimmedB;
                if (!NumericParts(normA, out var negativeA, out var wholeA, out var fractionA) | !NumericParts(normB, out var negativeB, out var wholeB, out var fractionB))
                {
                    text = true;
                    return trimmedA.SequenceEqual(trimmedB);
                }
                return negativeA == negativeB && wholeA.SequenceEqual(wholeB) && fractionA.SequenceEqual(fractionB);
            }
            case Kind.Float:
            {
                var trimmedA = ViewSorter.TrimEnd(a);
                var trimmedB = ViewSorter.TrimEnd(b);
                text = trimmedA.Length != a.Length || trimmedB.Length != b.Length;
                var hasA = TryFloat(view, column, row, exacts[column], trimmedA, out var bitsA);
                var hasB = TryFloat(otherView, otherColumn, otherRow, other.exacts[otherColumn], trimmedB, out var bitsB);
                if (!hasA || !hasB)
                {
                    text = true;
                    return !hasA && !hasB && trimmedA.SequenceEqual(trimmedB);
                }
                return bitsA == bitsB;
            }
            case Kind.Guid:
                return Guid.TryParse(Decode(a[..Math.Min(a.Length, 40)]), out var x) && Guid.TryParse(other.Decode(b[..Math.Min(b.Length, 40)]), out var y) ? x == y : a.SequenceEqual(b);
            case Kind.Ticks:
                return Instant(a) is { } p && other.Instant(b) is { } q ? p == q : a.SequenceEqual(b);
            case Kind.DateTime:
            case Kind.Time:
            {
                var timeOnly = kinds[column] == Kind.Time;
                return UnzonedTicks(a, timeOnly) is { } ticksA && UnzonedTicks(b, timeOnly) is { } ticksB ? ticksA == ticksB : a.SequenceEqual(b);
            }
            default: return a.SequenceEqual(b);
        }
    }

    /// <summary>The whole row's hash: every visible column's value, in order, NULL apart from any value.</summary>
    public long Row(PageView view, int row, ref bool approximate)
    {
        var hash = Offset;
        for (var c = 0; c < Count; c++) if (!hidden[c]) hash = Column(view, c, row, hash, ref approximate);
        return (long)Finish(hash);
    }

    /// <summary>The hash of the given columns' values, in that order: a diff's whole-row identity over the shared columns,
    /// which hashes alike in both results when their values compare equal.</summary>
    public long Row(PageView view, int row, int[] columns, ref bool approximate)
    {
        var hash = Offset;
        foreach (var c in columns) hash = Column(view, c, row, hash, ref approximate);
        return (long)Finish(hash);
    }

    private ulong Column(PageView view, int c, int row, ulong hash, ref bool approximate)
    {
        if (view.IsNull(c, row)) hash = Step(hash, 0);
        else
        {
            if (view.IsTruncated(c, row)) approximate = true;
            hash = Step(hash, 1);
            hash = HashCell(view, c, row, hash);
        }
        return Step(hash, 0xff);
    }

    private ulong Value(ReadOnlySpan<byte> cell, int column, ulong hash)
    {
        switch (kinds[column])
        {
            case Kind.Collated:
            {
                var (info, options) = cultures[column]!.Value;
                var text = Decode(ViewSorter.TrimEnd(cell));
                var written = ViewSorter.SortKey(info, options, text, ref sortKey, order: textOrders[column]);
                return Bytes(hash, sortKey.AsSpan(0, written));
            }
            case Kind.Trimmed: return Bytes(hash, ViewSorter.TrimEnd(cell));
            case Kind.Exact: return Numeric(hash, cell, booleans[column]);
            case Kind.Guid:
            {
                Span<byte> bytes = stackalloc byte[16];
                var text = Decode(cell[..Math.Min(cell.Length, 40)]);
                if (!Guid.TryParse(text, out var value)) return Bytes(hash, cell);
                value.TryWriteBytes(bytes);
                return Bytes(hash, bytes);
            }
            case Kind.Ticks:
            {
                if (Instant(cell) is not { } ticks) return Bytes(Step(hash, (byte)'!'), cell);
                Span<byte> bytes = stackalloc byte[8];
                BinaryPrimitives.WriteInt64LittleEndian(bytes, ticks);
                return Bytes(Step(hash, (byte)'#'), bytes);
            }
            case Kind.DateTime:
            case Kind.Time:
            {
                if (UnzonedTicks(cell, kinds[column] == Kind.Time) is not { } ticks) return Bytes(Step(hash, (byte)'!'), cell);
                Span<byte> bytes = stackalloc byte[8];
                BinaryPrimitives.WriteInt64LittleEndian(bytes, ticks);
                return Bytes(Step(hash, (byte)'#'), bytes);
            }
            default: return Bytes(hash, cell);
        }
    }

    /// <summary>An exact numeric's digits without a sign on zero, leading zeros or trailing fractional zeros, so 1.50, 01.5
    /// and 1.5 hash alike. Trailing spaces never count, as in text; other text that is not a number hashes by its bytes
    /// behind a mark, apart from every number, so cells hash alike exactly when <see cref="Same"/> calls them equal.</summary>
    private static ulong Numeric(ulong hash, ReadOnlySpan<byte> text, bool boolean)
    {
        text = ViewSorter.TrimEnd(text);
        var normalized = boolean ? ColumnTypes.BooleanNumber(text) : text;
        if (!NumericParts(normalized, out var negative, out var whole, out var fraction)) return Bytes(Step(hash, (byte)'!'), text);
        if (negative) hash = Step(hash, (byte)'-');
        hash = Bytes(hash, whole);
        if (!fraction.IsEmpty) { hash = Step(hash, (byte)'.'); hash = Bytes(hash, fraction); }
        return hash;
    }

    /// <summary>Whether the text is an exact numeric (an optional minus, digits and an optional point, at least one digit, no
    /// spaces), and if so whether it is negative (never zero), its whole digits without leading zeros and its fraction
    /// without trailing ones. A second result's text column compares by the first's kind, so its cells may be anything.</summary>
    internal static bool NumericParts(ReadOnlySpan<byte> text, out bool negative, out ReadOnlySpan<byte> whole, out ReadOnlySpan<byte> fraction)
    {
        negative = text.Length > 0 && text[0] == (byte)'-';
        if (negative) text = text[1..];
        var point = text.IndexOf((byte)'.');
        whole = point < 0 ? text : text[..point];
        fraction = point < 0 ? [] : text[(point + 1)..];
        if (whole.IsEmpty && fraction.IsEmpty || whole.ContainsAnyExceptInRange((byte)'0', (byte)'9') || fraction.ContainsAnyExceptInRange((byte)'0', (byte)'9'))
        {
            negative = false;
            return false;
        }
        whole = whole.TrimStart((byte)'0');
        fraction = fraction.TrimEnd((byte)'0');
        negative = negative && !(whole.IsEmpty && fraction.IsEmpty);
        return true;
    }

    private long? Instant(ReadOnlySpan<byte> cell)
    {
        if (ViewSorter.UtcTicks(cell) is { } fast) return fast;
        var text = Decode(cell[..Math.Min(cell.Length, 64)]).Trim();
        // Never assume TimeZoneInfo.Local for unzoned dates or datetimes (e.g. SQL Server date/datetime2 diffed against BigQuery TIMESTAMP).
        if (!ViewSorter.HasExplicitZone(text)) return null;
        return DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out var value) ? value.UtcTicks : null;
    }

    private static long? UnzonedTicks(ReadOnlySpan<byte> cell, bool timeOnly) =>
        ViewSorter.TryInstant(cell, out var ticks, out _, out var dated, out var zoned) && !zoned && dated != timeOnly ? ticks : null;

    private ReadOnlySpan<char> Decode(ReadOnlySpan<byte> utf8)
    {
        if (chars.Length < utf8.Length) chars = new char[Math.Max(utf8.Length, 2 * chars.Length)];
        return chars.AsSpan(0, Encoding.UTF8.GetChars(utf8, chars));
    }

    private static ulong Step(ulong hash, byte value) => (hash ^ value) * Prime;

    private static ulong Bytes(ulong hash, ReadOnlySpan<byte> bytes)
    {
        foreach (var b in bytes) hash = (hash ^ b) * Prime;
        // The length closes the value, so adjacent values cannot run together.
        return Step(Step(hash, (byte)bytes.Length), (byte)(bytes.Length >> 8));
    }

    private static ulong Finish(ulong x)
    {
        x ^= x >> 30; x *= 0xbf58476d1ce4e5b9UL;
        x ^= x >> 27; x *= 0x94d049bb133111ebUL;
        return x ^ (x >> 31);
    }
}

/// <summary>Finds rows by identity (results.findRows): each position, in a view's order or the result's own, whose row's
/// identity is one of the asked ones.</summary>
internal static class IdentityMatches
{
    public static (List<long> Positions, List<int> Marks, bool Truncated) Find(ResultIdentity identity, ResultView? view, long[] ids, int maxMatches, CancellationToken token)
    {
        var wanted = new Dictionary<long, int>(ids.Length);
        for (var i = 0; i < ids.Length; i++) wanted.TryAdd(ids[i], i);
        var positions = new List<long>();
        var marks = new List<int>();
        var source = identity.Ids;
        var count = view?.Rows ?? source.LongLength;
        for (long p = 0; p < count; p++)
        {
            if ((p & 0xffff) == 0) token.ThrowIfCancellationRequested();
            var row = view is null ? p : view.Order[p];
            if (row >= source.Length || !wanted.TryGetValue(source[row], out var mark)) continue;
            if (positions.Count == maxMatches) return (positions, marks, true);
            positions.Add(p);
            marks.Add(mark);
        }
        return (positions, marks, false);
    }
}
