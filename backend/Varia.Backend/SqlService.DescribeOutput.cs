using System.Data;
using Microsoft.Data.SqlClient;
using Varia.Backend.Language;

namespace Varia.Backend;

internal sealed partial class SqlService
{
    private async Task<DescribeOutputResult> DescribeOutputAsync(DescribeOutputRequest request, CancellationToken cancellation)
    {
        var unavailable = DescribeOutputResult.Unavailable(request.Version);
        var id = request.ConnectionId;
        var session = request.SessionId;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromSeconds(12));
        var token = timeout.Token;
        bool Current() => !token.IsCancellationRequested && !sessions.ContainsKey(session) && !activeSessions.ContainsKey(session) &&
            !queries.Values.Any(running => running.SessionId == session) && connections.ContainsKey(id) &&
            profiles.TryGetValue(id, out var profile) && (!profile.Contained || homes.GetValueOrDefault(id) == request.Database) &&
            BindingRevisionOf(id) == request.BindingRevision;

        if (!Current() || !language.BeginDescribe(request, timeout)) return unavailable;
        try
        {
            // Do not occupy the query session or delay an ordinary run while validating a pending description.
            var read = await TsqlScopeReader.RunOnBackgroundParseThreadAsync(() => DescribeRead.Parse(request.Text, token), CancellationToken.None);
            if (read is null || !Current()) return unavailable;
            await using var connection = Owned(CreateConnection(id, request.Database, stateful: true), id);
            if (!Current()) return unavailable;
            await Open(connection, token);
            if (!Current() || connection.Database != request.Database) return unavailable;
            await using var transaction = await connection.BeginTransactionAsync(IsolationLevel.ReadCommitted, token);
            using var command = DescribeOutputSql.Command(connection, request, read);
            command.Transaction = (SqlTransaction)transaction;
            if (!Current()) return unavailable;
            await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, token);
            var result = await DescribeOutputSql.ReadAsync(reader, read, request.Version, token);
            return Current() ? result : unavailable;
        }
        catch (Exception error) when (error is SqlException or TimeoutException or OperationCanceledException or RequestException
            or InvalidOperationException or IOException or InvalidCastException or IndexOutOfRangeException or ArgumentException)
        {
            // Permission and metadata failures can contain SQL, server names and values. Do not forward them.
            return unavailable;
        }
        finally
        {
            language.EndDescribe(session);
        }
    }
}
