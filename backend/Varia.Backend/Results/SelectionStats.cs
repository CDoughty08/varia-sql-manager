using System.Diagnostics;
using System.Globalization;
using System.Numerics;
using Varia.Backend.Protocol;

namespace Varia.Backend.Results;

/// <summary>results.selectionStats: live Excel-style selection summary over 1 to 64 selection parts of a stored
/// result or its view (ViewId). Computes Cells, Non-NULL, Distinct (exact up to <see cref="ExactDistinct"/>, HyperLogLog
/// estimate past it, hashing bounded digests of at most <see cref="DigestMaxBytes"/> for large LOBs), and when numeric
/// cells are selected, exact arbitrary-precision scaled decimal <see cref="BigInteger"/> Sum/Avg/Min/Max for integer and
/// decimal columns (and finite IEEE-754 double when float columns participate, tracking <see cref="NaN"/>/<see cref="Infinity"/>
/// separately in NonFinite). Hidden suffix columns are excluded cleanly. Honors a 500 ms wall-clock budget, a cell scan cap
/// (<see cref="DefaultMaxScanCells"/>), and request/result cancellation.</summary>
internal static class SelectionStats
{
    public const int MaxParts = 64;
    public const int DefaultMaxScanCells = 1_000_000;
    public const int ExactDistinct = ColumnProfiler.ExactDistinct;
    public const int DigestMaxBytes = 4_096;
    public const int BudgetMs = 500;
    private const int CancelEvery = 1024;
    private const int RegisterBits = 14;
    private const int Registers = 1 << RegisterBits;
    private static readonly BigInteger[] TenPow = BuildPowers();

    internal sealed class SelectionStatsTooLargeException() : Exception("There is not enough result memory to summarize this selection.");

    private enum NumericKind : byte { None, Exact, Float, Real }

    private static BigInteger[] BuildPowers()
    {
        var arr = new BigInteger[40];
        arr[0] = BigInteger.One;
        for (var i = 1; i < arr.Length; i++) arr[i] = arr[i - 1] * 10;
        return arr;
    }

    private static BigInteger Pow10(int exp) => exp < TenPow.Length ? TenPow[exp] : BigInteger.Pow(10, exp);

    /// <summary>Base fixed working memory reserved upfront before entering <see cref="Compute"/>; per-cell distinct
    /// and view mapping buffers are reserved once via <paramref name="reserve"/> inside <see cref="Compute"/>.</summary>
    public static long WorkingBytes(int partsCount) => 8_192 + partsCount * 128L;

