using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

/// <summary>Live checks of a tab's session as the workbench's prompts see it: its SPID and login read once when it opens,
/// nothing run in it after a script (so @@ROWCOUNT, @@ERROR and its most recent SQL stay the script's), its open
/// transaction read on demand (query.session.state) only when it is about to end, and query.session.close committing or
/// rolling back that transaction before the session ends. A holder session owns a uniquely named global temporary table,
/// so another session can see what a commit kept; it is dropped with that session. Run only with VARIA_TEST_SQL_SERVER.</summary>
internal static class TransactionLiveChecks
{
    public static async Task RunAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json)
    {
        await LoopCancellationLiveChecks.RunAsync(check, service, info, json, multi: false);
        await SlowStopAsync(check, service, info, json);
        var store = service.Results;
        Task<object> Call(string method, object args) => service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
        async Task<QueryResult> Run(string sql, string sessionId, string database = "master", string? queryId = null) =>
            (QueryResult)await Call("query.execute", new QueryArgs(info.Id, sessionId, database, sql, queryId ?? Guid.NewGuid().ToString(), 1000, 30));
        async Task<string?> Close(string sessionId, string? transaction)
        {
            try { await Call("query.session.close", new SessionArgs(sessionId, transaction)); return null; }
            catch (RequestException error) { return error.Code + ": " + error.Message; }
        }
        // "count" when read, "count?" when the session's SET options kept it from being read, or the error code.
        async Task<string> State(string sessionId)
        {
            try
            {
                var state = (SessionState)await Call("query.session.state", new SessionStateArgs(sessionId));
                return state.TransactionCount.ToString(CultureInfo.InvariantCulture) + (state.Checked ? "" : "?");
            }
            catch (RequestException error) { return error.Code; }
        }
        string First(QueryResult result) => result.ResultSets.Count > 0 ? string.Join(",", LiveResultChecks.RowsOf(store, result.ResultSets[0])[0]) : result.Error?.Message ?? result.Status;
        var holder = Guid.NewGuid().ToString();
        var tab = Guid.NewGuid().ToString();
        var table = "##VariaTransactions_" + Guid.NewGuid().ToString("N");
        async Task<string?> Rows()
        {
            var counted = await Run("SELECT COUNT(*) FROM " + table + ";", holder);
            return counted.Status == "completed" ? LiveResultChecks.RowsOf(store, counted.ResultSets[0])[0][0] : counted.Error?.Message;
        }
        try
        {
            var created = await Run("CREATE TABLE " + table + " (n int);", holder);
            check(created.Status == "completed" && await State(holder) == "0", "a holder session creates the global temporary table outside any transaction");

            // The summary carries the session's SPID and login, read when it opened; the transaction is read on demand.
            var begun = await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (1);", tab);
            var spid = await Run("SELECT @@SPID;", tab);
            var opened = await State(tab);
            check(begun.Status == "completed" && opened == "1" && begun.Spid > 0 && spid.Spid == begun.Spid && First(spid) == begun.Spid.ToString()
                && !string.IsNullOrEmpty(begun.Login) && begun.Login == info.Login && spid.Login == begun.Login,
                "after BEGIN TRANSACTION the session reports 1 open transaction on demand, and the summary its SPID and login (" + opened + ", " + begun.Spid + ", " + begun.Login + ")");
            check(begun.TranCount == 1 && begun.TranState == "open" && begun.TranOpenedAt is > 0,
                $"out-of-band DMV observer reports TranCount=1, TranState=open, TranOpenedAt on QueryResult: count={begun.TranCount} state={begun.TranState} openedAt={begun.TranOpenedAt}");
            var earlyId = Guid.NewGuid().ToString();
            await Call("query.cancel", new CancelArgs(earlyId));
            var skipped = await Run("ROLLBACK;", tab, queryId: earlyId);
            check(skipped.Status == "cancelled" && skipped.Spid == begun.Spid && skipped.TranCount == 1 && skipped.TranState == "open",
                "a Stop that overtakes execution preserves the existing session and reports its open transaction");
            var inspected = (SessionState)await Call("query.session.state", new SessionStateArgs(tab, InspectXactState: true));
            check(inspected.TransactionCount == 1 && inspected.Checked && inspected.XactState == "committable",
                $"lazy inspectXactState reports XACT_STATE=committable: {inspected}");
            await Run("BEGIN TRANSACTION;", tab);
            var nested = await State(tab);
            check(nested == "2", "a nested BEGIN TRANSACTION reports 2: " + nested);
            var commitOne = (TransactionActionResult)await Call("query.transactionAction", new TransactionActionArgs(info.Id, "commit", tab));
            check(commitOne.TranCount == 1 && commitOne.TranState == "open" && commitOne.XactState == "committable",
                $"query.transactionAction commit commits 1 level (2 -> 1): {commitOne}");
            await Run("BEGIN TRANSACTION;", tab);
            var commitAll = (TransactionActionResult)await Call("query.transactionAction", new TransactionActionArgs(info.Id, "commitAll", tab));
            check(commitAll.TranCount == 0 && commitAll.TranState == "none" && commitAll.XactState == "none",
                $"query.transactionAction commitAll commits all nesting levels to 0: {commitAll}");
            await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (99);", tab);
            var actionRolledBack = (TransactionActionResult)await Call("query.transactionAction", new TransactionActionArgs(info.Id, "rollback", tab));
            check(actionRolledBack.TranCount == 0 && actionRolledBack.TranState == "none" && actionRolledBack.XactState == "none" && await Rows() == "1",
                $"query.transactionAction rollback drops transaction and preserves row count: {actionRolledBack}");
            // Non-executing SET options must be refused cleanly by query.transactionAction without toggling SET options off.
            await Run("BEGIN TRANSACTION;", tab);
            await Run("SET SHOWPLAN_TEXT ON;", tab);
            var showplanRefused = "";
            try { await Call("query.transactionAction", new TransactionActionArgs(info.Id, "commit", tab)); }
            catch (RequestException ex) { showplanRefused = ex.Code; }
            check(showplanRefused == "SQL_ERROR" && await State(tab) == "0?",
                $"query.transactionAction refuses SHOWPLAN_TEXT ON without altering SET option: {showplanRefused}");
            await Run("SET SHOWPLAN_TEXT OFF;", tab);
            var afterResetCommit = (TransactionActionResult)await Call("query.transactionAction", new TransactionActionArgs(info.Id, "commitAll", tab));
            check(afterResetCommit.TranCount == 0 && afterResetCommit.TranState == "none",
                $"after SHOWPLAN_TEXT OFF, commitAll succeeds: {afterResetCommit}");
            await Run("BEGIN TRANSACTION; BEGIN TRANSACTION;", tab);
            var committed = await Run("COMMIT; COMMIT;", tab);
            var none = await State(tab);
            check(committed.Status == "completed" && none == "0", "after COMMIT the session reports 0: " + none);
            check(await Rows() == "1", "the committed row is visible to another session");

            // Nothing runs in the session after a script, so the next one sees what the last statement left, as in SSMS.
            await Run("SELECT 1 AS n UNION ALL SELECT 2;", tab);
            var rowCount = await Run("SELECT @@ROWCOUNT;", tab);
            check(rowCount.Status == "completed" && First(rowCount) == "2", "@@ROWCOUNT survives into the next execution: " + First(rowCount));
            await Run("SELECT 1/0;", tab);
            var lastError = await Run("SELECT @@ERROR;", tab);
            check(lastError.Status == "completed" && First(lastError) == "8134", "@@ERROR survives into the next execution: " + First(lastError));
            // The state read before a prompt is a statement in the session, as SSMS's check is: a session the user then keeps
            // sees @@ROWCOUNT 1 and @@ERROR 0 (docs/ipc.md, Transaction state).
            await Run("SELECT 1/0;", tab);
            var readState = await State(tab);
            var afterRead = await Run("SELECT @@ROWCOUNT, @@ERROR;", tab);
            check(readState == "0" && afterRead.Status == "completed" && First(afterRead) == "1,0", "a state read leaves @@ROWCOUNT 1 and @@ERROR 0 in a session that is kept: " + First(afterRead));

            // A cancel does not roll back: the session still holds the transaction the cancelled script opened.
            var slowId = Guid.NewGuid().ToString();
            var slow = Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (2); WAITFOR DELAY '00:00:10';", tab, queryId: slowId);
            await Task.Delay(800);
            await Call("query.cancel", new CancelArgs(slowId));
            var cancelled = await slow;
            var afterCancel = await State(tab);
            check(cancelled.Status == "cancelled" && afterCancel == "1", "a cancelled script's open transaction is still reported: " + cancelled.Status + ", " + afterCancel);

            // While a script runs, the state is not read (it never waits) and a commit is refused; the session keeps its transaction.
            var busyId = Guid.NewGuid().ToString();
            var busy = Run("WAITFOR DELAY '00:00:10';", tab, queryId: busyId);
            await Task.Delay(400);
            var busyState = await State(tab);
            var refused = await Close(tab, "commit");
            await Call("query.cancel", new CancelArgs(busyId));
            await busy;
            var stillOpen = await State(tab);
            check(busyState == "SESSION_BUSY" && refused?.StartsWith("SESSION_BUSY") == true && stillOpen == "1",
                "a running script's session answers SESSION_BUSY rather than waiting, and a commit is refused: " + busyState + ", " + refused);

            // Close with commit: the transaction is kept, then the session ends.
            check(await Close(tab, "commit") is null && await Rows() == "2", "closing with commit commits the open transaction before the session ends");
            var closedState = await State(tab);
            var fresh = await Run("SELECT 1;", tab);
            check(closedState == "SESSION_CLOSED" && await State(tab) == "0" && fresh.Spid is not null, "a closed session answers SESSION_CLOSED; the next execution opens a new one without a transaction");

            // Close with rollback.
            await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (3);", tab);
            check(await Close(tab, "rollback") is null && await Rows() == "2", "closing with rollback discards the open transaction");

            // A rollback is the close itself, so it does not wait for SQL Server to undo the work: an explicit ROLLBACK (or an
            // attention sent during one) would hold the request for as long as the rollback takes.
            await Run("SELECT TOP (500000) CONVERT(char(100), 'y') AS v INTO #VariaRollback FROM sys.all_objects a CROSS JOIN sys.all_objects b;", tab);
            var updated = await Run("BEGIN TRANSACTION; UPDATE #VariaRollback SET v = 'z';", tab);
            var updatedState = await State(tab);
            var closing = Stopwatch.StartNew();
            var rolledBack = await Close(tab, "rollback");
            closing.Stop();
            check(updated.Status == "completed" && updatedState == "1" && rolledBack is null && closing.ElapsedMilliseconds * 4 < updated.ElapsedMs,
                "closing with rollback returns before SQL Server has rolled back the work (" + closing.ElapsedMilliseconds + " ms to close, " + updated.ElapsedMs + " ms to update)");

            // An error that dooms the transaction ends it by the batch's end (3998), and the session says so.
            await Run("SET XACT_ABORT ON; BEGIN TRANSACTION; INSERT " + table + " VALUES (4); BEGIN TRY SELECT 1/0; END TRY BEGIN CATCH END CATCH; SET XACT_ABORT OFF;", tab);
            var doomed = await State(tab);
            check(doomed == "0" && await Rows() == "2", "a transaction an error doomed is rolled back by the end of its batch, and the session reports 0: " + doomed);

            // A session killed with its transaction open: the state says it was lost, the commit that nothing was committed.
            var allowed = await Run("SELECT CONVERT(int, IS_SRVROLEMEMBER('sysadmin')) + HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY CONNECTION');", holder);
            if (allowed.Status == "completed" && LiveResultChecks.RowsOf(store, allowed.ResultSets[0])[0][0] is not (null or "0"))
            {
                var victim = await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (5);", tab);
                var killed = await Run("KILL " + victim.Spid + ";", holder);
                var lostState = await State(tab);
                var afterLost = await State(tab);
                check(killed.Status == "completed" && lostState == "SESSION_LOST" && afterLost == "SESSION_CLOSED" && await Rows() == "2",
                    "a killed session's state says it was lost, and the session is then gone: " + lostState + ", " + afterLost);
                var victimAgain = await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (5);", tab);
                await Run("KILL " + victimAgain.Spid + ";", holder);
                var lost = await Close(tab, "commit");
                check(lost == "SESSION_LOST: The SQL session was lost, so SQL Server rolled back its transaction. Nothing was committed." && await Rows() == "2"
                    && await Close(tab, "commit") is null, "a commit in a killed session says nothing was committed: " + lost);

                // Another session sees the user's own SQL as the session's most recent, as with SSMS: nothing follows it.
                const string own = "SELECT TOP (1) 1 AS own FROM sys.objects;";
                var last = await Run(own, tab);
                var buffer = await Run("SELECT event_info FROM sys.dm_exec_input_buffer(" + last.Spid + ", NULL);", holder);
                check(buffer.Status == "completed" && First(buffer) == own, "another session sees the user's own SQL as the session's most recent: " + First(buffer));
                // Until a state read before a prompt, which then is the most recent (docs/ipc.md, Transaction state).
                await State(tab);
                var readBuffer = await Run("SELECT event_info FROM sys.dm_exec_input_buffer(" + last.Spid + ", NULL);", holder);
                check(readBuffer.Status == "completed" && First(readBuffer) == SqlService.TransactionCountSql, "after a state read, the session's most recent SQL is the read: " + First(readBuffer));

                // A session lost while its commit runs: the outcome is unknown, and the error says so rather than that nothing
                // was committed.
                service.CommitSql = "WAITFOR DELAY '00:00:10'; " + SqlService.DefaultCommitSql;
                try
                {
                    var committing = await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (8);", tab);
                    var commit = Close(tab, "commit");
                    await Task.Delay(800);
                    await Run("KILL " + committing.Spid + ";", holder);
                    var unknown = await commit;
                    check(unknown == "SESSION_LOST: The SQL session was lost while committing, so it is not known whether its transaction was committed. Check the data before running the work again."
                        && await Close(tab, "commit") is null, "a session lost while committing says the outcome is unknown: " + unknown);
                }
                finally { service.CommitSql = SqlService.DefaultCommitSql; }
            }
            else Console.WriteLine("Killed-session and input buffer checks skipped: the login is neither sysadmin nor granted ALTER ANY CONNECTION.");

            // Managed SNI can raise the fatal transport error before Connection.State changes, which a KILL shows only when
            // the race happens. The session hook raises it on demand while the connection still reads Open, so each call site
            // that must take it for a lost session is checked on every run.
            var fatal = () => ConnectionFailureChecks.Sql(0, 0, 20, "", "Varia live check: a transport-level error has occurred.");
            async Task<string> StateError(string sessionId)
            {
                try { await Call("query.session.state", new SessionStateArgs(sessionId)); return "read"; }
                catch (RequestException error) { return error.Code + ": " + error.Message; }
                catch (SqlException error) { return "SqlException: " + error.Message; }
            }
            try
            {
                var stateTab = await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (9);", tab);
                service.SessionFault = sql => sql == SqlService.TransactionCountSql ? fatal() : null;
                var stateLost = await StateError(tab);
                service.SessionFault = null;
                check(stateTab.Status == "completed" && stateLost == "SESSION_LOST: " + SqlService.LostRolledBack && await State(tab) == "SESSION_CLOSED" && await Rows() == "2",
                    "a state read that meets a fatal error while the connection still reads open closes the session as lost: " + stateLost);

                await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (9);", tab);
                service.SessionFault = sql => sql == service.CommitSql ? fatal() : null;
                var commitLost = await Close(tab, "commit");
                service.SessionFault = null;
                check(commitLost == "SESSION_LOST: " + SqlService.LostWhileCommitting && await State(tab) == "SESSION_CLOSED" && await Rows() == "2",
                    "a commit that meets a fatal error while the connection still reads open says the outcome is unknown and closes the session: " + commitLost);

                // A commit its deadline interrupts leaves the session open, with an outcome nobody knows: a loss found later,
                // by the next commit or by a state read, must not say that nothing was committed.
                service.CommitSql = "WAITFOR DELAY '00:00:10'; " + SqlService.DefaultCommitSql;
                foreach (var next in new[] { "commit", "state" })
                {
                    await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (10);", tab);
                    var interrupted = "";
                    var started = Stopwatch.StartNew();
                    using (var context = new RequestContext(9, "query.session.close", RequestLane.Control, 700))
                    {
                        try { await service.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(tab, "commit"), json), json, context); interrupted = "answered"; }
                        catch (Exception error) when (context.Token.IsCancellationRequested) { interrupted = error.GetType().Name; }
                    }
                    var open = await State(tab);
                    service.SessionFault = sql => sql == SqlService.TransactionCountSql ? fatal() : null;
                    var later = next == "commit" ? await Close(tab, "commit") : await StateError(tab);
                    service.SessionFault = null;
                    check(interrupted is not ("" or "answered") && started.ElapsedMilliseconds < 9_000 && open == "1" && later == "SESSION_LOST: " + SqlService.LostAfterUnfinishedCommit
                        && await State(tab) == "SESSION_CLOSED" && await Rows() == "2",
                        "after a commit its deadline interrupted (" + interrupted + ", then " + open + " open), the " + next + " that finds the session lost says the commit's outcome is unknown: " + later);
                }
            }
            finally
            {
                service.SessionFault = null;
                service.CommitSql = SqlService.DefaultCommitSql;
            }
            await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (6);", tab);
            check(await Close(tab, "rollback") is null && await Rows() == "2", "closing with rollback after a lost session opens a new one and rolls it back");

            // Options that compile without executing keep the state's SELECT from returning a count: the answer is unchecked,
            // the options stay (the user may keep the session), and a commit turns them off and still commits.
            var expected = 2;
            foreach (var option in new[] { "SET SHOWPLAN_XML ON", "SET SHOWPLAN_TEXT ON", "SET NOEXEC ON;", "SET FMTONLY ON;", "SET PARSEONLY ON;" })
            {
                var began = await Run("BEGIN TRANSACTION; INSERT " + table + " VALUES (7);", tab);
                var unread = await Run(option, tab);
                var first = await State(tab);
                var again = await State(tab);
                var commit = await Close(tab, "commit");
                check(unread.Status == "completed" && first == "0?" && again == "0?" && unread.Spid == began.Spid && unread.Login == began.Login
                    && commit is null && await Rows() == (++expected).ToString(CultureInfo.InvariantCulture),
                    option + " leaves the transaction unchecked without turning the option off, and a commit still commits: " + first + ", " + again + ", " + commit);
            }

            // Without a transaction, both are a plain close; a session that never opened needs no commit and has no state.
            await Run("SELECT 1;", tab);
            check(await Close(tab, "commit") is null && await Close(Guid.NewGuid().ToString(), "commit") is null, "closing with commit and no open transaction, or no session, just closes");
            var missing = await Run("SELECT 1;", tab, database: "VariaDatabaseThatDoesNotExist");
            check(missing.Status == "failed" && missing.Spid is null && missing.Login is null && await State(tab) == "SESSION_CLOSED" && await State(Guid.NewGuid().ToString()) == "SESSION_CLOSED",
                "a session that never opened has no SPID, login or state");
            await Close(tab, null);

            // The session limit refuses the next session with an actionable sentence, and the tab already open still runs.
            var limit = service.SessionLimit;
            service.SessionLimit = 1;
            try
            {
                var refusedSession = "";
                try { await Run("SELECT 1;", tab); }
                catch (RequestException error) { refusedSession = error.Code + ": " + error.Message; }
                var holderRuns = await Run("SELECT 1;", holder);
                check(refusedSession.StartsWith("SESSION_LIMIT: This query was not executed: 1 query tabs already hold SQL sessions") && refusedSession.Contains("Close query tabs you no longer need")
                    && holderRuns.Status == "completed", "the session limit names what to do: " + refusedSession);
            }
            finally { service.SessionLimit = limit; }
        }
        finally
        {
            await Close(tab, null);
            await Close(holder, null);
        }
    }

    // Hold a real SqlClient reader past the progress timer without depending on how quickly one SQL
    // Server can roll back an indexed UPDATE. The preceding statement and transaction are on that tab.
    private static async Task SlowStopAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json)
    {
        var tab = Guid.NewGuid().ToString();
        Task<object> Call(string method, object args, RequestContext? context = null) =>
            service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json, context);
        async Task<QueryResult> Run(string sql) => (QueryResult)await Call("query.execute",
            new QueryArgs(info.Id, tab, "master", sql, Guid.NewGuid().ToString(), 10, 20));
        try
        {
            var permission = await Run("SELECT CONVERT(int, IS_SRVROLEMEMBER('sysadmin')) + HAS_PERMS_BY_NAME(NULL, NULL, 'ALTER ANY CONNECTION');");
            var canKill = permission.Status == "completed" && LiveResultChecks.RowsOf(service.Results, permission.ResultSets[0])[0][0] is not (null or "0");
            var setup = await Run("SET LOCK_TIMEOUT 12345; CREATE TABLE #keep(a int); INSERT #keep VALUES (1); BEGIN TRAN; UPDATE #keep SET a = 7;");
            check(setup.Status == "completed" && setup.Spid > 0, "the slow-stop test starts an explicit transaction");
            // Even the right SPID is insufficient when the physical connection GUID has changed.
            await using (var observer = service.CreateConnection(info.Id, "master", stateful: true))
            {
                await service.OpenConnectionAsync(observer, CancellationToken.None);
                await using var stale = SqlService.StopCommand(observer, SqlService.CloseBatchSql, setup.Spid!.Value, Guid.NewGuid());
                stale.CommandTimeout = 10;
                check(await stale.ExecuteScalarAsync() is 0, "Close Connection rejects a stale GUID on the same SPID");
            }
            foreach (var reason in canKill ? new[] { "cancelled", "timedOut", "close" } : new[] { "cancelled", "timedOut" })
            {
                var query = Guid.NewGuid().ToString();
                var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var progress = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var release = new ManualResetEventSlim();
                using var context = new RequestContext(1, "query.execute", RequestLane.Query, 0, sendEvent: (_, body, droppable) =>
                {
                    var message = JsonSerializer.SerializeToElement(body, json);
                    if (!droppable && message.GetProperty("type").GetString() == "query.stopping") progress.TrySetResult(message);
                });
                service.RowFault = () =>
                {
                    entered.TrySetResult();
                    release.Wait(TimeSpan.FromSeconds(25));
                    return null;
                };
                var pending = Task.Run(() => Call("query.execute", new QueryArgs(info.Id, tab, "master",
                    "SELECT TOP (256) REPLICATE('x',512) AS payload FROM sys.all_objects; WAITFOR DELAY '00:00:20';",
                    query, 10, reason == "timedOut" ? 2 : 0), context));
                JsonElement offer;
                try
                {
                    await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
                    if (reason != "timedOut") await Call("query.cancel", new CancelArgs(query));
                    offer = await progress.Task.WaitAsync(TimeSpan.FromSeconds(12));
                    check(!pending.IsCompleted && offer.GetProperty("spid").GetInt32() == setup.Spid, reason + " waits for its original reader");
                    if (reason == "close")
                    {
                        var accepted = await Call("query.cancel", new CancelArgs(query, CloseId: offer.GetProperty("closeId").GetString()));
                        check(JsonSerializer.SerializeToElement(accepted, json).GetProperty("cancelled").GetBoolean(), "the active batch accepts a confirmed close");
                    }
                }
                finally { service.RowFault = null; release.Set(); }
                var result = (QueryResult)await pending.WaitAsync(TimeSpan.FromSeconds(15));
                var closeId = offer.GetProperty("closeId").GetString();
                var late = await Call("query.cancel", new CancelArgs(query, CloseId: closeId));
                if (reason == "close")
                {
                    check(result.Spid is null && LiveResultChecks.Texts(result).Contains(SqlService.SessionDropped) &&
                        !JsonSerializer.SerializeToElement(late, json).GetProperty("cancelled").GetBoolean(),
                        "a confirmed close drops the session, names all lost state and retires its offer");
                    continue;
                }
                var kept = await Run("SELECT @@TRANCOUNT, @@LOCK_TIMEOUT, a FROM #keep;");
                check(result.Status == reason && result.Spid == setup.Spid && result.TranCount == 1 &&
                    !JsonSerializer.SerializeToElement(late, json).GetProperty("cancelled").GetBoolean() &&
                    kept.Status == "completed" && kept.Spid == setup.Spid && kept.ResultSets is [var rows] &&
                    LiveResultChecks.RowsOf(service.Results, rows) is [["1", "12345", "7"]],
                    reason + " past three seconds keeps transaction, earlier update, SET option and temporary table, and rejects a late Close Connection");
            }
        }
        finally
        {
            await Call("query.session.close", new SessionArgs(tab, "rollback"));
            service.Results.ReleaseSession(tab);
        }
    }
}
