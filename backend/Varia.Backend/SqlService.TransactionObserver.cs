using System.Data;
using System.Globalization;
using System.Runtime.CompilerServices;
using Microsoft.Data.SqlClient;
using Varia.Backend.Live;
using Varia.Backend.Plans;
using Varia.Backend.Protocol;

namespace Varia.Backend;

internal sealed partial class SqlService
{
    private sealed class SessionTxnTracker
    {
        public readonly object Gate = new();
        public long? OpenedAt;
        public long Sequence;

        public long AdvanceSequence() { lock (Gate) return ++Sequence; }
        public long? GetOpenedAt() { lock (Gate) return OpenedAt; }

        public long? UpdateFromObserver(long expectedSeq, int openCount, long? elapsedMs, long nowMs)
        {
            lock (Gate)
            {
                if (Sequence != expectedSeq) return OpenedAt;
                if (openCount <= 0) { OpenedAt = null; return null; }
                OpenedAt ??= elapsedMs is >= 0 ? Math.Max(0, nowMs - elapsedMs.Value) : nowMs;
                return OpenedAt;
            }
        }

        public long? SetFallbackOpenedAt(long expectedSeq, long nowMs)
        {
            lock (Gate)
            {
                if (Sequence != expectedSeq) return OpenedAt;
                OpenedAt ??= nowMs;
                return OpenedAt;
            }
        }

        public void ClearIfCurrent(long expectedSeq)
        {
            lock (Gate)
            {
                if (Sequence == expectedSeq) OpenedAt = null;
            }
        }

        public void ForceClear()
        {
            lock (Gate)
            {
                Sequence++;
                OpenedAt = null;
            }
        }

        public long ForceOpen(long nowMs)
        {
            lock (Gate)
            {
                Sequence++;
                OpenedAt ??= nowMs;
                return OpenedAt.Value;
            }
        }
    }

    private readonly ConditionalWeakTable<QuerySession, SessionTxnTracker> sessionTxnTrackers = [];

    /// <summary>Optional test hook to inject an observer DMV failure without hitting a live server.</summary>
    internal Func<string, Exception?>? ObserverFault { get; set; }

    private SessionTxnTracker TrackerFor(QuerySession session) => sessionTxnTrackers.GetOrCreateValue(session);

    private static bool ContainsError3930(List<MessageEntry> output, QueryFailure? failure)
    {
        if (failure?.Message is { } fm && IsError3930Text(fm)) return true;
        foreach (var entry in output)
        {
            if (entry.Kind == QueryMessages.Error && IsError3930Text(entry.Text))
                return true;
        }
        return false;
    }

    private static bool IsError3930Text(string text) =>
        text.Contains("Msg 3930,", StringComparison.Ordinal) ||
        text.Contains("Msg 3930 ", StringComparison.Ordinal);

    private static string XactStateName(int code) => code switch
    {
        1 => TxnObserverSql.XactCommittable,
        -1 => TxnObserverSql.XactUncommittable,
        _ => TxnObserverSql.XactNone
    };

