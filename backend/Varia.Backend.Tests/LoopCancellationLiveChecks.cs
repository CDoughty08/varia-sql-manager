using System.Text.Json;
using Varia.Backend.MultiQuery;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Exercise Stop before the first result set. A second session sees the loop's uncommitted progress
/// without adding a SELECT or an info message to the batch, either of which changes how the reader cancels.</summary>
internal static class LoopCancellationLiveChecks
{
    public static async Task RunAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json, bool multi)
    {
        Task<object> Call(string method, object args) => service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
        var session = Guid.NewGuid().ToString();
        var table = "##VariaLoop_" + Guid.NewGuid().ToString("N");
        await using var observer = service.CreateConnection(info.Id, "master", stateful: true);
        await service.OpenConnectionAsync(observer, CancellationToken.None);
        await using var probe = observer.CreateCommand();
        probe.CommandTimeout = 20;
        probe.CommandText = $"SET LOCK_TIMEOUT 10000; CREATE TABLE {table} (n int NOT NULL); INSERT {table} VALUES (0);";
        await probe.ExecuteNonQueryAsync();
        try
        {
            async Task<bool> UpdateVisibleAsync()
            {
                probe.CommandText = $"""
                    DECLARE @until datetime2 = DATEADD(second, 10, SYSUTCDATETIME());
                    WHILE SYSUTCDATETIME() < @until AND NOT EXISTS (SELECT 1 FROM {table} WITH (READUNCOMMITTED) WHERE n > 0)
                        WAITFOR DELAY '00:00:00.010';
                    SELECT n FROM {table} WITH (READUNCOMMITTED);
                    """;
                return await probe.ExecuteScalarAsync() is > 0;
            }

            if (multi)
            {
                var id = Guid.NewGuid().ToString();
                var target = new MultiQueryTargetArgs("wait", info.Id, "local", Database: "master");
                var sql = $"UPDATE {table} SET n = 1; WAITFOR DELAY '00:00:15';";
                var executing = Call("query.executeMulti", new QueryMultiArgs(id, session, "transaction", [target], 100, 30, Sql: sql));
                check(await UpdateVisibleAsync(), "Coordinated Transaction reaches the uncommitted UPDATE before Stop");
                await Call("query.cancel", new CancelArgs(id));
                var result = (QueryMultiResult)await executing.WaitAsync(TimeSpan.FromSeconds(30));
                probe.CommandText = $"SELECT n FROM {table} WITH (READCOMMITTEDLOCK);";
                check(result.Status == "cancelled" && result.Targets is [{ Status: "cancelled", Error.Code: "CANCELLED" }]
                    && await probe.ExecuteScalarAsync() is 0 && service.ActiveEphemeralSqlConnections == 0,
                    "Stop during a coordinated UPDATE and WAITFOR reports cancellation and rolls back the change: "
                        + result.Status + " " + result.Targets.FirstOrDefault()?.Error?.Message);

                // A second target on the same physical server is forbidden. Give the real target the
                // coordinator's peer-failure signal directly: Phase 1 canceled, no user Stop or timeout.
                using var abort = new CancellationTokenSource();
                using var events = new QueryEventSink(null);
                var context = new MultiTargetContext(Guid.NewGuid().ToString(), session, "transaction", false, target,
                    Providers.SqlServer, sql, 1, 1, 100, 10, 30, false, false, null, null, null, null,
                    new MultiQueryQuota(10, SqlService.MaxSummaryDescriptorBytes), () => false, service.Results.BeginQuery(session),
                    new QueryMessages(events.Message), events, IsUserCancelled: () => false, IsTimedOut: () => false);
                var phase = new SqlServerMultiRunner(service).ExecutePhase1Async(context, abort.Token);
                check(await UpdateVisibleAsync(), "Coordinated Transaction reaches the uncommitted UPDATE before peer failure");
                abort.Cancel();
                var peer = await phase.WaitAsync(TimeSpan.FromSeconds(30));
                if (peer.Phase2 is not null) await peer.Phase2.DisposeAsync();
                probe.CommandText = $"SELECT n FROM {table} WITH (READCOMMITTEDLOCK);";
                check(peer.Result.Outcome is { Status: "rolledBack", Error: null }
                    && await probe.ExecuteScalarAsync() is 0 && service.ActiveEphemeralSqlConnections == 0,
                    "peer failure during a coordinated UPDATE and WAITFOR reports rollback and releases the lock: " + peer.Result.Outcome.Status);
            }

            foreach (var loop in new[] { "SET", "UPDATE" })
            foreach (var stop in new[] { "cancel", "timeout", "close" })
            {
                var method = multi ? "query.executeMulti" : "query.execute";
                var name = $"{method} {stop} during {loop} before the first result set";
                var query = Guid.NewGuid().ToString();
                var timeout = stop == "timeout" ? 2 : 0;
                // Even a broken Stop cannot leave a runaway loop. Reaching COMMIT changes the marker permanently,
                // so a late "cancelled" summary after natural completion cannot pass the check.
                var body = loop == "UPDATE" ? $"UPDATE {table} SET n = n + 1;"
                    : $"BEGIN SET @i += 1; IF @i = 10000 UPDATE {table} SET n = 1000; END;";
                var sql = $"""
                    DECLARE @until datetime2 = DATEADD(second, 12, SYSUTCDATETIME()), @i bigint = 0;
                    BEGIN TRAN;
                    WHILE SYSUTCDATETIME() < @until {body}
                    COMMIT;
                    """;
                var pending = Call(method, multi
                    ? new QueryMultiArgs(query, session, "fireAndForget", [new("loop", info.Id, "local", Database: "master")], 100, timeout, Sql: sql)
                    : new QueryArgs(info.Id, session, "master", sql, query, 100, timeout));
                check(await UpdateVisibleAsync(), name + " reaches the loop");
                if (stop == "cancel") await Call("query.cancel", new CancelArgs(query));
                if (stop == "close")
                {
                    var closed = (SessionCloseResult)await Call("query.session.close", new SessionArgs(session, "rollback"));
                    check(multi || closed.Closed, name + " closes the running tab");
                }
                var result = await pending.WaitAsync(TimeSpan.FromSeconds(30));
                var expected = stop == "timeout" ? "timedOut" : "cancelled";
                var code = stop == "timeout" ? "TIMEOUT" : "CANCELLED";
                if (result is QueryMultiResult targets)
                {
                    check(targets.Status == expected && targets.Targets is [{ Status: var status, Error.Code: var error, BatchesCompleted: 0 }]
                        && status == expected && error == code && service.ActiveEphemeralSqlConnections == 0,
                        name + " stops the target and releases its connection: " + targets.Status);
                }
                else
                {
                    var single = (QueryResult)result;
                    check(single.Status == expected && single.Error?.Code == code && single.CompletedBatches == 0,
                        name + " stops the batch: " + single.Status);
                    if (stop != "close")
                    {
                        var next = (QueryResult)await Call("query.execute", new QueryArgs(info.Id, session, "master",
                            "SELECT @@TRANCOUNT; IF @@TRANCOUNT > 0 ROLLBACK;", Guid.NewGuid().ToString(), 1, 10));
                        check(next.Status == "completed" && next.Spid == single.Spid && next.ResultSets is [var count]
                            && LiveResultChecks.RowsOf(service.Results, count) is [["1"]], name + " leaves its transaction available in the same tab");
                    }
                }
                probe.CommandText = $"SELECT n FROM {table} WITH (READCOMMITTEDLOCK);";
                check(await probe.ExecuteScalarAsync() is 0, name + " releases the lock and rolls back the uncommitted work");
            }
        }
        finally
        {
            await Call("query.session.close", new SessionArgs(session));
            service.Results.ReleaseSession(session);
        }
    }
}
