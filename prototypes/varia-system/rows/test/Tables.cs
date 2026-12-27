using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Varia.Proof.Rows.Test;

/// <summary>The made-up tables. Each call makes new values, so that no test can compare a changed value with itself.</summary>
internal static class Tables
{
    public const int LongText = 4_000_000;

    /// <summary>The largest and the smallest numbers of decimal(38,10), and some that .NET's decimal would round.</summary>
    public static readonly string[] Wide = ["9999999999999999999999999999.9999999999", "-9999999999999999999999999999.9999999999", "0.0000000001", "1234567890123456789012345678.0123456789", "1.1000000000", "0.0000000000"];

    /// <summary>All types, with the two used columns in the middle.</summary>
    public static Batch Orders() => Make(
        ("OrderNo", Text(20, "A-1", " a-1 ", "", "Ünï-漢字", "\0", null, "x")),
        ("Weight", Wides(10, [.. Wide, null])),
        ("PlacedAt", Of<DateTime>(ColumnType.DateTime2(7), DateTime.MaxValue, DateTime.MinValue, Time("2026-12-26T13:14:15.1234567"), Time("2026-12-26T13:14:15.0000001"), null, Time("1753-01-01T00:00:00.0000000"), Time("2000-02-29T23:59:59.9999999"))),
        ("Quantity", Of<long>(ColumnType.BigInt, 3, 0, -2, 1_000_000_000, 7, 1, 12)),
        ("UnitPrice", Of<decimal>(ColumnType.Decimal(18, 4), 19.9900m, 5.0000m, 0.0001m, 99999.9999m, null, -3.5000m, 0.3333m)),
        ("PlacedWhere", Of<DateTimeOffset>(ColumnType.DateTimeOffset(7), Offset("2026-12-26T13:14:15.1234567+14:00"), Offset("2026-12-26T13:14:15.1234567-03:30"), Offset("0001-01-01T00:00:00.0000000+00:00"), Offset("9999-12-31T23:59:59.9999999+00:00"), Offset("2026-12-25T23:14:15.1234567+00:00"), null, Offset("2026-06-01T00:00:00.0000001+05:45"))),
        ("Letter", Text(null, Long('a'), null, "short", Long('漢'), "", "one lost half \uD83D", "line\r\nline\n")),
        ("Scan", Bytes(null, LongBytes(1), [], null, LongBytes(2), [0], [255, 0, 255], [1])),
        ("Paid", Of<bool>(ColumnType.Bit, true, false, null, true, false, false, true)),
        ("RowNo", Of<long>(ColumnType.BigInt, long.MaxValue, long.MinValue, 0, 9007199254740993, null, -1, 1)));

    /// <summary>
    /// Other names, another order, other sizes of the same types, more of them, and another number of rows. The used columns
    /// have other letters in their names, and a smaller type of the same kind.
    /// </summary>
    public static Batch Parcels() => Make(
        ("UNITPRICE", Of<decimal>(ColumnType.Decimal(10, 2), 1.50m, 2.25m, null)),
        ("Fragile", Of<bool>(ColumnType.Bit, null, true, false)),
        ("Stamp Text", Text(null, null, Long('z'), "it's \"quoted\"")),
        ("class", Bytes(16, [1, 2, 3], null, new byte[16])),
        ("Volume", Wides(10, "0.0000000001", null, "-1234567890123456789012345678.9876543210")),
        ("Whole", Wides(0, "99999999999999999999999999999999999999", null, "-1")),
        ("Share", Wides(38, null, "0.00000000000000000000000000000000000001", "-0.99999999999999999999999999999999999999")),
        ("Tax", Of<decimal>(ColumnType.Decimal(28, 28), 0.1234567890123456789012345678m, null, 0.0000000000000000000000000001m)),
        ("quantity", Of<long>(ColumnType.BigInt, 4, 10, 6)),
        ("Seen", Of<DateTime>(ColumnType.DateTime2(7), null, Time("2026-12-26T00:00:00.0000009"), Time("2026-12-26T00:00:00.0000000"))),
        ("SeenRough", Of<DateTime>(ColumnType.DateTime2(3), Time("2026-12-26T00:00:00.9990000"), null, Time("1999-12-31T23:59:59.0010000"))),
        ("Left", Of<DateTimeOffset>(ColumnType.DateTimeOffset(7), Offset("2026-03-29T02:30:00.7654321+01:00"), Offset("2026-03-29T03:30:00.7654321+02:00"), null)),
        ("Parcel", Of<long>(ColumnType.BigInt, null, 1, 2)));