    public static ResultsSelectionStatsResult Compute(
        ResultSetBuffer set,
        StoredPage[] pages,
        ResultView? view,
        CopyPartArgs[] parts,
        bool rotated,
        int maxScanCells,
        Func<long, bool> reserve,
        CancellationToken token,
        TimeSpan? budget = null)
    {
        token.ThrowIfCancellationRequested();
        var sw = Stopwatch.StartNew();
        using var pin = set.Pin();
        var deadline = budget ?? TimeSpan.FromMilliseconds(BudgetMs);
        long baseRows = 0;
        foreach (var page in pages) baseRows += page.Rows;
        var rowLimit = view is not null ? view.Rows : baseRows;
        if (rotated) rowLimit = Math.Min(rowLimit, ResultTextWriter.MaxTransposedRows);
        var colCount = set.Columns.Count;
        if (rowLimit <= 0 || colCount == 0 || parts.Length == 0)
            return new ResultsSelectionStatsResult(0, 0, 0, 0, true, 0);

        // Step 1: Normalize each part's clamped row intervals and non-hidden columns.
        var activeRows = new List<(long First, long Last)[]>(parts.Length);
        var activeCols = new List<int[]>(parts.Length);
        for (var p = 0; p < parts.Length; p++)
        {
            token.ThrowIfCancellationRequested();
            var part = parts[p];
            var rows = NormalizeRows(part.Rows, rowLimit);
            if (rows.Length == 0) continue;
            var cols = NormalizeColumns(part.Columns, set.Columns);
            if (cols.Length == 0) continue;
            activeRows.Add(rows);
            activeCols.Add(cols);
        }
        if (activeRows.Count == 0)
            return new ResultsSelectionStatsResult(0, 0, 0, 0, true, 0);

        // Step 2: Sweep elementary non-overlapping row slabs so overlapping multi-selections never double-count.
        var slabs = BuildSlabs(activeRows);
        var maskCols = new Dictionary<ulong, int[]>();
        long totalCells = 0;
        var targetRows = 0;
        var tailColumns = 0;
        foreach (var slab in slabs)
        {
            token.ThrowIfCancellationRequested();
            if (!maskCols.TryGetValue(slab.Mask, out var cols))
            {
                cols = UnionColumns(slab.Mask, activeCols, colCount);
                maskCols[slab.Mask] = cols;
            }
            var len = slab.Last - slab.First + 1;
            if (view is not null && totalCells < maxScanCells)
            {
                var take = Math.Min(len * cols.Length, maxScanCells - totalCells);
                targetRows += (int)((take + cols.Length - 1) / cols.Length);
                tailColumns = (int)(take % cols.Length);
            }
            totalCells += len * cols.Length;
        }
        if (totalCells == 0)
            return new ResultsSelectionStatsResult(0, 0, 0, 0, true, 0);

        // Uniform selections keep just membership. Selecting every base row in a permutation needs no map.
        // Sparse or mixed selections store one packed (base row, slab index) per row in the scanned prefix.
        var uniform = view is not null && maskCols.Count == 1 && tailColumns == 0;
        var allRows = uniform && targetRows == baseRows;
        var bitmap = uniform && !allRows && baseRows <= 8L * targetRows;
        var state = new Accumulator(totalCells);
        if (state.Expired(token, sw, deadline)) return state.ToResult();
        var stepCells = Math.Min(totalCells, maxScanCells);
        var dynamicBytes = 24L * Math.Min(stepCells, ExactDistinct) + (stepCells > ExactDistinct ? Registers : 0);
        if (view is not null && !allRows) dynamicBytes += bitmap ? RowBitmap.Bytes(baseRows) : sizeof(long) * (long)targetRows;
        if (dynamicBytes > 0 && !reserve(dynamicBytes)) throw new SelectionStatsTooLargeException();

        var numKinds = new NumericKind[colCount];
        var isText = new bool[colCount];
        for (var c = 0; c < colCount; c++)
        {
            var col = set.Columns[c];
            var wire = set.Wires[c];
            if (wire == WireKind.Binary || ResultTextWriter.Hidden(col)) continue;
            numKinds[c] = ClassifyNumeric(col);
            isText[c] = ViewSorter.IsText(col) || (col.SortKind is null && ColumnTypes.SortKindOf(col.DataType) is ColumnTypes.Text or ColumnTypes.Json);
        }

        RowBitmap? selected = null;
        long[]? targets = null;
        var tailRow = -1;
        if (view is not null && !allRows)
        {
            if (bitmap) selected = new RowBitmap(baseRows);
            else targets = new long[targetRows];
            var at = 0;
            for (var i = 0; i < slabs.Count && at < targetRows; i++)
            {
                var slab = slabs[i];
                for (var v = slab.First; v <= slab.Last && at < targetRows; v++, at++)
                {
                    if ((at & (CancelEvery - 1)) == 0 && state.Expired(token, sw, deadline)) return state.ToResult();
                    var row = view.Order[v];
                    if (selected is not null) selected.Add(row);
                    else targets![at] = (long)row << 32 | (uint)i;
                }
            }
            if (targets is not null)
            {
                // When the cap bisects a row, it is the last row in view order, even if read first in base order.
                if (tailColumns != 0) tailRow = (int)(targets[^1] >> 32);
                if (state.Expired(token, sw, deadline)) return state.ToResult();
                Array.Sort(targets);
            }
        }
        if (state.Expired(token, sw, deadline)) return state.ToResult();
        using var rooms = PageRooms.Over(pages, colCount, () => new SelectionStatsTooLargeException());
        using var room = rooms?.Rent();
        var scratch = room?.Layout ?? new int[PageView.ScratchLength(colCount)];

        if (targets is null)
        {
            if (view is not null) slabs = [new Slab(0, baseRows - 1, slabs[0].Mask)];
            ScanBase(set, pages, slabs, maskCols, numKinds, isText, maxScanCells, deadline, sw, token, room, scratch, selected, ref state);
        }
        else
            ScanView(set, pages, targets, tailRow, tailColumns, slabs, maskCols, numKinds, isText, deadline, sw, token, room, scratch, ref state);

        return state.ToResult();
    }

