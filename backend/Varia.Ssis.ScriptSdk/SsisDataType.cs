using System.Text;

namespace Varia.Ssis.ScriptSdk;

/// <summary>
/// Complete SSIS pipeline <c>DT_*</c> data type enumeration (matching <c>Microsoft.SqlServer.Dts.Runtime.Wrapper.DataType</c>).
/// </summary>
public enum SsisDataType : ushort
{
    /// <summary>Uninitialized / empty value (<c>DT_EMPTY</c>).</summary>
    DT_EMPTY = 0,
    /// <summary>Explicit SQL NULL type (<c>DT_NULL</c>).</summary>
    DT_NULL = 1,
    /// <summary>Two-byte signed integer (<c>DT_I2</c>, <see cref="short"/>).</summary>
    DT_I2 = 2,
    /// <summary>Four-byte signed integer (<c>DT_I4</c>, <see cref="int"/>).</summary>
    DT_I4 = 3,
    /// <summary>Single-precision IEEE 754 float (<c>DT_R4</c>, <see cref="float"/>).</summary>
    DT_R4 = 4,
    /// <summary>Double-precision IEEE 754 float (<c>DT_R8</c>, <see cref="double"/>).</summary>
    DT_R8 = 5,
    /// <summary>Currency value with 4 fixed decimal places (<c>DT_CY</c>, <see cref="decimal"/>).</summary>
    DT_CY = 6,
    /// <summary>OLE Automation date (<c>DT_DATE</c>, <see cref="DateTime"/>).</summary>
    DT_DATE = 7,
    /// <summary>Null-terminated Unicode BSTR (<c>DT_BSTR</c>, <see cref="string"/>).</summary>
    DT_BSTR = 8,
    /// <summary>Boolean value (<c>DT_BOOL</c>, <see cref="bool"/>).</summary>
    DT_BOOL = 11,
    /// <summary>Fixed-scale decimal (<c>DT_DECIMAL</c>, <see cref="decimal"/>).</summary>
    DT_DECIMAL = 14,
    /// <summary>One-byte signed integer (<c>DT_I1</c>, <see cref="sbyte"/>).</summary>
    DT_I1 = 16,
    /// <summary>One-byte unsigned integer (<c>DT_UI1</c>, <see cref="byte"/>).</summary>
    DT_UI1 = 17,
    /// <summary>Two-byte unsigned integer (<c>DT_UI2</c>, <see cref="ushort"/>).</summary>
    DT_UI2 = 18,
    /// <summary>Four-byte unsigned integer (<c>DT_UI4</c>, <see cref="uint"/>).</summary>
    DT_UI4 = 19,
    /// <summary>Eight-byte signed integer (<c>DT_I8</c>, <see cref="long"/>).</summary>
    DT_I8 = 20,
    /// <summary>Eight-byte unsigned integer (<c>DT_UI8</c>, <see cref="ulong"/>).</summary>
    DT_UI8 = 21,
    /// <summary>64-bit Windows FILETIME in 100-ns ticks since 1601-01-01 UTC (<c>DT_FILETIME</c>, <see cref="DateTime"/>).</summary>
    DT_FILETIME = 64,
    /// <summary>128-bit globally unique identifier (<c>DT_GUID</c>, <see cref="Guid"/>).</summary>
    DT_GUID = 72,
    /// <summary>Fixed or variable-length binary array (<c>DT_BYTES</c>, <c>byte[]</c>).</summary>
    DT_BYTES = 128,
    /// <summary>ANSI/MBCS string encoded with column <c>CodePage</c> (<c>DT_STR</c>, <see cref="string"/>).</summary>
    DT_STR = 129,
    /// <summary>UTF-16 Unicode string (<c>DT_WSTR</c>, <see cref="string"/>).</summary>
    DT_WSTR = 130,
    /// <summary>Exact numeric value with precision and scale (<c>DT_NUMERIC</c>, <see cref="decimal"/>).</summary>
    DT_NUMERIC = 131,
    /// <summary>Date-only value (<c>DT_DBDATE</c>, <see cref="DateTime"/> / <see cref="DateOnly"/>).</summary>
    DT_DBDATE = 133,
    /// <summary>Time-of-day with second resolution (<c>DT_DBTIME</c>, <see cref="TimeSpan"/>).</summary>
    DT_DBTIME = 134,
    /// <summary>Timestamp with nanosecond fraction (<c>DT_DBTIMESTAMP</c>, <see cref="DateTime"/>).</summary>
    DT_DBTIMESTAMP = 135,
    /// <summary>Time-of-day with configurable fractional scale 0..7 (<c>DT_DBTIME2</c>, <see cref="TimeSpan"/>).</summary>
    DT_DBTIME2 = 145,
    /// <summary>Timezone-aware timestamp with fractional scale 0..7 (<c>DT_DBTIMESTAMPOFFSET</c>, <see cref="DateTimeOffset"/>).</summary>
    DT_DBTIMESTAMPOFFSET = 146,
    /// <summary>Binary large object stream (<c>DT_IMAGE</c>, <c>byte[]</c>).</summary>
    DT_IMAGE = 301,
    /// <summary>ANSI text large object stream with column <c>CodePage</c> (<c>DT_TEXT</c>, <see cref="string"/>).</summary>
    DT_TEXT = 302,
    /// <summary>Unicode UTF-16 text large object stream (<c>DT_NTEXT</c>, <see cref="string"/>).</summary>
    DT_NTEXT = 303,
    /// <summary>Date and time with configurable fractional scale 0..7 (<c>DT_DBTIMESTAMP2</c>, <see cref="DateTime"/>).</summary>
    DT_DBTIMESTAMP2 = 304,
}

