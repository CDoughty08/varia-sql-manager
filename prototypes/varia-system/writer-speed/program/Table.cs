using System.Buffers.Binary;
using System.Globalization;
using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>
/// The two tables of the proof. Each value is worked out twice from the number of its row: here in C# for the writer, and in SQL
/// for the source table in the database. So a comparison there also finds a value that both ways of the writer change alike.
/// </summary>
internal sealed class Table
{
    public const int RowsPerBatch = 10_000;
    /// <summary>After this many rows all columns except Id begin again, so that making rows costs next to nothing.</summary>
    private const int DifferentRows = 100_000;

    private sealed record Made(ColumnInfo Info, bool Nullable, string Sql, Func<long, object?> Value);

    private readonly Made[] made;
    private readonly Column[][] pool;

    private Table(string name, IEnumerable<Made> columns)
    {
        (Name, made) = (name, [.. columns]);
        Schema = new Schema([new ColumnInfo("Id", ColumnType.BigInt), .. made.Select(column => column.Info)]);
        pool = [.. Enumerable.Range(0, DifferentRows / RowsPerBatch).Select(batch => made.Select(column => Fill(column, (long)batch * RowsPerBatch)).ToArray())];
    }

    /// <summary>5 columns: a key, a number, an amount, a time and a text.</summary>
    public static Table Narrow() => new("Narrow", new[] { ColumnKind.BigInt, ColumnKind.Decimal, ColumnKind.DateTime2, ColumnKind.Text }.Select((kind, at) => Make(kind, at, wide: false)));

    /// <summary>40 columns: a key and all types in turn, half of them with nulls.</summary>
    public static Table Wide() => new("Wide", Enumerable.Range(0, 39).Select(at => Make((ColumnKind)(at % 7), at, wide: at % 14 >= 7)));

    public static Table Of(string name) => name == "Narrow" ? Narrow() : name == "Wide" ? Wide() : throw new ArgumentException($"There is no table {name}.");

    public string Name { get; }
    public Schema Schema { get; }

    /// <param name="from">The Id of the first row.</param>
    public IEnumerable<Batch> Batches(long rows, long from = 0)
    {
        if (rows % RowsPerBatch != 0 || from % RowsPerBatch != 0) throw new ArgumentException($"Only multiples of {RowsPerBatch} rows.");
        for (long first = from; first < from + rows; first += RowsPerBatch)
        {
            long[] ids = new long[RowsPerBatch];
            for (int row = 0; row < ids.Length; row++) ids[row] = first + row;
            yield return new Batch(Schema, [new Column<long>(ColumnType.BigInt, ids), .. pool[first / RowsPerBatch % pool.Length]]);
        }
    }

    public string Create(string name, bool key) =>
        $"CREATE TABLE dbo.[{name}] (Id bigint NOT NULL{(key ? $" CONSTRAINT [PK_{name}] PRIMARY KEY CLUSTERED" : "")}, {string.Join(", ", made.Select(column => $"[{column.Info.Name}] {column.Info.Type} {(column.Nullable ? "NULL" : "NOT NULL")}"))});";

    /// <summary>Fills a table with the values that the writer should bring, without the writer.</summary>
    public string Insert(string name) => $"""
        INSERT dbo.[{name}] WITH (TABLOCK) SELECT s.value, {string.Join(", ", made.Select(column => column.Sql))}
        FROM GENERATE_SERIES(CAST(0 AS bigint), @rows - 1) AS s CROSS APPLY (SELECT n = s.value % {DifferentRows}) AS d;
        """;

    private static Column Fill(Made column, long first)
    {
        object?[] values = [.. Enumerable.Range(0, RowsPerBatch).Select(row => column.Value(first + row))];
        return column.Info.Type.Kind switch
        {
            ColumnKind.Bit => Of<bool>(column.Info.Type, values),
            ColumnKind.BigInt => Of<long>(column.Info.Type, values),
            ColumnKind.Decimal when column.Info.Type.NetType == typeof(decimal) => Of<decimal>(column.Info.Type, values),
            ColumnKind.Decimal => Of<WideNumber>(column.Info.Type, values),
            ColumnKind.DateTime2 => Of<DateTime>(column.Info.Type, values),
            ColumnKind.DateTimeOffset => Of<DateTimeOffset>(column.Info.Type, values),
            ColumnKind.Text => Of<string>(column.Info.Type, values),
            _ => Of<ReadOnlyMemory<byte>>(column.Info.Type, values)
        };
    }