    private static NumericKind ClassifyNumeric(ResultColumn col)
    {
        if (col.SortKind is ColumnTypes.Integer or ColumnTypes.Decimal) return NumericKind.Exact;
        if (col.SortKind == ColumnTypes.Float) return ColumnTypes.BaseName(col.DataType) == "real" ? NumericKind.Real : NumericKind.Float;
        if (col.SortKind is not null) return NumericKind.None;
        var baseName = ColumnTypes.BaseName(col.DataType);
        return baseName switch
        {
            "tinyint" or "smallint" or "int" or "bigint" or "int64" or "integer"
                or "decimal" or "numeric" or "money" or "smallmoney" or "bignumeric" or "bigdecimal" => NumericKind.Exact,
            "real" => NumericKind.Real,
            "float" or "float64" => NumericKind.Float,
            _ => NumericKind.None
        };
    }

    private static (long First, long Last)[] NormalizeRows(long[][] raw, long limit)
    {
        var list = new List<(long First, long Last)>(raw.Length);
        foreach (var range in raw)
        {
            if (range.Length != 2 || range[0] > range[1] || range[0] >= limit) continue;
            var first = Math.Max(0L, range[0]);
            var last = Math.Min(limit - 1, range[1]);
            if (first <= last) list.Add((first, last));
        }
        if (list.Count <= 1) return [.. list];
        list.Sort((a, b) => a.First.CompareTo(b.First));
        var merged = new List<(long First, long Last)>(list.Count) { list[0] };
        for (var i = 1; i < list.Count; i++)
        {
            var cur = list[i];
            var tail = merged[^1];
            if (cur.First <= tail.Last + 1) merged[^1] = (tail.First, Math.Max(tail.Last, cur.Last));
            else merged.Add(cur);
        }
        return [.. merged];
    }

    private static int[] NormalizeColumns(int[][] raw, IReadOnlyList<ResultColumn> columns)
    {
        var seen = new List<int>();
        foreach (var range in raw)
        {
            if (range.Length != 2 || range[0] > range[1]) continue;
            var first = Math.Max(0, range[0]);
            var last = Math.Min(columns.Count - 1, range[1]);
            for (var c = first; c <= last; c++)
                if (!ResultTextWriter.Hidden(columns[c]))
                    seen.Add(c);
        }
        if (seen.Count <= 1) return [.. seen];
        seen.Sort();
        var write = 1;
        for (var i = 1; i < seen.Count; i++)
            if (seen[i] != seen[write - 1])
                seen[write++] = seen[i];
        return [.. seen.GetRange(0, write)];
    }

    private readonly record struct Slab(long First, long Last, ulong Mask);

    private static List<Slab> BuildSlabs(List<(long First, long Last)[]> partRows)
    {
        var points = new List<long>(partRows.Count * 4);
        foreach (var ranges in partRows)
            foreach (var (first, last) in ranges)
            {
                points.Add(first);
                points.Add(last + 1);
            }
        points.Sort();
        var slabs = new List<Slab>();
        for (var i = 0; i < points.Count - 1; i++)
        {
            var a = points[i];
            var b = points[i + 1] - 1;
            if (a > b) continue;
            ulong mask = 0;
            for (var p = 0; p < partRows.Count; p++)
                if (Contains(partRows[p], a))
                    mask |= 1UL << p;
            if (mask != 0)
            {
                if (slabs.Count > 0 && slabs[^1].Mask == mask && slabs[^1].Last + 1 == a)
                    slabs[^1] = new Slab(slabs[^1].First, b, mask);
                else
                    slabs.Add(new Slab(a, b, mask));
            }
        }
        return slabs;
    }

    private static bool Contains((long First, long Last)[] sorted, long value)
    {
        int lo = 0, hi = sorted.Length - 1;
        while (lo <= hi)
        {
            var mid = (lo + hi) >> 1;
            if (value < sorted[mid].First) hi = mid - 1;
            else if (value > sorted[mid].Last) lo = mid + 1;
            else return true;
        }
        return false;
    }

