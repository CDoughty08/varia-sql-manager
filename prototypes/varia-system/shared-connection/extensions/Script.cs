using System;
using System.Data;
using System.Data.Common;
using System.Reflection;
using System.Threading.Tasks;
using Microsoft.Data.SqlClient;
using Varia.Proof.Contract;

namespace Samples;

/// <summary>The Script. It uses the driver of the connector, by the driver's own types.</summary>
public sealed class Script : IScript
{
    public const int Rows = 1000;

    public Assembly Driver => typeof(SqlConnection).Assembly;

    public async Task<Seen> RunAsync(DbConnection connection, DbTransaction transaction)
    {
        var open = (SqlConnection)connection;
        var inside = (SqlTransaction)transaction;

        using var rows = new DataTable();
        rows.Columns.Add("Source", typeof(string));
        rows.Columns.Add("Name", typeof(string));
        rows.Columns.Add("Amount", typeof(decimal));
        rows.Columns.Add("At", typeof(DateTime));
        for (int row = 0; row < Rows; row++) rows.Rows.Add("bulk", $"Name {row}", row / 100m, DateTime.UnixEpoch.AddMinutes(row));
        using var bulk = new SqlBulkCopy(open, SqlBulkCopyOptions.Default, inside) { DestinationTableName = "dbo.Work" };
        foreach (DataColumn column in rows.Columns) bulk.ColumnMappings.Add(column.ColumnName, column.ColumnName);
        await bulk.WriteToServerAsync(rows);

        await using (var insert = new SqlCommand("INSERT dbo.Work (Source, Name, Amount, At) VALUES (N'command', @name, @amount, SYSUTCDATETIME())", open, inside))
        {
            insert.Parameters.Add(new SqlParameter("@name", SqlDbType.NVarChar, 50) { Value = "One more" });
            insert.Parameters.Add(new SqlParameter("@amount", SqlDbType.Decimal) { Precision = 9, Scale = 2, Value = 12.5m });
            await insert.ExecuteNonQueryAsync();
        }

        await using var count = new SqlCommand("SELECT COUNT(CASE Source WHEN N'bulk' THEN 1 END), COUNT(CASE Source WHEN N'command' THEN 1 END), CONVERT(int, @@SPID) FROM dbo.Work", open, inside);
        await using SqlDataReader reader = await count.ExecuteReaderAsync();
        await reader.ReadAsync();
        return new(reader.GetInt32(0), reader.GetInt32(1), reader.GetInt32(2));
    }
}
