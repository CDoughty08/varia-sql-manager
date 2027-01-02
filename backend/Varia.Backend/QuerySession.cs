using Microsoft.Data.SqlClient;

namespace Varia.Backend;

internal sealed class QuerySession(string connectionId, SqlConnection connection)
{
    private readonly SemaphoreSlim gate = new(1, 1);
    private int closed;
    internal bool IsClosed => Volatile.Read(ref closed) != 0;
    public string ConnectionId { get; } = connectionId;
    public SqlConnection Connection { get; } = connection;
    public bool HasOpened { get; set; }
    internal string? ObservedEpoch { get; set; }
    /// <summary>The session's SPID and login, read once when it opened, as SSMS shows them from the connection.</summary>
    public int? Spid { get; set; }
    public Guid? ServerConnectionId { get; set; }
    public string? Login { get; set; }
    /// <summary>A commit sent in this session never answered (the deadline or a cancel ended its request): SQL Server may
    /// have committed or rolled back, so a loss found later must not say that nothing was committed.</summary>
    public bool CommitInDoubt { get; set; }

    /// <summary>Test seam: runs once the gate is taken, before the closed flag is read, so a check can close the session there.</summary>
    internal Action? GateTaken { get; set; }

    public bool TryEnter()
    {
        if (!gate.Wait(0)) return false;
        GateTaken?.Invoke();
        if (Volatile.Read(ref closed) == 0) return true;
        // A Close() that ran while this entrant held the gate left the connection to whoever holds it, which is this entrant.
        try { if (!ConnectionFailures.HasPendingAbandonedOpen(Connection)) Connection.Dispose(); }
        finally { gate.Release(); }
        throw new RequestException("SESSION_CLOSED", "This query session was closed. Execute again to open a new session.");
    }

    public void Exit()
    {
        gate.Release();
        if (Volatile.Read(ref closed) != 0) Close();
    }

    internal void Abandon() => Interlocked.Exchange(ref closed, 1);

    public void Close()
    {
        Abandon();
        // An active command owns the connection until it observes cancellation and exits.
        if (!gate.Wait(0)) return;
        try { if (!ConnectionFailures.HasPendingAbandonedOpen(Connection)) Connection.Dispose(); }
        finally { gate.Release(); }
    }
}