    private static int[] UnionColumns(ulong mask, List<int[]> partCols, int colCount)
    {
        if (BitOperations.PopCount(mask) == 1)
            return partCols[BitOperations.TrailingZeroCount(mask)];
        var included = new bool[colCount];
        var count = 0;
        for (var m = mask; m != 0; m &= m - 1)
        {
            var cols = partCols[BitOperations.TrailingZeroCount(m)];
            foreach (var c in cols)
                if (!included[c]) { included[c] = true; count++; }
        }
        var result = new int[count];
        var at = 0;
        for (var c = 0; c < colCount; c++)
            if (included[c]) result[at++] = c;
        return result;
    }

    private static void ScanBase(
        ResultSetBuffer set,
        StoredPage[] pages,
        List<Slab> slabs,
        Dictionary<ulong, int[]> maskCols,
        NumericKind[] numKinds,
        bool[] isText,
        int maxScanCells,
        TimeSpan deadline,
        Stopwatch sw,
        CancellationToken token,
        PageRoom? room,
        int[] scratch,
        RowBitmap? selected,
        ref Accumulator state)
    {
        var slabIdx = 0;
        var pageIdx = 0;
        var colCount = set.Columns.Count;
        long checkAt = CancelEvery;

        var targetCells = Math.Min(state.TotalCells, maxScanCells);
        while (slabIdx < slabs.Count && pageIdx < pages.Length)
        {
            if (state.Expired(token, sw, deadline)) return;
            var slab = slabs[slabIdx];
            var page = pages[pageIdx];
            var pageEnd = page.FirstRow + page.Rows - 1;
            if (pageEnd < slab.First || (selected is not null && !selected.Intersects(page))) { pageIdx++; continue; }
            if (page.FirstRow > slab.Last) { slabIdx++; continue; }

            var parsed = PageView.Parse(Body(set, page, room), colCount, scratch).With(page.Lengths);
            while (slabIdx < slabs.Count)
            {
                slab = slabs[slabIdx];
                if (slab.First > pageEnd) break;
                var startRow = Math.Max(page.FirstRow, slab.First);
                var endRow = Math.Min(pageEnd, slab.Last);
                var cols = maskCols[slab.Mask];
                for (var row = startRow; row <= endRow; row++)
                {
                    if (selected is not null && !selected.Contains(row)) continue;
                    var r = (int)(row - page.FirstRow);
                    for (var ci = 0; ci < cols.Length; ci++)
                    {
                        if (state.ScannedCells >= checkAt)
                        {
                            if (state.Expired(token, sw, deadline)) return;
                            checkAt = state.ScannedCells + CancelEvery;
                        }
                        var col = cols[ci];
                        state.AddCell(parsed, col, r, numKinds[col], isText[col]);
                        if (state.ScannedCells == targetCells) return;
                    }
                }
                if (slab.Last <= pageEnd) slabIdx++;
                else break;
            }
            pageIdx++;
        }
    }

    private static void ScanView(
        ResultSetBuffer set,
        StoredPage[] pages,
        long[] targets,
        int tailRow,
        int tailColumns,
        List<Slab> slabs,
        Dictionary<ulong, int[]> maskCols,
        NumericKind[] numKinds,
        bool[] isText,
        TimeSpan deadline,
        Stopwatch sw,
        CancellationToken token,
        PageRoom? room,
        int[] scratch,
        ref Accumulator state)
    {
        var colCount = set.Columns.Count;
        var pageIdx = 0;
        var ti = 0;
        long checkAt = CancelEvery;

        while (ti < targets.Length && pageIdx < pages.Length)
        {
            if (state.Expired(token, sw, deadline)) return;
            var page = pages[pageIdx];
            var pageEnd = page.FirstRow + page.Rows - 1;
            var target = targets[ti] >> 32;
            if (target > pageEnd) { pageIdx++; continue; }
            if (target < page.FirstRow) { ti++; continue; }

            var parsed = PageView.Parse(Body(set, page, room), colCount, scratch).With(page.Lengths);
            while (ti < targets.Length && (targets[ti] >> 32) <= pageEnd)
            {
                var cur = targets[ti++];
                var row = (int)(cur >> 32);
                var r = (int)(row - page.FirstRow);
                var slab = slabs[(int)(cur & uint.MaxValue)];
                var cols = maskCols[slab.Mask];
                var count = row == tailRow ? tailColumns : cols.Length;
                for (var ci = 0; ci < count; ci++)
                {
                    if (state.ScannedCells >= checkAt)
                    {
                        if (state.Expired(token, sw, deadline)) return;
                        checkAt = state.ScannedCells + CancelEvery;
                    }
                    var col = cols[ci];
                    state.AddCell(parsed, col, r, numKinds[col], isText[col]);
                }
            }
            pageIdx++;
        }
        if (state.ScannedCells < state.TotalCells) state.Partial = true;
    }

