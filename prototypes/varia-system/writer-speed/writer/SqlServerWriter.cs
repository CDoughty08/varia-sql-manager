using System.Collections.Generic;
using System.Data.Common;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Data.SqlClient;
using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>
/// Loads column batches with SqlBulkCopy, set to behave like an INSERT. The program compiles this folder into itself, and
/// also has it compiled as an extension, so both ways are the same source.
/// </summary>
public class SqlServerWriter : IWriter
{
    // SqlBulkCopy does none of the three by itself: it skips constraints and triggers, and puts the default where a value is null.
    private const SqlBulkCopyOptions LikeInsert = SqlBulkCopyOptions.CheckConstraints | SqlBulkCopyOptions.FireTriggers | SqlBulkCopyOptions.KeepNulls;

    public async Task<long> WriteAsync(string connection, string table, Schema schema, IEnumerable<Batch> batches, int rowsPerSend, CancellationToken stop)
    {
        await using var open = new SqlConnection(connection);
        await open.OpenAsync(stop);
        // Without a commit, leaving this block rolls everything back.
        await using var transaction = (SqlTransaction)await open.BeginTransactionAsync(stop);
        using var bulk = new SqlBulkCopy(open, LikeInsert, transaction) { DestinationTableName = table, BatchSize = rowsPerSend, BulkCopyTimeout = 0 };
        for (int place = 0; place < schema.Columns.Count; place++) bulk.ColumnMappings.Add(place, schema.Columns[place].Name);
        await using var reader = new BatchReader(schema, batches);
        await SendAsync(bulk, reader, stop);
        await transaction.CommitAsync(stop);
        return bulk.RowsCopied64;
    }

    protected virtual Task SendAsync(SqlBulkCopy bulk, DbDataReader reader, CancellationToken stop) => bulk.WriteToServerAsync(reader, stop);
}

/// <summary>
/// The same writer with the call that keeps its thread until the rows are sent. Only the measurement of the processor time uses
/// it: threads that wait for the asynchronous call spin, and that hides what the code of the writer costs. It cannot be stopped.
/// </summary>
public sealed class BlockingWriter : SqlServerWriter
{
    protected override Task SendAsync(SqlBulkCopy bulk, DbDataReader reader, CancellationToken stop)
    {
        bulk.WriteToServer(reader);
        return Task.CompletedTask;
    }
}
