using System.Security.Cryptography;
using Microsoft.Data.SqlClient;
using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>A database of our own, which is dropped at the end.</summary>
internal sealed class Scratch : IAsyncDisposable
{
    private readonly string name;

    private Scratch(string name) => this.name = name;

    private static string Server => Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER") is { Length: > 0 } server ? server : throw new InvalidOperationException("Set VARIA_TEST_SQL_SERVER.");
    private static string User => Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER") ?? "";
    public static bool WindowsSignIn => User == "";

    /// <summary>What bcp needs to reach the same table. It has no password, so this works only with a Windows sign-in.</summary>
    public string[] BcpArguments(string table, string direction, string file) => [$"{name}.dbo.{table}", direction, file, "-S", Server, "-T", "-u"];

    private static string Text(string database)
    {
        var text = new SqlConnectionStringBuilder { DataSource = Server, InitialCatalog = database, TrustServerCertificate = true, ConnectTimeout = 15 };
        if (WindowsSignIn) text.IntegratedSecurity = true;
        else (text.UserID, text.Password) = (User, Environment.GetEnvironmentVariable("VARIA_TEST_SQL_PASSWORD") ?? "");
        return text.ConnectionString;
    }

    public string Connection => Text(name);

    /// <param name="files">Sizes of the data and log files, so that no load waits for them to grow.</param>
    public static async Task<Scratch> MakeAsync((int DataGb, int LogGb)? files = null)
    {
        // The name and the mark are those of the live checks of the app, which also sweep one that stayed behind.
        var made = new Scratch($"VariaScratch_{DateTime.UtcNow:yyyyMMddHHmmss}_{RandomNumberGenerator.GetHexString(8, lowercase: true)}");
        await RunAsync(Text("master"), $"CREATE DATABASE [{made.name}]; ALTER DATABASE [{made.name}] SET RECOVERY SIMPLE;");
        try
        {
            await made.RunAsync("EXEC sys.sp_addextendedproperty @name = N'varia.scratch', @value = N'1';");
            if (files is { } size)
                await made.RunAsync($"""
                    DECLARE @data sysname = FILE_NAME(1), @log sysname = FILE_NAME(2), @sql nvarchar(max);
                    SET @sql = CONCAT(N'ALTER DATABASE [{made.name}] MODIFY FILE (NAME = ', QUOTENAME(@data), N', SIZE = {size.DataGb}GB); ALTER DATABASE [{made.name}] MODIFY FILE (NAME = ', QUOTENAME(@log), N', SIZE = {size.LogGb}GB);');
                    EXEC (@sql);
                    """);
        }
        catch { await made.DisposeAsync(); throw; }
        return made;
    }

    public async ValueTask DisposeAsync()
    {
        SqlConnection.ClearAllPools();
        await RunAsync(Text("master"), $"IF DB_ID(N'{name}') IS NOT NULL BEGIN ALTER DATABASE [{name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{name}]; END");
    }

    public Task<object?[]> RunAsync(string sql, params (string Name, object Value)[] values) => RunAsync(Connection, sql, values);

    /// <summary>Runs SQL and gives the first row, or nothing.</summary>
    private static async Task<object?[]> RunAsync(string connection, string sql, params (string Name, object Value)[] values)
    {
        await using var open = new SqlConnection(connection);
        await open.OpenAsync();
        await using var command = new SqlCommand(sql, open) { CommandTimeout = 900 };
        foreach ((string name, object value) in values) command.Parameters.AddWithValue(name, value);
        await using SqlDataReader reader = await command.ExecuteReaderAsync();
        object?[] row = [];
        do
        {
            while (await reader.ReadAsync())
            {
                if (row.Length > 0) continue;
                row = new object?[reader.FieldCount];
                for (int place = 0; place < row.Length; place++) row[place] = reader.IsDBNull(place) ? null : reader.GetValue(place);
            }
        } while (await reader.NextResultAsync());
        return row;
    }

    /// <summary>
    /// Compares two tables in the database, bit for bit. Rows belong together by Id. Text, binary and times with a zone are
    /// compared as bytes and by length, because SQL takes 'a' and 'a ', 0x01 and 0x0100, and one moment in two zones for equal.
    /// </summary>
    /// <returns>Null if they are the same, otherwise what differs.</returns>
    public async Task<string?> DifferenceAsync(Schema schema, string source, string target)
    {
        string Values(string of, Schema columns) => string.Join(", ", columns.Columns.Select(column => (Name: $"{of}.[{column.Name}]", column.Type)).Select(column => column.Type.Kind switch
        {
            ColumnKind.Text or ColumnKind.Binary => $"CAST({column.Name} AS varbinary({(column.Type.Length is { } length ? $"{length * 2}" : "max")})), DATALENGTH({column.Name})",
            ColumnKind.DateTimeOffset => $"CAST({column.Name} AS varbinary(11))",
            _ => column.Name
        }));
        object?[] found = await RunAsync($"""
            SELECT (SELECT COUNT_BIG(*) FROM dbo.[{source}]), (SELECT COUNT_BIG(*) FROM dbo.[{target}]),
                (SELECT COUNT_BIG(*) FROM dbo.[{source}] AS s FULL JOIN dbo.[{target}] AS t ON s.Id = t.Id
                 WHERE s.Id IS NULL OR t.Id IS NULL OR NOT EXISTS (SELECT {Values("s", schema)} INTERSECT SELECT {Values("t", schema)}));
            """);
        (long rows, long written, long different) = ((long)found[0]!, (long)found[1]!, (long)found[2]!);
        if (rows == written && different == 0) return null;
        List<string> columns = [];
        foreach (ColumnInfo column in schema.Columns)
        {
            var one = new Schema(column);
            object?[] any = await RunAsync($"SELECT COUNT_BIG(*) FROM dbo.[{source}] AS s JOIN dbo.[{target}] AS t ON s.Id = t.Id WHERE NOT EXISTS (SELECT {Values("s", one)} INTERSECT SELECT {Values("t", one)});");
            if ((long)any[0]! > 0) columns.Add(column.Name);
        }
        return $"{rows} rows in the source, {written} in the target, {different} differ or are missing, in {(columns.Count == 0 ? "no column" : string.Join(", ", columns))}";
    }
}
