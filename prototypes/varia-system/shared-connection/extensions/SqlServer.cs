using System.Data.Common;
using System.Reflection;
using System.Threading.Tasks;
using Microsoft.Data.SqlClient;
using Varia.Proof.Contract;

namespace Samples;

/// <summary>The connector. It brings the driver.</summary>
public sealed class SqlServer : IConnector
{
    public Assembly Driver => typeof(SqlConnection).Assembly;

    public DbConnection Create(string connection) => new SqlConnection(connection);

    public async Task<DbTransaction> BeginAsync(DbConnection connection)
    {
        await connection.OpenAsync();
        return await connection.BeginTransactionAsync();
    }

    public async Task EndAsync(DbTransaction transaction, bool commit)
    {
        await using DbTransaction ended = transaction;
        if (commit) await transaction.CommitAsync();
        else await transaction.RollbackAsync();
    }
}