    private static ReadOnlySpan<byte> Body(ResultSetBuffer set, StoredPage page, PageRoom? room) =>
        room is null || page.Set is null ? page.Body() : set.Read(page, room.Bytes).AsSpan(0, page.Length);

    private struct Accumulator(long totalCells)
    {
        public readonly long TotalCells = totalCells;
        public long ScannedCells;
        public long NonNull;
        public long NumericCount;
        public long NonFinite;
        public bool Partial;
        public bool TimedOut;

        public bool Expired(CancellationToken token, Stopwatch sw, TimeSpan deadline)
        {
            token.ThrowIfCancellationRequested();
            if (sw.Elapsed < deadline) return false;
            Partial = TimedOut = true;
            return true;
        }

        private bool hasExact;
        private BigInteger exactSum;
        private int exactScale;
        private BigInteger exactMin;
        private int exactMinScale;
        private BigInteger exactMax;
        private int exactMaxScale;

        private bool hasFloat;
        private double floatSum;
        private double floatMin;
        private double floatMax;

        private HashSet<ulong>? exactDistinct = [];
        private bool sampled;
        private byte[]? registers;

        public void AddCell(PageView view, int col, int row, NumericKind numKind, bool textCol)
        {
            ScannedCells++;
            if (view.IsNull(col, row) || view.IsError(col, row)) return;
            NonNull++;
            if (view.IsTruncated(col, row)) Partial = sampled = true;

            var wire = view.Wire(col);
            var span = view.Span(col, row);

            // Prefix digests can collide for same-length values with different suffixes.
            if (span.Length > DigestMaxBytes) sampled = true;
            if (wire == WireKind.Binary)
            {
                AddDistinct(HashBounded(wire: 1, span, trimTrailingSpaces: false));
                return;
            }

            if (numKind == NumericKind.Exact && TryParseScaled(span, out var val, out var scale, out var hash))
            {
                NumericCount++;
                AddExact(val, scale);
                AddDistinct(hash);
                return;
            }
            if (numKind is NumericKind.Float or NumericKind.Real)
            {
                if (view.TryExact(col, row, out var d))
                {
                    if (double.IsFinite(d))
                    {
                        NumericCount++;
                        AddFloat(d);
                        AddDistinct(HashCanonicalDouble(d));
                    }
                    else
                    {
                        NonFinite++;
                        AddDistinct(HashNonFinite(double.IsNaN(d) ? (byte)0 : double.IsPositiveInfinity(d) ? (byte)1 : (byte)2));
                    }
                    return;
                }
                if (TryParseNonFinite(span, out var nfToken))
                {
                    NonFinite++;
                    AddDistinct(HashNonFinite(nfToken));
                    return;
                }
                // REAL display text round-trips as a single, then widens to the same double as an exact entry.
                if (numKind == NumericKind.Real)
                    d = float.TryParse(span, NumberStyles.Float, CultureInfo.InvariantCulture, out var single) ? single : double.NaN;
                else if (!double.TryParse(span, NumberStyles.Float, CultureInfo.InvariantCulture, out d)) d = double.NaN;
                if (double.IsFinite(d))
                {
                    NumericCount++;
                    AddFloat(d);
                    AddDistinct(HashCanonicalDouble(d));
                    return;
                }
            }

            AddDistinct(HashBounded(wire: 0, span, trimTrailingSpaces: textCol));
        }

        private void AddExact(BigInteger val, int scale)
        {
            if (!hasExact)
            {
                hasExact = true;
                exactSum = val;
                exactScale = scale;
                exactMin = val;
                exactMinScale = scale;
                exactMax = val;
                exactMaxScale = scale;
                return;
            }
            if (scale == exactScale) exactSum += val;
            else if (scale < exactScale) exactSum += val * Pow10(exactScale - scale);
            else { exactSum = exactSum * Pow10(scale - exactScale) + val; exactScale = scale; }

            if (CompareScaled(val, scale, exactMin, exactMinScale) < 0) { exactMin = val; exactMinScale = scale; }
            if (CompareScaled(val, scale, exactMax, exactMaxScale) > 0) { exactMax = val; exactMaxScale = scale; }
        }

