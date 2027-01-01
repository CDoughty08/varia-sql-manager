using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;

namespace Varia.Backend.Live;

/// <summary>The pool and the prologue of a live scope (docs/ipc.md, Live subscriptions). Server DMVs read on the
/// connection's " - Activity Monitor" pool in the login's own initial catalog, except Object Explorer's status (below);
/// SSISDB reads (the SSIS sources) use the " - Integration Services" pool with Initial Catalog the catalog's database
/// (SSISDB, or the checks' fake catalog), which the SSIS tree and ssis.describe share with their own prologues. Each scope's
/// pool keeps its SET options away from query tabs, Object Explorer and scripting.</summary>
internal static class LiveConnections
{
    public const string ServerSuffix = " - Activity Monitor";
    public const string SsisSuffix = " - Integration Services";

    public static (string? Database, string Suffix) Pool(string scope, string catalogDatabase) => scope switch
    {
        "server" => (null, ServerSuffix),
        "ssisdb" => (catalogDatabase, SsisSuffix),
        _ => throw new InvalidOperationException("This live scope reads no SQL Server.")
    };

    /// <summary>A source's pool. Object Explorer's status and Activity Monitor (the server scope) sample for as long as their
    /// views show, so on a box server and Managed Instance they open in master (critic A5): a session in the login's own database
    /// (the Connect dialog's Database, or the login's default) would keep that database from being restored, taken offline, set
    /// single-user or dropped, and could not connect while it is offline. Azure SQL Database, and a contained database user (who
    /// cannot open master), keep the connection's own catalog.</summary>
    public static (string? Database, string Suffix) Pool(string scope, string source, ServerProfile profile, string catalogDatabase) =>
        (source == "explorer" || scope == "server") && profile.ServerScopeInMaster ? ("master", Pool(scope, catalogDatabase).Suffix) : Pool(scope, catalogDatabase);

    /// <summary>The live band of a server: its major version (2016 to 2025), or the newest for Managed Instance, which reports
    /// 12 while running the newest engine.</summary>
    public static int Band(ServerProfile profile) => profile.EngineEdition == 8 ? LiveSql.MaxBand : Math.Clamp(profile.Major, LiveSql.MinBand - 1, LiveSql.MaxBand);

    /// <summary>The permission that shows server state: VIEW SERVER PERFORMANCE STATE from SQL Server 2022 (which VIEW SERVER
    /// STATE implies), VIEW SERVER STATE before and on Managed Instance.</summary>
    public static string ServerStatePermission(ServerProfile profile) => profile.EngineEdition != 8 && profile.Major >= 16 ? "VIEW SERVER PERFORMANCE STATE" : "VIEW SERVER STATE";

    /// <summary>How long <see cref="AnswersAsync"/> waits for its answer.</summary>
    internal const int CheckMs = 1000;
    /// <summary>What <see cref="AnswersAsync"/> runs: constant, reads no table, takes no lock.</summary>
    internal const string Check = "SELECT @@TRANCOUNT;";

    /// <summary>Whether a connection whose statement was cancelled (a budget, or a view or request that ended) is as clean as one
    /// after any finished statement: still open, answering a trivial statement within <see cref="CheckMs"/>, with no transaction
    /// open. SqlClient ends a cancelled statement on the server before it lets the connection run another, and dooms the
    /// connection when it cannot; this proves it did. Such a connection may be kept or go back to its pool, so one view's timeout
    /// never clears the pool that every live view and Details on the connection share (SqlConnection.ClearPool drops all of
    /// its idle connections and every busy one as it comes back). One that fails the check is never pooled again: its caller
    /// clears the pool, as before. Never throws.</summary>
    public static async Task<bool> AnswersAsync(SqlConnection connection)
    {
        if (connection.State != ConnectionState.Open) return false;
        using var bound = new CancellationTokenSource(CheckMs);
        try
        {
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            command.CommandText = Check;
            return await command.ExecuteScalarAsync(bound.Token).ConfigureAwait(false) is 0;
        }
        catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException)
        {
            return false;
        }
    }
}

/// <summary>Probes the live checks register through an internal method, never a request field: their queries (by probe id and
/// band), the database their pool opens in, whether they read committed (the READ COMMITTED prologue, as SSISDB with
/// READ_COMMITTED_SNAPSHOT has), and where their append tables start.</summary>
internal sealed record LiveTestSql(Func<string, int, LiveQuery?> Queries, string? Database = null, bool ReadCommitted = false, LiveStart? Start = null);

