using System.Collections.Concurrent;
using System.Data;
using Microsoft.Data.SqlClient;
using Varia.Backend.Live;
using Varia.Backend.Results;

namespace Varia.Backend;

internal sealed partial class SqlService
{
    internal const string SessionDropped = "The SQL session closed. Any open transaction, temporary tables and SET options are lost. The next execution opens a new session.";

    internal static List<MessageEntry> ExecutionMessages(QueryMessages messages, bool sessionDropped)
    {
        // Like display-limit notes this is one bounded terminal entry. A PRINT or error flood
        // may already have consumed even the reserved slots for late SQL errors.
        var output = messages.Snapshot();
        if (sessionDropped) output.Add(new(SessionDropped, QueryMessages.Error));
        return output;
    }

    // A query ID can be reused, and a multi-server query can have several targets. A close offer is for
    // exactly one stopping batch. Its connection identity never comes from a renderer.
    private sealed record StoppingBatch(SqlBatchStop Stop, string ConnectionId, string? Database, int Spid,
        Guid ServerConnectionId, QuerySession? Session);
    private readonly ConcurrentDictionary<(string QueryId, string CloseId), StoppingBatch> stoppingBatches = new();

    internal SqlBatchStop BatchStop(SqlCommand command, CancellationToken token, string queryId, string connectionId,
        string? database, int? spid, Guid? serverConnectionId, QueryEventSink events, QueryMessages messages,
        string? targetKey = null, QuerySession? session = null) =>
        new(command, token, stop =>
        {
            var dialect = targetKey is null ? null : Providers.SqlServer;
            messages.Add("Waiting for SQL Server to finish cancellation.", targetKey: targetKey, dialect: dialect);
            if (spid is not > 0 || serverConnectionId is null || serverConnectionId == Guid.Empty)
            {
                events.Stopping(targetKey, null, null, false);
                return null;
            }
            var id = Guid.NewGuid().ToString();
            var batch = new StoppingBatch(stop, connectionId, database, spid.Value, serverConnectionId.Value, session);
            stoppingBatches[(queryId, id)] = batch;
            events.Stopping(targetKey, id, spid, false);
            _ = Task.Run(async () =>
            {
                if (await RollingBackAsync(batch))
                    stop.IfWaiting(() =>
                    {
                        messages.Add("SQL Server is rolling back.", targetKey: targetKey, dialect: dialect);
                        events.Stopping(targetKey, id, spid, true);
                    });
            });
            return () => stoppingBatches.TryRemove((queryId, id), out _);
        });

    internal const string RollingBackSql = LiveSql.UncommittedPrologue + """
        SELECT 1
        FROM sys.dm_exec_requests AS r
        JOIN sys.dm_exec_connections AS c ON c.connection_id = r.connection_id
        WHERE r.session_id = @spid AND ISNULL(c.parent_connection_id, c.connection_id) = @client
          AND (r.status = N'rollback' OR r.command IN (N'KILLED/ROLLBACK', N'ROLLBACK', N'ROLLBACK TRANSACTION'));
        """;

    // Like Activity Monitor's KILL, check identity again in the very batch issuing KILL. Its only
    // dynamic text is the server's conversion of a bound int. No request, SQL or username can name a SPID.
    internal const string CloseBatchSql = """
        DECLARE @kill nvarchar(32) = N'KILL ' + CONVERT(nvarchar(11), @spid) + N';';
        IF @spid <> @@SPID AND EXISTS (
            SELECT 1 FROM sys.dm_exec_connections AS c
            WHERE c.session_id = @spid AND c.connection_id = @client)
        BEGIN
            BEGIN TRY
                EXEC (@kill);
                SELECT 1;
            END TRY
            BEGIN CATCH
                SELECT -1;
            END CATCH
        END
        ELSE SELECT 0;
        """;

    private SqlConnection StopObserver(StoppingBatch batch)
    {
        var azure = ((ILiveHost)this).Profile(batch.ConnectionId)?.EngineEdition == 5;
        return PoolConnection(batch.ConnectionId, azure ? batch.Database : null, LiveConnections.ServerSuffix, reconnect: false);
    }

    internal static SqlCommand StopCommand(SqlConnection observer, string sql, int spid, Guid serverConnectionId)
    {
        var command = observer.CreateCommand();
        command.CommandText = sql;
        command.CommandTimeout = 0;
        command.Parameters.Add("@spid", SqlDbType.Int).Value = spid;
        command.Parameters.Add("@client", SqlDbType.UniqueIdentifier).Value = serverConnectionId;
        return command;
    }

    private async Task<bool> RollingBackAsync(StoppingBatch batch)
    {
        try
        {
            using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await using var observer = StopObserver(batch);
            await Open(observer, budget.Token);
            await using var command = StopCommand(observer, RollingBackSql, batch.Spid, batch.ServerConnectionId);
            return await command.ExecuteScalarAsync(budget.Token) is 1;
        }
        catch (Exception error) when (error is SqlException or OperationCanceledException or RequestException or InvalidOperationException or IOException)
        { return false; } // Access to another session's request is optional.
    }

    private async Task<bool> CloseStoppingBatchAsync(CancelArgs args, CancellationToken token)
    {
        if (args.Detach == true || !Guid.TryParseExact(args.CloseId, "D", out _) || !Guid.TryParse(args.QueryId, out _))
            throw new RequestException("INVALID_PARAMS", "Close Connection requires a query and a pending SQL Server cancellation.");
        var key = (args.QueryId, args.CloseId!);
        if (!stoppingBatches.TryGetValue(key, out var batch)) return false;
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
        budget.CancelAfter(TimeSpan.FromSeconds(6));
        await using var observer = StopObserver(batch);
        await Open(observer, budget.Token);
        await using var command = StopCommand(observer, CloseBatchSql, batch.Spid, batch.ServerConnectionId);
        return await batch.Stop.CloseFromObserverAsync(async () =>
        {
            if (!stoppingBatches.ContainsKey(key) || batch.Session?.IsClosed == true) return false;
            budget.Token.ThrowIfCancellationRequested();
            object? outcome;
            try { outcome = await command.ExecuteScalarAsync(budget.Token); }
            catch
            {
                // KILL may have reached the server. Never give a later run a session with this outcome unknown.
                batch.Session?.Abandon();
                throw new RequestException("SQL_ERROR", "The connection close could not be confirmed. Check the session and any changes on the server.");
            }
            if (outcome is not 1)
                throw new RequestException("SQL_ERROR", "SQL Server could not verify or close this session. Check the connection and your permission to view and end sessions.");
            batch.Session?.Abandon();
            stoppingBatches.TryRemove(key, out _);
            return true;
        });
    }
}
