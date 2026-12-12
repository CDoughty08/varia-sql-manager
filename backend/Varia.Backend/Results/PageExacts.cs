namespace Varia.Backend.Results;

/// <summary>Exact float and real cells that the page's display text cannot reproduce. Keep infrequent exceptions
/// in row/column order. For a column with enough exceptions, use one double per row and a presence bitmap so
/// every bit pattern (including NaN and negative zero) remains a possible value.</summary>
internal readonly struct PageExacts
{
    // All dense columns share the same three arrays, even on a page with thousands of columns.
    private sealed class DenseColumns(int rows, int[] slots, int count)
    {
        private readonly double[] values = new double[rows * count];
        private readonly ulong[] present = new ulong[Words(rows) * count];

        private static int Words(int rows) => (rows + 63) / 64;
        public static int ColumnBytes(int rows) => 8 * (rows + Words(rows));
        public static int Overhead(int columns) => 48 + 3 * 24 + ((4 * columns + 7) & ~7);

        public int Slot(int column) => (uint)column < (uint)slots.Length ? slots[column] : -1;

        public void Set(int slot, int row, double value)
        {
            present[slot * Words(rows) + (row >> 6)] |= 1UL << (row & 63);
            values[slot * rows + row] = value;
        }

        public bool TryGet(int slot, int row, out double value)
        {
            if ((uint)row < (uint)rows && (present[slot * Words(rows) + (row >> 6)] & (1UL << (row & 63))) != 0)
            {
                value = values[slot * rows + row];
                return true;
            }
            value = 0;
            return false;
        }
    }

    private readonly ExactValue[]? sparse;
    private readonly DenseColumns? dense;
    public int Count { get; }
    // Even a full 4096 by 4096 page of sparse entries fits in an int.
    public int Bytes { get; }

    private static int SparseBytes(int count) => count == 0 ? 0 : 24 + count * PageLengths.ExactBytes;

    public PageExacts(ReadOnlySpan<ExactValue> entries, int rows, int columns)
    {
        Count = entries.Length;
        if (entries.IsEmpty) return;
        var perColumn = DenseColumns.ColumnBytes(rows);
        var mapBytes = DenseColumns.Overhead(columns);
        var sparseBytes = SparseBytes(entries.Length);
        // For a single row the value and bitmap word alone already cost as much as a sparse entry.
        if (rows > 1 && sparseBytes > perColumn + mapBytes)
        {
            // Bounded by PageBuilder.MaxColumns. A narrow page needs no temporary heap allocation.
            var room = columns > 256 ? new int[columns] : null;
            Span<int> counts = room is null ? stackalloc int[columns] : room;
            counts.Clear();
            foreach (ref readonly var entry in entries) counts[entry.Column]++;
            var remaining = entries.Length;
            var denseBytes = mapBytes;
            var allDenseBytes = mapBytes;
            foreach (var count in counts)
            {
                if (count > 0) allDenseBytes += perColumn;
                if (count * PageLengths.ExactBytes <= perColumn) continue;
                remaining -= count;
                denseBytes += perColumn;
            }
            // Converting the last sparse column(s) also saves the shared array header.
            var mixedBytes = denseBytes + SparseBytes(remaining);
            var allDense = allDenseBytes <= mixedBytes;
            var best = Math.Min(allDenseBytes, mixedBytes);
            if (best < sparseBytes)
            {
                var slots = room ?? new int[columns];
                var used = 0;
                for (var column = 0; column < columns; column++)
                {
                    var count = counts[column];
                    slots[column] = count > 0 && (allDense || count * PageLengths.ExactBytes > perColumn) ? used++ : -1;
                }
                dense = new DenseColumns(rows, slots, used);
                sparse = allDense ? [] : new ExactValue[remaining];
                var next = 0;
                foreach (ref readonly var entry in entries)
                {
                    var slot = slots[entry.Column];
                    if (slot >= 0) dense.Set(slot, entry.Row, entry.Value);
                    else sparse[next++] = entry;
                }
                Bytes = best;
                return;
            }
        }
        sparse = entries.ToArray();
        Bytes = sparseBytes;
    }

    public bool TryGet(int row, int column, out double value)
    {
        if (dense is not null && dense.Slot(column) is var slot and >= 0) return dense.TryGet(slot, row, out value);
        if (sparse is null) { value = 0; return false; }
        int low = 0, high = sparse.Length;
        while (low < high)
        {
            var middle = (low + high) >>> 1;
            var probe = sparse[middle];
            if (probe.Row < row || (probe.Row == row && probe.Column < column)) low = middle + 1;
            else high = middle;
        }
        if (low < sparse.Length && sparse[low].Row == row && sparse[low].Column == column)
        {
            value = sparse[low].Value;
            return true;
        }
        value = 0;
        return false;
    }
}
