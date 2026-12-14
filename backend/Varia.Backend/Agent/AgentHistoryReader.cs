using System.Data;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Agent;

/// <summary>agent.history's args (src/shared/agent/history.ts agentHistoryArgsSchema): the checked jobs (null: every job; empty: none), the date
/// window in days, a run outcome, a text (job, step or message), a step id, the selected run, whether to add one job's usual durations,
/// and whether to restrict both detail tables to the exact run owning the requested row.</summary>
internal sealed record AgentHistoryLiveArgs(string[]? Jobs = null, int? Days = null, string? Outcome = null, string? Text = null, int? Step = null, AgentHistoryRunDto? Run = null, bool? Usual = null, bool? Fixed = null, bool? Discover = null);
internal sealed record AgentHistoryRunDto(string? Job, int Instance);

/// <summary>Checks agent.history's args as main's schema does.</summary>
internal static class AgentHistoryArgs
{
    public static readonly string[] Outcomes = ["failed", "succeeded", "retry", "canceled", "inProgress", "unknown"];
    public const int MaxDays = 3650;
    public const int MaxStep = 1000;

    public static AgentHistoryLiveArgs Check(AgentHistoryLiveArgs args, AgentCatalog catalog)
    {
        static RequestException Invalid(string message) => new("INVALID_PARAMS", message);
        if (args.Jobs is { } jobs && (jobs.Length > catalog.Limit("historyJobs") || jobs.Any(id => !IsUuid(id))
            || jobs.Select(id => id!.ToLowerInvariant()).Distinct(StringComparer.Ordinal).Count() != jobs.Length))
            throw Invalid("Jobs names up to " + catalog.Limit("historyJobs") + " jobs once each.");
        if (args.Days is { } days && (days < 1 || days > MaxDays)) throw Invalid("The window is 1 to " + MaxDays + " days.");
        if (args.Outcome is { } outcome && !Outcomes.Contains(outcome)) throw Invalid("The outcome is not one the viewer filters by.");
        if (args.Text is { } text && (text.Length == 0 || text.Length > catalog.Limit("searchChars"))) throw Invalid("The text is 1 to " + catalog.Limit("searchChars") + " characters.");
        if (args.Step is { } step && (step < 0 || step > MaxStep)) throw Invalid("The step is 0 to " + MaxStep + ".");
        if (args.Run is { } run && (!IsUuid(run.Job) || run.Instance < 1)) throw Invalid("The run names a job id and an instance.");
        if (args.Usual is { } usual && (!usual || args.Jobs is not { Length: 1 })) throw Invalid("Usual durations are read for one checked job.");
        if (args.Discover is { } discover && (!discover || args.Jobs is not { Length: 1 } || args.Run is not null || args.Usual is not null || args.Fixed is not null
            || args.Days is not null || args.Outcome is not null || args.Text is not null || args.Step is not null))
            throw Invalid("Current run discovery requires one job without filters or a selected run.");
        if (args.Fixed is { } fixedRun && (!fixedRun || args.Jobs is not [var job] || args.Run is null
            || !string.Equals(job, args.Run.Job, StringComparison.OrdinalIgnoreCase) || args.Days is not null
            || args.Outcome is not null || args.Text is not null || args.Step is not null))
            throw Invalid("A fixed run requires one matching job and history instance without filters.");
        return args;
    }

    private static bool IsUuid(string? value) => value is { Length: 36 } && Guid.TryParseExact(value, "D", out _);
}

/// <summary>One sysjobhistory row as sp_help_jobhistory returns it.</summary>
internal sealed record AgentHistoryRow(int Instance, Guid Job, int Step, string? StepName, int? MessageId, int? Severity, string? Message, int Status, DateTime? Started, int? Duration, int? Retries);

/// <summary>What a job is doing now, for grouping its newest step rows: running (an execution status that counts as running) and, where readable,
/// its current execution's start.</summary>
internal sealed record AgentHistoryJobState(bool Running, DateTime? Start);

/// <summary>How step rows with no job outcome row read when their job is not seen running.</summary>
internal enum AgentOrphanLabel { Unknown, XpsOff }

/// <summary>One run: its job outcome row (null for step rows with none), its step rows in instance order, and its outcome. BeforeRead marks step
/// rows with no outcome row older than any of their job's outcome rows in a date-window read: their outcome row may predate the read.</summary>
internal sealed record AgentHistoryRun(Guid Job, AgentHistoryRow? Outcome, List<AgentHistoryRow> Steps, string OutcomeId, bool BeforeRead = false)
{
    /// <summary>Its outcome row's instance_id (Agent writes it last), else its first step row's, which stays the same while a running job writes
    /// more steps, so a selected In progress run stays selected until its outcome row lands.</summary>
    public int Key => Outcome?.Instance ?? Steps.Min(row => row.Instance);
    public DateTime? Started => Outcome?.Started ?? Steps.Select(row => row.Started).Where(time => time is not null).Min();
    public IEnumerable<AgentHistoryRow> Rows => Outcome is null ? Steps : Steps.Prepend(Outcome);
}

/// <summary>
/// The agent.history live source (docs/sql-server-agent.md, Log File Viewer): its one probe reads the checked jobs' history through msdb's own
/// procedures by <see cref="AgentReader"/> (so every Agent role reads what msdb shows it) and groups it into runs (<see cref="Group"/>). Table 0 is
/// the runs that pass the filters, newest first; table 1 the selected run's rows; table 2 every job the login may see, the viewer's sources; table 3, with
/// args.usual, the one checked job's usual durations (<see cref="UsualRows"/>, the job document's History). A new
/// date window or job list reads again; any other change of args regroups the last read in memory. A refused part is a value: the jobs read failing
/// fails the probe; the history read failing leaves the runs and steps empty with its error; the running state or the caps failing leave only
/// their part out. Nothing is logged.
/// </summary>
internal sealed class AgentHistoryReader(AgentHistoryLiveArgs? args = null, AgentCatalog? catalog = null) : ILiveSqlReader
{
    public const string Source = "agent.history";
    public const string ListProbe = "agent.history.list";
    /// <summary>Force a full sp_help_jobhistory re-read every N ticks even when sp_help_job reports no job runs or changes
    /// (~60 s at the default 15 s interval) so external history purges or retention trims are picked up promptly.</summary>
    internal const int FullRereadEveryTicks = 4;
    private static readonly int[] Running = [1, 2, 3, 7];
    public const string InProgressLabel = "In progress";
    public const string UnknownLabel = "Unknown (no job outcome)";
    public const string XpsOffLabel = "In progress or unknown (Agent XPs off)";
    public const string InProgressMessage = "The run has no job outcome row yet: the job is running.";
    public const string UnknownMessage = "No job outcome row was written: SQL Server Agent stopped or restarted during the run.";
    public const string UnknownBeforeReadMessage = "No job outcome row was read: the run started before the history read (a day before the window), so its outcome row may be older, or SQL Server Agent stopped during it. A wider window reads it.";
    public const string XpsOffMessage = "No job outcome row yet. The Agent XPs option is 0, so whether the job is still running cannot be read.";
    public const string OutcomeStepName = "(Job outcome)";