/// <summary>
/// Describes a single column inside a Data Flow <c>PipelineBuffer</c> schema.
/// </summary>
/// <param name="Index">Zero-based ordinal within the batch buffer.</param>
/// <param name="Name">Logical column name.</param>
/// <param name="LineageId">SSIS column LineageID (0 if synthetic).</param>
/// <param name="DataType">SSIS <c>DT_*</c> column data type.</param>
/// <param name="Length">Maximum character/byte length for variable-length types.</param>
/// <param name="Precision">Numeric precision (1..38) for <c>DT_NUMERIC</c>.</param>
/// <param name="Scale">Fractional scale for <c>DT_DECIMAL</c>, <c>DT_NUMERIC</c>, <c>DT_DBTIME2</c>, <c>DT_DBTIMESTAMP2</c>, and <c>DT_DBTIMESTAMPOFFSET</c>.</param>
/// <param name="CodePage">Windows code page for <c>DT_STR</c> and <c>DT_TEXT</c> (defaults to 1252).</param>
/// <param name="IsReadOnly">Whether the column is read-only in synchronous transforms.</param>
public sealed record SsisColumnSchema(
    int Index,
    string Name,
    int LineageId,
    SsisDataType DataType,
    int Length = 0,
    int Precision = 0,
    int Scale = 0,
    int CodePage = 1252,
    bool IsReadOnly = false);

/// <summary>
/// Zero-dependency deterministic code-page encoder/decoder for SSIS <c>DT_STR</c> and <c>DT_TEXT</c> columns
/// (Windows-1252, UTF-8, ASCII, ISO-8859-1 / Latin1, UTF-16LE/BE, and any host-registered code page).
/// </summary>
public static class SsisCodePages
{
    /// <summary>Default SSIS ANSI code page (Windows-1252 Western European).</summary>
    public const int Windows1252 = 1252;
    /// <summary>UTF-8 code page (65001).</summary>
    public const int Utf8 = 65001;
    /// <summary>US-ASCII code page (20127).</summary>
    public const int Ascii = 20127;
    /// <summary>ISO-8859-1 / Latin1 code page (28591).</summary>
    public const int Latin1 = 28591;

