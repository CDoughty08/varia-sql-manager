using System.Globalization;
using Microsoft.Data.SqlClient;
using Panel.Sdk;

namespace SqlServer;

/// <summary>Reads the names of tables and columns. The text of each query is constant.</summary>
internal static class Catalog
{
    private const int PageSize = 100;

    private const string TablesSql = """
        SELECT s.name, t.name FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id
        WHERE t.is_ms_shipped = 0 AND (@text = N'' OR CHARINDEX(@text COLLATE Latin1_General_100_CI_AS, s.name COLLATE Latin1_General_100_CI_AS + N'.' + t.name COLLATE Latin1_General_100_CI_AS) > 0)
        ORDER BY s.name, t.name OFFSET @skip ROWS FETCH NEXT @take ROWS ONLY;
        """;

    private const string ColumnsSql = """
        SELECT c.name, TYPE_NAME(c.system_type_id), TYPE_NAME(c.user_type_id), c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed, c.generated_always_type, d.definition, ty.is_user_defined, c.default_object_id
        FROM sys.columns AS c JOIN sys.types AS ty ON ty.user_type_id = c.user_type_id
        LEFT JOIN sys.default_constraints AS d ON d.object_id = c.default_object_id
        WHERE c.object_id = OBJECT_ID(@table, N'U') ORDER BY c.column_id;
        """;

    public static async Task<ChoicePage> FindTables(Connection target, Search search, CancellationToken stop)
    {
        var skip = search.After is null ? 0 : int.Parse(search.After, CultureInfo.InvariantCulture);
        await using var connection = await Open(target, stop);
        await using var command = new SqlCommand(TablesSql, connection) { CommandTimeout = 15 };
        // Brackets are how a name is written, not part of it.
        command.Parameters.AddWithValue("@text", search.Text.Trim().Replace("[", "").Replace("]", ""));
        command.Parameters.AddWithValue("@skip", skip);
        command.Parameters.AddWithValue("@take", PageSize + 1);
        var found = new List<Choice>();
        await using var reader = await command.ExecuteReaderAsync(stop);
        while (await reader.ReadAsync(stop)) found.Add(new(TableName.Show(reader.GetString(0), reader.GetString(1))));
        return found.Count > PageSize ? new(found[..PageSize], (skip + PageSize).ToString(CultureInfo.InvariantCulture)) : new(found);
    }

    public static async Task<Columns> FindColumns(Connection target, string table, CancellationToken stop)
    {
        var quoted = TableName.Quote(table);
        await using var connection = await Open(target, stop);
        await using var command = new SqlCommand(ColumnsSql, connection) { CommandTimeout = 15 };
        command.Parameters.AddWithValue("@table", quoted);
        var found = new List<TargetColumn>();
        await using var reader = await command.ExecuteReaderAsync(stop);
        while (await reader.ReadAsync(stop))
        {
            var name = reader.GetString(0);
            var type = TypeOf(reader);
            // Without the right to see definitions, a login still sees that there is a default.
            var whenEmpty = !reader.IsDBNull(10) ? $"its default, {reader.GetString(10)}" : reader.GetInt32(12) != 0 ? "its default" : reader.GetBoolean(6) ? "NULL" : null;
            found.Add(
                reader.GetBoolean(8) ? new(name, type, Closed: "The table works it out")
                : reader.GetByte(9) != 0 || type == "timestamp" ? new(name, type, Closed: "The server fills it")
                : reader.GetBoolean(7) ? new(name, type, OpenIf: new(nameof(WriteToSqlServer.Identity), nameof(IdentityValues.Keep), "The table numbers it"))
                : new(name, type, whenEmpty));
        }
        return found.Count > 0 ? new(found) : throw new InvalidOperationException($"There is no table {table} on this connection, or you may not see it.");
    }

    /// <summary>The type as it is written in SQL. A type of the user's own is written as the one it is made of.</summary>
    private static string TypeOf(SqlDataReader row)
    {
        var name = row.IsDBNull(1) || !row.GetBoolean(11) && !row.IsDBNull(2) ? row.GetString(2) : row.GetString(1);
        int length = row.GetInt16(3), precision = row.GetByte(4), scale = row.GetByte(5);
        return name switch
        {
            "nvarchar" or "nchar" => $"{name}({(length < 0 ? "max" : length / 2)})",
            "varchar" or "char" or "varbinary" or "binary" => $"{name}({(length < 0 ? "max" : length)})",
            "decimal" or "numeric" => $"{name}({precision},{scale})",
            "datetime2" or "datetimeoffset" or "time" => $"{name}({scale})",
            _ => name
        };
    }

    private static async Task<SqlConnection> Open(Connection target, CancellationToken stop)
    {
        var text = new SqlConnectionStringBuilder(target.Text) { ApplicationName = "Varia panel proof", ConnectTimeout = 8, ConnectRetryCount = 0 };
        var connection = new SqlConnection(text.ConnectionString);
        try { await connection.OpenAsync(stop); return connection; }
        catch { await connection.DisposeAsync(); throw; }
    }
}
