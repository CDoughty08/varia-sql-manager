namespace Varia.Backend.Results;

/// <summary>Base rows selected by a view. A page can start and end inside bytes it shares with adjacent pages.</summary>
internal sealed class RowBitmap(long rows)
{
    private readonly byte[] bits = new byte[Bytes(rows)];

    public static long Bytes(long rows) => (rows + 7) / 8;

    public void Add(int row) => bits[row >> 3] |= (byte)(1 << (row & 7));

    public bool Contains(long row) => (bits[row >> 3] & (1 << (int)(row & 7))) != 0;

    public bool Intersects(StoredPage page)
    {
        if (page.Rows == 0) return false;
        var first = page.FirstRow;
        var last = first + page.Rows - 1;
        var from = (int)(first >> 3);
        var to = (int)(last >> 3);
        var startMask = 0xff << (int)(first & 7);
        var endMask = 0xff >> (7 - (int)(last & 7));
        if (from == to) return (bits[from] & startMask & endMask) != 0;
        return (bits[from] & startMask) != 0 || (bits[to] & endMask) != 0
            || bits.AsSpan(from + 1, to - from - 1).ContainsAnyExcept((byte)0);
    }
}