/// <summary>A SQL source's probes (scope server or ssisdb): one connection from the scope's live pool, held while the subscription samples so its session id
/// is known (the Activity Monitor hides its own session by it) and returned to the pool while nothing is due for a while.
/// Every command runs with the scope's prologue (for SSISDB, READ COMMITTED when the catalog's database has
/// READ_COMMITTED_SNAPSHOT on, as the session probe reads), under a live gate, within the probe's budget (a cancellation token:
/// CommandTimeout is 0). A probe's batch returns its metrics row (columns LiveSql declares, checked on every read; LiveDeltas
/// turns it into rates, and its status columns are sent as they are) and then one result set per table (each checked against the catalogue's column names and types),
/// which the live table writers store (LiveTables.cs): a snapshot table a new revision each sample, an append table the rows
/// above its settled id, read with @after, @top and @before. When one statement of the batch fails after earlier ones
/// returned, the tables already read arrive and the error names the rest. Connecting takes no gate, so a server that stopped
/// answering never holds one that views on other servers need, and has its own bound (15 s), since a profile's Connect
/// Timeout may be 0 (none). Failures are values: a lock wait (BLOCKED), the budget or the connect bound (TIMEOUT), a lost
/// connection (reopened on the next due tick under back-off), a sign-in that fails, a permission error (terminal). The
/// constructor acquires nothing; OpenAsync connects once to read the session id and the permission (unless every probe
/// starts paused: no SQL while paused), and a failure there is reported by the first tick instead. A source with several
/// statements per probe (an ILiveSqlReader, the Activity Monitor's) runs them through the reader on the same connection, under
/// the same gate and budget, and its own session probe replaces LiveSql.Session. An SSISDB source whose connection cannot
/// open the catalog's database reads why on a connection in the login's own database: no catalog (CATALOG_MISSING,
/// terminal), one that is unavailable (retried) or one the login may not open (PERMISSION_DENIED).</summary>
internal sealed class SqlSampler(ILiveHost host, LiveGates gates, string subscriptionId, string connectionId, LiveSourceJson source, LiveLimitsJson limits,
    Func<string, string, string>? testText, LiveTestSql? test = null, ILiveSqlReader? sourceReader = null) : ILiveSampler
{
    /// <summary>The session probe's own budget (D-live: 2 s for the permission probe).</summary>
    private const int SessionBudgetMs = 2000;
    private readonly Dictionary<string, LiveDeltas> deltas = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> lastAt = new(StringComparer.Ordinal);
    private readonly Dictionary<string, LiveQuery> queries = new(StringComparer.Ordinal);
    /// <summary>The probes a reader runs (a source with several statements per probe).</summary>
    private readonly HashSet<string> readable = new(StringComparer.Ordinal);
    private readonly bool ssisdb = source.Scope == "ssisdb";
    /// <summary>The scope's prologue: an SSISDB source's follows the catalog's READ_COMMITTED_SNAPSHOT, read with the session.</summary>
    private string prologue = test?.ReadCommitted == true ? LiveSql.CommittedPrologue : LiveSql.Prologue(source.Scope, readCommittedSnapshot: false);
    private readonly LiveTableSet tables = new(host.Store, subscriptionId, limits);
    private IReadOnlyList<LiveCursor> resume = [];
    private SqlConnection? connection;
    /// <summary>The session probe ran on the open connection (it waits for a gate, so a connection can open without it).</summary>
    private bool sessionRead;
    /// <summary>What the last session probe found: whether the login reads server state.</summary>
    private bool serverState = true;
    private string permission = "VIEW SERVER STATE";
    /// <summary>An SSISDB source's login is sysadmin or in ssis_admin (read with the session): it may read catalog_properties.</summary>
    private bool admin;
    private int band;
    private int? spid;
    /// <summary>The session that the next tick reports: set when a connection opens after the opened frame.</summary>
    private int? reopenedSpid;
    private bool opened;

    /// <summary>How long a live connect may take before it is a TIMEOUT value (the checks shorten it).</summary>
    internal int ConnectBudgetMs { get; init; } = 15_000;
    public int? PeriodMs => null;
    public bool Ended => false;

    public async Task<LiveOpening> OpenAsync(IReadOnlyList<LiveProbeState> probes, IReadOnlyList<LiveCursor> resume, CancellationToken token)
    {
        var profile = host.Profile(connectionId) ?? throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        this.resume = resume;
        band = LiveConnections.Band(profile);
        permission = LiveConnections.ServerStatePermission(profile);
        bool? permitted = null;
        // The session probe was sent: a cancel that comes after it may have cut a statement short.
        var probing = false;
        // A view subscribed hidden runs no SQL until a probe resumes; its first sample connects and reads the session then.
        // Explorer opens a background SSIS view on every connect and refresh. Defer its session
        // read to the first tick, where we can report the catalog check before any SSISDB login.
        if (source.Id != SsisExplorerReader.Source && !probes.All(probe => probe.Paused))
        {
            try
            {
                await ConnectAsync(token).ConfigureAwait(false);
                // The session probe is a live statement too; with the gates full, the first tick reads it instead.
                using var lease = await gates.WaitAsync(connectionId, SessionBudgetMs, token).ConfigureAwait(false);
                probing = lease is not null;
                if (lease is not null) permitted = await SessionAsync(token).ConfigureAwait(false);
            }
            catch (Exception error) when (token.IsCancellationRequested && error is SqlException or InvalidOperationException or OperationCanceledException)
            {
                // The subscription ended while it opened: as in SampleAsync, settled before the end goes on.
                await SettleCancelledAsync(probing).ConfigureAwait(false);
                throw new OperationCanceledException(token);
            }
            catch (SqlException) { Drop(); }
            catch (InvalidOperationException) { Drop(); }
            // The connect's bound (never open: dropped) or the session probe's budget (kept when it still answers, so opening a view
            // on a busy server never clears the pool the other views share; the first tick reads the session again).
            catch (TimeoutException) { if (!await HeldAnswersAsync().ConfigureAwait(false)) Drop(); }
            catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY") { Drop(); }
        }
        opened = true;
        var states = new List<LiveOpenedProbe>();
        foreach (var probe in probes)
        {
            var spec = probe.Spec;
            var gated = spec.Gates is { } gates && (band < gates.MinMajor || !gates.Editions.Contains(profile.EngineEdition));
            (string Reason, string Note)? unavailable = gated ? ("NOT_SUPPORTED", LiveErrors.UnsupportedMessage) : null;
            if (!gated && sourceReader is not null)
            {
                unavailable = sourceReader.Unavailable(spec, profile);
                if (unavailable is null) readable.Add(spec.Id);
                if (sourceReader is SsisExecutionReader execution && spec.Id == LiveSql.ExecutionLiveProbe)
                    execution.MessageSnapshot = tables.Snapshot(spec, 0);
            }
            else if (!gated)
            {
                var query = test is not null ? test.Queries(spec.Id, band) : LiveSql.For(spec.Id, band);
                // A query that does not fit its catalogue entry is a bug in LiveSql, never a sample.
                if (query?.Problems(spec) is { Count: > 0 }) throw new RequestException("BACKEND_ERROR", "A live query does not match its catalogue entry.");
                if (query is not null) queries[spec.Id] = query;
                else unavailable = ("NOT_SUPPORTED", LiveErrors.UnsupportedMessage);
            }
            deltas[spec.Id] = new([.. spec.Series.Select(series => series.Counter)]);
            LiveOpenedProbe State(string state, string? reason = null, string? note = null) => new(spec.Id, probe.IntervalMs, spec.IntervalMs.Min, spec.IntervalMs.Max, state, reason, note);
            states.Add(unavailable is { } why ? State("unavailable", why.Reason, why.Note)
                : spec.Permission == "serverState" && permitted is false ? State("unavailable", "PERMISSION_DENIED", LiveErrors.PermissionMessage)
                : State("ok"));
        }
        return new(states, band, spid, LiveSql.Isolation(Prologue));
    }

    /// <summary>The prologue the probes run with: a reader's own once its session probe chose one (SSISDB's isolation follows
    /// the catalog's READ_COMMITTED_SNAPSHOT), else the scope's.</summary>
    private string Prologue => sourceReader?.Prologue ?? prologue;

    /// <summary>Opens a connection when none is open, within <see cref="ConnectBudgetMs"/> (TimeoutException past it).</summary>
    private async Task ConnectAsync(CancellationToken token)
    {
        if (connection is { State: ConnectionState.Open }) return;
        Drop();
        var (database, suffix) = host.Profile(connectionId) is { } profile ? LiveConnections.Pool(source.Scope, source.Id, profile, host.SsisCatalog) : LiveConnections.Pool(source.Scope, host.SsisCatalog);
        var opening = host.PoolConnection(connectionId, test?.Database ?? database, suffix);
        connection = opening;
        sessionRead = false;
        using var bound = CancellationTokenSource.CreateLinkedTokenSource(token);
        bound.CancelAfter(ConnectBudgetMs);
        try { await host.OpenAsync(opening, bound.Token).ConfigureAwait(false); }
        catch (Exception error) when (bound.IsCancellationRequested && !token.IsCancellationRequested && error is SqlException or InvalidOperationException or OperationCanceledException)
        {
            throw new TimeoutException("The connect took longer than its bound.");
        }
    }

    /// <summary>Reads the open connection's session id and whether the login may read server state.</summary>
    private async Task<bool> SessionAsync(CancellationToken token)
    {
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
        budget.CancelAfter(SessionBudgetMs);
        int session;
        bool allowed;
        try
        {
            if (sourceReader is not null) (session, allowed) = await sourceReader.SessionAsync(connection!, prologue, permission, budget.Token).ConfigureAwait(false);
            else
            {
                await using var command = connection!.CreateCommand();
                command.CommandTimeout = 0;
                command.CommandText = prologue + LiveSql.Session;
                command.Parameters.Add(new SqlParameter("@permission", SqlDbType.NVarChar, 128) { Value = permission });
                command.Parameters.Add(new SqlParameter("@catalog", SqlDbType.NVarChar, 128) { Value = ssisdb ? host.SsisCatalog : DBNull.Value });
                await using var row = await command.ExecuteReaderAsync(budget.Token).ConfigureAwait(false);
                if (!await row.ReadAsync(budget.Token).ConfigureAwait(false)) throw new InvalidOperationException("The session probe returned no row.");
                session = Convert.ToInt32(row.GetValue(0), CultureInfo.InvariantCulture);
                allowed = Convert.ToInt32(row.GetValue(1), CultureInfo.InvariantCulture) == 1;
                if (ssisdb && test?.ReadCommitted != true) prologue = LiveSql.Prologue(source.Scope, !row.IsDBNull(2) && Convert.ToInt32(row.GetValue(2), CultureInfo.InvariantCulture) == 1);
                admin = ssisdb && Convert.ToInt32(row.GetValue(3), CultureInfo.InvariantCulture) == 1;
            }
        }
        catch (Exception error) when (budget.IsCancellationRequested && !token.IsCancellationRequested && error is SqlException or InvalidOperationException or OperationCanceledException)
        {
            // SqlClient words its own cancel several ways; the probe's budget is what ran out.
            throw new TimeoutException("The session probe took longer than its budget.");
        }
        // Every new session after the opened frame is reported, even under the same number: SQL Server reuses a killed one's.
        if (opened) reopenedSpid = session;
        spid = session;
        sessionRead = true;
        serverState = allowed;
        return allowed;
    }

    public async Task<LiveSampleBatch> SampleAsync(IReadOnlyList<LiveDue> due, CancellationToken token)
    {
        var samples = new List<LiveSample>();
        var errors = new List<LiveProbeError>();
        tables.BeginTick();
        // A connect that failed this tick: the other due probes report it rather than try again at once.
        LiveProbeError? unconnected = null;
        foreach (var item in due)
        {
            var id = item.Probe.Spec.Id;
            var byReader = readable.Contains(id);
            if (!queries.TryGetValue(id, out var query) && !byReader)
            {
                errors.Add(LiveErrors.Create(id, "NOT_SUPPORTED", LiveErrors.UnsupportedMessage));
                continue;
            }
            if (unconnected is not null)
            {
                errors.Add(unconnected with { Probe = id });
                continue;
            }
            var connected = false;
            // A statement was sent (the session probe or the probe's own): a cancel after it may have cut one short.
            var sent = false;
            LiveProbeError? failure = null;
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
            try
            {
                if (source.Id == SsisExplorerReader.Source && connection is not { State: ConnectionState.Open }
                    && await CatalogCheckAsync(id, item.BudgetMs, token, preflight: true).ConfigureAwait(false) is { } unavailable)
                {
                    errors.Add(unavailable);
                    unconnected = unavailable;
                    continue;
                }
                await ConnectAsync(token).ConfigureAwait(false);
                connected = true;
                using var lease = await gates.WaitAsync(connectionId, item.BudgetMs, token).ConfigureAwait(false);
                if (lease is null)
                {
                    errors.Add(LiveErrors.Create(id, "BUSY", LiveErrors.BusyMessage));
                    continue;
                }
                sent = true;
                if (!sessionRead) await SessionAsync(token).ConfigureAwait(false);
                // A probe that needs server state the login lacks runs nothing, as it would have opened unavailable had the
                // session probe run then (the source opened paused, the gates were full, the connect failed), or as a new
                // connection finds it. Terminal: the probe stops.
                if (item.Probe.Spec.Permission == "serverState" && !serverState)
                {
                    errors.Add(LiveErrors.Create(id, "PERMISSION_DENIED", LiveErrors.PermissionMessage));
                    continue;
                }
                budget.CancelAfter(item.BudgetMs);
                var started = Stopwatch.GetTimestamp();
                var read = byReader ? await sourceReader!.ReadAsync(connection!, Prologue, item, testText, budget.Token).ConfigureAwait(false) : await ReadAsync(query!, item, budget.Token).ConfigureAwait(false);
                var cost = (int)Math.Min(int.MaxValue, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
                if (!read.Sampled)
                {
                    // Nothing was read: the probe failed (it backs off), and its first error says why.
                    errors.Add(read.Errors[0]);
                    if (connection is not { State: ConnectionState.Open }) Drop(baseline: true);
                    continue;
                }
                var now = Stopwatch.GetTimestamp();
                long? clientElapsed = lastAt.TryGetValue(id, out var before) ? (long)Stopwatch.GetElapsedTime(before, now).TotalMilliseconds : null;
                lastAt[id] = now;
                double?[]? metrics = null;
                long? elapsed = item.Gap is "baseline" or "resumed" ? null : clientElapsed;
                var gap = item.Gap;
                if (read.Raw is { } raw)
                {
                    var result = deltas[id].Apply(raw, clientElapsed, item.EffectiveIntervalMs, item.Gap);
                    (metrics, elapsed, gap) = (result.Values, result.ElapsedMs, SeriesGap(result.Gap, read.SeriesReset));
                }
                // A probe of status values alone has no rates to start again (so no quick second sample after a baseline) and
                // sends no metrics.
                if (item.Probe.Spec.Series.Count == 0 && item.Probe.Spec.Tables.Count == 0) (metrics, gap) = (null, item.Gap == "late" ? "late" : null);
                var (snapshots, appends, full) = Store(item, read.Tables);
                samples.Add(new LiveSample(id, cost, item.EffectiveIntervalMs, elapsed, gap, item.Skipped, metrics, snapshots.Count > 0 ? snapshots : null, appends.Count > 0 ? appends : null,
                    read.Status is { Count: > 0 } status ? status : null));
                if (full.Count > 0)
                {
                    if (byReader) sourceReader!.OnTableBudget(id, full);
                    errors.Add(LiveErrors.Create(id, "BUDGET", LiveErrors.BudgetMessage) with { Tables = [.. full] });
                }
                foreach (var partial in read.Errors)
                {
                    errors.Add(partial);
                    if (LiveErrors.Breaks(partial.Code) || connection is not { State: ConnectionState.Open }) Drop(baseline: partial.Code == "CONNECTION_LOST");
                }
            }
            catch (Exception error) when (token.IsCancellationRequested && error is SqlException or InvalidOperationException or OperationCanceledException)
            {
                // The subscription ended (mid-statement, or while it connected or waited for a gate): SqlClient reports the cancel
                // in its own words.
                await SettleCancelledAsync(sent).ConfigureAwait(false);
                throw new OperationCanceledException(token);
            }
            catch (Exception error) when (error is TimeoutException || budget.IsCancellationRequested && error is SqlException or InvalidOperationException or OperationCanceledException)
            {
                // A statement over its budget: the probe keeps its session when the connection still answers, so its timeout
                // never clears the pool the other views share; a connect over its bound, or a connection that does not answer,
                // is dropped and never pooled again.
                if (!connected || !await HeldAnswersAsync().ConfigureAwait(false)) Drop();
                failure = LiveErrors.Create(id, "TIMEOUT", LiveErrors.TimeoutMessage);
            }
            catch (SqlException error) when (ssisdb && !connected && LiveErrors.OpensNoDatabase(error))
            {
                Drop();
                failure = await CatalogCheckAsync(id, item.BudgetMs, token, preflight: false).ConfigureAwait(false) ?? LiveErrors.From(id, error);
            }
            catch (SqlException error)
            {
                failure = LiveErrors.From(id, error);
                if (ssisdb && failure.Code == "PERMISSION_DENIED") failure = failure with { Message = LiveErrors.CatalogAccessMessage };
                if (LiveErrors.Breaks(failure.Code) || connection is not { State: ConnectionState.Open }) Drop(baseline: failure.Code == "CONNECTION_LOST");
            }
            catch (InvalidOperationException)
            {
                // SqlClient's own word for a connection that broke between commands.
                Drop(baseline: true);
                failure = LiveErrors.Create(id, "CONNECTION_LOST", LiveErrors.LostMessage);
            }
            catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
            {
                Drop();
                failure = LiveErrors.SignIn(id, error);
            }
            if (failure is null) continue;
            errors.Add(failure);
            if (!connected) unconnected = failure;
        }
        var reopened = reopenedSpid;
        reopenedSpid = null;
        var cursors = tables.Cursors();
        return new(samples, errors, reopened, cursors.Count > 0 ? cursors : null);
    }

    // Azure SQL Database has no cross-database HAS_DBACCESS. The open connection proves
    // access only to its current database. A null decision requests the SQL Server probe.
    internal static bool? CatalogOnLogin(int? edition, string database, string catalog) =>
        edition == 5 ? string.Equals(database, catalog, StringComparison.Ordinal) : null;

    internal static LiveProbeError? CatalogResult(string probe, int? state, int? access, bool seesAll, int? canOpen) =>
        state == 0 && access is 0 or 2 && canOpen == 1 ? null : LiveErrors.Catalog(probe, state, access, seesAll);

    /// <summary>Check from the login's own database under a gate and the probe's budget. For Explorer's background
    /// preflight, only a positive access check permits a catalog login. When explaining a failed login instead, leave
    /// the original error intact if the diagnostic query fails.</summary>
    private async Task<LiveProbeError?> CatalogCheckAsync(string probe, int budgetMs, CancellationToken token, bool preflight)
    {
        SqlConnection? server = null;
        // The state statement was sent: only then can a cancel have cut one short (before it, nothing on the connection is dirty).
        var sent = false;
        try
        {
            server = host.PoolConnection(connectionId, null, LiveConnections.SsisSuffix);
            using (var bound = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                bound.CancelAfter(ConnectBudgetMs);
                await host.OpenAsync(server, bound.Token).ConfigureAwait(false);
            }
            if (preflight && CatalogOnLogin(host.Profile(connectionId)?.EngineEdition, server.Database, host.SsisCatalog) is { } current)
                return current ? null : LiveErrors.Catalog(probe, null, null, false);
            using var lease = await gates.WaitAsync(connectionId, budgetMs, token).ConfigureAwait(false);
            if (lease is null) return preflight ? LiveErrors.Create(probe, "BUSY", LiveErrors.BusyMessage) : null;
            sent = true;
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
            budget.CancelAfter(budgetMs);
            await using var command = server.CreateCommand();
            command.CommandTimeout = 0;
            command.CommandText = LiveSql.UncommittedPrologue + (preflight ? LiveSql.CatalogAccess : LiveSql.CatalogState);
            command.Parameters.Add(new SqlParameter("@catalog", SqlDbType.NVarChar, 128) { Value = host.SsisCatalog });
            await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, budget.Token).ConfigureAwait(false);
            if (!await reader.ReadAsync(budget.Token).ConfigureAwait(false))
                return preflight ? LiveErrors.Catalog(probe, null, null, false) : null;
            int? Number(int ordinal) => reader.IsDBNull(ordinal) ? null : Convert.ToInt32(reader.GetValue(ordinal), CultureInfo.InvariantCulture);
            if (preflight) return CatalogResult(probe, Number(0), Number(1), Number(2) == 1, Number(3));
            return LiveErrors.Catalog(probe, Number(0), Number(1), Number(2) == 1);
        }
        catch (Exception error) when (token.IsCancellationRequested && error is SqlException or InvalidOperationException or OperationCanceledException)
        {
            // As in SampleAsync: the cancel in SqlClient's words ends the subscription cancelled, and a connection cancelled
            // mid-statement goes back to no pool unless it still answers; one cancelled before it sent anything clears nothing.
            if (server is not null && sent && !await LiveConnections.AnswersAsync(server).ConfigureAwait(false))
            {
                PoolClears++;
                try { SqlConnection.ClearPool(server); }
                catch (InvalidOperationException) { /* A connection string SqlClient cannot pool: nothing pooled. */ }
            }
            throw new OperationCanceledException(token);
        }
        catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException
            || error is RequestException { Code: "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY" })
        {
            if (!preflight) return null;
            return error switch
            {
                RequestException signIn => LiveErrors.SignIn(probe, signIn),
                SqlException sql => LiveErrors.From(probe, sql),
                OperationCanceledException => LiveErrors.Create(probe, "TIMEOUT", LiveErrors.TimeoutMessage),
                _ => LiveErrors.Create(probe, "CONNECTION_LOST", LiveErrors.LostMessage)
            };
        }
        finally
        {
            if (server is not null) await server.DisposeAsync().ConfigureAwait(false);
        }
    }

    /// <summary>A sample whose series follow something else from now on (SeriesReset) is marked reset, unless it already starts
    /// them again (baseline, resumed, reset); reset outranks late.</summary>
    internal static string? SeriesGap(string? gap, bool seriesReset) => seriesReset && gap is null or "late" ? "reset" : gap;

    /// <summary>Starts each append table that has not started, or whose predicate (a restart filter) changed, then runs the
    /// probe's batch: the metrics row, then each table's result set. A statement that failed after earlier ones returned is
    /// an error naming the tables it left unread.</summary>
    private async Task<LiveReaderSample> ReadAsync(LiveQuery query, LiveDue item, CancellationToken token)
    {
        var spec = item.Probe.Spec;
        var pattern = query.Filtered && item.Filter?.Text is { Length: > 0 } text ? Pattern(text) : null;
        foreach (var read in query.Tables.Where(read => spec.Tables[read.Table].Mode == "append"))
        {
            var table = tables.Append(spec, read.Table);
            var predicate = pattern ?? "";
            if (table.Started && table.Predicate == predicate) continue;
            var cursor = table.Started ? null : resume.FirstOrDefault(entry => entry.Probe == spec.Id && entry.Table == read.Table);
            if (cursor is not null) table.Start(cursor.SettledId, null, null, predicate);
            else await StartAsync(table, read, spec.Tables[read.Table], pattern, predicate, token).ConfigureAwait(false);
        }

        await using var command = connection!.CreateCommand();
        command.CommandTimeout = 0;
        // A server DMV source has no admin-only reads; an SSISDB login that is not an admin reads the text without them.
        var commandText = query.Text(prologue, admin: !ssisdb || admin);
        command.CommandText = testText?.Invoke(spec.Id, commandText) ?? commandText;
        foreach (var read in query.Tables.Where(read => spec.Tables[read.Table].Mode == "append"))
        {
            var table = tables.Append(spec, read.Table);
            var suffix = read.Table.ToString(CultureInfo.InvariantCulture);
            command.Parameters.Add(new SqlParameter("@after" + suffix, SqlDbType.BigInt) { Value = table.SettledId });
            command.Parameters.Add(new SqlParameter("@top" + suffix, SqlDbType.Int) { Value = table.ReadRows });
            command.Parameters.Add(new SqlParameter("@before" + suffix, SqlDbType.BigInt) { Value = table.Before is { } end ? end : DBNull.Value });
        }
        if (query.Filtered) command.Parameters.Add(new SqlParameter("@filter", SqlDbType.NVarChar, 2 * limits.FilterCharacters + 2) { Value = (object?)pattern ?? DBNull.Value });
        var reader = await command.ExecuteReaderAsync(query.Tables.Length == 0 ? CommandBehavior.SingleRow : CommandBehavior.Default, token).ConfigureAwait(false);
        LiveProbeError? partial = null;
        try
        {
            LiveRawSample? raw = null;
            IReadOnlyList<LiveStatus>? status = null;
            if (query.Columns.Length > 0)
            {
                (raw, status) = await MetricsAsync(query, item, reader, token).ConfigureAwait(false);
                if (query.Tables.Length > 0 && !await reader.NextResultAsync(token).ConfigureAwait(false)) throw new RequestException("BACKEND_ERROR", "A live query returned fewer result sets than it declares.");
            }
            var results = new List<LiveReaderTable>();
            for (var at = 0; at < query.Tables.Length; at++)
            {
                try
                {
                    if (at > 0 && !await reader.NextResultAsync(token).ConfigureAwait(false)) throw new RequestException("BACKEND_ERROR", "A live query returned fewer result sets than it declares.");
                    var table = query.Tables[at];
                    var catalogTable = spec.Tables[table.Table];
                    var cap = catalogTable.Mode == "append" ? tables.Append(spec, table.Table).ReadRows : limits.SnapshotRows;
                    var (rows, more) = await RowsAsync(reader, catalogTable, cap, token).ConfigureAwait(false);
                    var view = item.View is { } chosen && table.View is { } predicate ? row => predicate(chosen, row) : (Func<LiveRow, bool>?)null;
                    results.Add(new(table.Table, rows, more, view));
                }
                catch (SqlException error) when (!token.IsCancellationRequested && (raw is not null || results.Count > 0))
                {
                    // One statement failed after earlier ones returned: those tables arrive, and the error names the rest.
                    partial = LiveErrors.From(spec.Id, error) with { Tables = [.. query.Tables.Skip(at).Select(table => table.Table)] };
                    return new(raw, results, [partial], Status: status);
                }
            }
            return new(raw, results, [], Status: status);
        }
        finally
        {
            // Closing a reader whose batch already failed can raise that failure again; it is reported once, as the value above.
            try { await reader.DisposeAsync().ConfigureAwait(false); }
            catch (SqlException) when (partial is not null) { }
        }
    }

    /// <summary>Where an append table starts: at its first row, or, for a source that asks for its last rows or the rows before
    /// an id, where the table's tail statement says (with a note row naming the rows it leaves out).</summary>
    private async Task StartAsync(LiveAppendTable table, LiveTableRead read, LiveTableJson spec, string? pattern, string predicate, CancellationToken token)
    {
        var start = test?.Start ?? LiveStart.Beginning;
        long? before = start.Kind == "before" ? start.Value : null;
        if (start.Kind == "beginning" || read.Tail is null)
        {
            table.Start(0, before, null, predicate);
            return;
        }
        var suffix = read.Table.ToString(CultureInfo.InvariantCulture);
        await using var command = connection!.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = prologue + read.Tail;
        command.Parameters.Add(new SqlParameter("@tail" + suffix, SqlDbType.Int) { Value = (int)Math.Min(start.Kind == "tail" ? start.Value : limits.SegmentRows, limits.SegmentRows) });
        command.Parameters.Add(new SqlParameter("@before" + suffix, SqlDbType.BigInt) { Value = before is { } end ? end : DBNull.Value });
        command.Parameters.Add(new SqlParameter("@filter", SqlDbType.NVarChar, 2 * limits.FilterCharacters + 2) { Value = (object?)pattern ?? DBNull.Value });
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, token).ConfigureAwait(false);
        if (reader.FieldCount != 2 || reader.GetName(0) != "after_id" || reader.GetName(1) != "earlier") throw new RequestException("BACKEND_ERROR", "A live tail statement returned other columns than it declares.");
        long after = 0, earlier = 0;
        if (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            after = reader.IsDBNull(0) ? 0 : Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
            earlier = reader.IsDBNull(1) ? 0 : Convert.ToInt64(reader.GetValue(1), CultureInfo.InvariantCulture);
        }
        table.Start(after, before, earlier > 0 ? Note(spec, earlier) : null, predicate);
    }

    /// <summary>The note row: the start's text in the table's first text column, every other cell NULL.</summary>
    private static LiveRow? Note(LiveTableJson spec, long earlier)
    {
        var column = spec.Columns.FindIndex(item => item.DataType is "nvarchar" or "varchar" or "nchar" or "char" or "sysname");
        if (column < 0) return null;
        var cells = Enumerable.Repeat(LiveCell.Null, spec.Columns.Count).ToArray();
        cells[column] = LiveCell.Of(LiveStart.Note(earlier));
        return new LiveRow(cells);
    }

    /// <summary>A LIKE pattern that finds the text anywhere, its wildcards escaped (ESCAPE N'\').</summary>
    internal static string Pattern(string text)
    {
        var escaped = new StringBuilder(text.Length + 2).Append('%');
        foreach (var character in text)
        {
            if (character is '%' or '_' or '[' or '\\') escaped.Append('\\');
            escaped.Append(character);
        }
        return escaped.Append('%').ToString();
    }

    /// <summary>A table's rows, checked against the catalogue's columns (names, order, types), at most <paramref name="cap"/>;
    /// More counts the rows past it, which the writer reports as cut.</summary>
    private static async Task<(List<LiveRow> Rows, long More)> RowsAsync(SqlDataReader reader, LiveTableJson spec, int cap, CancellationToken token)
    {
        if (reader.FieldCount != spec.Columns.Count || spec.Columns.Where((column, at) => reader.GetName(at) != column.Name || !LiveCells.Matches(column.DataType, reader.GetDataTypeName(at))).Any())
            throw new RequestException("BACKEND_ERROR", "A live query returned columns other than the ones its table declares.");
        var schema = reader.GetColumnSchema();
        var scales = schema.Select(column => column.NumericScale is >= 0 and <= 7 ? column.NumericScale.Value : 7).ToArray();
        var rows = new List<LiveRow>();
        long more = 0;
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            if (rows.Count >= cap) { more++; continue; }
            var cells = new LiveCell[spec.Columns.Count];
            for (var at = 0; at < cells.Length; at++) cells[at] = LiveCells.Read(reader, at, spec.Columns[at].DataType, scales[at]);
            rows.Add(new LiveRow(cells));
        }
        return (rows, more);
    }

    /// <summary>The metrics row as raw values: the clock columns, then each series' value and base by column name; and its
    /// status values, whole numbers by column name (none where the row is missing).</summary>
    private static async Task<(LiveRawSample Raw, List<LiveStatus>? Status)> MetricsAsync(LiveQuery query, LiveDue item, SqlDataReader reader, CancellationToken token)
    {
        // Values are read by their declared position, so a result shaped otherwise is a bug in LiveSql, never a sample.
        if (!query.Returns([.. Enumerable.Range(0, reader.FieldCount).Select(index => (reader.GetName(index), reader.GetFieldType(index)))]))
            throw new RequestException("BACKEND_ERROR", "A live query returned columns other than the ones it declares.");
        // Every metrics query aggregates to one row; were there none, every series would simply have no value.
        var row = await reader.ReadAsync(token).ConfigureAwait(false);
        double? Value(string? column)
        {
            if (column is null || !row) return null;
            var ordinal = Array.IndexOf(query.Columns, column);
            return ordinal < 0 || reader.IsDBNull(ordinal) ? null : Convert.ToDouble(reader.GetValue(ordinal), CultureInfo.InvariantCulture);
        }
        var series = item.Probe.Spec.Series;
        var values = new double?[series.Count];
        var bases = new double?[series.Count];
        for (var i = 0; i < series.Count; i++)
        {
            var mapping = query.Series.FirstOrDefault(entry => entry.Series == series[i].Id);
            values[i] = Value(mapping?.Column);
            bases[i] = Value(mapping?.Base);
        }
        var msTicks = Value(query.MsTicks);
        var startTicks = Value(query.StartTicks);
        List<LiveStatus>? status = null;
        foreach (var entry in query.Status ?? [])
        {
            var ordinal = Array.IndexOf(query.Columns, entry.Column);
            if (!row || ordinal < 0 || reader.IsDBNull(ordinal)) continue;
            (status ??= []).Add(new LiveStatus(entry.Status, Convert.ToInt64(reader.GetValue(ordinal), CultureInfo.InvariantCulture)));
        }
        var raw = new LiveRawSample(msTicks is { } ms ? (long)ms : null, startTicks is { } start ? (long)start : null, values, bases);
        // A batch with tables goes on to their result sets; the row's own result set must hold no more rows.
        while (row && await reader.ReadAsync(token).ConfigureAwait(false)) { }
        return (raw, status);
    }

    /// <summary>Writes each table read: a snapshot as its next revision (sorted, filtered and viewed as the probe asks), an
    /// append table by its new rows. Returns the samples and the tables the budget cut.</summary>
    private (List<LiveSnapshotSample> Snapshots, List<LiveAppendSample> Appends, List<int> Full) Store(LiveDue item, List<LiveReaderTable> read)
    {
        var spec = item.Probe.Spec;
        var snapshots = new List<LiveSnapshotSample>();
        var appends = new List<LiveAppendSample>();
        var full = new List<int>();
        foreach (var (index, rows, more, view, scope, refiltered) in read)
        {
            if (spec.Tables[index].Mode == "snapshot")
            {
                var write = tables.Snapshot(spec, index).Write(rows, new(item.Sort, spec.FilterMode == "memory" ? item.Filter : null, view, item.Tracks.GetValueOrDefault(index), scope, refiltered), more);
                if (write.Sample is { } sample) snapshots.Add(sample);
                if (write.Budget) full.Add(index);
            }
            else
            {
                var write = tables.Append(spec, index).Append(rows, Environment.TickCount64);
                if (write.Sample is { } sample) appends.Add(sample);
                if (write.Budget) full.Add(index);
            }
        }
        return (snapshots, appends, full);
    }

    /// <summary>Gives the connection back: to the pool when it is healthy (idle, never opened, or a cancelled statement's that passed
    /// the clean-connection check), and never to it when it broke or failed that check (its pool is cleared, so no other view
    /// picks it up).</summary>
    private void Drop(bool baseline = false, bool healthy = false)
    {
        // After a lost connection, which may have reached another server (a failover), rates start again.
        if (baseline)
        {
            foreach (var probe in deltas.Values) probe.Reset();
            sourceReader?.Reset();
        }
        if (connection is not { } held) return;
        connection = null;
        if (!healthy)
        {
            PoolClears++;
            try { SqlConnection.ClearPool(held); }
            catch (InvalidOperationException) { /* A connection string SqlClient cannot pool: nothing pooled. */ }
        }
        held.Dispose();
    }

    /// <summary>How many times this sampler cleared a pool, its held connection's or the catalog lookup's (the checks read it:
    /// ClearPool itself cannot be seen offline).</summary>
    internal int PoolClears { get; private set; }

    /// <summary>Whether the held connection survived a cancelled statement (LiveConnections.AnswersAsync); false with none held.</summary>
    private async Task<bool> HeldAnswersAsync() => connection is { } held && await LiveConnections.AnswersAsync(held).ConfigureAwait(false);

    /// <summary>The subscription ended while this source opened or sampled. Before any statement was sent (the connect or a gate
    /// wait was cancelled) nothing on the connection can be dirty: it goes without clearing the pool (an open one back to the pool
    /// when the sampler is disposed). After one was sent, a connection that still answers goes back to the pool too; one that
    /// does not, or that SqlClient closed because the cancel broke it, clears the pool as before.</summary>
    private async Task SettleCancelledAsync(bool sent)
    {
        if (!sent) { if (connection is not { State: ConnectionState.Open }) Drop(healthy: true); }
        else if (!await HeldAnswersAsync().ConfigureAwait(false)) Drop();
    }

    public void Idle()
    {
        Drop(healthy: true);
        sourceReader?.Idle();
    }

    public void ReleaseConnection() => Drop(healthy: true);

    public void Apply(object args) => sourceReader?.Apply(args);
    public LiveArgsPlan ApplyArgs(object args) => sourceReader is null ? new([], []) : sourceReader.ApplyArgs(args);
    public IReadOnlyCollection<string>? Rereads(object args) => sourceReader is null ? [] : sourceReader.Rereads(args);
    public IReadOnlyCollection<string> Recomputes(object args) => sourceReader is null ? [] : sourceReader.Recomputes(args);
    public bool CanRecomputeProbe(string probe) => sourceReader?.CanRecomputeProbe(probe) == true;
    public bool CanRecomputeSort(string probe) => sourceReader?.CanRecomputeSort(probe) == true;
    public LiveSampleBatch Recompute(IReadOnlyList<(LiveDue Due, bool Resort)> probes, bool beginTick = true)
    {
        if (sourceReader is null) return new([], []);
        var samples = new List<LiveSample>();
        var errors = new List<LiveProbeError>();
        List<string>? unrecomputed = null;
        if (beginTick) tables.BeginTick();
        foreach (var (item, alsoResort) in probes)
        {
            var spec = item.Probe.Spec;
            var read = sourceReader.Recompute(item);
            var written = new List<LiveSnapshotSample>();
            var full = new List<int>();
            var writtenIndexes = new HashSet<int>();
            if (read is not null)
            {
                var (snapshots, _, budget) = Store(item, read.Tables);
                written.AddRange(snapshots);
                full.AddRange(budget);
                if (budget.Count > 0) sourceReader.OnTableBudget(spec.Id, budget);
                foreach (var table in read.Tables) writtenIndexes.Add(table.Table);
            }
            else
            {
                (unrecomputed ??= []).Add(spec.Id);
            }
            if (alsoResort)
            {
                var resorted = tables.Resort([item], writtenIndexes);
                if (resorted.Samples.FirstOrDefault()?.Tables is { } extra) written.AddRange(extra);
                foreach (var error in resorted.Errors) if (error.Tables is { } t) full.AddRange(t);
            }
            if (written.Count > 0) samples.Add(new LiveSample(spec.Id, 0, item.EffectiveIntervalMs, Tables: written, Resorted: true));
            if (full.Count > 0) errors.Add(LiveErrors.Create(spec.Id, "BUDGET", LiveErrors.BudgetMessage) with { Tables = [.. full.Distinct()] });
        }
        return new(samples, errors, Unrecomputed: unrecomputed);
    }
    public LiveSampleBatch Resort(IReadOnlyList<LiveDue> probes) => tables.Resort(probes);
    public uint[] Keep() => tables.Keep(limits.Kept);
    public void Release() => tables.Release();
    public void Dispose()
    {
        Drop(healthy: true);
        sourceReader?.Idle();
    }
}
