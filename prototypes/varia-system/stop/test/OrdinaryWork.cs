using Microsoft.Data.SqlClient;
using Varia.Proof.Contract;

namespace Varia.Proof.Stop;

/// <summary>Reads a file again and again, a block at a time, as a source step would. It ends only after a Stop.</summary>
[Tool("Read file")]
public sealed class ReadFile : IGraphStep
{
    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        byte[] block = new byte[1 << 20];
        await using var file = new FileStream(context.Setting<string>("file"), FileMode.Open, FileAccess.Read, FileShare.Read, 0, FileOptions.Asynchronous | FileOptions.SequentialScan);
        context.Point("began");
        while (true)
        {
            if (await file.ReadAsync(block, stop) == 0) file.Position = 0;
        }
    }
}

/// <summary>
/// Runs a query and reads what comes, as code would that Varia compiled: with the check in its loop. The token goes to the
/// driver, which tells the server. If the reading ends before the rows do, the step cancels the query itself.
/// </summary>
[Tool("Query")]
public sealed class Query : IGraphStep
{
    private const string Many = "sys.all_columns a CROSS JOIN sys.all_columns b CROSS JOIN sys.all_columns c";

    /// <summary>Each would run for hours. They only read.</summary>
    public static readonly (string Name, string Text)[] Kinds =
    [
        ("adds up, on one core", $"SELECT SUM(CAST(CHECKSUM(a.name, b.name, c.name) AS bigint)) FROM {Many} OPTION (MAXDOP 1)"),
        ("adds up, on as many cores as the server likes", $"SELECT SUM(CAST(CHECKSUM(a.name, b.name, c.name) AS bigint)) FROM {Many}"),
        ("sends rows", $"SELECT a.name, b.name, c.name FROM {Many}"),
        ("waits", "WAITFOR DELAY '10:00:00'")
    ];

    /// <summary>The step says this once, on its own thread, while no read is waiting.</summary>
    public const string BetweenRows = "between two rows";

    /// <summary>What the last query was doing, for one that does not end.</summary>
    public static volatile string At = "";

    public async Task<object?> RunAsync(IStepContext context, CancellationToken stop)
    {
        At = "open";
        await using var connection = new SqlConnection(context.Setting<string>("connection"));
        await connection.OpenAsync(stop);
        await using var command = new SqlCommand(Kinds.Single(kind => kind.Name == context.Setting<string>("query")).Text, connection) { CommandTimeout = 0 };
        context.Point("began");
        At = "execute";
        await using SqlDataReader reader = await command.ExecuteReaderAsync(stop);
        At = "read";
        bool more = true;
        try
        {
            for (int row = 1; more; row++)
            {
                StopSign.Check();
                more = await reader.ReadAsync(stop);
                if (row == 50) context.Point(BetweenRows);
            }
        }
        finally
        {
            At = "cancel";
            // Closing a reader reads all rows that are left, which can take hours, and a Cancel that comes later waits for that.
            if (more) command.Cancel();
            At = "close";
        }
        return null;
    }

    /// <summary>How many queries run on the server under this name.</summary>
    public static async Task<int> RunningAsync(string connection, string application)
    {
        await using var other = new SqlConnection(connection);
        await other.OpenAsync();
        await using var command = new SqlCommand("SELECT COUNT(*) FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id WHERE s.program_name = @name", other);
        command.Parameters.AddWithValue("@name", application);
        return (int)(await command.ExecuteScalarAsync())!;
    }

    public static string Connection(string application)
    {
        string? user = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER");
        var builder = new SqlConnectionStringBuilder
        {
            DataSource = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER") ?? throw new InvalidOperationException("VARIA_TEST_SQL_SERVER is not set."),
            ApplicationName = application, TrustServerCertificate = true, Pooling = false, IntegratedSecurity = string.IsNullOrEmpty(user)
        };
        if (!string.IsNullOrEmpty(user)) (builder.UserID, builder.Password) = (user, Environment.GetEnvironmentVariable("VARIA_TEST_SQL_PASSWORD"));
        return builder.ConnectionString;
    }
}