    public static Column<T> Of<T>(ColumnType type, params object?[] values) =>
        new(type, [.. values.Select(value => value is null ? default! : (T)value)], values.Contains(null) ? [.. values.Select(value => value is null)] : null);

    private static Made Make(ColumnKind kind, int at, bool wide)
    {
        // A number below 1,000,003 that is different for each column.
        long times = 2 * at + 7919, plus = at * 104_729L;
        string x = $"((n * {times} + {plus}) % 1000003)";
        bool nullable = at % 2 == 1;
        ColumnType type = kind switch
        {
            ColumnKind.Bit => ColumnType.Bit,
            ColumnKind.BigInt => ColumnType.BigInt,
            ColumnKind.Decimal => wide ? ColumnType.Decimal(38, 10) : ColumnType.Decimal(18, 4),
            ColumnKind.DateTime2 => ColumnType.DateTime2(7),
            ColumnKind.DateTimeOffset => ColumnType.DateTimeOffset(7),
            ColumnKind.Text => ColumnType.Text(50),
            _ => ColumnType.Binary(16)
        };
        string time = $"DATEADD(ns, {x} * 7654321 % 10000000 * 100, DATEADD(second, {x} * 7654321 / 10000000 % 86400, DATEADD(day, {x} % 20000, CAST('2000-01-01' AS datetime2(7)))))";
        string sql = kind switch
        {
            ColumnKind.Bit => $"CAST({x} % 2 AS bit)",
            ColumnKind.BigInt => $"{x} * 1000003 - 500000000000",
            ColumnKind.Decimal when wide => $"CAST(CONCAT(IIF({x} % 2 = 1, '-', ''), {x}, '9876543210', RIGHT(CONCAT('0000000', {x}), 7), '.', RIGHT(CONCAT('0000000000', {x} * 997), 10)) AS decimal(38, 10))",
            ColumnKind.Decimal => $"CAST(CAST({x} * 7919 - 3000000000 AS decimal(18, 0)) * CAST(0.0001 AS decimal(5, 4)) AS decimal(18, 4))",
            ColumnKind.DateTime2 => time,
            ColumnKind.DateTimeOffset => $"TODATETIMEOFFSET({time}, CAST({x} % 1681 - 840 AS int))",
            // Some end with a space, which an ordinary comparison in SQL does not see.
            ColumnKind.Text => $"CONCAT(N'Zürich 東 ', {x}, N' ', REPLICATE(NCHAR(65 + {x} % 26), {x} % 30))",
            _ => $"IIF({x} % 2 = 1, CAST({x} * 1234577 AS binary(8)) + CAST({x} AS binary(8)), CAST(CAST({x} * 1234577 AS binary(8)) AS varbinary(8)))"
        };
        static DateTime Time(long x) => new DateTime(2000, 1, 1).AddDays(x % 20_000).AddTicks(x * 7_654_321 / 10_000_000 % 86_400 * 10_000_000 + x * 7_654_321 % 10_000_000);
        static ReadOnlyMemory<byte> Bytes(long x)
        {
            byte[] bytes = new byte[x % 2 == 1 ? 16 : 8];
            BinaryPrimitives.WriteInt64BigEndian(bytes, x * 1_234_577);
            if (bytes.Length > 8) BinaryPrimitives.WriteInt64BigEndian(bytes.AsSpan(8), x);
            return bytes;
        }
        Func<long, object?> value = kind switch
        {
            ColumnKind.Bit => x => x % 2 == 1,
            ColumnKind.BigInt => x => x * 1_000_003 - 500_000_000_000,
            ColumnKind.Decimal when wide => x => WideNumber.Parse(string.Create(CultureInfo.InvariantCulture, $"{(x % 2 == 1 ? "-" : "")}{x}9876543210{x:0000000}.{x * 997:0000000000}")),
            ColumnKind.Decimal => x => (x * 7919 - 3_000_000_000) / 10_000m,
            ColumnKind.DateTime2 => x => Time(x),
            ColumnKind.DateTimeOffset => x => new DateTimeOffset(Time(x), TimeSpan.FromMinutes(x % 1681 - 840)),
            ColumnKind.Text => x => string.Create(CultureInfo.InvariantCulture, $"Zürich 東 {x} ") + new string((char)('A' + x % 26), (int)(x % 30)),
            _ => x => Bytes(x)
        };
        long X(long n) => (n * times + plus) % 1_000_003;
        return new(new($"{kind}{at + 1}", type), nullable, nullable ? $"IIF({x} % 10 = 0, NULL, {sql})" : sql, n => nullable && X(n) % 10 == 0 ? null : value(X(n)));
    }
}
