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

    private static int WindowsSortKey(CompareInfo info, CompareOptions options, ReadOnlySpan<char> text,
        ref byte[] buffer, Action<int>? growing)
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
        if (buffer.Length > 0)
        {
            var written = LCMapStringEx(info.Name, flags, in source, length, ref buffer[0], buffer.Length, 0, 0, 0);
            if (written > 0) return written;
        }
        byte unused = 0;
        var needed = LCMapStringEx(info.Name, flags, in source, length, ref unused, 0, 0, 0, 0);
        if (needed == 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
        var grown = Math.Max(needed, 2 * buffer.Length);
        growing?.Invoke(grown - buffer.Length);
        buffer = new byte[grown];
        var result = LCMapStringEx(info.Name, flags, in source, length, ref buffer[0], buffer.Length, 0, 0, 0);
        if (result == 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
        return result;
    }
}
