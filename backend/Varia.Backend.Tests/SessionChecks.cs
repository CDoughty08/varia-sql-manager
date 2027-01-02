using System.Collections.Concurrent;
using System.Data;
using System.Reflection;
using System.Text.Json;
using Microsoft.Data.SqlClient;

namespace Varia.Backend.Tests;

internal static class SessionChecks
{
    public static void Run(Action<bool, string> check)
    {
        var terminated = ConnectionFailureChecks.Sql(0, 0, 20, "", "Connection was terminated.");
        check(SqlService.IsSessionLost(terminated, ConnectionState.Open),
            "a fatal transport error loses the session before managed SNI updates its connection state");
        var statement = ConnectionFailureChecks.Sql(8134, 1, 16, "", "Divide by zero error encountered.");
        var cancelled = ConnectionFailureChecks.Sql(0, 0, 11, "", "Operation cancelled by user.");
        check(!SqlService.IsSessionLost(statement, ConnectionState.Open) && !SqlService.IsSessionLost(cancelled, ConnectionState.Open)
            && !SqlService.IsSessionLost(new InvalidOperationException(), ConnectionState.Open),
            "a statement error, cancellation or invalid operation alone does not lose an open session");
        check(SqlService.IsSessionLost(statement, ConnectionState.Broken) && SqlService.IsSessionLost(new InvalidOperationException(), ConnectionState.Closed),
            "a connection already closed or broken loses the session regardless of the error severity");

        // What a lost session says became of its transaction (the live checks drive each path in a real session).
        using var connection = new SqlConnection();
        var session = new QuerySession(Guid.NewGuid().ToString(), connection);
        check(SqlService.LostMessage(session, committing: false, commit: false) == SqlService.LostRolledBack
            && SqlService.LostMessage(session, committing: false, commit: true) == SqlService.LostNothingCommitted
            && SqlService.LostMessage(session, committing: true, commit: true) == SqlService.LostWhileCommitting,
            "a session lost before a commit was sent says SQL Server rolled back its transaction, and one lost while the commit ran that the outcome is unknown");
        session.CommitInDoubt = true;
        check(SqlService.LostMessage(session, committing: false, commit: false) == SqlService.LostAfterUnfinishedCommit
            && SqlService.LostMessage(session, committing: false, commit: true) == SqlService.LostAfterUnfinishedCommit
            && SqlService.LostMessage(session, committing: true, commit: true) == SqlService.LostWhileCommitting
            && !SqlService.LostAfterUnfinishedCommit.Contains("Nothing was committed", StringComparison.Ordinal),
            "after a commit that never answered, a session found lost never says that nothing was committed");

        // Close() finds the gate held by an entrant that has not yet read the closed flag, so it leaves the connection to that
        // entrant; the entrant then refuses, and must dispose the connection itself rather than strand it.
        using var raced = new SqlConnection("Data Source=offline");
        var racing = new QuerySession(Guid.NewGuid().ToString(), raced);
        racing.GateTaken = racing.Close;
        string? refused = null;
        try { racing.TryEnter(); }
        catch (RequestException error) { refused = error.Code; }
        racing.GateTaken = null;
        // With the gate freed a later entrant is refused as closed too, never told the session is busy.
        string? again = null;
        try { racing.TryEnter(); }
        catch (RequestException error) { again = error.Code; }
        check(refused == "SESSION_CLOSED" && again == "SESSION_CLOSED" && raced.ConnectionString.Length == 0,
            "an entrant that takes the gate while the session closes refuses with SESSION_CLOSED, disposes the connection and frees the gate (" + refused + ")");

        DatabaseSwitchAndActualPlanMessages(check);
        AbandonBusySession(check);
    }

