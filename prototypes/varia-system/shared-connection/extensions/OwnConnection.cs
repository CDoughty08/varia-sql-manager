using System;
using System.Data.Common;
using System.Reflection;
using System.Threading.Tasks;
using Microsoft.Data.SqlClient;
using Varia.Proof.Contract;

namespace Samples;

/// <summary>
/// The mistake that the test has to notice: it does the same work as <see cref="Script"/>, whose source is compiled into it,
/// but quietly on a connection of its own.
/// </summary>
public sealed class OwnConnection : IScript
{
    public Assembly Driver => typeof(SqlConnection).Assembly;

    public async Task<Seen> RunAsync(DbConnection connection, DbTransaction transaction)
    {
        await using var own = (SqlConnection)((ICloneable)connection).Clone();
        await own.OpenAsync();
        await using DbTransaction inside = await own.BeginTransactionAsync();
        Seen seen = await new Script().RunAsync(own, inside);
        await inside.CommitAsync();
        return seen;
    }
}