    private readonly AgentCatalog catalog = catalog ?? AgentCatalog.Current;
    private readonly Lock gate = new();
    private AgentHistoryLiveArgs current = args ?? new();
    private AgentHistoryLiveArgs? emitted;
    private Read? last;
    private int cacheReuseTicks;
    private long generation;
    private (long? Rows, long? PerJob)? caps;
    private int band = LiveSql.MaxBand;

    /// <summary>The reader the probe runs its statements through (offline checks give one with a TestRun).</summary>
    internal AgentReader Reader { get; init; } = new();
    /// <summary>Reads Agent XPs and the service state in place of the server (offline checks only).</summary>
    internal Func<(int? Xps, int? State)>? TestService { get; init; }

    /// <summary>Whether cached history rows are currently retained in memory (offline checks).</summary>
    internal bool HasCache { get { lock (gate) return last is not null; } }

    private sealed record PerJobHistory(List<AgentHistoryRow> Rows, bool Truncated, DateTime? Floor, bool Distributed);

    /// <summary>One read of the server: the jobs, their states, the history rows, their grouped runs, whether the read was cut, and when.
    /// Floors: the jobs whose history the read holds, each with the oldest start it holds whole from (null: all of it), for <see cref="Removed"/>.</summary>
    private sealed record Read(string Key, List<Job> Jobs, Dictionary<Guid, AgentHistoryJobState> States, List<AgentHistoryRow>? Rows, List<AgentHistoryRun>? Runs, bool Truncated, AgentReadError? HistoryError,
        DateTime? ServerNow, AgentOrphanLabel Label, List<LiveProbeError> Errors, int Skipped = 0, Dictionary<Guid, DateTime?>? Floors = null, Dictionary<Guid, PerJobHistory>? PerJob = null);