        private void AddFloat(double d)
        {
            if (!hasFloat)
            {
                hasFloat = true;
                floatSum = d;
                floatMin = d;
                floatMax = d;
                return;
            }
            floatSum += d;
            if (d < floatMin) floatMin = d;
            if (d > floatMax) floatMax = d;
        }

        private static int CompareScaled(BigInteger a, int aScale, BigInteger b, int bScale)
        {
            if (aScale == bScale) return a.CompareTo(b);
            return aScale < bScale ? (a * Pow10(bScale - aScale)).CompareTo(b) : a.CompareTo(b * Pow10(aScale - bScale));
        }

        private void AddDistinct(ulong hash)
        {
            if (exactDistinct is not null)
            {
                if (exactDistinct.Add(hash) && exactDistinct.Count > ExactDistinct)
                {
                    registers = new byte[Registers];
                    foreach (var h in exactDistinct) Register(h);
                    exactDistinct = null;
                }
                return;
            }
            Register(hash);
        }

        private void Register(ulong hash)
        {
            var index = (int)(hash >> (64 - RegisterBits));
            var rank = (byte)(BitOperations.LeadingZeroCount((hash << RegisterBits) | (1UL << (RegisterBits - 1))) + 1);
            if (rank > registers![index]) registers[index] = rank;
        }

        private long DistinctCount(out bool exact)
        {
            if (exactDistinct is not null) { exact = true; return exactDistinct.Count; }
            exact = false;
            double sum = 0;
            var zeros = 0;
            foreach (var rank in registers!)
            {
                sum += Math.Pow(2, -rank);
                if (rank == 0) zeros++;
            }
            const double m = Registers;
            var estimate = 0.7213 / (1 + 1.079 / m) * m * m / sum;
            if (estimate <= 2.5 * m && zeros > 0) estimate = m * Math.Log(m / zeros);
            return Math.Min(NonNull, Math.Max(ExactDistinct + 1L, (long)Math.Round(estimate)));
        }

        public ResultsSelectionStatsResult ToResult()
        {
            var distinct = DistinctCount(out var distinctExact);
            string? sumText = null, avgText = null, minText = null, maxText = null;

            if (NumericCount > 0)
            {
                if (!hasFloat)
                {
                    sumText = FormatScaled(exactSum, exactScale);
                    minText = FormatScaled(exactMin, exactMinScale);
                    maxText = FormatScaled(exactMax, exactMaxScale);
                    avgText = FormatExactAverage(exactSum, exactScale, NumericCount);
                }
                else
                {
                    var totalSum = floatSum;
                    var totalMin = floatMin;
                    var totalMax = floatMax;
                    if (hasExact)
                    {
                        var dSum = ScaledToDouble(exactSum, exactScale);
                        var dMin = ScaledToDouble(exactMin, exactMinScale);
                        var dMax = ScaledToDouble(exactMax, exactMaxScale);
                        totalSum += dSum;
                        if (dMin < totalMin) totalMin = dMin;
                        if (dMax > totalMax) totalMax = dMax;
                    }
                    if (double.IsFinite(totalSum))
                    {
                        sumText = FormatFloat(totalSum);
                        avgText = FormatFloatAvg(totalSum / NumericCount);
                    }
                    else Partial = true;
                    minText = FormatFloat(totalMin);
                    maxText = FormatFloat(totalMax);
                }
            }

            return new ResultsSelectionStatsResult(
                Cells: TotalCells,
                ScannedCells: ScannedCells,
                NonNull: NonNull,
                Distinct: distinct,
                DistinctExact: distinctExact && !sampled,
                NumericCount: NumericCount,
                Sum: sumText,
                Avg: avgText,
                Min: minText,
                Max: maxText,
                NonFinite: NonFinite > 0 ? NonFinite : null,
                Partial: Partial || ScannedCells < TotalCells,
                TimedOut: TimedOut ? true : null);
        }
    }

