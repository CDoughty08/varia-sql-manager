using System.Data;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Activity;

/// <summary>The Activity Monitor's live source (D-am §4): runs each probe's constant statements (ActivitySql) on the live
/// connection SqlSampler holds, one at a time, and builds the probe's series and rows in C#. The capability probe replaces the
/// live session probe, so each new connection reads what the login may do; without server state the sessions probe reads only
/// what SQL Server shows of the monitor's own session. A statement the login may not run (PERMISSION_DENIED) or the server
/// lacks (NOT_SUPPORTED) fails alone: its tables and series are named in an error beside the sample, and it is not run again
/// on that connection (no retry storm), only reported; each new connection's capability probe tries them again, since its
/// login may now hold the permission or its server have the view. Any other statement error stops the probe's batch: what
/// was read arrives, the error names the rest, and a probe that read nothing fails and backs off. A probe that needs server
/// state runs nothing without it. A lost connection or the budget is thrown for SqlSampler to handle. Nothing is logged.</summary>
internal sealed class ActivityReader : ILiveSqlReader
{
    public const string OverviewProbe = "activity.overview";
    public const string SessionsProbe = "activity.sessions";
    public const string ResourcesProbe = "activity.resources";
    public const string QueriesProbe = "activity.queries";
    public const string MemoryProbe = "activity.memory";
    private readonly ActivityCatalog catalog;
    private readonly ILiveHost host;
    private readonly string connectionId;
    private readonly Lock gate = new();
    private readonly Dictionary<string, ActivityFilter> filters = new(StringComparer.Ordinal);
    private readonly ActivitySessionRows sessions;
    private readonly ActivityResourceRows resources;
    private readonly ActivityQueryRows queries;
    private readonly ActivityMemoryProbe memory;
    /// <summary>The Agent job and step names the sessions' program names lead to (AG-16), kept for this connection.</summary>
    private readonly AgentJobNames jobNames;
    /// <summary>Statements that failed for good on this connection, by probe, render and statement: reported each sample, not
    /// run again until a new connection's capability probe.</summary>
    private readonly Dictionary<string, LiveProbeError> skipped = new(StringComparer.Ordinal);
    /// <summary>Per probe: the server's ms_ticks and start time at its last sample (null when not read), the schedule's time it
    /// was taken at, and the probe's sample clock then.</summary>
    private readonly Dictionary<string, (long? Ticks, long? Start, long TakenAt, long Clock)> clocks = new(StringComparer.Ordinal);
    private readonly ActivityIoTotals io = new();
    private int focus;
    /// <summary>The focus moved to another session since the last sessions sample: its series start again.</summary>
    private bool focusMoved;
    /// <summary>Each table's filter as last applied, serialized: an update reads again only the probes whose filters changed.</summary>
    private readonly Dictionary<string, string> applied = new(StringComparer.Ordinal);
    private ServerProfile? profile;
    private long generation;
    private CachedSessions? lastSessions;
    private CachedResources? lastResources;
    private CachedQueries? lastQueries;
    private CachedMemory? lastMemory;

    private sealed record CachedSessions(LiveProbeJson Spec, ActivitySessionsSample Built, bool HasSessions, bool HasEdges);
    private sealed record CachedResources(LiveProbeJson Spec, ActivityResourcesSample Built, int WarningMs, int ErrorMs);
    private sealed record CachedQueries(LiveProbeJson Spec, QuerySample Sample, bool TextsRefused);
    private sealed record CachedMemory(LiveProbeJson Spec, ActivityMemorySample Built);

    /// <param name="jobClock">The Agent name cache's clock in milliseconds; checks pass one they can move.</param>
    public ActivityReader(ILiveHost host, string connectionId, ActivityLiveArgs? args = null, ActivityCatalog? catalog = null, Func<long>? jobClock = null)
    {
        this.host = host;
        this.connectionId = connectionId;
        this.catalog = catalog ?? ActivityCatalog.Current;
        sessions = new(this.catalog);
        resources = new(this.catalog);
        queries = new(this.catalog);
        memory = new(this.catalog);
        jobNames = new(this.catalog, jobClock);
        if (args is not null) Apply(args);
    }

    /// <summary>What the capability probe found on the current connection (null before it ran).</summary>
    public ActivityCapabilities? Capabilities { get; private set; }

    /// <summary>Runs a statement in place of the server, with its parameter values (offline checks only).</summary>
    internal Func<ActivityStatement, IReadOnlyDictionary<string, object>, Task<ActivityResult>>? TestRun { get; init; }

    /// <summary>The filters and focus session the args set (the checks read them).</summary>
    internal (IReadOnlyDictionary<string, ActivityFilter> Filters, int Focus) Current
    {
        get { lock (gate) return (new Dictionary<string, ActivityFilter>(filters, StringComparer.Ordinal), focus); }
    }