    public static Batch Make(params (string Name, Column Column)[] columns) =>
        new(new Schema([.. columns.Select(column => new ColumnInfo(column.Name, column.Column.Type))]), [.. columns.Select(column => column.Column)]);

    public static Column Of<T>(ColumnType type, params T?[] values) where T : struct =>
        new Column<T>(type, [.. values.Select(value => value ?? default)], [.. values.Select(value => value is null)]);

    public static Column Text(int? length, params string?[] values) => new Column<string>(ColumnType.Text(length), [.. values.Select(value => value ?? "")], [.. values.Select(value => value is null)]);

    public static Column Bytes(int? length, params byte[]?[] values) => new Column<ReadOnlyMemory<byte>>(ColumnType.Binary(length), [.. values.Select(value => new ReadOnlyMemory<byte>(value))], [.. values.Select(value => value is null)]);

    public static Column Wides(int scale, params string?[] values) => Of<WideNumber>(ColumnType.Decimal(38, scale), [.. values.Select(value => value is null ? default(WideNumber?) : WideNumber.Parse(value))]);

    public static DateTime Time(string text) => DateTime.ParseExact(text, "yyyy-MM-dd'T'HH:mm:ss.fffffff", CultureInfo.InvariantCulture);

    private static DateTimeOffset Offset(string text) => DateTimeOffset.ParseExact(text, "yyyy-MM-dd'T'HH:mm:ss.fffffffzzz", CultureInfo.InvariantCulture);

    /// <summary>Megabytes of text that is different everywhere, so that a cut or a moved part is seen.</summary>
    private static string Long(char first) => string.Create(LongText, first, (letters, start) =>
    {
        for (int at = 0; at < letters.Length; at++) letters[at] = (char)(start + at % 1009 % 90);
        letters[^1] = '!';
    });

    private static byte[] LongBytes(int seed)
    {
        byte[] bytes = new byte[3_000_000];
        new Random(seed).NextBytes(bytes);
        return bytes;
    }
}

/// <summary>Every bit of a batch as text, taken before a step runs and compared with what comes out.</summary>
internal static class Bits
{
    /// <summary>Name, type and values of each column.</summary>
    public static Dictionary<string, string[]> Of(Batch batch)
    {
        Dictionary<string, string[]> all = [];
        for (int place = 0; place < batch.Columns.Count; place++)
        {
            Column column = batch.Columns[place];
            all.Add(batch.Schema.Columns[place].Name, [batch.Schema.Columns[place].Type.ToString(), column.Type.ToString(), .. Enumerable.Range(0, batch.Count).Select(row => Of(column.ValueAt(row)))]);
        }
        return all;
    }

    /// <summary>The type in C# and all of its bits. Not Equals, for which 1.5 and 1.50 are the same, and two times in other zones too.</summary>
    public static string Of(object? value) => value switch
    {
        null => "null",
        bool bit => $"bool {bit}",
        long number => $"long {number:x16}",
        decimal number => $"decimal {string.Join(" ", decimal.GetBits(number).Select(part => part.ToString("x8")))}",
        WideNumber number => $"wide {number.Units:x32} {number.Scale}",
        DateTime time => $"time {time.Ticks} {time.Kind}",
        DateTimeOffset time => $"offset {time.Ticks} {time.Offset.Ticks}",
        string text => $"text {text.Length} {Short(MemoryMarshal.AsBytes(text.AsSpan()))}",
        ReadOnlyMemory<byte> bytes => $"bytes {bytes.Length} {Short(bytes.Span)}",
        _ => throw new InvalidOperationException($"No column can hold {value.GetType()}.")
    };

    /// <summary>Long ones as a hash, so that an error stays readable.</summary>
    private static string Short(ReadOnlySpan<byte> bytes) => Convert.ToHexString(bytes.Length <= 64 ? bytes : SHA256.HashData(bytes));
}
