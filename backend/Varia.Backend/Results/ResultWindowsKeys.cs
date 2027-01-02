using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;

namespace Varia.Backend.Results;

internal static partial class ViewSorter
{
    // Keep NLS local to SQL Server result collation. Changing .NET's process-wide globalization
    // provider would also affect unrelated editor, metadata and BigQuery operations.
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern int LCMapStringEx(string locale, uint flags, in ushort source, int sourceLength,
        ref byte destination, int destinationBytes, nint version, nint reserved, nint sortHandle);

    // The original Latin1_General collation distinguishes soft hyphens and squared units where
    // modern NLS (and Latin1_General_100) can fold them. Break only such ties, after NLS's null
    // terminator. Use the key of the preceding segment for position, so equal spellings of different
    // lengths (such as ss and ß) stay equal. Each segment is processed at most once more.
    private static int LegacyDistinctions(CompareInfo info, CompareOptions options, ReadOnlySpan<char> text,
        ref byte[] buffer, int end, Action<int>? growing)
    {
        var start = 0;
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch != '\u00ad' && ch is not (>= '\u3380' and <= '\u33df')) continue;
            if (buffer.Length - end < 2) GrowKey(ref buffer, checked(end + 2), growing);
            buffer[end++] = (byte)(ch >> 8);
            buffer[end++] = (byte)ch;
            end += WindowsSortKey(info, options, text[start..i], ref buffer, growing, end);
            start = i + 1;
        }
        return end;
    }

    private static int WindowsSortKey(CompareInfo info, CompareOptions options, ReadOnlySpan<char> text,
        ref byte[] buffer, Action<int>? growing, int offset = 0)
    {
        uint flags = 0x00000400 | 0x08000000; // LCMAP_SORTKEY | NORM_LINGUISTIC_CASING
        if ((options & CompareOptions.IgnoreCase) != 0) flags |= 0x1;
        if ((options & CompareOptions.IgnoreNonSpace) != 0) flags |= 0x2;
        if ((options & CompareOptions.StringSort) != 0) flags |= 0x1000;
        if ((options & CompareOptions.IgnoreKanaType) != 0) flags |= 0x10000;
        if ((options & CompareOptions.IgnoreWidth) != 0) flags |= 0x20000;

        // A length of zero is invalid. Use a terminated empty string only for that case, so
        // embedded nulls in an ordinary cell do not truncate the source. Both refs are blittable.
        var length = text.IsEmpty ? -1 : text.Length;
        if (text.IsEmpty) text = "\0";
        ref var source = ref MemoryMarshal.GetReference(MemoryMarshal.Cast<char, ushort>(text));
        if (buffer.Length > offset)
        {
            var written = LCMapStringEx(info.Name, flags, in source, length, ref buffer[offset], buffer.Length - offset, 0, 0, 0);
            if (written > 0) return written;
        }
        byte unused = 0;
        var needed = LCMapStringEx(info.Name, flags, in source, length, ref unused, 0, 0, 0, 0);
        if (needed == 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
        GrowKey(ref buffer, checked(needed + offset), growing);
        var result = LCMapStringEx(info.Name, flags, in source, length, ref buffer[offset], buffer.Length - offset, 0, 0, 0);
        if (result == 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
        return result;
    }
}
