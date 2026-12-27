using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>The tests. Every one that uses the writer runs for both ways.</summary>
internal static class Cases
{
    private static readonly List<object> Results = [];

    public static async Task RunAsync()
    {
        string work = Directory.CreateTempSubdirectory("varia-writer-").FullName;
        try
        {
            string folder = await Ways.CompileAsync(work);
            await using Scratch scratch = await Scratch.MakeAsync();
            await SmallLoadsAsync(scratch, folder);
            foreach (string way in Ways.Both)
            {
                IWriter writer = Ways.Writer(way, folder);
                await CaseAsync($"{way}: values at the edges arrive bit for bit", () => EdgesAsync(scratch, writer));
                await CaseAsync($"{way}: a check constraint refuses the load and nothing stays", () => ConstraintAsync(scratch, writer));
                await CaseAsync($"{way}: a trigger sees every row once", () => TriggerAsync(scratch, writer));
                await CaseAsync($"{way}: a null stays null, and a column that does not come gets its default", () => DefaultAsync(scratch, writer));
                await CaseAsync($"{way}: a source that fails in the middle leaves nothing", () => HalfwayAsync(scratch, writer));
            }
            await CaseAsync("SqlBulkCopy with its own settings fails the same three tests", () => PlainAsync(scratch));
            await CaseAsync("the comparison notices every kind of change", () => ComparisonAsync(scratch));
        }
        finally { Leave(work); }
        await SaveAsync(Results);
    }

    public static async Task SaveAsync(IEnumerable<object> cases)
    {
        string text = JsonSerializer.Serialize(cases);
        if (Environment.GetEnvironmentVariable("VARIA_PROOF_CASES") is { Length: > 0 } file) await File.WriteAllTextAsync(file, text);
        else Console.WriteLine(text);
    }

