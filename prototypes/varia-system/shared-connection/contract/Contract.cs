using System.Data.Common;
using System.Reflection;

namespace Varia.Proof.Contract;

// What the program and its extensions share. It names no driver, only types of .NET.

public interface IUsesDriver
{
    /// <summary>The loaded copy of the driver that the code of this extension uses.</summary>
    Assembly Driver { get; }
}

/// <summary>Opens a connection with a transaction, owns both, and is the only one that ends them.</summary>
public interface IConnector : IUsesDriver
{
    DbConnection Create(string connection);
    Task<DbTransaction> BeginAsync(DbConnection connection);
    Task EndAsync(DbTransaction transaction, bool commit);
}

/// <summary>Works in a transaction that somebody else opened.</summary>
public interface IScript : IUsesDriver
{
    /// <returns>What it saw in the table before the transaction ended.</returns>
    Task<Seen> RunAsync(DbConnection connection, DbTransaction transaction);
}

/// <summary>Works by itself, on connections of its own.</summary>
public interface IOther : IUsesDriver
{
    Task ExecuteAsync(string connection, string sql);
    Task<Seen> CountAsync(string connection, string table);
    /// <summary>Writes rows in a transaction of its own and commits them.</summary>
    Task<Seen> WriteAsync(string connection);
}

/// <param name="Bulk">Rows that a bulk copy wrote.</param>
/// <param name="Command">Rows that an ordinary command wrote.</param>
/// <param name="Session">The session on the server that saw them.</param>
public sealed record Seen(int Bulk, int Command, int Session)
{
    public override string ToString() => $"{Bulk} + {Command} rows";
}
