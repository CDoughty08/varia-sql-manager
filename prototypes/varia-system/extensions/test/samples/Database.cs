using System.Runtime.InteropServices;
using Microsoft.Data.Sqlite;
using Varia.Proof.Shared;

namespace Samples;

/// <summary>Calls the native library through the package, and also itself.</summary>
public sealed partial class Database : ISample
{
    [LibraryImport("e_sqlite3")]
    private static partial int sqlite3_libversion_number();

    public string Run(string input)
    {
        using var connection = new SqliteConnection("Data Source=:memory:;Pooling=False");
        connection.Open();
        using SqliteCommand command = connection.CreateCommand();
        command.CommandText = "CREATE TABLE t (name TEXT); INSERT INTO t VALUES ($name), ('second'); SELECT count(*) || ' rows, ' || min(name) || ', ' || sqlite_version() FROM t";
        command.Parameters.AddWithValue("$name", input);
        return $"{command.ExecuteScalar()}, {sqlite3_libversion_number()}";
    }
}