    /// <summary>Windows keeps the files of code that is still loaded, so a few may stay in the temporary folder.</summary>
    public static void Leave(string work)
    {
        try { Directory.Delete(work, recursive: true); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    private static async Task CaseAsync(string name, Func<Task<string>> test)
    {
        try { Results.Add(new { name, passed = true, detail = await test() }); }
        // Never the text of a SqlException, which can name the server.
        catch (Exception error) when (SqlError(error) is { } number) { Results.Add(new { name, passed = false, detail = $"SQL error {number}" }); }
        catch (Exception error) { Results.Add(new { name, passed = false, detail = $"{error.GetType().Name}: {error.Message}" }); }
        Console.WriteLine(Results[^1]);
    }

    // The extension brings its own driver, so its SqlException is another type than ours, and "catch (SqlException)" misses it.
    public static int? SqlError(Exception error) => error.GetType().FullName == typeof(SqlException).FullName ? (int)error.GetType().GetProperty(nameof(SqlException.Number))!.GetValue(error)! : null;

    private static void Expect(bool holds, string otherwise) { if (!holds) throw new InvalidOperationException(otherwise); }

    private static void Same<T>(T expected, T found, string what) => Expect(Equals(expected, found), $"{what}: expected {expected}, found {found}");

    // In a process of its own for each load, exactly as in the timed loads.
    private static async Task SmallLoadsAsync(Scratch scratch, string folder)
    {
        foreach ((Table table, long rows) in new[] { (Table.Narrow(), 120_000L), (Table.Wide(), 110_000L) })
        {
            await scratch.RunAsync(table.Create($"{table.Name}Source", key: false));
            await scratch.RunAsync(table.Insert($"{table.Name}Source"), ("@rows", rows));
            foreach (string way in Ways.Both)
                foreach (bool key in new[] { false, true })
                    foreach (int rowsPerSend in new[] { 0, 25_000 })
                        await CaseAsync($"{way}: {table.Name}, {(key ? "clustered key" : "no index")}, {(rowsPerSend == 0 ? "one send" : $"{rowsPerSend} rows per send")}, equals the source", async () =>
                        {
                            await scratch.RunAsync($"DROP TABLE IF EXISTS dbo.Target; {table.Create("Target", key)}");
                            Loaded loaded = await OneLoad.StartAsync(scratch, way, folder, table, "dbo.Target", "", rows, rowsPerSend, warmUp: false);
                            Same(rows, loaded.Rows, "rows that the writer counted");
                            Same(null, await scratch.DifferenceAsync(table.Schema, $"{table.Name}Source", "Target"), "difference");
                            Same($"{(way == Ways.BuiltIn ? "program" : "extension")}, 1 driver there, version 7.0.0.0", loaded.Origin, "where the writer and its driver came from");
                            Expect(!loaded.OtherDriver, "the program had loaded a driver of its own beside the extension");
                            return $"{rows} rows";
                        });
            foreach (string way in Ways.Both)
                await CaseAsync($"{way}: {table.Name}, with the blocking call, equals the source", async () =>
                {
                    await scratch.RunAsync($"DROP TABLE IF EXISTS dbo.Target; {table.Create("Target", key: false)}");
                    Loaded loaded = await OneLoad.StartAsync(scratch, way, folder, table, "dbo.Target", "", rows, 0, warmUp: false, call: Ways.Blocking);
                    Same(rows, loaded.Rows, "rows that the writer counted");
                    Same(null, await scratch.DifferenceAsync(table.Schema, $"{table.Name}Source", "Target"), "difference");
                    Same(Ways.Blocking, loaded.Call, "the call that was used");
                    return $"{rows} rows";
                });
        }
    }

    private static Task<long> WriteAsync(Scratch scratch, IWriter writer, string table, Batch[] batches, int rowsPerSend = 0) =>
        writer.WriteAsync(scratch.Connection, table, batches[0].Schema, batches, rowsPerSend, CancellationToken.None);

    private static async Task<string> EdgesAsync(Scratch scratch, IWriter writer)
    {
        ColumnType wide = ColumnType.Decimal(38, 10), whole = ColumnType.Decimal(38, 0), time = ColumnType.DateTime2(7), zone = ColumnType.DateTimeOffset(7);
        var schema = new Schema(new("Id", ColumnType.BigInt), new("Flag", ColumnType.Bit), new("Number", ColumnType.BigInt), new("Money", ColumnType.Decimal(28, 4)), new("Wide", wide), new("Whole", whole),
            new("Time", time), new("Zone", zone), new("Short", ColumnType.Text(10)), new("Long", ColumnType.Text()), new("Bytes", ColumnType.Binary()));
        string most = new('9', 28), longText = string.Concat(Enumerable.Repeat("abc😀é ", 200_000));
        Batch batch = new(schema,
            Table.Of<long>(ColumnType.BigInt, 1L, 2L, 3L, 4L),
            Table.Of<bool>(ColumnType.Bit, true, false, null, false),
            Table.Of<long>(ColumnType.BigInt, long.MaxValue, long.MinValue, null, 0L),
            Table.Of<decimal>(ColumnType.Decimal(28, 4), 999999999999999999999999.9999m, -999999999999999999999999.9999m, null, 0.0001m),
            Table.Of<WideNumber>(wide, WideNumber.Parse($"{most}.9999999999"), WideNumber.Parse($"-{most}.9999999999"), null, WideNumber.Parse("0.0000000001")),
            Table.Of<WideNumber>(whole, WideNumber.Parse(new('9', 38)), WideNumber.Parse("-1"), null, WideNumber.Parse("0")),
            Table.Of<DateTime>(time, DateTime.MaxValue, DateTime.MinValue, null, new DateTime(2026, 12, 26, 13, 14, 15).AddTicks(1234567)),
            Table.Of<DateTimeOffset>(zone, new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.FromHours(14)), new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.FromHours(-14)).AddTicks(1), null, DateTimeOffset.UnixEpoch),
            Table.Of<string>(ColumnType.Text(10), "", " a ", null, "東京😀"),
            Table.Of<string>(ColumnType.Text(), longText, "", null, "x "),
            Table.Of<ReadOnlyMemory<byte>>(ColumnType.Binary(), (ReadOnlyMemory<byte>)Array.Empty<byte>(), (ReadOnlyMemory<byte>)new byte[] { 0, 1, 0 }, null, new ReadOnlyMemory<byte>([9, 8, 7, 6], 1, 2)));
        string columns = string.Join(", ", schema.Columns.Select(column => $"[{column.Name}] {column.Type} NULL"));
        await scratch.RunAsync($$"""
            DROP TABLE IF EXISTS dbo.EdgeSource, dbo.Edge;
            CREATE TABLE dbo.EdgeSource ({{columns}}); CREATE TABLE dbo.Edge ({{columns}});
            INSERT dbo.EdgeSource VALUES
            (1, 1, 9223372036854775807, 999999999999999999999999.9999, {{most}}.9999999999, {{new string('9', 38)}}, '9999-12-31T23:59:59.9999999', '2026-01-01T00:00:00+14:00', N'', REPLICATE(CAST(N'abc😀é ' AS nvarchar(max)), 200000), 0x),
            (2, 0, -9223372036854775808, -999999999999999999999999.9999, -{{most}}.9999999999, -1, '0001-01-01', '2026-01-01T00:00:00.0000001-14:00', N' a ', N'', 0x000100),
            (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
            (4, 0, 0, 0.0001, 0.0000000001, 0, '2026-12-26T13:14:15.1234567', '1970-01-01T00:00:00+00:00', N'東京😀', N'x ', 0x0807);
            """);
        Same(4L, await WriteAsync(scratch, writer, "dbo.Edge", [batch]), "rows");
        Same(null, await scratch.DifferenceAsync(schema, "EdgeSource", "Edge"), "difference");
        return $"4 rows, 11 columns, a text of {longText.Length} characters";
    }

