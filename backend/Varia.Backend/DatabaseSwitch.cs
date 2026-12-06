using System.Globalization;
using Microsoft.Data.SqlClient;

namespace Varia.Backend;

/// <summary>Switches a SQL Server connection's database context using a cancellable <c>USE [escaped];</c> command.
/// <para>Microsoft.Data.SqlClient's <c>ChangeDatabaseAsync</c> delegates synchronously to <c>ChangeDatabase</c>, ignoring
/// cancellation tokens and hanging indefinitely when <c>ConnectTimeout</c> is 0. This helper is the sole documented
/// exception to the server-side <c>QUOTENAME</c>-only rule (docs/architecture.md): T-SQL <c>USE</c> cannot be
/// parameterized, <c>EXEC(N'USE ' + QUOTENAME(@db))</c> does not persist database context after <c>EXEC</c> returns,
/// and a session with <c>SET NOEXEC</c>/<c>PARSEONLY</c>/<c>SHOWPLAN</c> cannot run a pre-query <c>SELECT QUOTENAME(@db)</c>.</para></summary>
internal static class DatabaseSwitch
{
    /// <summary>Maximum SQL Server sysname length (nvarchar(128)).</summary>
    internal const int MaxNameLength = 128;

    /// <summary>Bounded fallback timeout when <see cref="SqlConnection.ConnectionTimeout"/> is 0 (infinite).</summary>
    internal const int FallbackTimeoutSeconds = 30;

    /// <summary>Validates <paramref name="database"/> as a NUL-free <c>sysname</c> (&lt;= 128 chars) and returns a
    /// bracket-escaped <c>USE [...];</c> statement.</summary>
    internal static string BuildUseSql(string database)
    {
        if (string.IsNullOrWhiteSpace(database) || database.Length > MaxNameLength || database.IndexOf('\0') >= 0)
            throw new RequestException("INVALID_PARAMS", "A valid database name is required.");
        return "USE [" + database.Replace("]", "]]", StringComparison.Ordinal) + "];";
    }

    /// <summary>Effective switch timeout in seconds: the connection's ConnectTimeout when positive, or
    /// <see cref="FallbackTimeoutSeconds"/> when ConnectTimeout is 0 (infinite).</summary>
    internal static int EffectiveTimeoutSeconds(int connectionTimeoutSeconds) =>
        connectionTimeoutSeconds > 0 ? connectionTimeoutSeconds : FallbackTimeoutSeconds;

    /// <summary>Switches <paramref name="connection"/> to <paramref name="database"/> with TDS Attention cancellation
    /// and a bounded fallback timeout.</summary>
    internal static async Task UseAsync(SqlConnection connection, string database, CancellationToken token)
    {
        var sql = BuildUseSql(database);
        token.ThrowIfCancellationRequested();
        var timeoutSeconds = EffectiveTimeoutSeconds(connection.ConnectionTimeout);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.CommandTimeout = 0;
        // Attention cancels even a USE blocked on an exclusive database lock; keep the token out of ExecuteNonQueryAsync
        // so SqlClient does not register a competing cancellation callback.
        using var cancel = timeout.Token.UnsafeRegister(SqlService.Attention, command);
        token.ThrowIfCancellationRequested();
        try
        {
            await command.ExecuteNonQueryAsync(CancellationToken.None);
        }
        catch (SqlException) when (timeout.IsCancellationRequested)
        {
            if (token.IsCancellationRequested) throw new OperationCanceledException(token);
            throw new TimeoutException("Switching databases timed out after " + timeoutSeconds.ToString(CultureInfo.InvariantCulture) + " seconds.");
        }
        if (timeout.IsCancellationRequested)
        {
            if (token.IsCancellationRequested) throw new OperationCanceledException(token);
            throw new TimeoutException("Switching databases timed out after " + timeoutSeconds.ToString(CultureInfo.InvariantCulture) + " seconds.");
        }
    }
}
