using System.Data;
using System.Reflection;
using System.Threading.Tasks;
using Microsoft.Data.SqlClient;
using Varia.Proof.Contract;

namespace Samples;

/// <summary>
/// The third extension. It builds on nothing and brings an older version of the driver. The test also counts with it, so the
/// count comes from another connection, and from other code than what is tested.
/// </summary>
public sealed class OtherDriver : IOther
{
    public Assembly Driver => typeof(SqlConnection).Assembly;

    public async Task ExecuteAsync(string connection, string sql)
    {
        await using SqlConnection open = await OpenAsync(connection);
        await using var command = new SqlCommand(sql, open) { CommandTimeout = 120 };
        await command.ExecuteNonQueryAsync();
    }

    public async Task<Seen> CountAsync(string connection, string table)
    {
        await using SqlConnection open = await OpenAsync(connection);
        return await CountAsync(open, null, table);
    }

    public async Task<Seen> WriteAsync(string connection)
    {
        await using SqlConnection open = await OpenAsync(connection);
        await using var transaction = (SqlTransaction)await open.BeginTransactionAsync();
        using var rows = new DataTable();
        rows.Columns.Add("Source", typeof(string));
        for (int row = 0; row < 500; row++) rows.Rows.Add("bulk");
        using var bulk = new SqlBulkCopy(open, SqlBulkCopyOptions.Default, transaction) { DestinationTableName = "dbo.Other" };
        // Without this, the first column goes to the first of the table, which is the identity.
        bulk.ColumnMappings.Add("Source", "Source");
        await bulk.WriteToServerAsync(rows);
        await using var insert = new SqlCommand("INSERT dbo.Other (Source) VALUES (N'command')", open, transaction);
        await insert.ExecuteNonQueryAsync();
        Seen seen = await CountAsync(open, transaction, "dbo.Other");
        await transaction.CommitAsync();
        return seen;
    }

    private static async Task<SqlConnection> OpenAsync(string connection)
    {
        var open = new SqlConnection(connection);
        try { await open.OpenAsync(); }
        catch { await open.DisposeAsync(); throw; }
        return open;
    }

    // The name of the table is one of two that the test writes itself.
    private static async Task<Seen> CountAsync(SqlConnection open, SqlTransaction? transaction, string table)
    {
        await using var count = new SqlCommand($"SELECT COUNT(CASE Source WHEN N'bulk' THEN 1 END), COUNT(CASE Source WHEN N'command' THEN 1 END), CONVERT(int, @@SPID) FROM {table}", open, transaction);
        await using SqlDataReader reader = await count.ExecuteReaderAsync();
        await reader.ReadAsync();
        return new(reader.GetInt32(0), reader.GetInt32(1), reader.GetInt32(2));
    }
}