    private static readonly Schema Numbers = new(new("Id", ColumnType.BigInt), new("Amount", ColumnType.BigInt));

    private static Batch Amounts(long first, params object?[] amounts) => new(Numbers, Table.Of<long>(ColumnType.BigInt, [.. amounts.Select((_, at) => (object)(first + at))]), Table.Of<long>(ColumnType.BigInt, amounts));

    private static async Task<long> CountAsync(Scratch scratch, string sql, string what)
    {
        object?[] row = await scratch.RunAsync(sql);
        return row is [not null] ? Convert.ToInt64(row[0]) : throw new InvalidOperationException($"{what} gave no number");
    }

    private const string Checked = "DROP TABLE IF EXISTS dbo.Checked; CREATE TABLE dbo.Checked (Id bigint NOT NULL, Amount bigint NULL CONSTRAINT CK_Amount CHECK (Amount > 0));";

    private static async Task<string> ConstraintAsync(Scratch scratch, IWriter writer)
    {
        foreach (int rowsPerSend in new[] { 0, 2 })
        {
            await scratch.RunAsync(Checked);
            int number = 0;
            // The bad row comes last, so with two rows per send the first send has already gone in.
            try { await WriteAsync(scratch, writer, "dbo.Checked", [Amounts(1, 5L, 6L), Amounts(3, 7L, 0L)], rowsPerSend); }
            catch (Exception error) when (SqlError(error) is { } found) { number = found; }
            Same(547, number, "SQL error");
            Same(0L, await CountAsync(scratch, "SELECT COUNT_BIG(*) FROM dbo.Checked", "the count"), "rows that stayed");
            Same(2L, await WriteAsync(scratch, writer, "dbo.Checked", [Amounts(1, 5L, null)], rowsPerSend), "good rows");
            // After a load that skipped it, SQL Server marks a constraint as not trusted.
            Same(0L, await CountAsync(scratch, "SELECT CAST(is_not_trusted AS bigint) FROM sys.check_constraints WHERE name = 'CK_Amount'", "the constraint"), "mark for not trusted");
        }
        return "error 547, with one send and with two";
    }

    private const string Watched = """
        DROP TABLE IF EXISTS dbo.Watched, dbo.Seen;
        CREATE TABLE dbo.Watched (Id bigint NOT NULL, Amount bigint NULL);
        CREATE TABLE dbo.Seen (Firing int IDENTITY(1, 1) NOT NULL, Rows bigint NOT NULL, Ids bigint NOT NULL);
        EXEC (N'CREATE TRIGGER dbo.Watch ON dbo.Watched AFTER INSERT AS INSERT dbo.Seen (Rows, Ids) SELECT COUNT_BIG(*), ISNULL(SUM(Id), 0) FROM inserted;');
        """;

    private static async Task<string> TriggerAsync(Scratch scratch, IWriter writer)
    {
        foreach ((int rowsPerSend, long firings) in new[] { (0, 1L), (2, 3L) })
        {
            await scratch.RunAsync(Watched);
            Same(5L, await WriteAsync(scratch, writer, "dbo.Watched", [Amounts(1, 5L, 6L, 7L), Amounts(4, 8L, 9L)], rowsPerSend), "rows");
            Same(5L, await CountAsync(scratch, "SELECT ISNULL(SUM(Rows), 0) FROM dbo.Seen", "the trigger"), "rows that the trigger saw");
            Same(15L, await CountAsync(scratch, "SELECT ISNULL(SUM(Ids), 0) FROM dbo.Seen", "the trigger"), "sum of the ids that the trigger saw");
            Same(firings, await CountAsync(scratch, "SELECT COUNT_BIG(*) FROM dbo.Seen", "the trigger"), "how often it fired");
        }
        return "fired once for one send, and once for each of three sends";
    }

    private const string Defaults = "DROP TABLE IF EXISTS dbo.Defaults; CREATE TABLE dbo.Defaults (Id bigint NOT NULL, Amount bigint NULL DEFAULT 42, Note nvarchar(10) NOT NULL DEFAULT N'made here');";
    private const string DefaultsRight = "SELECT COUNT_BIG(*) FROM dbo.Defaults WHERE Note = N'made here' AND ((Id = 1 AND Amount IS NULL) OR (Id = 2 AND Amount = 7))";

    private static async Task<string> DefaultAsync(Scratch scratch, IWriter writer)
    {
        await scratch.RunAsync(Defaults);
        Same(2L, await WriteAsync(scratch, writer, "dbo.Defaults", [Amounts(1, null, 7L)]), "rows");
        Same(2L, await CountAsync(scratch, DefaultsRight, "the count"), "rows as an INSERT would leave them");
        return "2 rows";
    }