    /// <summary>Checks args as main's schema does: at least one member, one filter per table, each a valid filter, and a session
    /// id within the catalogue's bound (0 follows none).</summary>
    public static ActivityLiveArgs Check(ActivityLiveArgs args, ActivityCatalog catalog)
    {
        static RequestException Invalid(string message) => new("INVALID_PARAMS", message);
        if (args.Filters is null && args.FocusSession is null) throw Invalid("The args change nothing.");
        if (args.FocusSession is < 0 || args.FocusSession > catalog.Limit("sessionId")) throw Invalid("The focus session is out of range.");
        if (args.Filters is { } list)
        {
            if (list.Count is 0 || list.Count > catalog.Tables.Count) throw Invalid("Name one filter per table.");
            if (list.Any(filter => filter is null)) throw Invalid("A filter cannot be null.");
            foreach (var filter in list) ActivityFilter.Compile(catalog, filter!);
            if (list.Select(filter => filter!.Table).Distinct(StringComparer.Ordinal).Count() != list.Count) throw Invalid("One filter per table.");
        }
        return args;
    }

    /// <summary>An update replaces the filters of the tables it names; a table without one shows the catalogue's defaults.</summary>
    public void Apply(object value)
    {
        var args = (ActivityLiveArgs)value;
        lock (gate)
        {
            foreach (var dto in args.Filters ?? [])
            {
                filters[dto!.Table!] = ActivityFilter.Compile(catalog, dto);
                applied[dto.Table!] = JsonSerializer.Serialize(dto);
            }
            if (args.FocusSession is { } session && session != focus)
            {
                focus = session;
                focusMoved = true;
            }
        }
    }

    /// <summary>Atomically classifies args changes into in-memory recomputes (when a cached sample exists) vs. SQL rereads
    /// (focus session changes or probes without a cached sample yet) and commits the updated filters.</summary>
    public LiveArgsPlan ApplyArgs(object value)
    {
        var args = (ActivityLiveArgs)value;
        var recomputes = new HashSet<string>(StringComparer.Ordinal);
        var rereads = new HashSet<string>(StringComparer.Ordinal);
        lock (gate)
        {
            var changedProbes = new HashSet<string>(StringComparer.Ordinal);
            foreach (var dto in args.Filters ?? [])
            {
                if (dto?.Table is not { } table || !catalog.Tables.TryGetValue(table, out var spec)) continue;
                var serialized = JsonSerializer.Serialize(dto);
                if (!applied.TryGetValue(table, out var before) || before != serialized) changedProbes.Add(spec.Probe);
                filters[table] = ActivityFilter.Compile(catalog, dto);
                applied[table] = serialized;
            }
            if (args.FocusSession is { } session && session != focus)
            {
                focus = session;
                focusMoved = true;
                if (catalog.Tables.TryGetValue("sessions", out var owner)) rereads.Add(owner.Probe);
            }
            foreach (var probe in changedProbes)
            {
                if (rereads.Contains(probe)) continue;
                if (HasCachedLocked(probe)) recomputes.Add(probe);
                else rereads.Add(probe);
            }
        }
        return new(recomputes, rereads);
    }

    private bool HasCachedLocked(string probe) => probe switch
    {
        SessionsProbe => lastSessions is not null,
        ResourcesProbe => lastResources is not null,
        QueriesProbe => lastQueries is not null,
        MemoryProbe => lastMemory is not null,
        _ => false
    };

    public IReadOnlyCollection<string> Recomputes(object value)
    {
        var args = (ActivityLiveArgs)value;
        var probes = new HashSet<string>(StringComparer.Ordinal);
        lock (gate)
        {
            var focusChanged = args.FocusSession is { } session && session != focus;
            foreach (var dto in args.Filters ?? [])
            {
                if (dto?.Table is not { } table || !catalog.Tables.TryGetValue(table, out var spec)) continue;
                if (focusChanged && spec.Probe == SessionsProbe) continue;
                if ((!applied.TryGetValue(table, out var before) || before != JsonSerializer.Serialize(dto)) && HasCachedLocked(spec.Probe)) probes.Add(spec.Probe);
            }
        }
        return probes;
    }

    public bool CanRecomputeProbe(string probe)
    {
        lock (gate) return HasCachedLocked(probe);
    }

    public bool CanRecomputeSort(string probe)
    {
        if (probe != QueriesProbe) return false;
        lock (gate) return lastQueries is not null;
    }

    /// <summary>The probes holding the tables whose filters change (when no cached sample can recompute them), and the sessions
    /// probe when the focus moves: a Sessions filter does not run the plan-cache probe early.</summary>
    public IReadOnlyCollection<string>? Rereads(object value)
    {
        var args = (ActivityLiveArgs)value;
        var probes = new HashSet<string>(StringComparer.Ordinal);
        lock (gate)
        {
            foreach (var dto in args.Filters ?? [])
                if (dto?.Table is { } table && catalog.Tables.TryGetValue(table, out var spec)
                    && (!applied.TryGetValue(table, out var before) || before != JsonSerializer.Serialize(dto))
                    && !HasCachedLocked(spec.Probe)) probes.Add(spec.Probe);
            if (args.FocusSession is { } session && session != focus && catalog.Tables.TryGetValue("sessions", out var owner)) probes.Add(owner.Probe);
        }
        return probes;
    }

