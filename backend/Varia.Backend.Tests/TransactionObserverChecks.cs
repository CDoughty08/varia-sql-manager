using System.Collections.Concurrent;
using System.IO;
using System.Reflection;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Plans;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

static class TransactionObserverChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        // 1. TxnObserverSql lint, TSql180Parser syntax check, & 3-way permission scope selection.
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        parser.Parse(new StringReader(SqlService.RollingBackSql), out var progressErrors);
        parser.Parse(new StringReader(SqlService.CloseBatchSql), out var closeErrors);
        check(progressErrors.Count == 0 && TxnObserverSql.Lint(SqlService.RollingBackSql).Count == 0 &&
            SqlService.RollingBackSql.Contains("sys.dm_exec_requests", StringComparison.Ordinal) &&
            SqlService.RollingBackSql.Contains("KILLED/ROLLBACK", StringComparison.Ordinal),
            "the delayed cancellation observer is a linted read of the matching session and connection");
        using (var observer = new SqlConnection())
        using (var close = SqlService.StopCommand(observer, SqlService.CloseBatchSql, 61, Guid.NewGuid()))
        {
            check(closeErrors.Count == 0 && close.Parameters.Count == 2 &&
                close.Parameters["@spid"].SqlDbType == System.Data.SqlDbType.Int &&
                close.Parameters["@client"].SqlDbType == System.Data.SqlDbType.UniqueIdentifier &&
                close.CommandText.Contains("c.session_id = @spid AND c.connection_id = @client", StringComparison.Ordinal) &&
                close.CommandText.Contains("N'KILL ' + CONVERT(nvarchar(11), @spid)", StringComparison.Ordinal),
                "only a checked server connection with the original GUID can be closed, using a bound integer SPID");
        }
        var parsedAll = TxnObserverSql.All.All(sql =>
        {
            parser.Parse(new StringReader(sql), out var errors);
            return errors.Count == 0;
        });
        check(TxnObserverSql.All.Count == 3 && parsedAll && TxnObserverSql.All.All(sql => TxnObserverSql.Lint(sql).Count == 0),
            "every TxnObserverSql batch parses cleanly under TSql180Parser and passes LiveSql lint + @spid/@client check");
        check(TxnObserverSql.Lint("SELECT 1 FROM sys.dm_exec_sessions WHERE session_id = @spid;").Count > 0,
            "TxnObserverSql.Lint rejects observer SQL missing @client filter");
        check(TxnObserverSql.Lint("SELECT 1 FROM sys.dm_exec_connections WHERE connection_id = @client;").Count > 0,
            "TxnObserverSql.Lint rejects observer SQL missing @spid filter");
        check(TxnObserverSql.For(5, 12) == TxnObserverSql.Database
            && TxnObserverSql.For(3, 16) == TxnObserverSql.Performance
            && TxnObserverSql.For(3, 15) == TxnObserverSql.Server
            && TxnObserverSql.For(null, null) == TxnObserverSql.Server,
            "TxnObserverSql.For routes Azure SQL DB (EngineEdition=5), SQL 2022+ (major>=16), and legacy SQL Server correctly");

        parser.Parse(new StringReader(SqlService.SessionPrologue + " " + SqlService.LoginSql), out var loginParseErrors);
        check(loginParseErrors.Count == 0
            && SqlService.LoginSql.Contains("HAS_PERMS_BY_NAME", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("VIEW SERVER PERFORMANCE STATE", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("VIEW SERVER STATE", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("VIEW DATABASE STATE", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("sys.dm_exec_connections", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("ISNULL(parent_connection_id, connection_id)", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("TOP (1)", StringComparison.Ordinal)
            && SqlService.LoginSql.Contains("ELSE SELECT SUSER_SNAME(), (SELECT TOP (1) connection_id FROM sys.dm_exec_requests WHERE session_id=@@SPID);", StringComparison.Ordinal)
            && TxnObserverSql.All.All(sql => sql.Contains("ISNULL(c.parent_connection_id, c.connection_id) = @client", StringComparison.Ordinal)),
            "SqlService.LoginSql gates sys.dm_exec_connections on server/database state permission (no Msg 297 for low-privilege logins) and resolves physical root parent_connection_id safely under MARS without Msg 512");

        using var service = new SqlService();
        // 2. Provider & IPC registration.
        check(Providers.BothMethods.Contains("query.transactionAction", StringComparer.Ordinal),
            "query.transactionAction is listed in Providers.BothMethods");
        check(SqlService.MethodNames.Contains("query.transactionAction"),
            "query.transactionAction is registered in SqlService.MethodNames");
        check(service.LaneOf("query.transactionAction") == RequestLane.Control,
            "query.transactionAction runs on RequestLane.Control");

        // 3. Error 3930 text helper.
        var contains3930 = typeof(SqlService).GetMethod("ContainsError3930", BindingFlags.Static | BindingFlags.NonPublic)!;
        var has3930 = (bool)contains3930.Invoke(null, [new List<MessageEntry> { new("Msg 3930, Level 16, State 1\nThe current transaction cannot be committed.", QueryMessages.Error) }, null])!;
        var no3930 = (bool)contains3930.Invoke(null, [new List<MessageEntry> { new("Msg 547, Level 16, State 0", QueryMessages.Error) }, null])!;
        check(has3930 && !no3930, "ContainsError3930 detects SQL Server error 3930 without false positives");

        // 4. Out-of-band observer nullable SPID/ConnectionId guard, fault degradation, and synchronized fallback gate.
        var flags = BindingFlags.Instance | BindingFlags.NonPublic;
        var connections = (ConcurrentDictionary<string, string>)typeof(SqlService).GetField("connections", flags)!.GetValue(service)!;
        var sessions = (ConcurrentDictionary<string, QuerySession>)typeof(SqlService).GetField("sessions", flags)!.GetValue(service)!;
        var connectionId = Guid.NewGuid().ToString();
        var sessionId = Guid.NewGuid().ToString();
        connections[connectionId] = "Data Source=offline";
        using var conn = new SqlConnection("Data Source=offline");
        var session = new QuerySession(connectionId, conn);
        sessions[sessionId] = session;

        var observeMethod = typeof(SqlService).GetMethod("ObserveTransactionAfterExecutionAsync", flags)!;
        var observerCalled = false;
        var sessionFaultCalled = false;
        service.ObserverFault = _ => { observerCalled = true; return new InvalidOperationException("Should not run without SPID/ConnectionId"); };
        service.SessionFault = _ => { sessionFaultCalled = true; return new InvalidOperationException("Should not run on user session"); };

        // Nullable SPID / ServerConnectionId must degrade cleanly to unknown without touching DMVs or user session.
        var noSpid = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", session, true, false, false, 0L, CancellationToken.None])!;
        check(!observerCalled && !sessionFaultCalled && noSpid.TranState == TxnObserverSql.StateUnknown && noSpid.XactState == TxnObserverSql.XactUnknown,
            $"null Spid/ServerConnectionId degrades to unknown without DMV or session probes: {noSpid} observer={observerCalled} session={sessionFaultCalled}");

        // Nullable SPID + Error 3930 still surfaces uncommittable.
        var uncommittableNoSpid = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", session, true, true, false, 0L, CancellationToken.None])!;
        check(uncommittableNoSpid.TranState == TxnObserverSql.StateUncommittable && uncommittableNoSpid.XactState == TxnObserverSql.XactUncommittable,
            $"null Spid with Error 3930 reports uncommittable: {uncommittableNoSpid}");

        // Lost session resets cleanly to none.
        var lostResult = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", session, false, false, false, 0L, CancellationToken.None])!;
        check(lostResult.TranState == TxnObserverSql.StateNone && lostResult.TranCount == 0 && lostResult.TranOpenedAt is null,
            $"lost session degrades to none: {lostResult}");

        // With SPID & ServerConnectionId set, DMV failure with probeFallback=false does NOT touch user session.
        typeof(QuerySession).GetProperty("Spid")!.SetValue(session, 55);
        typeof(QuerySession).GetProperty("ServerConnectionId")!.SetValue(session, Guid.NewGuid());
        observerCalled = false;
        sessionFaultCalled = false;
        var deniedNoFallback = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", session, true, false, false, 0L, CancellationToken.None])!;
        check(observerCalled && !sessionFaultCalled && deniedNoFallback.TranState == TxnObserverSql.StateUnknown,
            $"DMV denial with probeFallback=false never touches user session and returns unknown: observer={observerCalled} session={sessionFaultCalled} {deniedNoFallback}");

        // When probeFallback=true and session is busy (TryEnter() fails), fallback does NOT touch user session either.
        observerCalled = false;
        sessionFaultCalled = false;
        check(session.TryEnter(), "session enters before busy fallback guard test");
        try
        {
            var busyFallback = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
                service, [connectionId, "master", session, true, false, true, 0L, CancellationToken.None])!;
            check(observerCalled && !sessionFaultCalled && busyFallback.TranState == TxnObserverSql.StateUnknown,
                $"fallback probe respects session.TryEnter() gate when session is busy: observer={observerCalled} session={sessionFaultCalled} {busyFallback}");
        }
        finally
        {
            session.Exit();
        }

        // #1773: TxnObserverSql must not rely on SQL Server 2016+ DATEDIFF_BIG, and ComputeTransactionElapsedMs must handle >24 days and negative skew.
        var begin = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Unspecified);
        var fortyDaysLater = begin.AddDays(40).AddMilliseconds(250);
        check(TxnObserverSql.All.All(sql => !sql.Contains("DATEDIFF_BIG", StringComparison.OrdinalIgnoreCase)
                && sql.Contains("at.transaction_begin_time AS tran_begin_time", StringComparison.Ordinal)
                && sql.Contains("SYSDATETIME() AS server_now", StringComparison.Ordinal))
            && SqlService.ComputeTransactionElapsedMs(begin, fortyDaysLater) == (40L * 86_400_000L + 250L)
            && SqlService.ComputeTransactionElapsedMs(fortyDaysLater, begin) == 0L,
            "TxnObserverSql avoids SQL Server 2016+ DATEDIFF_BIG and ComputeTransactionElapsedMs computes >24d durations and clamps negative skew cleanly");

        // #1773: A stale trackerSeq (e.g. concurrent query/transaction action/close advanced sequence) must fence the entire returned tuple to default.
        var trackerForMethod = typeof(SqlService).GetMethod("TrackerFor", flags)!;
        var tracker = trackerForMethod.Invoke(service, [session])!;
        var advanceMethod = tracker.GetType().GetMethod("AdvanceSequence")!;
        var currentSeq = (long)advanceMethod.Invoke(tracker, null)!;
        observerCalled = false;
        var stalePreCheck = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", session, true, true, false, currentSeq - 1, CancellationToken.None])!;
        check(!observerCalled && stalePreCheck == default,
            $"ObserveTransactionAfterExecutionAsync with stale trackerSeq short-circuits and returns fenced default tuple: observer={observerCalled} {stalePreCheck}");

        // Sequence advancing mid-observation (while DMV query is in flight) must also fence the entire returned tuple.
        service.ObserverFault = _ =>
        {
            observerCalled = true;
            advanceMethod.Invoke(tracker, null);
            return new InvalidOperationException("simulated-dmv-fail");
        };
        var racedMidObserve = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", session, true, true, false, currentSeq, CancellationToken.None])!;
        check(observerCalled && racedMidObserve == default,
            $"ObserveTransactionAfterExecutionAsync fences the entire returned tuple when sequence advances mid-observation: {racedMidObserve}");
        service.ObserverFault = _ => { observerCalled = true; return new InvalidOperationException("observer-denied"); };

        // 5. query.transactionAction validation, closed-session, and busy-session guards.
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        async Task<(string Code, string? Message)> DispatchRaw(object payload)
        {
            try
            {
                await service.DispatchAsync("query.transactionAction", JsonSerializer.SerializeToElement(payload, json), json);
                return ("ok", null);
            }
            catch (RequestException ex)
            {
                return (ex.Code, ex.Message);
            }
        }

        var invalidAction = await DispatchRaw(new { connectionId, sessionId, action = "noop" });
        var invalidConn = await DispatchRaw(new { connectionId = "bad", sessionId, action = "commit" });
        var missingConn = await DispatchRaw(new { connectionId = Guid.NewGuid().ToString(), sessionId, action = "commit" });
        var missingSession = await DispatchRaw(new { connectionId, sessionId = Guid.NewGuid().ToString(), action = "rollback" });
        check(invalidAction.Code == "INVALID_PARAMS" && invalidConn.Code == "INVALID_PARAMS"
            && missingConn.Code == "NOT_CONNECTED" && missingSession.Code == "SESSION_CLOSED",
            $"query.transactionAction validates args and missing targets: {invalidAction.Code} {invalidConn.Code} {missingConn.Code} {missingSession.Code}");

        // Busy session check.
        check(session.TryEnter(), "session enters for busy test");
        try
        {
            var busy = await DispatchRaw(new { connectionId, sessionId, action = "commit" });
            check(busy.Code == "SESSION_BUSY", $"busy session returns SESSION_BUSY: {busy.Code} {busy.Message}");
        }
        finally
        {
            session.Exit();
        }

        // Unopened/broken offline session without HasOpened returns SESSION_CLOSED cleanly.
        var unopened = await DispatchRaw(new { connectionId, sessionId, action = "rollback" });
        check(unopened.Code == "SESSION_CLOSED", $"unopened connection returns SESSION_CLOSED cleanly: {unopened.Code}");

        // Closed session during fallback probe catches SESSION_CLOSED and degrades cleanly to none without throwing.
        using var closedConn = new SqlConnection("Data Source=offline");
        var closedSession = new QuerySession(connectionId, closedConn);
        typeof(QuerySession).GetProperty("Spid")!.SetValue(closedSession, 56);
        typeof(QuerySession).GetProperty("ServerConnectionId")!.SetValue(closedSession, Guid.NewGuid());
        closedSession.Close();
        observerCalled = false;
        sessionFaultCalled = false;
        var closedFallback = await (Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)>)observeMethod.Invoke(
            service, [connectionId, "master", closedSession, true, false, true, 0L, CancellationToken.None])!;
        check(observerCalled && !sessionFaultCalled && closedFallback.TranState == TxnObserverSql.StateNone && closedFallback.TranCount == 0,
            $"closed session during fallback probe returns none cleanly without throwing: observer={observerCalled} session={sessionFaultCalled} {closedFallback}");
    }
}