    private static async Task<string> HalfwayAsync(Scratch scratch, IWriter writer)
    {
        await scratch.RunAsync(Checked);
        static IEnumerable<Batch> Broken()
        {
            yield return Amounts(1, 5L, 6L, 7L);
            throw new InvalidDataException("the source broke");
        }
        string caught = "nothing";
        try { await writer.WriteAsync(scratch.Connection, "dbo.Checked", Numbers, Broken(), 2, CancellationToken.None); }
        catch (InvalidDataException error) { caught = error.Message; }
        Same("the source broke", caught, "error");
        Same(0L, await CountAsync(scratch, "SELECT COUNT_BIG(*) FROM dbo.Checked", "the count"), "rows that stayed");
        return "with one of two sends already there";
    }

    // Shows that the three tests above can fail: this is the fast writer that skips everything.
    private static async Task<string> PlainAsync(Scratch scratch)
    {
        async Task Load(string table, Batch batch)
        {
            using var bulk = new SqlBulkCopy(scratch.Connection) { DestinationTableName = table };
            for (int place = 0; place < batch.Schema.Columns.Count; place++) bulk.ColumnMappings.Add(place, batch.Schema.Columns[place].Name);
            await bulk.WriteToServerAsync(new BatchReader(batch.Schema, [batch]));
        }
        await scratch.RunAsync(Checked + Watched + Defaults);
        await Load("dbo.Checked", Amounts(1, 0L));
        Same(1L, await CountAsync(scratch, "SELECT COUNT_BIG(*) FROM dbo.Checked WHERE Amount = 0", "the count"), "bad rows that went in");
        await Load("dbo.Watched", Amounts(1, 5L));
        Same(0L, await CountAsync(scratch, "SELECT COUNT_BIG(*) FROM dbo.Seen", "the trigger"), "how often the trigger fired");
        await Load("dbo.Defaults", Amounts(1, null, 7L));
        Same(1L, await CountAsync(scratch, "SELECT COUNT_BIG(*) FROM dbo.Defaults WHERE Id = 1 AND Amount = 42", "the count"), "nulls that became the default");
        return "a bad row went in, no trigger fired, a null became 42";
    }

    private static async Task<string> ComparisonAsync(Scratch scratch)
    {
        var schema = new Schema(new("Id", ColumnType.BigInt), new("Amount", ColumnType.Decimal(38, 10)), new("Time", ColumnType.DateTime2(7)), new("Zone", ColumnType.DateTimeOffset(7)), new("Name", ColumnType.Text(50)), new("Bytes", ColumnType.Binary(16)));
        string[] changes =
        [
            "UPDATE dbo.Right2 SET Amount += 0.0000000001 WHERE Id = 1", "UPDATE dbo.Right2 SET Amount = NULL WHERE Id = 1", "UPDATE dbo.Right2 SET Amount = 0 WHERE Id = 2",
            "UPDATE dbo.Right2 SET Time = DATEADD(ns, 100, Time) WHERE Id = 1", "UPDATE dbo.Right2 SET Zone = SWITCHOFFSET(Zone, '+02:00') WHERE Id = 1",
            "UPDATE dbo.Right2 SET Name = N'a ' WHERE Id = 1", "UPDATE dbo.Right2 SET Name = N'A' WHERE Id = 1", "UPDATE dbo.Right2 SET Name = N'' WHERE Id = 2", "UPDATE dbo.Right2 SET Bytes = 0x0100 WHERE Id = 1",
            "DELETE dbo.Right2 WHERE Id = 2", "INSERT dbo.Right2 SELECT * FROM dbo.Right2 WHERE Id = 1", "INSERT dbo.Right2 (Id) VALUES (3)", "UPDATE dbo.Right2 SET Id = 1"
        ];
        string columns = string.Join(", ", schema.Columns.Select(column => $"[{column.Name}] {column.Type} NULL"));
        const string rows = "(1, 1.5, '2026-01-01', '2026-01-01T12:00:00+01:00', N'a', 0x01), (2, NULL, NULL, NULL, NULL, NULL)";
        foreach (string change in changes.Prepend(""))
        {
            await scratch.RunAsync($"DROP TABLE IF EXISTS dbo.Left1, dbo.Right2; CREATE TABLE dbo.Left1 ({columns}); CREATE TABLE dbo.Right2 ({columns}); INSERT dbo.Left1 VALUES {rows}; INSERT dbo.Right2 VALUES {rows}; {change};");
            Same(change != "", await scratch.DifferenceAsync(schema, "Left1", "Right2") is not null, $"a difference after \"{change}\"");
        }
        return $"{changes.Length} changes";
    }
}