    public LiveReaderSample? Recompute(LiveDue item)
    {
        var id = item.Probe.Spec.Id;
        if (id == SessionsProbe)
        {
            CachedSessions? cached;
            Dictionary<string, ActivityFilter> current;
            lock (gate)
            {
                if (lastSessions is null) return null;
                cached = lastSessions;
                current = new(filters, StringComparer.Ordinal);
            }
            return new(null, SessionTables(cached.Spec, cached.Built, cached.HasSessions, cached.HasEdges, current, refiltered: true), []);
        }
        if (id == ResourcesProbe)
        {
            CachedResources? cached;
            Dictionary<string, ActivityFilter> current;
            lock (gate)
            {
                if (lastResources is null) return null;
                cached = lastResources;
                current = new(filters, StringComparer.Ordinal);
            }
            return new(null, ResourceTables(cached.Spec, cached.Built, cached.WarningMs, cached.ErrorMs, current, refiltered: true), []);
        }
        if (id == QueriesProbe)
        {
            CachedQueries? cached;
            ActivityFilter filter;
            lock (gate)
            {
                if (lastQueries is null) return null;
                cached = lastQueries;
                filter = filters.GetValueOrDefault("recentQueries") ?? ActivityFilter.Compile(catalog, new("recentQueries"));
            }
            var ranked = queries.Rerank(cached.Sample, item.Sort, filter.ShowVaria);
            var rows = queries.Rows(ranked, cached.TextsRefused);
            var cells = queries.FilterCells();
            return new(null, [new(Index(cached.Spec, "recentQueries"), rows, ranked.More, row => filter.Matches(cells(row)), Refiltered: true)], []);
        }
        if (id == MemoryProbe)
        {
            CachedMemory? cached;
            Dictionary<string, ActivityFilter> current;
            lock (gate)
            {
                if (lastMemory is null) return null;
                cached = lastMemory;
                current = new(filters, StringComparer.Ordinal);
            }
            return new(null, MemoryTables(cached.Spec, cached.Built, current, refiltered: true), []);
        }
        return null;
    }

    public void Reset()
    {
        lock (gate)
        {
            generation++;
            lastSessions = null;
            lastResources = null;
            lastQueries = null;
            lastMemory = null;
        }
        sessions.Reset();
        resources.Reset();
        queries.Reset(texts: true);
        clocks.Clear();
        io.Reset();
        jobNames.Reset();
        // The next connection may reach another server (a failover), with other views and permissions.
        skipped.Clear();
    }

    public (string Reason, string Note)? Unavailable(LiveProbeJson spec, ServerProfile profile)
    {
        this.profile = profile;
        if (catalog.Pending.TryGetValue(spec.Id, out var note)) return ("NOT_SUPPORTED", note);
        if (!catalog.LiveProbes.Contains(spec.Id) || ActivitySql.BandOf(profile.Major, profile.EngineEdition, profile.CatalogBand) is null) return ("NOT_SUPPORTED", LiveErrors.UnsupportedMessage);
        return null;
    }

    public async Task<(int Spid, bool ServerState)> SessionAsync(SqlConnection connection, string prologue, string permission, CancellationToken token)
    {
        var result = await Run(connection, prologue, ActivitySql.Capabilities, null, _ => permission, token).ConfigureAwait(false);
        if (result.Rows is not [var row, ..]) throw new InvalidOperationException("The capability probe returned no row.");
        var found = new ActivityCapabilities(result.Int(row, "spid") ?? 0, result.Int(row, "server_state") == 1, result.Int(row, "alter_any_connection") == 1,
            result.Int(row, "view_any_definition") == 1, result.Int(row, "spills") == 1);
        lock (gate) Capabilities = found;
        // What failed on the last connection runs again: the login may since hold the permission, or this be another server.
        skipped.Clear();
        return (found.Spid, found.ServerState);
    }