    internal static bool TryParseScaled(ReadOnlySpan<byte> text, out BigInteger value, out int scale, out ulong hash)
    {
        value = BigInteger.Zero;
        scale = 0;
        hash = 0;
        if (text.IsEmpty) return false;
        var i = 0;
        while (i < text.Length && text[i] == (byte)' ') i++;
        var end = text.Length;
        while (end > i && text[end - 1] == (byte)' ') end--;
        if (i >= end) return false;

        var negative = false;
        if (text[i] is (byte)'-' or (byte)'+') negative = text[i++] == '-';
        if (i >= end) return false;

        var point = text[i..end].IndexOf((byte)'.');
        var whole = point < 0 ? text[i..end] : text[i..(i + point)];
        var frac = point < 0 ? default : text[(i + point + 1)..end];

        // Trim insignificant trailing fractional zeros so "1.20" -> (12, 1), "3.00" -> (3, 0).
        while (!frac.IsEmpty && frac[^1] == (byte)'0') frac = frac[..^1];
        if (whole.IsEmpty && frac.IsEmpty) return false;
        if (!whole.IsEmpty && whole.ContainsAnyExceptInRange((byte)'0', (byte)'9')) return false;
        if (!frac.IsEmpty && frac.ContainsAnyExceptInRange((byte)'0', (byte)'9')) return false;

        whole = whole.TrimStart((byte)'0');
        var len = whole.Length + frac.Length;
        if (len <= 18)
        {
            // The validated digits fit in a signed long. Avoid copying and BigInteger's UTF-8 parse allocation.
            long digits = 0;
            foreach (var b in whole) digits = digits * 10 + (b - '0');
            foreach (var b in frac) digits = digits * 10 + (b - '0');
            value = digits;
        }
        else
        {
            Span<byte> buf = len <= 128 ? stackalloc byte[len] : new byte[len];
            whole.CopyTo(buf);
            frac.CopyTo(buf[whole.Length..]);
            if (!BigInteger.TryParse(buf, NumberStyles.None, CultureInfo.InvariantCulture, out value)) return false;
        }
        if (negative && !value.IsZero) value = -value;
        scale = value.IsZero ? 0 : frac.Length;
        hash = HashCanonicalDecimal(value.Sign < 0, whole, frac);
        return true;
    }

    internal static string FormatScaled(BigInteger value, int scale)
    {
        if (value.IsZero) return "0";
        var negative = value.Sign < 0;
        var abs = negative ? -value : value;
        var digits = abs.ToString(CultureInfo.InvariantCulture);
        if (scale <= 0) return negative ? "-" + digits : digits;
        string raw;
        if (digits.Length <= scale)
        {
            raw = "0." + new string('0', scale - digits.Length) + digits;
        }
        else
        {
            var split = digits.Length - scale;
            raw = digits[..split] + "." + digits[split..];
        }
        raw = raw.TrimEnd('0').TrimEnd('.');
        return negative ? "-" + raw : raw;
    }

    internal static string FormatExactAverage(BigInteger sum, int scale, long count)
    {
        if (sum.IsZero) return "0";
        const int targetFrac = 6;
        var negative = sum.Sign < 0;
        var absSum = negative ? -sum : sum;
        var denom = new BigInteger(count);
        BigInteger scaledNum;
        if (scale <= targetFrac)
        {
            scaledNum = absSum * Pow10(targetFrac - scale);
        }
        else
        {
            scaledNum = absSum;
            denom *= Pow10(scale - targetFrac);
        }
        var (q, r) = BigInteger.DivRem(scaledNum, denom);
        if (r * 2 >= denom) q += BigInteger.One;
        if (q.IsZero) return "0";
        var text = FormatScaled(q, targetFrac);
        return negative && text != "0" ? "-" + text : text;
    }

    private static double ScaledToDouble(BigInteger value, int scale)
    {
        if (value.IsZero) return 0;
        if (scale == 0) return (double)value;
        if (double.TryParse(FormatScaled(value, scale), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)) return parsed;
        return (double)value / Math.Pow(10, scale);
    }

    private static string FormatFloat(double d)
    {
        if (d == 0) return "0";
        return double.IsFinite(d) ? d.ToString(CultureInfo.InvariantCulture) : "0";
    }

    private static string FormatFloatAvg(double d)
    {
        if (!double.IsFinite(d) || d == 0) return "0";
        if (Math.Abs(d) >= 1e15 || Math.Abs(d) < 1e-6) return d.ToString(CultureInfo.InvariantCulture);
        var rounded = Math.Round(d, 6, MidpointRounding.AwayFromZero);
        if (rounded == 0) return "0";
        return rounded.ToString("0.######", CultureInfo.InvariantCulture);
    }