    /// <summary>
    /// Reads @@TRANCOUNT and XACT_STATE() in one batch, returning null when non-executing SET options
    /// (SHOWPLAN_*, NOEXEC, PARSEONLY, FMTONLY) prevented the SELECT from producing a 2-column integer row.
    /// </summary>
    private async Task<(int TranCount, int XactCode)?> ProbeXactTupleAsync(SqlConnection connection, string sql, CancellationToken token)
    {
        if (SessionFault?.Invoke(sql) is { } fault) throw fault;
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.CommandTimeout = 0;
        using var stop = token.Register(Attention, command);
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token) || reader.FieldCount != 2) return null;
        var t0 = reader.GetFieldType(0);
        var t1 = reader.GetFieldType(1);
        if (t0 != typeof(int) || (t1 != typeof(short) && t1 != typeof(int) && t1 != typeof(byte)))
            return null;
        var tranCount = Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
        var xactCode = Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture);
        return (tranCount, xactCode);
    }

    /// <summary>
    /// Runs the out-of-band DMV observer on a separate pooled connection after query.execute finishes,
    /// keeping @@ROWCOUNT, @@ERROR, and SET options on the user's session untouched.
    /// </summary>
    private async Task<(int? TranCount, string? TranState, string? XactState, long? TranOpenedAt)> ObserveTransactionAfterExecutionAsync(
        string connectionId, string? database, QuerySession session, bool sessionAlive, bool sawError3930, bool probeFallback, long trackerSeq, CancellationToken runToken)
    {
        var tracker = TrackerFor(session);
        if (!sessionAlive)
        {
            tracker.ClearIfCurrent(trackerSeq);
            return (0, TxnObserverSql.StateNone, TxnObserverSql.XactNone, null);
        }

        // Never query DMVs by SPID alone — SPIDs are reused across connections.
        if (session.Spid is not { } spid || session.ServerConnectionId is not { } clientId)
        {
            return (0, sawError3930 ? TxnObserverSql.StateUncommittable : TxnObserverSql.StateUnknown,
                sawError3930 ? TxnObserverSql.XactUncommittable : TxnObserverSql.XactUnknown, tracker.GetOpenedAt());
        }

        try
        {
            using var observerBudget = CancellationTokenSource.CreateLinkedTokenSource(runToken);
            observerBudget.CancelAfter(TimeSpan.FromSeconds(2));
            var profile = ((ILiveHost)this).Profile(connectionId);
            var sql = TxnObserverSql.For(profile?.EngineEdition, profile?.Major);
            if (ObserverFault?.Invoke(sql) is { } fault) throw fault;

            var observerDb = profile?.EngineEdition == 5 ? database : null;
            await using var observer = PoolConnection(connectionId, observerDb, LiveConnections.ServerSuffix);
            await Open(observer, observerBudget.Token);
            await using var command = observer.CreateCommand();
            command.CommandTimeout = 0;
            command.CommandText = sql;
            command.Parameters.Add("@spid", SqlDbType.Int).Value = spid;
            command.Parameters.Add("@client", SqlDbType.UniqueIdentifier).Value = clientId;
            using var cancel = observerBudget.Token.Register(Attention, command);
            await using var reader = await command.ExecuteReaderAsync(observerBudget.Token);

            if (await reader.ReadAsync(observerBudget.Token) && reader.FieldCount == 1 &&
                Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture) == 1 &&
                await reader.NextResultAsync(observerBudget.Token) &&
                await reader.ReadAsync(observerBudget.Token))
            {
                var openCount = reader.IsDBNull(0) ? 0 : Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
                long? elapsedMs = reader.IsDBNull(1) ? null : Convert.ToInt64(reader.GetValue(1), CultureInfo.InvariantCulture);
                var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var openedAt = tracker.UpdateFromObserver(trackerSeq, openCount, elapsedMs, nowMs);
                if (openCount <= 0)
                    return (0, TxnObserverSql.StateNone, TxnObserverSql.XactNone, null);

                var tranState = sawError3930 ? TxnObserverSql.StateUncommittable : TxnObserverSql.StateOpen;
                var xactState = sawError3930 ? TxnObserverSql.XactUncommittable : TxnObserverSql.XactUnknown;
                return (openCount, tranState, xactState, openedAt);
            }
        }
        catch (Exception) when (!runToken.IsCancellationRequested)
        {
            // Fall through cleanly to synchronized opt-in fallback or unknown degradation.
        }

        if (probeFallback && !runToken.IsCancellationRequested)
        {
            var entered = false;
            try
            {
                entered = session.TryEnter();
                if (entered && session.Connection.State == ConnectionState.Open)
                {
                    using var probeBudget = CancellationTokenSource.CreateLinkedTokenSource(runToken);
                    probeBudget.CancelAfter(TimeSpan.FromSeconds(2));
                    var tuple = await ProbeXactTupleAsync(session.Connection, TxnObserverSql.XactProbeSql, probeBudget.Token);
                    if (tuple is { } t)
                    {
                        if (t.TranCount <= 0)
                        {
                            tracker.ClearIfCurrent(trackerSeq);
                            return (0, TxnObserverSql.StateNone, TxnObserverSql.XactNone, null);
                        }
                        var openedAt = tracker.SetFallbackOpenedAt(trackerSeq, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                        var uncommittable = t.XactCode == -1 || sawError3930;
                        return (t.TranCount,
                            uncommittable ? TxnObserverSql.StateUncommittable : TxnObserverSql.StateOpen,
                            uncommittable ? TxnObserverSql.XactUncommittable : XactStateName(t.XactCode),
                            openedAt);
                    }
                }
            }
            catch (RequestException ex) when (ex.Code == "SESSION_CLOSED")
            {
                tracker.ClearIfCurrent(trackerSeq);
                return (0, TxnObserverSql.StateNone, TxnObserverSql.XactNone, null);
            }
            catch (Exception) when (!runToken.IsCancellationRequested)
            {
                // Ignore fallback failure; degrade to unknown cleanly.
            }
            finally
            {
                if (entered) session.Exit();
            }
        }

        if (sawError3930)
        {
            var openedAt = tracker.SetFallbackOpenedAt(trackerSeq, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            return (1, TxnObserverSql.StateUncommittable, TxnObserverSql.XactUncommittable, openedAt);
        }
        return (0, TxnObserverSql.StateUnknown, TxnObserverSql.XactUnknown, tracker.GetOpenedAt());
    }

    private async Task<TransactionActionResult> TransactionActionAsync(TransactionActionArgs args, CancellationToken token)
    {
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "A valid connection ID is required.");
        var sessionId = args.SessionId ?? args.TabId;
        if (string.IsNullOrWhiteSpace(sessionId) || !Guid.TryParse(sessionId, out _))
            throw new RequestException("INVALID_PARAMS", "A valid session ID is required.");
        if (args.Action is not ("commit" or "commitAll" or "rollback"))
            throw new RequestException("INVALID_PARAMS", "Invalid transaction action.");

        if (bigQuery.Find(args.ConnectionId) is not null || bigQuery.OwnsSession(sessionId))
        {
            if (bigQuery.Find(args.ConnectionId) is null)
                throw new RequestException("NOT_CONNECTED", "This connection is no longer open.");
            return await bigQuery.ExecuteTransactionActionAsync(sessionId, args.Action, token);
        }

        if (!connections.ContainsKey(args.ConnectionId))
            throw new RequestException("NOT_CONNECTED", "This connection is no longer open.");
        if (!sessions.TryGetValue(sessionId, out var session))
            throw new RequestException("SESSION_CLOSED", "This query has no open SQL session.");
        if (!session.TryEnter())
            throw new RequestException("SESSION_BUSY", "A query is running in this tab. Cancel it before acting on its transaction.");

        var committing = false;
        var tracker = TrackerFor(session);
        try
        {
            var connection = session.Connection;
            RequestException LostSession() => Lost(sessionId, session, LostMessage(session, committing, commit: args.Action != "rollback"));
            if (connection.State != ConnectionState.Open)
            {
                if (!session.HasOpened) throw new RequestException("SESSION_CLOSED", "This query has no open SQL session.");
                throw LostSession();
            }

            try
            {
                // Probe without toggling SET options; refuse cleanly when non-executing SET options are enabled.
                var probe = await ProbeXactTupleAsync(connection, TxnObserverSql.XactProbeSql, token)
                    ?? throw new RequestException("SQL_ERROR",
                        "Cannot execute transaction action while SHOWPLAN, NOEXEC, PARSEONLY, or FMTONLY is enabled on this session. Disable those SET options in the editor and try again.");

                if (probe.TranCount == 0)
                {
                    tracker.ForceClear();
                    return new(0, TxnObserverSql.StateNone, TxnObserverSql.XactNone, null);
                }

                var sql = args.Action switch
                {
                    "commit" => TxnObserverSql.CommitOneSql,
                    "commitAll" => TxnObserverSql.CommitAllSql,
                    _ => TxnObserverSql.RollbackSql
                };

                committing = args.Action is "commit" or "commitAll";
                var after = await ProbeXactTupleAsync(connection, sql, token);
                committing = false;

                if (after is null)
                    return new(0, TxnObserverSql.StateUnknown, TxnObserverSql.XactUnknown, tracker.GetOpenedAt());

                if (after.Value.TranCount <= 0)
                {
                    tracker.ForceClear();
                    return new(0, TxnObserverSql.StateNone, TxnObserverSql.XactNone, null);
                }

                var openedAt = tracker.ForceOpen(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                var uncommittable = after.Value.XactCode == -1;
                return new(after.Value.TranCount,
                    uncommittable ? TxnObserverSql.StateUncommittable : TxnObserverSql.StateOpen,
                    XactStateName(after.Value.XactCode),
                    openedAt);
            }
            catch (Exception error) when (error is SqlException or InvalidOperationException && !token.IsCancellationRequested)
            {
                if (IsSessionLost(error, connection.State)) throw LostSession();
                if (error is not SqlException failed) throw;
                committing = false;
                var details = string.Join(Environment.NewLine, failed.Errors.Cast<SqlError>().Where(item => item.Class > 10)
                    .Select(item => "Msg " + item.Number + ", Level " + item.Class + ", State " + item.State + "\n" + item.Message));
                throw new RequestException("SQL_ERROR", "The transaction action failed. " + (details.Length == 0 ? failed.Message : details));
            }
        }
        finally
        {
            if (committing) session.CommitInDoubt = true;
            session.Exit();
        }
    }
}