    private static void AbandonBusySession(Action<bool, string> check)
    {
        using var sql = new SqlService();
        using var connection = new SqlConnection("Data Source=offline");
        using var source = new CancellationTokenSource();
        var tab = Guid.NewGuid().ToString();
        var session = new QuerySession(Guid.NewGuid().ToString(), connection);
        var running = new SqlService.RunningQuery(session.ConnectionId, tab, source);
        var sessions = (ConcurrentDictionary<string, QuerySession>)typeof(SqlService)
            .GetField("sessions", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(sql)!;
        sessions[tab] = session;
        check(session.TryEnter() && sql.Register(Guid.NewGuid().ToString(), running), "register a busy reader");
        try
        {
            var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
            var closing = sql.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(tab, "rollback"), json), json);
            check(closing.IsCompletedSuccessfully && closing.Result is SessionCloseResult { Closed: true } &&
                running.UserCancelled && !running.Ended.Task.IsCompleted && sessions.IsEmpty &&
                session.IsClosed && connection.ConnectionString.Length > 0, "close releases the tab without waiting for or disposing its active reader");
        }
        finally { session.Exit(); running.Ended.TrySetResult(); }
        check(connection.ConnectionString.Length == 0, "the abandoned session disposes on reader exit");
    }

    private static void DatabaseSwitchAndActualPlanMessages(Action<bool, string> check)
    {
        // Normal and hostile database names: bracket-escaped as one USE [...]; statement.
        check(DatabaseSwitch.BuildUseSql("master") == "USE [master];"
            && DatabaseSwitch.BuildUseSql("Sales]DB") == "USE [Sales]]DB];"
            && DatabaseSwitch.BuildUseSql("a]; DROP TABLE x; --") == "USE [a]]; DROP TABLE x; --];"
            && DatabaseSwitch.BuildUseSql("a 'quote' \"dbl\"\r\n/*c*/") == "USE [a 'quote' \"dbl\"\r\n/*c*/];"
            && DatabaseSwitch.BuildUseSql(new string(']', DatabaseSwitch.MaxNameLength)) == "USE [" + new string(']', DatabaseSwitch.MaxNameLength * 2) + "];",
            "DatabaseSwitch.BuildUseSql escapes brackets and preserves hostile sysname characters inside one bracketed identifier");

        // Invalid names: empty, whitespace, over 128 chars, or containing NUL are rejected with INVALID_PARAMS.
        var rejected = 0;
        foreach (var bad in new[] { "", "   ", new string('a', DatabaseSwitch.MaxNameLength + 1), "db\0name", "\0" })
        {
            try { _ = DatabaseSwitch.BuildUseSql(bad); }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { rejected++; }
        }
        check(rejected == 5, "DatabaseSwitch.BuildUseSql rejects empty, whitespace, >128-char, and NUL-containing names with INVALID_PARAMS (" + rejected + "/5)");

        // EffectiveTimeoutSeconds preserves positive ConnectTimeout and bounds ConnectTimeout == 0 to FallbackTimeoutSeconds.
        check(DatabaseSwitch.EffectiveTimeoutSeconds(15) == 15
            && DatabaseSwitch.EffectiveTimeoutSeconds(60) == 60
            && DatabaseSwitch.EffectiveTimeoutSeconds(0) == DatabaseSwitch.FallbackTimeoutSeconds
            && DatabaseSwitch.EffectiveTimeoutSeconds(-1) == DatabaseSwitch.FallbackTimeoutSeconds,
            "DatabaseSwitch.EffectiveTimeoutSeconds keeps positive ConnectTimeout and bounds 0 to FallbackTimeoutSeconds");

        // UseAsync checks validation and pre-cancellation before touching the connection.
        using var offline = new SqlConnection("Data Source=offline;Connect Timeout=0");
        var cancelledEarly = false;
        using (var cts = new CancellationTokenSource())
        {
            cts.Cancel();
            try { DatabaseSwitch.UseAsync(offline, "master", cts.Token).GetAwaiter().GetResult(); }
            catch (OperationCanceledException) { cancelledEarly = true; }
        }
        var invalidEarly = false;
        try { DatabaseSwitch.UseAsync(offline, "bad\0db", CancellationToken.None).GetAwaiter().GetResult(); }
        catch (RequestException error) when (error.Code == "INVALID_PARAMS") { invalidEarly = true; }
        check(cancelledEarly && invalidEarly, "DatabaseSwitch.UseAsync honors pre-cancelled tokens and rejects invalid names before touching the connection");

        // All three ActualPlanCapture degradation messages point users to the manual SET STATISTICS XML ON workaround.
        var msgs = new[]
        {
            Varia.Backend.Plans.ActualPlanCapture.UnsupportedServerMessage,
            Varia.Backend.Plans.ActualPlanCapture.PermissionsMessage,
            Varia.Backend.Plans.ActualPlanCapture.StartFailedMessage
        };
        check(msgs.All(m => m.Contains("SET STATISTICS XML ON", StringComparison.Ordinal)),
            "all three ActualPlanCapture unavailability messages mention the manual SET STATISTICS XML ON workaround");
    }

    /// <summary>A tab's first execute stores its new session under sessionGate after checking the target; a disconnect landing
    /// in between must still find and close it, not leave a session that counts against the limit until the tab closes.
    /// Its own suite in OfflineSuites.Alone: it reads the process-wide Monitor.LockContentionCount, which another suite's
    /// contention could satisfy early and let the race go unseen.</summary>
    public static void DisconnectDuringSessionOpen(Action<bool, string> check)
    {
        using var sql = new SqlService();
        var flags = BindingFlags.Instance | BindingFlags.NonPublic;
        var connectionId = Guid.NewGuid().ToString();
        ((ConcurrentDictionary<string, string>)typeof(SqlService).GetField("connections", flags)!.GetValue(sql)!)[connectionId] = "Data Source=offline";
        var sessions = (ConcurrentDictionary<string, QuerySession>)typeof(SqlService).GetField("sessions", flags)!.GetValue(sql)!;
        var gate = typeof(SqlService).GetField("sessionGate", flags)!.GetValue(sql)!;
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        using var stored = new SqlConnection("Data Source=offline");
        Task<object> disconnect;
        bool waited;
        // Held as Session() holds it between its target check and storing the session. The disconnect either finishes first
        // (the race) or contends for the gate (the fix); either way the session is stored only after that.
        lock (gate)
        {
            var contended = Monitor.LockContentionCount;
            disconnect = Task.Run(() => sql.DispatchAsync("connections.disconnect", JsonSerializer.SerializeToElement(new ConnectionArgs(connectionId), json), json));
            waited = SpinWait.SpinUntil(() => disconnect.IsCompleted || Monitor.LockContentionCount > contended, 15000);
            sessions[Guid.NewGuid().ToString()] = new QuerySession(connectionId, stored);
        }
        var answer = JsonSerializer.Serialize(disconnect.GetAwaiter().GetResult(), json);
        check(waited && answer == "{\"disconnected\":true}" && sessions.IsEmpty && stored.ConnectionString.Length == 0,
            "a disconnect while a tab's session is being stored closes that session too, never leaving it behind (" + answer + ", sessions " + sessions.Count + ")");
    }
}