    public async Task<LiveReaderSample> ReadAsync(SqlConnection connection, string prologue, LiveDue item, Func<string, string, string>? testText, CancellationToken token)
    {
        var spec = item.Probe.Spec;
        // The reader's own invariants are bugs, which end the view failed (BACKEND_ERROR): SqlSampler takes an
        // InvalidOperationException for a broken connection, and would reconnect in a loop.
        var server = profile ?? throw Bug("The probe ran before the source opened.");
        var capabilities = Capabilities ?? throw Bug("The probe ran before the capability probe.");
        // The opened frame says so when the capability probe ran as the source opened; when it did not (every probe started
        // paused, the gates were full, the connect failed), the probe learns it here and stops, as it would have opened.
        if (spec.Permission == "serverState" && !capabilities.ServerState)
            return new(null, [], [LiveErrors.Create(spec.Id, "PERMISSION_DENIED", LiveErrors.PermissionMessage)], Sampled: false);
        var band = ActivitySql.BandOf(server.Major, server.EngineEdition, server.CatalogBand) ?? throw Bug("The probe ran on a server the monitor does not serve.");
        var render = new ActivityRender(band, catalog.EditionOf(server.EngineEdition)!, capabilities.TotalSpills, capabilities.ServerState);
        var statements = ActivitySql.Statements(spec.Id, render);
        var results = new Dictionary<string, ActivityResult>(StringComparer.Ordinal);
        var errors = new List<LiveProbeError>();
        long startedGeneration;
        lock (gate) startedGeneration = generation;
        if (spec.Id == QueriesProbe) return await Queries(connection, prologue, item, spec, statements, render, capabilities, startedGeneration, testText, token).ConfigureAwait(false);
        for (var at = 0; at < statements.Count; at++)
        {
            var statement = statements[at];
            var (result, stop) = await Attempt(connection, prologue, spec, render, statements, at, parameter => Value(statement, parameter), testText, errors, token).ConfigureAwait(false);
            if (result is not null) results[statement.Id] = result;
            if (stop) break;
        }
        // Per-row probes' clocks move with every read, even one that read nothing, so each row's rate spans its own time.
        var sampleTime = spec.Id is SessionsProbe or ResourcesProbe ? SampleTime(spec.Id, results, item) : 0;
        if (results.Count == 0) return Nothing(spec, errors);

        if (spec.Id == OverviewProbe) return new(ActivityOverview.Raw([.. spec.Series.Select(series => series.Id)], results, catalog, io), [], errors);
        if (spec.Id == ResourcesProbe) return Resources(spec, sampleTime, results, errors, startedGeneration);
        if (spec.Id == MemoryProbe) return Memory(spec, results, errors, startedGeneration);
        if (spec.Id != SessionsProbe) throw Bug("No reader for this Activity Monitor probe.");
        if (capabilities.ServerState && results.TryGetValue("sessions", out var sessionRows)) await AgentJobsAsync(connection, prologue, sessionRows, testText, token).ConfigureAwait(false);
        return Sessions(spec, sampleTime, results, errors, capabilities, startedGeneration);
    }

    private static LiveReaderSample Nothing(LiveProbeJson spec, List<LiveProbeError> errors) =>
        new(null, [], [errors.Count > 0 ? errors[0] with { Tables = null, Series = null } : LiveErrors.Create(spec.Id, "SQL_ERROR", "The probe read nothing.")], Sampled: false);

    /// <summary>The key a statement's lasting failure is kept under. The render is part of it: the limited sessions statement
    /// shares its id with the full one, which may have failed on a connection whose login read server state.</summary>
    private static string SkipKey(LiveProbeJson spec, ActivityStatement statement, ActivityRender render) => spec.Id + " " + statement.Id + (render.ServerState ? "" : " limited");

