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
        var indexGeneration = IndexChanges.InvalidationGeneration(id);
        bool TargetCurrent() => !token.IsCancellationRequested && !sessions.ContainsKey(session) && !activeSessions.ContainsKey(session) &&
            !queries.Values.Any(running => running.SessionId == session) && connections.ContainsKey(id) &&
            profiles.TryGetValue(id, out var profile) && (!profile.Contained || homes.GetValueOrDefault(id) == request.Database) &&
            BindingRevisionOf(id) == request.BindingRevision && IndexChanges.InvalidationGeneration(id) == indexGeneration;
        bool Current() => TargetCurrent() && language.DescribeCurrent(session, timeout);

        if (!TargetCurrent() || !language.BeginDescribe(request, homes.GetValueOrDefault(id), timeout)) return unavailable;
        Task<DescribeRead?>? parser = null;
        try
        {
            // A cancelled caller should leave the metadata lane even when the parser is busy. Keep
            // the actual worker task separate so its queue entry still counts against admission.
            parser = TsqlScopeReader.RunOnBackgroundParseThreadAsync(() => DescribeRead.Parse(request.Text, token), CancellationToken.None);
            var read = await parser.WaitAsync(token);
            if (read is null || !Current()) return unavailable;
            DescribeOutputResult result;
            await using (var lease = ConnectionFailures.Lease(Owned(CreateConnection(id, request.Database, stateful: true), id)))
            {
                var connection = lease.Connection;
                if (!Current()) return unavailable;
                await Open(connection, token);
                if (!Current() || connection.Database != request.Database) return unavailable;
                await using var transaction = await connection.BeginTransactionAsync(IsolationLevel.ReadCommitted, token);
                using var command = DescribeOutputSql.Command(connection, request, read);
                command.Transaction = (SqlTransaction)transaction;
                if (!Current()) return unavailable;
                await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, token);
                result = await DescribeOutputSql.ReadAsync(reader, read, request.Version, token);
            }
            // Closing the reader, transaction and unpooled connection can itself race another binding.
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
            void Release(Task? done)
            {
                _ = done?.Exception;
                language.EndDescribe(session);
            }
            if (parser is null || parser.IsCompleted) Release(parser);
            else _ = parser.ContinueWith(Release, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
    }
}