    public async Task<(int Spid, bool ServerState)> SessionAsync(SqlConnection connection, string prologue, string permission, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = prologue + LiveSql.Session;
        command.Parameters.Add(new SqlParameter("@permission", SqlDbType.NVarChar, 128) { Value = permission });
        command.Parameters.Add(new SqlParameter("@catalog", SqlDbType.NVarChar, 128) { Value = DBNull.Value });
        await using var row = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, token).ConfigureAwait(false);
        if (!await row.ReadAsync(token).ConfigureAwait(false)) throw new InvalidOperationException("The session probe returned no row.");
        return (Convert.ToInt32(row.GetValue(0), CultureInfo.InvariantCulture), Convert.ToInt32(row.GetValue(1), CultureInfo.InvariantCulture) == 1);
    }

    public (string Reason, string Note)? Unavailable(LiveProbeJson spec, ServerProfile profile)
    {
        band = LiveConnections.Band(profile);
        return null;
    }

    private bool CanRecompute(AgentHistoryLiveArgs next) => last is { Runs: not null } && ReadKey(next) == last.Key;

    public LiveArgsPlan ApplyArgs(object value)
    {
        var next = (AgentHistoryLiveArgs)value;
        lock (gate)
        {
            var canRecompute = CanRecompute(next);
            current = next;
            return canRecompute ? new([ListProbe], []) : new([], null);
        }
    }

    public IReadOnlyCollection<string> Recomputes(object value)
    {
        lock (gate) return CanRecompute((AgentHistoryLiveArgs)value) ? [ListProbe] : [];
    }

    public IReadOnlyCollection<string>? Rereads(object value)
    {
        // Same jobs and window: Recompute rebuilds in memory at once with no SQL reread.
        lock (gate) return CanRecompute((AgentHistoryLiveArgs)value) ? [] : null;
    }

    public void Apply(object value)
    {
        lock (gate) current = (AgentHistoryLiveArgs)value;
    }

    public void Reset()
    {
        lock (gate) { last = null; emitted = null; caps = null; cacheReuseTicks = 0; generation++; }
    }

    public void Idle()
    {
        // Release cached full-message history rows while hidden/paused; resume seamlessly reads fresh rows.
        lock (gate) { last = null; emitted = null; cacheReuseTicks = 0; generation++; }
    }

    public void OnTableBudget(string probe, IReadOnlyCollection<int> tables)
    {
        // A table that hit the result budget was not stored: force the next recompute to emit every filter-dependent table again.
        if (probe == ListProbe && tables.Count > 0) lock (gate) emitted = null;
    }

    /// <summary>The args in force (the checks read them).</summary>
    internal AgentHistoryLiveArgs Current { get { lock (gate) return current; } }

    private static string ReadKey(AgentHistoryLiveArgs args) =>
        (args.Jobs is null ? "*" : string.Join(",", args.Jobs.Select(id => id.ToLowerInvariant()).Order(StringComparer.Ordinal))) + "|" + args.Days?.ToString(CultureInfo.InvariantCulture);

    public LiveReaderSample? Recompute(LiveDue item)
    {
        if (item.Probe.Spec.Id != ListProbe) return null;
        Read? cached;
        AgentHistoryLiveArgs now;
        AgentHistoryLiveArgs? previous;
        lock (gate)
        {
            if (last is not { Runs: not null } || last.Key != ReadKey(current)) return null;
            cached = last;
            now = current;
            previous = emitted;
            emitted = now;
        }
        return BuildRecompute(cached, now, previous);
    }

    public async Task<LiveReaderSample> ReadAsync(SqlConnection connection, string prologue, LiveDue item, Func<string, string, string>? testText, CancellationToken token)
    {
        if (item.Probe.Spec.Id != ListProbe) throw new RequestException("BACKEND_ERROR", "agent.history has no such probe.");
        AgentHistoryLiveArgs now;
        Read? prev;
        int reuseTicks;
        long startedGeneration;
        lock (gate)
        {
            now = current;
            prev = last;
            reuseTicks = cacheReuseTicks;
            startedGeneration = generation;
        }
        var (read, reusedAny) = await ReadServerAsync(connection, prologue, now, item.Refresh, prev, reuseTicks, testText, token).ConfigureAwait(false);
        if (read is null) return failedSample!;
        AgentHistoryLiveArgs buildFor;
        lock (gate)
        {
            // If a same-ReadKey selection or filter arrived while SQL was in flight, build directly with it.
            buildFor = ReadKey(current) == read.Key ? current : now;
            if (generation == startedGeneration)
            {
                last = read;
                cacheReuseTicks = reusedAny ? reuseTicks + 1 : 0;
                emitted = buildFor;
            }
        }
        return Build(read, buildFor);
    }

    private LiveReaderSample? failedSample;

    private async Task<(Read? Read, bool ReusedAny)> ReadServerAsync(SqlConnection? connection, string prologue, AgentHistoryLiveArgs now, bool forceRefresh, Read? prev, int reuseTicks,
        Func<string, string, string>? testText, CancellationToken token)
    {
        var errors = new List<LiveProbeError>();
        var (results, failed) = await Reader.ReadAsync(connection, prologue, [AgentSql.JobActivity], NoValues, token).ConfigureAwait(false);
        if (!results.TryGetValue(AgentSql.JobActivity.Id, out var jobRead))
        {
            failedSample = new(null, [], [Error(failed[0])], Sampled: false);
            return (null, false);
        }
        var jobs = jobRead.Rows.Select(row => Job.Of(jobRead, row)).ToList();
        var checkedJobs = now.Jobs?.Select(Guid.Parse).ToHashSet();
        // The running jobs' starts (and the server's clock, which the window also needs) only when they matter.
        var states = jobs.ToDictionary(job => job.Id, job => new AgentHistoryJobState(job.IsRunning, null));
        DateTime? serverNow = null;
        var running = jobs.Where(job => job.IsRunning && (checkedJobs is null || checkedJobs.Contains(job.Id))).ToList();
        if (running.Count > 0 || now.Days is not null)
        {
            var statements = running.Count > 0 ? new[] { AgentSql.Activities, AgentSql.ServerClock } : [AgentSql.ServerClock];
            var (clock, refused) = await Reader.ReadAsync(connection, prologue, statements, NoValues, token).ConfigureAwait(false);
            foreach (var error in refused) errors.Add(Error(error) with { Tables = [0] });
            if (clock.TryGetValue(AgentSql.Activities.Id, out var activity))
                foreach (var row in activity.Rows)
                    if (activity.Value(row, "job_id") is Guid id && activity.Value(row, "start_execution_date") is DateTime start && activity.Value(row, "stop_execution_date") is null && states.TryGetValue(id, out var state))
                        // run_date/run_time are whole seconds: a start with milliseconds would put the run's first step before it.
                        states[id] = state with { Start = start.AddTicks(-(start.Ticks % TimeSpan.TicksPerSecond)) };
            if (clock.TryGetValue(AgentSql.ServerClock.Id, out var time) && time.Rows.Count > 0 && time.Value(time.Rows[0], "server_now") is DateTime stamp) serverNow = stamp;
        }
        // The history caps change rarely: read once per connection (every Agent role may run sp_get_sqlagent_properties; 15281 while Agent XPs
        // is off leaves them unread until a later sample).
        if (caps is null)
        {
            var (properties, _) = await Reader.ReadAsync(connection, prologue, [AgentSql.Properties], NoValues, token).ConfigureAwait(false);
            if (properties.TryGetValue(AgentSql.Properties.Id, out var read) && read.Rows.Count > 0)
                caps = (Long(read.Value(read.Rows[0], "jobhistory_max_rows")), Long(read.Value(read.Rows[0], "jobhistory_max_rows_per_job")));
        }
        var key = ReadKey(now);
        // An idle job's last-run timestamp cannot prove that the rows for a fixed run are still present.
        var canReuse = !forceRefresh && now.Fixed != true && reuseTicks < FullRereadEveryTicks - 1
            && prev is { Rows: not null, Runs: not null, HistoryError: null, Label: AgentOrphanLabel.Unknown }
            && prev.Key == key;
        if (canReuse && (checkedJobs is null || checkedJobs.Count > 0) && AllUnchanged(checkedJobs, prev!.Jobs, jobs))
            return (prev with { Jobs = jobs, States = states, ServerNow = serverNow, Errors = errors }, true);

        List<AgentHistoryRow>? rows = null;
        var truncated = false;
        var skipped = 0;
        var floors = new Dictionary<Guid, DateTime?>();
        Dictionary<Guid, PerJobHistory>? perJob = null;
        var reusedSome = false;
        AgentReadError? historyError = null;
        if (checkedJobs is null)
        {
            var statement = now.Days is null ? AgentSql.HistoryAll : AgentSql.HistoryAllSince;
            var (history, refused) = await Reader.ReadAsync(connection, prologue, [statement], (_, parameter) => parameter.Name == "@days" ? now.Days : null, token).ConfigureAwait(false);
            if (history.TryGetValue(statement.Id, out var result))
            {
                rows = [.. Rows(result)];
                truncated = result.Truncated;
                // A cut read ends at an instance_id (when a row was written), and an outcome row carries its run's start, so the read's
                // oldest start is no bound on another job's runs: only a whole read says a job's last run is gone.
                if (!truncated) foreach (var job in jobs) floors[job.Id] = null;
            }
            else historyError = refused[0];
        }
        else if (checkedJobs.Count > 0)
        {
            // Each checked job is read by its id, so other jobs' rows never use up the cap; once the checked jobs' rows reach it, the
            // jobs not yet read are left out and counted (each read holds at most the cap, so a sample holds a few caps at most). By @job_id msdb answers a multi-server job with its target servers (NULL
            // instance and step), so those jobs' history comes from the every-job read instead.
            var statement = now.Days is null ? AgentSql.History : AgentSql.HistorySince;
            var cap = catalog.Limit("historyRows");
            var distributed = new HashSet<Guid>();
            var ordered = checkedJobs.Order().ToList();
            var prevJobsById = canReuse && prev!.PerJob is not null ? IndexJobs(prev.Jobs) : null;
            var curJobsById = prevJobsById is not null ? IndexJobs(jobs) : null;
            perJob = new Dictionary<Guid, PerJobHistory>(ordered.Count);
            rows = [];
            for (var index = 0; index < ordered.Count; index++)
            {
                var one = ordered[index];
                if (rows.Count >= cap) { truncated = true; skipped = ordered.Count - index; break; }
                if (prevJobsById is not null && prev!.PerJob!.TryGetValue(one, out var cachedJob) && !cachedJob.Distributed
                    && prevJobsById.TryGetValue(one, out var beforeJob) && curJobsById!.TryGetValue(one, out var afterJob)
                    && afterJob.SameIdleHistory(beforeJob))
                {
                    rows.AddRange(cachedJob.Rows);
                    truncated |= cachedJob.Truncated;
                    if (!cachedJob.Truncated || cachedJob.Floor is not null) floors[one] = cachedJob.Floor;
                    perJob[one] = cachedJob;
                    reusedSome = true;
                    continue;
                }
                var (history, refused) = await Reader.ReadAsync(connection, prologue, [statement],
                    (_, parameter) => parameter.Name == "@job_id" ? one : parameter.Name == "@days" ? now.Days : null, token).ConfigureAwait(false);
                // A checked job deleted since, or no longer the login's (14262, NOT_FOUND), has no history to show: the other jobs' still read.
                if (!history.TryGetValue(statement.Id, out var result))
                {
                    if (refused[0].Code == "NOT_FOUND") continue;
                    historyError = refused[0]; rows = null; break;
                }
                if (Distributed(result)) { distributed.Add(one); perJob[one] = new([], false, null, true); continue; }
                var own = Rows(result).Where(row => row.Job == one).ToList();
                rows.AddRange(own);
                truncated |= result.Truncated;
                var oldest = result.Truncated ? own.Select(row => row.Started).Where(time => time is not null).Min() : null;
                if (!result.Truncated || oldest is not null) floors[one] = oldest;
                perJob[one] = new(own, result.Truncated, oldest, false);
            }
            if (rows is not null && distributed.Count > 0)
            {
                var every = now.Days is null ? AgentSql.HistoryAll : AgentSql.HistoryAllSince;
                var (history, refused) = await Reader.ReadAsync(connection, prologue, [every], (_, parameter) => parameter.Name == "@days" ? now.Days : null, token).ConfigureAwait(false);
                if (history.TryGetValue(every.Id, out var result))
                {
                    rows.AddRange(Rows(result).Where(row => distributed.Contains(row.Job)));
                    truncated |= result.Truncated;
                }
                else { historyError = refused[0]; rows = null; }
            }
        }
        // Step rows with no outcome row of a job that is not running read Unknown, unless Agent XPs is off with the service not read as stopped:
        // then sp_help_job reports every job idle and whether the job still runs cannot be read.
        var label = AgentOrphanLabel.Unknown;
        if (rows is not null && rows.Any(row => row.Step > 0))
        {
            var (xps, state) = TestService?.Invoke() ?? await ServiceAsync(connection!, prologue, testText, token).ConfigureAwait(false);
            if (xps == 0 && state != 1) label = AgentOrphanLabel.XpsOff;
        }
        var grouped = rows is null ? null : Group(rows, states, label, windowed: now.Days is not null);
        return (new(key, jobs, states, rows, grouped, truncated, historyError, serverNow, label, errors, skipped, floors, perJob), reusedSome);
    }

    private static Dictionary<Guid, Job> IndexJobs(List<Job> jobs)
    {
        var map = new Dictionary<Guid, Job>(jobs.Count);
        foreach (var job in jobs) map[job.Id] = job;
        return map;
    }

    private static bool AllUnchanged(HashSet<Guid>? checkedJobs, List<Job> previous, List<Job> current)
    {
        var prevById = IndexJobs(previous);
        if (checkedJobs is null)
        {
            if (previous.Count != current.Count) return false;
            foreach (var job in current)
                if (!prevById.TryGetValue(job.Id, out var before) || !job.SameIdleHistory(before)) return false;
            return true;
        }
        var curById = IndexJobs(current);
        foreach (var id in checkedJobs)
        {
            var hadPrev = prevById.TryGetValue(id, out var before);
            var hasCur = curById.TryGetValue(id, out var after);
            if (!hadPrev && !hasCur) continue;
            if (!hadPrev || !hasCur || !after!.SameIdleHistory(before!)) return false;
        }
        return true;
    }

    /// <summary>Agent XPs and the service's state (1 stopped), as agent.jobs.service reads them; a failed read is unknown, not an error.</summary>
    private async Task<(int? Xps, int? State)> ServiceAsync(SqlConnection connection, string prologue, Func<string, string, string>? testText, CancellationToken token)
    {
        try
        {
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 0;
            var text = prologue + LiveSql.AgentServiceAt(band);
            command.CommandText = testText?.Invoke(ListProbe, text) ?? text;
            await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, token).ConfigureAwait(false);
            if (!await reader.ReadAsync(token).ConfigureAwait(false)) return (null, null);
            int? Number(int ordinal) => reader.IsDBNull(ordinal) ? null : Convert.ToInt32(reader.GetValue(ordinal), CultureInfo.InvariantCulture);
            return (Number(0), Number(1));
        }
        catch (SqlException error) when (!token.IsCancellationRequested && !LiveErrors.Breaks(AgentReader.Classify(AgentSql.State, error).Code)) { return (null, null); }
    }

    // --- Building the tables -------------------------------------------------------------------------------------------

    private LiveReaderSample Build(Read read, AgentHistoryLiveArgs now)
    {
        var errors = new List<LiveProbeError>(read.Errors);
        var selectedJob = (now.Discover == true || now.Fixed == true) && now.Jobs is [var id] ? Guid.Parse(id) : (Guid?)null;
        var jobs = selectedJob is Guid selectedId ? read.Jobs.Where(job => job.Id == selectedId) : read.Jobs;
        var names = jobs.ToDictionary(job => job.Id, job => job.Name ?? job.Id.ToString("D"));
        var since = now.Days is { } days && read.ServerNow is { } clock ? clock.AddDays(-days) : (DateTime?)null;
        var jobsTable = new LiveReaderTable(2, now.Fixed == true ? [] : [.. jobs.OrderBy(job => job.Name, StringComparer.CurrentCultureIgnoreCase).Select(job => new LiveRow([
            LiveCell.Of(job.Id), LiveCell.Of(job.Name), LiveCell.Of(job.Owner), LiveCell.Of(job.IsRunning ? "Yes" : "No"), LiveCell.Of(job.Enabled ? "Yes" : "No")
        ]))]);
        if (read.Runs is not { } runs)
        {
            if (read.HistoryError is { } failed) errors.Add(Error(failed) with { Tables = [0, 1, 3] });
            return new(null, [new(0, []), new(1, []), jobsTable, new(3, [])], errors, Status: Status(read));
        }
        var maxChars = (int)catalog.Limit("gridMessageChars");
        if (now.Discover == true)
        {
            // Discovery needs only a candidate key. The subsequent fixed read verifies membership and the lower boundary.
            // Agent's local clock can move backwards. Prefer the running tail, then compare instance ids within this job.
            var newest = runs.Where(run => run.Job == selectedJob).MaxBy(run => (run.Outcome is null && run.OutcomeId == "inProgress", run.Key));
            return new(null, [new(0, newest is null ? [] : [RunRow(newest, names, maxChars)], read.Truncated ? 1 : 0),
                new(1, []), jobsTable, new(3, [])], errors, Status: Status(read));
        }
        if (now.Fixed == true)
        {
            var match = now.Run is { } selected && Guid.TryParse(selected.Job, out var jobId) && names.ContainsKey(jobId)
                ? FixedRun(runs, jobId, selected.Instance, read.States.GetValueOrDefault(jobId)?.Start) : null;
            // The history reader keeps the newest rows. A prior outcome of this same job is a complete
            // lower boundary for every later attempt, even when older history was discarded.
            var cut = read.Truncated && (match is null || !HasLowerBoundary(runs, match))
                || match is not null && match.Rows.Count() > LiveCatalog.Current.Probes[ListProbe].Tables[1].RowCap;
            if (cut) match = null;
            return new(null, [
                new(0, match is null ? [] : [RunRow(match, names, maxChars)], cut ? 1 : 0),
                new(1, StepsFor(match, maxChars)), jobsTable, new(3, now.Usual == true ? UsualRows(runs) : [])
            ], errors, Status: Status(read));
        }
        // The runs and (not for the job document's History) the removed last runs that pass the filters, newest first.
        var removed = now.Usual == true ? [] : Removed(read, now.Days is not null, since).Where(job => PassesRemoved(job, now)).ToList();
        var kept = runs.Where(run => Passes(run, now, since, names.GetValueOrDefault(run.Job))).Select(run => (Started: run.Started, Key: (long)run.Key, Row: (Func<LiveRow>)(() => RunRow(run, names, maxChars))))
            .Concat(removed.Select(job => (Started: job.LastRun, Key: 0L, Row: (Func<LiveRow>)(() => RemovedRow(job, names)))))
            .OrderByDescending(run => run.Started ?? DateTime.MinValue).ThenByDescending(run => run.Key).ToList();
        // Checked jobs read one by one may hold more runs than the table keeps: the newest stay and the table says it was cut.
        var cap = (int)catalog.Limit("historyRows");
        var shown = kept.Take(cap).ToList();
        var runRows = shown.Select(run => run.Row()).ToList();
        // Only removed last runs have key 0 (a history row's instance_id is at least 1): the status counts those the cap kept.
        var removedShown = shown.Count(run => run.Key == 0);
        var steps = StepsFor(runs, now.Run, maxChars);
        var usual = now.Usual == true ? UsualRows(runs) : [];
        return new(null, [new(0, runRows, read.Truncated || kept.Count > cap ? 1 : 0), new(1, steps), jobsTable, new(3, usual)], errors, Status: Status(read, removedShown));
    }

    /// <summary>A removed last run's message (the runs table's Message): what is known of it and why its history is gone.</summary>
    public const string RemovedMessage = "History deleted: SQL Server Agent's history limits or a history purge removed this run from msdb. Its start and outcome are what Agent keeps as the job's last run.";
    /// <summary>What a removed last run's Outcome adds to its outcome's label.</summary>
    public const string RemovedOutcomeSuffix = " · history deleted";

    /// <summary>A removed last run as a row of the runs table: its start, job and outcome tagged history deleted, blank duration and steps (not
    /// known, rather than NULL), the removed message, the key job:0 (no history row has instance 0, so it is never a run whose rows are read)
    /// and no tone, so no colour or spoken word reads it as another outcome.</summary>
    private LiveRow RemovedRow(Job job, Dictionary<Guid, string> names) => new([
        Time(job.LastRun), LiveCell.Of(names.TryGetValue(job.Id, out var name) ? name : job.Id.ToString("D")), LiveCell.Of(RemovedOutcomeLabel(job) + RemovedOutcomeSuffix), Blank, Blank,
        LiveCell.Of(RemovedMessage), LiveCell.Of(job.Id.ToString("D") + ":0"), LiveCell.Of(job.Id), LiveCell.Null
    ]);

    /// <summary>A cell that shows nothing: no value to sort by, and empty text rather than NULL.</summary>
    private static readonly LiveCell Blank = new(null, "");

    private string RemovedOutcomeLabel(Job job) => job.LastOutcome is { } code ? Label(catalog.RunStatuses, code) ?? "Unknown" : "Unknown";

    /// <summary>The filters for a removed last run: its outcome (sysjobservers' last_run_outcome, 5 unknown), the text in its job's name or its
    /// outcome's "history deleted" tag (never the removed message, whose app words would match every one), and no step filter (its steps are not
    /// known). The window is <see cref="Removed"/>'s.</summary>
    private static bool PassesRemoved(Job job, AgentHistoryLiveArgs args) =>
        (args.Outcome is null || OutcomeOf(job.LastOutcome ?? 5) == args.Outcome)
        && (args.Text is not { } text || Contains(job.Name, text) || Contains(RemovedOutcomeSuffix.TrimStart(' ', '·'), text))
        && args.Step is null;

    /// <summary>
    /// The jobs whose last run (sysjobservers, as sp_help_job reports it) the history no longer holds. SQL Server Agent deletes the oldest history
    /// rows past Maximum job history log size or rows per job whenever any job writes history (sp_jobhistory_row_limiter), and a history purge
    /// (sp_purge_jobhistory) deletes rows too; neither touches sysjobservers, so Job Activity Monitor still names a run the history lost. Only a
    /// local job (a multi-server job's history lives on its targets) whose history the read holds whole back to that run (a cut every-job read
    /// holds no job's whole), with the run in the window (a window whose clock was not read flags nothing), and no job outcome row of that start.
    /// </summary>
    private static List<Job> Removed(Read read, bool windowed, DateTime? since)
    {
        if (read.Rows is not { } rows || read.Floors is not { } floors || windowed && since is null) return [];
        var outcomes = rows.Where(row => row.Step == 0 && row.Started is not null).Select(row => (row.Job, row.Started!.Value)).ToHashSet();
        return [.. read.Jobs.Where(job => job.LastRun is { } last && job.Local && floors.TryGetValue(job.Id, out var floor) && (floor is null || last >= floor)
            && (since is null || last >= since) && !outcomes.Contains((job.Id, last)))];
    }

    private LiveReaderSample BuildRecompute(Read read, AgentHistoryLiveArgs now, AgentHistoryLiveArgs? previous)
    {
        // The key can change from a step to its outcome. Never combine a new steps table with a previous runs table,
        // including on return to the regular history list.
        if (now.Fixed == true || previous?.Fixed == true || now.Discover == true || previous?.Discover == true) return Build(read, now);
        var runs = read.Runs!;
        var maxChars = (int)catalog.Limit("gridMessageChars");
        var steps = StepsFor(runs, now.Run, maxChars);
        // When only the selected run changed, emit table 1 alone so the Runs grid never churns or re-swaps.
        if (previous is not null && SameRunFilters(previous, now) && previous.Usual == now.Usual)
            return new(null, [new(1, steps)], []);
        var names = read.Jobs.ToDictionary(job => job.Id, job => job.Name ?? job.Id.ToString("D"));
        var since = now.Days is { } days && read.ServerNow is { } clock ? clock.AddDays(-days) : (DateTime?)null;
        var removed = now.Usual == true ? [] : Removed(read, now.Days is not null, since).Where(job => PassesRemoved(job, now)).ToList();
        var kept = runs.Where(run => Passes(run, now, since, names.GetValueOrDefault(run.Job))).Select(run => (Started: run.Started, Key: (long)run.Key, Row: (Func<LiveRow>)(() => RunRow(run, names, maxChars))))
            .Concat(removed.Select(job => (Started: job.LastRun, Key: 0L, Row: (Func<LiveRow>)(() => RemovedRow(job, names)))))
            .OrderByDescending(run => run.Started ?? DateTime.MinValue).ThenByDescending(run => run.Key).ToList();
        var cap = (int)catalog.Limit("historyRows");
        var runRows = kept.Take(cap).Select(run => run.Row()).ToList();
        var tables = new List<LiveReaderTable> { new(0, runRows, read.Truncated || kept.Count > cap ? 1 : 0), new(1, steps) };
        if (previous is null || previous.Usual != now.Usual) tables.Add(new(3, now.Usual == true ? UsualRows(runs) : []));
        return new(null, tables, []);
    }

    private static bool SameRunFilters(AgentHistoryLiveArgs a, AgentHistoryLiveArgs b) =>
        a.Outcome == b.Outcome && a.Text == b.Text && a.Step == b.Step;

    private static bool HasLowerBoundary(List<AgentHistoryRun> runs, AgentHistoryRun match)
    {
        var first = match.Rows.Min(row => row.Instance);
        return runs.Any(run => run.Job == match.Job && run.Outcome is { } earlier && earlier.Instance < first);
    }

    // A run initially takes its first step's key. Once the outcome arrives, only membership of that exact
    // instance in one grouped run may promote it. A crash gap has no trustworthy outcome or current start.
    private static AgentHistoryRun? FixedRun(List<AgentHistoryRun> runs, Guid job, int instance, DateTime? currentStart)
    {
        AgentHistoryRun? match = null;
        var seen = new HashSet<int>();
        foreach (var run in runs)
        {
            if (run.Job != job) continue;
            foreach (var row in run.Rows)
            {
                if (row.Job != job || row.Instance <= 0 || !seen.Add(row.Instance)) return null;
                if (row.Instance == instance) match = run;
            }
        }
        if (match is null || match.BeforeRead) return null;
        // The ordinary viewer groups rows with missing timestamps permissively. An absent boundary cannot prove that
        // an orphaned step belongs to this running job, or that a later outcome owns a previously observed step.
        if (match.Outcome is { } outcome && outcome.Instance == instance) return match;
        if (match.Steps.Any(row => row.Started is null)) return null;
        if (match.Outcome is not null) return match.Outcome.Started is null ? null : match;
        return currentStart is not null && match.OutcomeId == "inProgress" && match.Key == instance ? match : null;
    }

    private List<LiveRow> StepsFor(List<AgentHistoryRun> runs, AgentHistoryRunDto? selected, int maxChars) =>
        StepsFor(selected is not null && Guid.TryParse(selected.Job, out var job)
            ? runs.FirstOrDefault(run => run.Job == job && run.Key == selected.Instance) : null, maxChars);

    private List<LiveRow> StepsFor(AgentHistoryRun? chosen, int maxChars)
    {
        if (chosen is null) return [];
        var key = RunKey(chosen);
        return [.. chosen.Rows.Select(row => StepRow(row, key, maxChars))];
    }

    private static string RunKey(AgentHistoryRun run) => run.Job.ToString("D") + ":" + run.Key.ToString(CultureInfo.InvariantCulture);

    /// <summary>How many of the newest succeeded runs the usual durations come from (docs/agent-ui-rethink.md, "usual 18 min").</summary>
    public const int UsualRuns = 10;

    /// <summary>
    /// The job document's usual durations (table 3, with args.usual): the median of the newest <see cref="UsualRuns"/> succeeded runs, whatever the
    /// filters, for the job (step 0, its outcome row's duration) and each step id (the step's rows in a run added up, retries included). A run with
    /// no readable duration is left out; a step with no succeeded run has no row.
    /// </summary>
    internal static List<LiveRow> UsualRows(IEnumerable<AgentHistoryRun> runs)
    {
        var succeeded = runs.Where(run => run.Outcome is { Status: 1 }).OrderByDescending(run => run.Started ?? DateTime.MinValue).ThenByDescending(run => run.Key).Take(UsualRuns).ToList();
        var samples = new SortedDictionary<int, List<long>>();
        foreach (var run in succeeded)
        {
            if (AgentJobsReader.DecodeDuration(run.Outcome!.Duration) is { } total) Add(0, total);
            foreach (var step in run.Steps.GroupBy(row => row.Step))
            {
                var parts = step.Select(row => AgentJobsReader.DecodeDuration(row.Duration)).ToList();
                if (parts.All(part => part is not null)) Add(step.Key, parts.Sum(part => part!.Value));
            }
        }
        return [.. samples.Select(entry => new LiveRow([LiveCell.Of((long)entry.Key), LiveCell.Of(Median(entry.Value)), LiveCell.Of((long)entry.Value.Count)]))];

        void Add(int step, long seconds)
        {
            if (!samples.TryGetValue(step, out var list)) samples[step] = list = [];
            list.Add(seconds);
        }
    }

    /// <summary>The middle value, or the two middle values' mean rounded half up, of a non-empty list.</summary>
    internal static long Median(List<long> values)
    {
        var sorted = values.Order().ToList();
        var middle = sorted.Count / 2;
        return sorted.Count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle] + 1) / 2;
    }

    private List<LiveStatus> Status(Read read, int removed = 0)
    {
        var status = new List<LiveStatus>();
        if (read.Skipped > 0) status.Add(new("historySkippedJobs", (long)read.Skipped));
        if (removed > 0) status.Add(new("historyRemovedRuns", (long)removed));
        if (caps is { } known)
        {
            if (known.Rows is { } rows) status.Add(new("historyMaxRows", rows));
            if (known.PerJob is { } perJob) status.Add(new("historyMaxRowsPerJob", perJob));
        }
        return status;
    }

    /// <summary>Whether a run passes the filters: started in the window (a run with no start stays), the outcome (Unknown and In progress
    /// also match In progress or unknown, Agent XPs off), the text (case-insensitive) in its job's name, a step name or a message of any
    /// of its rows, a row of the step. The job name counts because typing a job's name is how people look for it.</summary>
    internal static bool Passes(AgentHistoryRun run, AgentHistoryLiveArgs args, DateTime? since, string? jobName = null) =>
        (since is null || run.Started is null || run.Started >= since)
        && (args.Outcome is null || run.OutcomeId == args.Outcome || run.OutcomeId == "xpsOff" && args.Outcome is "unknown" or "inProgress")
        && (args.Text is not { } text || Contains(jobName, text) || run.Rows.Any(row => row.Step > 0 && Contains(row.StepName, text) || Contains(row.Message, text)))
        && (args.Step is null || run.Rows.Any(row => row.Step == args.Step));

    private static bool Contains(string? value, string text) => value?.Contains(text, StringComparison.CurrentCultureIgnoreCase) == true;

    private LiveRow RunRow(AgentHistoryRun run, Dictionary<Guid, string> names, int maxChars)
    {
        var (label, message, tone) = run.OutcomeId switch
        {
            "inProgress" => (InProgressLabel, InProgressMessage, "running"),
            "unknown" when run.Outcome is null => (UnknownLabel, run.BeforeRead ? UnknownBeforeReadMessage : UnknownMessage, "warning"),
            "xpsOff" => (XpsOffLabel, XpsOffMessage, "warning"),
            _ => (Label(catalog.RunStatuses, run.Outcome!.Status) ?? run.Outcome.Status.ToString(CultureInfo.InvariantCulture), run.Outcome.Message,
                catalog.RunStatusTones.TryGetValue(run.Outcome.Status, out var outcomeTone) ? outcomeTone : null)
        };
        var duration = run.Outcome is { } outcome ? AgentJobsReader.DecodeDuration(outcome.Duration) : null;
        return new LiveRow([
            Time(run.Started), LiveCell.Of(names.TryGetValue(run.Job, out var name) ? name : run.Job.ToString("D")), LiveCell.Of(label),
            duration is { } seconds ? new LiveCell(seconds, AgentJobsReader.Duration(seconds)) : LiveCell.Null, LiveCell.Of((long)run.Steps.Count), LiveCell.Of(Cut(message, maxChars)),
            LiveCell.Of(RunKey(run)), LiveCell.Of(run.Job), tone is null ? LiveCell.Null : LiveCell.Of(tone)
        ]);
    }

    private LiveRow StepRow(AgentHistoryRow row, string runKey, int maxChars)
    {
        var duration = AgentJobsReader.DecodeDuration(row.Duration);
        return new LiveRow([
            LiveCell.Of((long)row.Step), LiveCell.Of(row.Step == 0 ? OutcomeStepName : row.StepName), LiveCell.Of(Label(catalog.RunStatuses, row.Status) ?? row.Status.ToString(CultureInfo.InvariantCulture)),
            Time(row.Started), duration is { } seconds ? new LiveCell(seconds, AgentJobsReader.Duration(seconds)) : LiveCell.Null, LiveCell.Of((long?)row.Severity), LiveCell.Of((long?)row.MessageId),
            LiveCell.Of((long?)row.Retries), LiveCell.Of(Cut(row.Message, maxChars)), LiveCell.Of((long)row.Instance), LiveCell.Of(row.Job), LiveCell.Of(runKey),
            catalog.RunStatusTones.TryGetValue(row.Status, out var tone) ? LiveCell.Of(tone) : LiveCell.Null
        ]);
    }

    internal static string? Cut(string? text, int max)
    {
        if (text is null || text.Length <= max) return text;
        // Keep the prefix intact through serialization so the client can verify the full message.
        var end = max - 1;
        if (end > 0 && char.IsSurrogatePair(text, end - 1)) end--;
        return text[..end] + "…";
    }

    // --- Grouping --------------------------------------------------------------------------------------------------------

    /// <summary>
    /// The runs in a job's history (docs/agent-plan.md › Job Activity Monitor and history). sysjobhistory has no run id: Agent writes each step's row
    /// as the step ends (one per retry attempt) and the job outcome row (step 0) last, with the run's highest instance_id and the run's start as its
    /// run_date and run_time. So a run is a job outcome row with the step rows after the job's previous outcome row that started at or after it.
    /// Step rows that match none group by the outcome rows around them: those after the job's last outcome row are In progress while the job runs
    /// (only those that started at or after its current start, where that is readable), the rest Unknown (Agent stopped or crashed mid-run) or, with
    /// <see cref="AgentOrphanLabel.XpsOff"/>, In progress or unknown. A date-window read starts a day before the window, and the window
    /// (<see cref="Passes"/>) keeps runs by their start, so a crashed run inside the window stays Unknown. With <paramref name="windowed"/>, such
    /// step rows older than every outcome row of their job read are <see cref="AgentHistoryRun.BeforeRead"/>: a run that started before the read
    /// (a long one) has its outcome row outside it, which the rows cannot tell from a crash. One pass over each job's rows, so a full read
    /// (historyRows) groups in linear time.
    /// </summary>
    internal static List<AgentHistoryRun> Group(IEnumerable<AgentHistoryRow> rows, IReadOnlyDictionary<Guid, AgentHistoryJobState> states, AgentOrphanLabel label, bool windowed = false)
    {
        var runs = new List<AgentHistoryRun>();
        foreach (var job in rows.GroupBy(row => row.Job))
        {
            // One pass in instance order: the step rows since the job's previous outcome row wait in `pending` until the next one.
            var pending = new List<AgentHistoryRow>();
            var leading = windowed;
            foreach (var row in job.OrderBy(row => row.Instance))
            {
                if (row.Step > 0) { pending.Add(row); continue; }
                var steps = pending.Where(step => row.Started is null || step.Started is null || step.Started >= row.Started).ToList();
                runs.Add(new(job.Key, row, steps, OutcomeOf(row.Status)));
                // Step rows between two outcome rows that the later one does not claim: one Unknown run per gap (a run Agent never finished).
                var gap = steps.Count == pending.Count ? [] : pending.Except(steps).ToList();
                if (gap.Count > 0) runs.Add(new(job.Key, null, gap, "unknown", leading));
                pending.Clear();
                leading = false;
            }
            if (pending.Count == 0) continue;
            var state = states.TryGetValue(job.Key, out var known) ? known : new AgentHistoryJobState(false, null);
            var unknown = label == AgentOrphanLabel.XpsOff ? "xpsOff" : "unknown";
            // After the job's last outcome row: the running job's current run, the rest left by a run that never wrote one.
            var tail = pending;
            var current = state.Running ? tail.Where(row => state.Start is not { } start || row.Started is null || row.Started >= start).ToList() : [];
            var before = tail.Except(current).ToList();
            if (before.Count > 0) runs.Add(new(job.Key, null, before, state.Running ? "unknown" : unknown, leading));
            if (current.Count > 0) runs.Add(new(job.Key, null, current, "inProgress"));
        }
        return runs;
    }

    private static string OutcomeOf(int status) => status switch { 0 => "failed", 1 => "succeeded", 2 => "retry", 3 => "canceled", 4 => "inProgress", _ => "unknown" };

    // --- Helpers ---------------------------------------------------------------------------------------------------------

    /// <summary>A job as sp_help_job lists it, with its last run's start and outcome (sysjobservers) and whether it is local (type 1, or unread).</summary>
    private sealed record Job(Guid Id, string? Name, string? Owner, bool Enabled, bool IsRunning, DateTime? LastRun = null, int? LastOutcome = null, bool Local = true,
        int? LastRunDate = null, int? LastRunTime = null)
    {
        public static Job Of(AgentResult result, object?[] row)
        {
            var lastDate = Int(result.Value(row, "last_run_date"));
            var lastTime = Int(result.Value(row, "last_run_time"));
            return new((Guid)result.Value(row, "job_id")!, result.Value(row, "name") as string, result.Value(row, "owner") as string,
                Int(result.Value(row, "enabled")) == 1, Running.Contains(Int(result.Value(row, "current_execution_status")) ?? 4),
                AgentJobsReader.When(lastDate, lastTime), Int(result.Value(row, "last_run_outcome")),
                (Int(result.Value(row, "type")) ?? 1) == 1, lastDate, lastTime);
        }

        public bool SameIdleHistory(Job other) =>
            !IsRunning && !other.IsRunning && Local && other.Local && LastRunDate == other.LastRunDate && LastRunTime == other.LastRunTime
            && LastOutcome == other.LastOutcome;
    }

    /// <summary>A result's history rows, leaving out rows with no instance or step (a multi-server job's target-server rows).</summary>
    internal static IEnumerable<AgentHistoryRow> Rows(AgentResult result) => result.Rows.Select(row => Row(result, row)).OfType<AgentHistoryRow>();
    /// <summary>Whether msdb answered with a multi-server job's target servers: rows with no instance_id.</summary>
    internal static bool Distributed(AgentResult result) => result.Rows.Any(row => result.Value(row, "instance_id") is null or DBNull);

    internal static AgentHistoryRow? Row(AgentResult result, object?[] row) => result.Value(row, "instance_id") is null or DBNull || result.Value(row, "step_id") is null or DBNull ? null : new(
        Convert.ToInt32(result.Value(row, "instance_id"), CultureInfo.InvariantCulture), (Guid)result.Value(row, "job_id")!, Convert.ToInt32(result.Value(row, "step_id"), CultureInfo.InvariantCulture),
        result.Value(row, "step_name") as string, Int(result.Value(row, "sql_message_id")), Int(result.Value(row, "sql_severity")), result.Value(row, "message") as string,
        Convert.ToInt32(result.Value(row, "run_status"), CultureInfo.InvariantCulture), AgentJobsReader.When(Int(result.Value(row, "run_date")), Int(result.Value(row, "run_time"))),
        Int(result.Value(row, "run_duration")), Int(result.Value(row, "retries_attempted")));

    private static object? NoValues(AgentStatement statement, AgentParameter parameter) => null;
    private static int? Int(object? value) => value is null or DBNull ? null : Convert.ToInt32(value, CultureInfo.InvariantCulture);
    private static long? Long(object? value) => value is null or DBNull ? null : Convert.ToInt64(value, CultureInfo.InvariantCulture);
    private static LiveCell Time(DateTime? value) => value is { } time ? LiveCell.DateTime2(time, 0) : LiveCell.Null;
    private static string? Label(IReadOnlyDictionary<int, string> labels, int code) => labels.TryGetValue(code, out var label) ? label : null;
    private static LiveProbeError Error(AgentReadError error) => LiveErrors.Create(ListProbe, error.Code, error.Message, error.Number == 0 ? null : error.Number);
}