    /// <summary>Runs statement <paramref name="at"/> of a probe's statements; null when it failed. One that failed for good on
    /// this connection (refused, or not on this server) is kept and reported each sample without running again; any other
    /// failure (a lock wait) names the statements left unrun and says to stop, so what was read arrives.</summary>
    private async Task<(ActivityResult? Result, bool Stop)> Attempt(SqlConnection connection, string prologue, LiveProbeJson spec, ActivityRender render, IReadOnlyList<ActivityStatement> statements,
        int at, Func<ActivityParameter, object> values, Func<string, string, string>? testText, List<LiveProbeError> errors, CancellationToken token)
    {
        var statement = statements[at];
        var key = SkipKey(spec, statement, render);
        if (skipped.TryGetValue(key, out var known))
        {
            errors.Add(known);
            return (null, false);
        }
        try { return (await Run(connection, prologue, statement, testText, values, token).ConfigureAwait(false), false); }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            var value = LiveErrors.From(spec.Id, error);
            if (LiveErrors.Breaks(value.Code) || value.Code == "LOGIN_FAILED") throw;
            if (value.Code is "PERMISSION_DENIED" or "NOT_SUPPORTED")
            {
                errors.Add(skipped[key] = Named(value, spec, [statement]));
                return (null, false);
            }
            errors.Add(Named(value, spec, statements.Skip(at)));
            return (null, true);
        }
    }

    /// <summary>The query statistics probe: the clock, then the stats from @since (which the clock's server time sets), then,
    /// once the rows are grouped, the text statement once per batch of the shown rows' missing texts. Rows arrive without texts
    /// when a text statement fails; ones whose text the login may not read stay blank.</summary>
    private async Task<LiveReaderSample> Queries(SqlConnection connection, string prologue, LiveDue item, LiveProbeJson spec, IReadOnlyList<ActivityStatement> statements, ActivityRender render,
        ActivityCapabilities capabilities, long startedGeneration, Func<string, string, string>? testText, CancellationToken token)
    {
        var results = new Dictionary<string, ActivityResult>(StringComparer.Ordinal);
        var errors = new List<LiveProbeError>();
        int clockAt = Position("clock"), statsAt = Position("stats"), textAt = Position("text");
        var (clock, stop) = await Attempt(connection, prologue, spec, render, statements, clockAt, parameter => Value(statements[clockAt], parameter), testText, errors, token).ConfigureAwait(false);
        if (clock is not null) results["clock"] = clock;
        var at = SampleTime(spec.Id, results, item);
        if (stop) return Nothing(spec, errors);
        var since = queries.Since(ServerLocal(results));
        var (stats, statsStop) = await Attempt(connection, prologue, spec, render, statements, statsAt,
            parameter => parameter.Name == "@since" ? since : Value(statements[statsAt], parameter), testText, errors, token).ConfigureAwait(false);
        if (stats is null) return Nothing(spec, errors);
        var showVaria = Filter().ShowVaria;
        var built = queries.Apply(stats, at, ServerLocal(results), capabilities.TotalSpills, item.Sort, showVaria);
        // A text statement refused for good is reported each sample, as Attempt would, without grouping texts it will not read.
        var refused = skipped.TryGetValue(SkipKey(spec, statements[textAt], render), out var refusal);
        if (refusal is not null) errors.Add(refusal);
        if (!statsStop && !refused)
        {
            try
            {
                // The texts tell which groups are Varia's own; leaving those out moves others up, whose texts this sample still
                // reads within the same bound.
                var left = (int)catalog.Limit("textBatchesPerTick");
                for (var reading = true; reading && left > 0;)
                {
                    var batches = queries.TextBatches(built, left);
                    left -= batches.Count;
                    foreach (var batch in batches)
                    {
                        var (texts, _) = await Attempt(connection, prologue, spec, render, statements, textAt, ActivityQueryRows.TextValues(batch), testText, errors, token).ConfigureAwait(false);
                        if (texts is null) { reading = false; break; }
                        queries.AddTexts(batch, texts);
                    }
                    if (showVaria || batches.Count == 0) break;
                    var before = built.Shown.Select(group => group.Hash).ToHashSet();
                    built = queries.Rerank(built, item.Sort, showVaria);
                    reading = reading && built.Shown.Any(group => !before.Contains(group.Hash));
                }
            }
            catch
            {
                // The sample ends without rows (the budget ran out, the connection broke) after the totals moved on: they start
                // again, so the next sample shows no rates rather than a window that leaves this one's work out.
                queries.Reset();
                throw;
            }
            refused = skipped.ContainsKey(SkipKey(spec, statements[textAt], render));
        }
        ActivityFilter filter;
        lock (gate)
        {
            if (generation == startedGeneration) lastQueries = new(spec, built, refused);
            filter = Filter();
        }
        // The switch moved while the sample was read.
        if (filter.ShowVaria != showVaria) built = queries.Rerank(built, item.Sort, filter.ShowVaria);
        var rows = queries.Rows(built, refused);
        var cells = queries.FilterCells();
        // No series: the rates are per row, worked out here.
        return new(null, [new(Index(spec, "recentQueries"), rows, built.More, row => filter.Matches(cells(row)))], errors);

        ActivityFilter Filter()
        {
            lock (gate) return filters.GetValueOrDefault("recentQueries") ?? ActivityFilter.Compile(catalog, new("recentQueries"));
        }

        int Position(string id)
        {
            for (var index = 0; index < statements.Count; index++) if (statements[index].Id == id) return index;
            throw Bug("The query statistics probe lacks a statement.");
        }
    }

    /// <summary>Reads the names of the Agent jobs and steps the sampled sessions run that are not kept (AG-16): one names read and
    /// one steps read at most, each of agentJobSlots. Neither ever fails the sample or names an error: a refusal (no msdb access,
    /// no Agent role, sysjobsteps below sysadmin) stops that read on this connection, any other failure waits out the keep time,
    /// and the rows show the decoded job id and step. A lost connection or the budget is thrown, as the probe's own statements.</summary>
    private async Task AgentJobsAsync(SqlConnection connection, string prologue, ActivityResult sessionRows, Func<string, string, string>? testText, CancellationToken token)
    {
        var running = sessionRows.Rows.Select(row => AgentPrograms.Parse(sessionRows.Text(row, "program_name"), catalog)).OfType<AgentJobRef>().ToList();
        if (running.Count == 0) return;
        var ids = jobNames.WantedJobs(running);
        if (ids.Count > 0)
        {
            var result = await AgentReadAsync(connection, prologue, ActivitySql.AgentJobs, parameter => parameter.Name == "@take" ? ActivitySql.AgentJobSlots
                : Slot(parameter.Name, "@job") is { } slot && slot < ids.Count ? ids[slot] : DBNull.Value, testText, jobNames.RefuseNames, token).ConfigureAwait(false);
            if (result is not null) jobNames.AddJobs(ids, result);
            else jobNames.MissedJobs(ids);
        }
        var steps = jobNames.WantedSteps(running);
        if (steps.Count > 0)
        {
            var result = await AgentReadAsync(connection, prologue, ActivitySql.AgentSteps, parameter => parameter.Name == "@take" ? ActivitySql.AgentJobSlots
                : Slot(parameter.Name, "@job") is { } job && job < steps.Count ? steps[job].JobId
                : Slot(parameter.Name, "@step") is { } step && step < steps.Count ? steps[step].Step : DBNull.Value, testText, jobNames.RefuseSteps, token).ConfigureAwait(false);
            if (result is not null) jobNames.AddSteps(steps, result);
            else jobNames.MissedSteps(steps);
        }

        static int? Slot(string name, string prefix) =>
            name.StartsWith(prefix, StringComparison.Ordinal) && int.TryParse(name.AsSpan(prefix.Length), NumberStyles.None, CultureInfo.InvariantCulture, out var slot) ? slot : null;
    }

    /// <summary>One Agent name read; null when it failed short of the connection (a refusal also calls <paramref name="refuse"/>).</summary>
    private async Task<ActivityResult?> AgentReadAsync(SqlConnection connection, string prologue, ActivityStatement statement, Func<ActivityParameter, object> values,
        Func<string, string, string>? testText, Action refuse, CancellationToken token)
    {
        try { return await Run(connection, prologue, statement, testText, values, token).ConfigureAwait(false); }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            var code = LiveErrors.From(SessionsProbe, error).Code;
            if (LiveErrors.Breaks(code) || code == "LOGIN_FAILED") throw;
            // 916: the login has no user in msdb (its guest disabled).
            if (code is "PERMISSION_DENIED" or "NOT_SUPPORTED" || error.Number == 916) refuse();
            return null;
        }
    }

    private LiveReaderSample Sessions(LiveProbeJson spec, long at, Dictionary<string, ActivityResult> results, List<LiveProbeError> errors, ActivityCapabilities capabilities, long startedGeneration)
    {
        int focusSession;
        bool moved;
        lock (gate)
        {
            focusSession = focus;
            moved = focusMoved;
            focusMoved = false;
        }
        var (msTicks, startTicks) = ActivityOverview.Clock(results);
        var varia = new VariaSessions(catalog, Environment.ProcessId, host.Clients, host.OwnSessions(connectionId));
        var built = sessions.Build(results, at, varia, capabilities.Spid, focusSession, hideMonitor: capabilities.ServerState, jobs: jobNames.Resolve);
        var hasSessions = results.ContainsKey("sessions");
        var hasEdges = results.ContainsKey("edges");
        Dictionary<string, ActivityFilter> current;
        lock (gate)
        {
            if (generation == startedGeneration) lastSessions = new(spec, built, hasSessions, hasEdges);
            current = new(filters, StringComparer.Ordinal);
        }
        var tables = SessionTables(spec, built, hasSessions, hasEdges, current, refiltered: false);
        if (!capabilities.ServerState)
            errors.Add(LiveErrors.Create(spec.Id, "PERMISSION_DENIED", LiveErrors.PermissionMessage) with { Tables = [Index(spec, "blocking"), Index(spec, "activeQueries")] });
        // Every sample says what the connection's login may do, so a view that attaches later, or keeps only the latest sample,
        // knows it; two small values.
        LiveStatus[] status = [new("serverState", capabilities.ServerState ? 1 : 0), new("canKill", capabilities.AlterAnyConnection ? 1 : 0)];
        return new(new LiveRawSample(msTicks, startTicks, [built.FocusCpuRate, built.FocusReadsRate], [null, null]), tables, errors, Status: status, SeriesReset: moved);
    }

    private List<LiveReaderTable> SessionTables(LiveProbeJson spec, ActivitySessionsSample built, bool hasSessions, bool hasEdges, Dictionary<string, ActivityFilter> current, bool refiltered)
    {
        ActivityFilter Filter(string table) => current.GetValueOrDefault(table) ?? ActivityFilter.Compile(catalog, new(table));
        var tables = new List<LiveReaderTable>();
        if (hasSessions)
        {
            var processes = Filter("sessions");
            var writer = sessions.SessionsWriter;
            tables.Add(new(Index(spec, "sessions"), built.Sessions, built.SessionsMore, row => processes.Matches(writer.Reader(row), built.Facts.GetValueOrDefault(row)),
                row => processes.Shows(built.Facts.GetValueOrDefault(row)), Refiltered: refiltered));
            var chains = Filter("blocking");
            // Without the waiting tasks (no server state) the chains are unknown: the error names the table instead.
            if (hasEdges) tables.Add(new(Index(spec, "blocking"), built.Blocking, built.BlockingMore, row => chains.Matches(sessions.BlockingWriter.Reader(row)), Refiltered: refiltered));
        }
        if (built.Active is { } active)
        {
            var queries = Filter("activeQueries");
            tables.Add(new(Index(spec, "activeQueries"), active, built.ActiveMore, row => queries.Matches(sessions.ActiveWriter.Reader(row)), Refiltered: refiltered));
        }
        return tables;
    }

    private LiveReaderSample Resources(LiveProbeJson spec, long at, Dictionary<string, ActivityResult> results, List<LiveProbeError> errors, long startedGeneration)
    {
        Dictionary<string, ActivityFilter> beforeBuild;
        lock (gate) beforeBuild = new(filters, StringComparer.Ordinal);
        var ioBefore = beforeBuild.GetValueOrDefault("files") ?? ActivityFilter.Compile(catalog, new("files"));
        var built = resources.Build(results, at, [.. spec.Series.Select(series => series.Id)], ioBefore.LatencyWarningMs, ioBefore.LatencyErrorMs);
        Dictionary<string, ActivityFilter> current;
        lock (gate)
        {
            if (generation == startedGeneration) lastResources = new(spec, built, ioBefore.LatencyWarningMs, ioBefore.LatencyErrorMs);
            current = new(filters, StringComparer.Ordinal);
        }
        var tables = ResourceTables(spec, built, ioBefore.LatencyWarningMs, ioBefore.LatencyErrorMs, current, refiltered: false);
        var (msTicks, startTicks) = ActivityOverview.Clock(results);
        return new(new LiveRawSample(msTicks, startTicks, built.Series, new double?[built.Series.Length]), tables, errors);
    }

    private List<LiveReaderTable> ResourceTables(LiveProbeJson spec, ActivityResourcesSample built, int builtWarningMs, int builtErrorMs, Dictionary<string, ActivityFilter> current, bool refiltered)
    {
        ActivityFilter Filter(string table) => current.GetValueOrDefault(table) ?? ActivityFilter.Compile(catalog, new(table));
        var io = Filter("files");
        var tables = new List<LiveReaderTable>();
        if (built.Categories is { } categories)
        {
            var filter = Filter("waitCategories");
            tables.Add(new(Index(spec, "waitCategories"), categories, 0, row => filter.Matches(resources.CategoriesWriter.Reader(row), benign: built.Benign.Contains(row)),
                row => filter.Shows(benign: built.Benign.Contains(row)), Refiltered: refiltered));
        }
        if (built.Types is { } types)
        {
            var filter = Filter("waitTypes");
            tables.Add(new(Index(spec, "waitTypes"), types, built.TypesMore, row => filter.Matches(resources.TypesWriter.Reader(row), benign: built.Benign.Contains(row)),
                row => filter.Shows(benign: built.Benign.Contains(row)), Refiltered: refiltered));
        }
        if (built.Files is { } fileRows)
        {
            var rows = fileRows;
            var fileFacts = built.FileFacts;
            if (io.LatencyWarningMs != builtWarningMs || io.LatencyErrorMs != builtErrorMs)
                (rows, fileFacts) = resources.RetoneFiles(fileRows, built.FileFacts, built.FileWorstLatency, io.LatencyWarningMs, io.LatencyErrorMs);
            tables.Add(new(Index(spec, "files"), rows, built.FilesMore, row => io.Matches(resources.FilesWriter.Reader(row), file: fileFacts.GetValueOrDefault(row)),
                row => io.Shows(file: fileFacts.GetValueOrDefault(row)), Refiltered: refiltered));
        }
        return tables;
    }

    private LiveReaderSample Memory(LiveProbeJson spec, Dictionary<string, ActivityResult> results, List<LiveProbeError> errors, long startedGeneration)
    {
        var built = memory.Build(results);
        Dictionary<string, ActivityFilter> current;
        lock (gate)
        {
            if (generation == startedGeneration) lastMemory = new(spec, built);
            current = new(filters, StringComparer.Ordinal);
        }
        LiveStatus[]? status = built.BufferPoolMb is { } bufferPoolMb ? [new("bufferPoolMb", bufferPoolMb)] : null;
        return new(null, MemoryTables(spec, built, current, refiltered: false), errors, Status: status);
    }

    private List<LiveReaderTable> MemoryTables(LiveProbeJson spec, ActivityMemorySample built, Dictionary<string, ActivityFilter> current, bool refiltered)
    {
        ActivityFilter Filter(string table) => current.GetValueOrDefault(table) ?? ActivityFilter.Compile(catalog, new(table));
        var tables = new List<LiveReaderTable>();
        if (built.TempdbSpace is { } spaceRows)
        {
            var filter = Filter("tempdbSpace");
            tables.Add(new(Index(spec, "tempdbSpace"), spaceRows, built.TempdbSpaceMore, row => filter.Matches(memory.SpaceWriter.Reader(row)), Refiltered: refiltered));
        }
        if (built.TempdbSessions is { } sessionRows)
        {
            var filter = Filter("tempdbSessions");
            tables.Add(new(Index(spec, "tempdbSessions"), sessionRows, built.TempdbSessionsMore, row => filter.Matches(memory.SessionsWriter.Reader(row)), Refiltered: refiltered));
        }
        if (built.MemoryClerks is { } clerkRows)
        {
            var filter = Filter("memoryClerks");
            tables.Add(new(Index(spec, "memoryClerks"), clerkRows, built.MemoryClerksMore, row => filter.Matches(memory.ClerksWriter.Reader(row)), Refiltered: refiltered));
        }
        return tables;
    }

    /// <summary>The server's local time the probe's clock statement read (GETDATE(), the time query statistics are in).</summary>
    private static DateTime? ServerLocal(IReadOnlyDictionary<string, ActivityResult> results) =>
        results.TryGetValue("clock", out var clock) && clock.Rows is [var row, ..] ? clock.Time(row, "server_local_time") : null;

    /// <summary>The sample's time on the probe's own clock, in milliseconds: it moves by the server's clock (ms_ticks) between
    /// samples that both read it, else by the schedule's, so a slow round trip never skews a rate. Per-row baselines keep the
    /// time they were read at, so a row (or a statement) missing from a sample yields a rate over its own span when it comes
    /// back. After a baseline, a pause or a restart every row starts again.</summary>
    internal long SampleTime(string probe, IReadOnlyDictionary<string, ActivityResult> results, LiveDue item)
    {
        var (msTicks, startTicks) = ActivityOverview.Clock(results);
        var previous = clocks.TryGetValue(probe, out var known) ? known : ((long? Ticks, long? Start, long TakenAt, long Clock)?)null;
        var restarted = previous is { Start: { } started } && startTicks is { } start && start != started;
        long? step = previous is not { } before ? null : msTicks is { } now && before.Ticks is { } then ? now - then : item.TakenAt - before.TakenAt;
        if (item.Gap is "baseline" or "resumed" || restarted || step is not >= 0)
        {
            if (probe == ResourcesProbe) resources.Reset();
            else if (probe == QueriesProbe) queries.Reset();
            else sessions.Reset();
            step = 0;
        }
        var clock = (previous?.Clock ?? 0) + step.Value;
        clocks[probe] = (msTicks, startTicks ?? previous?.Start, item.TakenAt, clock);
        return clock;
    }

    private static int Index(LiveProbeJson spec, string table) => spec.Tables.FindIndex(entry => entry.Id == table) is >= 0 and var at ? at : throw Bug("An Activity Monitor probe has no live table it builds.");

    private static RequestException Bug(string message) => new("BACKEND_ERROR", message);

    /// <summary>The error with the tables and series the statements feed (their indexes in the probe's catalogue entry).</summary>
    internal static LiveProbeError Named(LiveProbeError error, LiveProbeJson spec, IEnumerable<ActivityStatement> statements)
    {
        var feeds = statements.SelectMany(statement => statement.Feeds).ToHashSet(StringComparer.Ordinal);
        int[] tables = [.. spec.Tables.Select((table, at) => (table, at)).Where(entry => feeds.Contains(entry.table.Id)).Select(entry => entry.at)];
        int[] series = [.. spec.Series.Select((series, at) => (series, at)).Where(entry => feeds.Contains(entry.series.Id) || feeds.Contains("wait.*") && entry.series.Id.StartsWith("wait.", StringComparison.Ordinal)).Select(entry => entry.at)];
        return error with { Tables = tables.Length > 0 ? tables : null, Series = series.Length > 0 ? series : null };
    }

    /// <summary>A statement's parameter values: each cap is the catalogue's limit plus one, so a full result shows truncation.</summary>
    private object Value(ActivityStatement statement, ActivityParameter parameter) => (statement.Id, parameter.Name) switch
    {
        ("stats", "@rowCap") => (int)catalog.Limit("queryStatsRows") + 1,
        ("sessions", "@rowCap") => (int)catalog.Limit("sessions") + 1,
        ("edges", "@edgeCap") => (int)catalog.Limit("blockingEdges") + 1,
        ("activeQueries", "@take") => (int)catalog.Limit("activeQueries") + 1,
        ("files", "@rowCap") => (int)catalog.Limit("files") + 1,
        ("tempdbFiles", "@rowCap") => (int)catalog.Limit("tempdbFiles") + 1,
        ("tempdbSessions", "@rowCap") => (int)catalog.Limit("tempdbSessions") + 1,
        ("memoryClerks", "@rowCap") => (int)catalog.Limit("memoryClerks") + 1,
        _ => throw new RequestException("BACKEND_ERROR", "An Activity Monitor statement has a parameter the source does not fill.")
    };

    private Task<ActivityResult> Run(SqlConnection connection, string prologue, ActivityStatement statement, Func<string, string, string>? testText,
        Func<ActivityParameter, object> values, CancellationToken token) =>
        TestRun is { } run ? run(statement, statement.Parameters.ToDictionary(parameter => parameter.Name, values, StringComparer.Ordinal)) : RunAsync(connection, prologue, statement, testText, values, token);

    /// <summary>Runs one statement with the live prologue and reads its rows, checking its columns against the declaration (a
    /// mismatch is a bug, which ends the view failed, never a sample).</summary>
    private static async Task<ActivityResult> RunAsync(SqlConnection connection, string prologue, ActivityStatement statement, Func<string, string, string>? testText,
        Func<ActivityParameter, object> values, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        var text = prologue + statement.Text;
        command.CommandText = testText?.Invoke(statement.Probe, text) ?? text;
        foreach (var parameter in statement.Parameters)
        {
            command.Parameters.Add(new SqlParameter(parameter.Name, parameter.Type) { Value = values(parameter), Size = parameter.Size });
        }
        await using var reader = await command.ExecuteReaderAsync(token).ConfigureAwait(false);
        if (reader.FieldCount != statement.Columns.Count || Enumerable.Range(0, reader.FieldCount).Any(at => reader.GetName(at) != statement.Columns[at]))
            throw new RequestException("BACKEND_ERROR", "An Activity Monitor statement returned other columns than it declares.");
        var rows = new List<object?[]>();
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            var row = new object?[reader.FieldCount];
            reader.GetValues(row!);
            for (var at = 0; at < row.Length; at++) if (row[at] is DBNull) row[at] = null;
            rows.Add(row);
        }
        return new(statement.Columns, rows);
    }
}