    private static bool TryParseNonFinite(ReadOnlySpan<byte> bytes, out byte token)
    {
        var i = 0;
        while (i < bytes.Length && bytes[i] == (byte)' ') i++;
        var end = bytes.Length;
        while (end > i && bytes[end - 1] == (byte)' ') end--;
        var trimmed = bytes[i..end];
        if (EqualsAsciiIgnoreCase(trimmed, "nan"u8)) { token = 0; return true; }
        if (EqualsAsciiIgnoreCase(trimmed, "infinity"u8) || EqualsAsciiIgnoreCase(trimmed, "+infinity"u8)
            || EqualsAsciiIgnoreCase(trimmed, "inf"u8) || EqualsAsciiIgnoreCase(trimmed, "+inf"u8))
        {
            token = 1;
            return true;
        }
        if (EqualsAsciiIgnoreCase(trimmed, "-infinity"u8) || EqualsAsciiIgnoreCase(trimmed, "-inf"u8))
        {
            token = 2;
            return true;
        }
        token = 0;
        return false;
    }

    private static bool EqualsAsciiIgnoreCase(ReadOnlySpan<byte> left, ReadOnlySpan<byte> asciiLower)
    {
        if (left.Length != asciiLower.Length) return false;
        for (var i = 0; i < left.Length; i++)
        {
            var b = left[i];
            if (b is >= (byte)'A' and <= (byte)'Z') b = (byte)(b + 32);
            if (b != asciiLower[i]) return false;
        }
        return true;
    }

    private static ulong HashNonFinite(byte token)
    {
        var text = token switch { 0 => "#NaN"u8, 1 => "#Infinity"u8, _ => "#-Infinity"u8 };
        var hash = 14695981039346656037UL;
        foreach (var b in text) hash = (hash ^ b) * 1099511628211UL;
        return Mix(hash);
    }

    // Hash the same characters as FormatScaled without constructing strings. The parser has already
    // removed trailing fractional zeroes. A zero before the point also makes .5 and 0.5 hash alike.
    private static ulong HashCanonicalDecimal(bool negative, ReadOnlySpan<byte> whole, ReadOnlySpan<byte> fraction)
    {
        var hash = 14695981039346656037UL;
        hash = (hash ^ (byte)'#') * 1099511628211UL;
        if (negative) hash = (hash ^ (byte)'-') * 1099511628211UL;
        if (whole.IsEmpty) hash = (hash ^ (byte)'0') * 1099511628211UL;
        foreach (var b in whole) hash = (hash ^ b) * 1099511628211UL;
        if (!fraction.IsEmpty)
        {
            hash = (hash ^ (byte)'.') * 1099511628211UL;
            foreach (var b in fraction) hash = (hash ^ b) * 1099511628211UL;
        }
        return Mix(hash);
    }

    private static ulong HashCanonicalDouble(double d)
    {
        var text = FormatFloat(d);
        var hash = 14695981039346656037UL;
        hash = (hash ^ (byte)'#') * 1099511628211UL;
        foreach (var ch in text) hash = (hash ^ (byte)ch) * 1099511628211UL;
        return Mix(hash);
    }

    private static ulong HashBounded(byte wire, ReadOnlySpan<byte> bytes, bool trimTrailingSpaces)
    {
        if (trimTrailingSpaces)
            while (!bytes.IsEmpty && bytes[^1] == (byte)' ')
                bytes = bytes[..^1];
        var hash = 14695981039346656037UL;
        hash = (hash ^ wire) * 1099511628211UL;
        var len = (ulong)bytes.Length;
        for (var i = 0; i < 8; i++) hash = (hash ^ (byte)(len >> (i * 8))) * 1099511628211UL;
        var prefix = bytes.Length > DigestMaxBytes ? bytes[..DigestMaxBytes] : bytes;
        foreach (var b in prefix) hash = (hash ^ b) * 1099511628211UL;
        return Mix(hash);
    }

    private static ulong Mix(ulong hash)
    {
        hash ^= hash >> 33;
        hash *= 0xff51afd7ed558ccdUL;
        hash ^= hash >> 33;
        hash *= 0xc4ceb9fe1a85ec53UL;
        hash ^= hash >> 33;
        return hash;
    }
}
