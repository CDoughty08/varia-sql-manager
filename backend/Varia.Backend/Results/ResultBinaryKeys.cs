using System.Text;

namespace Varia.Backend.Results;

internal static partial class ViewSorter
{
    /// <summary>SQL Server compares binary varchar values in their source code page. Unicode _BIN2 compares
    /// unsigned UTF-16 units; legacy Unicode _BIN has its own first-unit and byte ordering.</summary>
    internal static Encoding? BinaryTextEncoding(ResultColumn column)
    {
        if (column.Collation is not { } collation || (collation.Options & (16384 | 32768)) == 0 || UseLegacyBinarySort(column))
            return null;
        if (!IsNonUnicodeText(column)) return Encoding.BigEndianUnicode;
        if (collation.Utf8 || collation.CodePage is 65001 or 0) return Encoding.UTF8;
        return CodePagesEncodingProvider.Instance.GetEncoding(collation.CodePage) ?? Encoding.UTF8;
    }

    /// <summary>Turn SQL's space-padded ordering into a self-contained byte key for ranked, prefix and full sorts.
    /// Write a space with marker 1 at the end. Internal spaces get marker 0 or 2 depending on whether the following
    /// non-space is below or above a space. Thus "a  \t" sorts before "a", and "a  !" after it. Equal runs with
    /// the same marker continue comparing normally. A trailing space is already trimmed by the caller.</summary>
    internal static int WriteBinaryTextKey(ReadOnlySpan<char> text, Encoding encoding, ref byte[] key, Action<int>? growing = null)
    {
        var wide = encoding == Encoding.BigEndianUnicode;
        var step = wide ? 2 : 1;
        var bytes = encoding.GetByteCount(text);
        // SQL Server's supported code pages never use 0x20 as a multibyte continuation.
        var capacity = bytes + text.Length + step + 1;
        if (key.Length < capacity)
        {
            var size = Math.Max(capacity, 2 * key.Length);
            growing?.Invoke(size - key.Length);
            key = new byte[size];
        }
        encoding.GetBytes(text, key);
        var spaces = 0;
        for (var i = 0; i < bytes; i += step)
            if (key[i + step - 1] == 32 && (!wide || key[i] == 0)) spaces++;

        var end = bytes + spaces;
        if (wide) key[end++] = 0;
        key[end++] = 32;
        key[end++] = 1;
        // Traverse backwards so an entire run inherits the same marker, with no second buffer.
        byte marker = 1;
        for (var at = bytes - step; spaces > 0; at -= step)
        {
            var hi = wide ? key[at] : 0;
            var lo = key[at + step - 1];
            if (hi == 0 && lo == 32)
            {
                key[at + step - 1 + spaces] = marker;
                spaces--;
            }
            else marker = hi == 0 && lo < 32 ? (byte)0 : (byte)2;
            key[at + step - 1 + spaces] = lo;
            if (wide) key[at + spaces] = (byte)hi;
        }
        return end;
    }

    private sealed class BinaryTextKey(int rows, int[]? map, PageSource source, int column, Encoding encoding, KeyMemory? memory)
        : BytesKey(rows, map, source, column, memory)
    {
        protected override ReadOnlySpan<byte> Bytes(ReadOnlySpan<byte> cell, Scratch scratch)
        {
            var text = Decode(TrimEnd(cell), ref scratch.Chars!);
            var written = WriteBinaryTextKey(text, encoding, ref scratch.SortKey);
            return scratch.SortKey.AsSpan(0, written);
        }

        protected override int Cells(int a, int b) => CompareKeys(a, b);
    }
}
