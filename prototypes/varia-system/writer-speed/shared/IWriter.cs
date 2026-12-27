using Varia.Proof.Rows;

namespace Varia.Proof.WriterSpeed;

/// <summary>What the program knows of a writer, whether it is built in or an extension.</summary>
public interface IWriter
{
    /// <summary>Adds all rows to a table and commits once. After an error the table is as before.</summary>
    /// <param name="connection">The connection string.</param>
    /// <param name="table">The name as SQL has it, with brackets where it needs them.</param>
    /// <param name="schema">Each column goes into the one with the same name.</param>
    /// <param name="rowsPerSend">After how many rows the driver ends one bulk insert and begins the next, or 0 for a single one.</param>
    /// <returns>The number of rows.</returns>
    Task<long> WriteAsync(string connection, string table, Schema schema, IEnumerable<Batch> batches, int rowsPerSend, CancellationToken stop);
}