    // Exact Unicode mapping for Windows-1252 bytes 0x80..0x9F (undefined positions map to U+0081/8D/8F/90/9D).
    private static readonly char[] Cp1252High =
    [
        '\u20AC', '\u0081', '\u201A', '\u0192', '\u201E', '\u2026', '\u2020', '\u2021',
        '\u02C6', '\u2030', '\u0160', '\u2039', '\u0152', '\u008D', '\u017D', '\u008F',
        '\u0090', '\u2018', '\u2019', '\u201C', '\u201D', '\u2022', '\u2013', '\u2014',
        '\u02DC', '\u2122', '\u0161', '\u203A', '\u0153', '\u009D', '\u017E', '\u0178',
    ];

    private static readonly Dictionary<char, byte> Cp1252Reverse = BuildCp1252Reverse();

    private static Dictionary<char, byte> BuildCp1252Reverse()
    {
        var map = new Dictionary<char, byte>(32);
        for (var i = 0; i < Cp1252High.Length; i++)
        {
            map[Cp1252High[i]] = (byte)(0x80 + i);
        }
        return map;
    }

    /// <summary>Encodes <paramref name="text"/> deterministically in the requested SSIS <paramref name="codePage"/>.</summary>
    public static byte[] Encode(string text, int codePage)
    {
        ArgumentNullException.ThrowIfNull(text);
        if (text.Length == 0) return [];

        return codePage switch
        {
            0 or Windows1252 => EncodeCp1252(text),
            Utf8 => Encoding.UTF8.GetBytes(text),
            Ascii => Encoding.ASCII.GetBytes(text),
            Latin1 => Encoding.Latin1.GetBytes(text),
            1200 => Encoding.Unicode.GetBytes(text),
            1201 => Encoding.BigEndianUnicode.GetBytes(text),
            12000 => Encoding.UTF32.GetBytes(text),
            _ => TryEncodeSystemCodePage(text, codePage),
        };
    }

    /// <summary>Decodes <paramref name="bytes"/> deterministically from the requested SSIS <paramref name="codePage"/>.</summary>
    public static string Decode(ReadOnlySpan<byte> bytes, int codePage)
    {
        if (bytes.IsEmpty) return string.Empty;

        return codePage switch
        {
            0 or Windows1252 => DecodeCp1252(bytes),
            Utf8 => Encoding.UTF8.GetString(bytes),
            Ascii => Encoding.ASCII.GetString(bytes),
            Latin1 => Encoding.Latin1.GetString(bytes),
            1200 => Encoding.Unicode.GetString(bytes),
            1201 => Encoding.BigEndianUnicode.GetString(bytes),
            12000 => Encoding.UTF32.GetString(bytes),
            _ => TryDecodeSystemCodePage(bytes, codePage),
        };
    }

    private static byte[] EncodeCp1252(string text)
    {
        var bytes = new byte[text.Length];
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch < 0x80 || (ch >= 0xA0 && ch <= 0xFF))
            {
                bytes[i] = (byte)ch;
            }
            else if (Cp1252Reverse.TryGetValue(ch, out var mapped))
            {
                bytes[i] = mapped;
            }
            else
            {
                bytes[i] = (byte)'?';
            }
        }
        return bytes;
    }

    private static string DecodeCp1252(ReadOnlySpan<byte> bytes)
    {
        var chars = new char[bytes.Length];
        for (var i = 0; i < bytes.Length; i++)
        {
            var b = bytes[i];
            chars[i] = b >= 0x80 && b <= 0x9F ? Cp1252High[b - 0x80] : (char)b;
        }
        return new string(chars);
    }

    private static byte[] TryEncodeSystemCodePage(string text, int codePage)
    {
        try
        {
            return Encoding.GetEncoding(codePage).GetBytes(text);
        }
        catch (NotSupportedException)
        {
            return Encoding.UTF8.GetBytes(text);
        }
        catch (ArgumentException)
        {
            return Encoding.UTF8.GetBytes(text);
        }
    }

    private static string TryDecodeSystemCodePage(ReadOnlySpan<byte> bytes, int codePage)
    {
        try
        {
            return Encoding.GetEncoding(codePage).GetString(bytes);
        }
        catch (NotSupportedException)
        {
            return Encoding.UTF8.GetString(bytes);
        }
        catch (ArgumentException)
        {
            return Encoding.UTF8.GetString(bytes);
        }
    }
}
