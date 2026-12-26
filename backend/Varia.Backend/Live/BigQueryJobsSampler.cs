using Varia.Backend.BigQuery;
using Varia.Backend.Results;

namespace Varia.Backend.Live;

/// <summary>
/// bigquery.jobs (docs/bigquery.md, Job History): a BigQuery connection's jobs, read through BigQuery's REST API by
/// <see cref="BigQueryService"/>, never by SQL. A view holds every top-level job of its scope and range, unfiltered, up to
/// <see cref="BigQueryJobHistory.MaxJobs"/> (the newest stay): the state, type, statement and Started from Varia filters only
/// choose which held jobs are written, so changing them writes at once and lists nothing again. A new listing (the first sample,
/// a new scope or range) reads the range in slices of <see cref="BigQueryJobHistory.SliceMs"/>, newest first, up to
/// <see cref="BigQueryJobHistory.Slices"/> at once once a page has landed, page by page with each page's token kept, and writes
/// what it holds after each sample; a wider live range lists only the part it adds. Once the newest slice is whole, each sample
/// also asks for jobs created since a minute before the newest one held, for the open jobs (stateFilter pending and running,
/// without the query text), and, for each held open job missing from that answer, its final state (jobs.get without the query
/// text, or one stateFilter=done listing of its creation millisecond where jobs.get is not allowed). A DONE job never changes,
/// so it is never read again. In All users a minimal My jobs listing marks the principal's own jobs. A sample stops at its
/// budget or <see cref="BigQueryJobHistory.ResponseBytes"/> of answers and goes on from there at the next one, which comes at
/// once while the range is loading (<see cref="Hurry"/>), at the asked interval while a job is open, else at the catalogue's
/// idleIntervalMs (<see cref="IsIdle"/>). New args stop the sample under way, which writes under them at once. Every table goes
/// through the live table writers (LiveTables.cs).
/// </summary>
internal sealed class BigQueryJobsSampler : ILiveSampler
{
    public const string Source = "bigquery.jobs";
    public const string Probe = "bigquery.jobs.list";
    /// <summary>jobs.get calls one sample makes for open jobs that finished; the rest wait for the next sample.</summary>
    internal const int FinishedReads = 32;
    private readonly BigQueryService service;
    private readonly string connectionId;
    private readonly LiveTableSet tables;
    private readonly Lock gate = new();
    private BigQueryJobHistoryArgs pending;
    private BigQueryJobHistoryArgs activeArgs;
    private View view;
    /// <summary>The running sample's stop for new args (under <see cref="gate"/>): Apply cancels it.</summary>
    private CancellationTokenSource? superseding;
    /// <summary>Mirrored under <see cref="gate"/> so ApplyArgs/CanRecomputeProbe can classify without racing SampleAsync.</summary>
    private bool landed;
    private bool lastFailed;
    /// <summary>Whether the cancellation of <see cref="superseding"/> was for a pure in-memory filter change.</summary>
    private bool cancelForFilterOnly;
    /// <summary>The last sample left nothing open and nothing to load (read by the subscription after the sample).</summary>
    private volatile bool idle;
    /// <summary>The last sample should be followed at once: the range is still loading and the sample made progress, or new args
    /// stopped it.</summary>
    private volatile bool hurry;
    /// <summary>Answers read so far, and the samples in a row the budget cut before any answer landed (a stalled network, rate
    /// limits retried until the budget ran out): after <see cref="StallsBeforeTimeout"/> the probe fails with TIMEOUT rather than
    /// say "still loading" for ever.</summary>
    private long answers;
    private int stalls;
    /// <summary>The last sample failed: the next lists again (its retry keeps the back-off) rather than write filters alone.</summary>
    private bool failed;
    /// <summary>Jobs a page asks for: a quarter after each stalled sample (a page too slow for the time budget, as long query
    /// texts on a slow link make it, would otherwise never land), doubling back after each sample that finished.</summary>
    private int pageSize = BigQueryJobHistory.PageJobs;
    /// <summary>Listing requests in flight that were sent in the sample's first quarter before any page of their listing landed this
    /// sample: if the budget's cancellation cuts one, that listing made no progress in most of the budget, whatever other listings
    /// read, and the page size shrinks. One sent later had less time than a page may need, so its cut says nothing.</summary>
    private int stuck;
    /// <summary>The end of the running sample's first quarter (<see cref="Environment.TickCount64"/>).</summary>
    private long early;
    internal const int StallsBeforeTimeout = 3;
    /// <summary>The last rate-limit refusal the running sample's reads retried (429, or rateLimitExceeded): a sample the budget cut
    /// before any answer landed, after one, fails with QUOTA at once rather than say "still loading" and later TIMEOUT.</summary>
    private Exception? throttled;
    private void Throttled(Exception error) => Volatile.Write(ref throttled, error);

    /// <summary>One slice of the range a listing reads: its creation window (Max null: up to now), the page to go on from, whether
    /// it is whole, and the oldest creation time it has read (its progress, newest first).</summary>
    private sealed class Slice(long min, long? max, long top)
    {
        public long Min { get; set; } = min;
        public long? Max { get; } = max;
        public string? Token { get; set; }
        public bool Done { get; set; }
        public bool Taken { get; set; }
        public long Reached { get; set; } = max ?? top;
        public HistoryListing Listing(bool allUsers) => new(allUsers, Min, Max);
    }

    /// <summary>What one listing holds: the top-level jobs by id (every one of the range, filters or not), which are the
    /// principal's (All users), the slices still to read, the newest creation time held, and the children of expanded scripts.</summary>
    private sealed class View(BigQueryJobHistoryArgs args)
    {
        public BigQueryJobHistoryArgs Args { get; set; } = args;
        public Dictionary<string, HistoryJob> Held { get; } = new(StringComparer.Ordinal);
        public HashSet<string> Mine { get; } = new(StringComparer.Ordinal);
        /// <summary>Jobs a My jobs listing has already been asked about (All users), so each is classified once.</summary>
        public HashSet<string> Classified { get; } = new(StringComparer.Ordinal);
        /// <summary>The range's slices, newest first; the oldest creation time they cover.</summary>
        public List<Slice> Slices { get; } = [];
        public long RangeMin { get; set; } = long.MaxValue;
        /// <summary>A page of this view has landed: its slices may be read several at once.</summary>
        public bool Landed { get; set; }
        /// <summary>Where the pinned jobs' reads start this sample, so a large answer early in the list cannot starve a later job.</summary>
        public int PinnedStart { get; set; }
        /// <summary>The newest creation time the newest slice has read so far; it becomes <see cref="Newest"/> once that slice is
        /// whole, and later the newest a whole refresh listing read, so a refresh stopped after its first page lists its later
        /// pages again rather than leave a gap.</summary>
        public long Candidate { get; set; } = -1;
        /// <summary>A refresh listing the budget stopped, and where it goes on next time.</summary>
        public HistoryListing? Since { get; set; }
        public string? SinceToken { get; set; }
        /// <summary>The unreachable locations the listings under way have reported (they replace the last whole listing's).</summary>
        public SortedSet<string> Reporting { get; } = new(StringComparer.Ordinal);
        /// <summary>All users: a My jobs listing the budget stopped while classifying, and where it goes on next time.</summary>
        public HistoryListing? Classifying { get; set; }
        public string? ClassifyToken { get; set; }
        /// <summary>The open jobs' listing under way (FinishedAsync), resumed from its page next time: the jobs it was asked
        /// about, those it has listed so far, and the locations it could not read. Missing jobs count as finished only once it is whole.</summary>
        public HistoryListing? Open { get; set; }
        public string? OpenToken { get; set; }
        public HashSet<string> OpenIds { get; } = new(StringComparer.Ordinal);
        public HashSet<string> OpenSeen { get; } = new(StringComparer.Ordinal);
        public HashSet<string> OpenUnreachable { get; } = new(StringComparer.OrdinalIgnoreCase);
        /// <summary>The jobs the window under way classifies: those held when it began, since an earlier page went by before a
        /// job listed later was held.</summary>
        public HashSet<string>? ClassifyIds { get; set; }
        /// <summary>The range holds more jobs than the view keeps: the oldest were dropped, the newest of them created at Cutoff.</summary>
        public bool More { get; set; }
        public long? Cutoff { get; set; }
        /// <summary>The most jobs a page may ask for in this view: half a page size whose answer passed what was left of the bytes,
        /// so the samples after do not grow back into it.</summary>
        public int PageCeiling { get; set; } = BigQueryJobHistory.PageJobs;
        public long Newest { get; set; } = -1;
        public SortedSet<string> Unreachable { get; } = new(StringComparer.Ordinal);
        public bool AllUsersDenied { get; set; }
        /// <summary>jobs.get on another user's job was refused: finished jobs of others are read by a done listing instead.</summary>
        public bool GetDenied { get; set; }
        public Dictionary<string, (List<HistoryJob> Items, bool More)> Children { get; } = new(StringComparer.Ordinal);
        /// <summary>Pinned jobs BigQuery no longer has (or never had), left out without asking again.</summary>
        public HashSet<string> Missing { get; } = new(StringComparer.Ordinal);
        public bool Loaded => Slices.All(slice => slice.Done);
        public bool NewestDone => Slices.Count == 0 || Slices[0].Done;
    }

    public BigQueryJobsSampler(BigQueryService service, ResultStore store, string subscriptionId, string connectionId, BigQueryJobHistoryArgs? args, LiveLimitsJson limits)
    {
        this.service = service;
        this.connectionId = connectionId;
        tables = new LiveTableSet(store, subscriptionId, limits);
        pending = activeArgs = args ?? new BigQueryJobHistoryArgs("mine");
        view = new(pending);
    }

    public int? PeriodMs => null;
    public bool Ended => false;
    public bool HasRates => false;
    public bool IsIdle(string probe) => idle;
    public bool Hurry(string probe) => hurry;

    private bool CanRecomputeArgsLocked(BigQueryJobHistoryArgs next)
    {
        if (!landed || lastFailed || !next.SameListing(activeArgs)) return false;
        var currentExpand = activeArgs.Expand?.Select(job => job.JobId).ToHashSet(StringComparer.Ordinal);
        return (next.Expand ?? []).All(job => currentExpand is not null && currentExpand.Contains(job.JobId));
    }

    public bool CanRecomputeProbe(string probe)
    {
        if (probe != Probe) return false;
        lock (gate) return landed && !lastFailed;
    }

    public IReadOnlyCollection<string> Recomputes(object value)
    {
        lock (gate) return CanRecomputeArgsLocked((BigQueryJobHistoryArgs)value) ? [Probe] : [];
    }

    public IReadOnlyCollection<string>? Rereads(object value)
    {
        lock (gate) return CanRecomputeArgsLocked((BigQueryJobHistoryArgs)value) ? [] : [Probe];
    }

    /// <summary>Atomically classifies new args as in-memory recompute vs. REST refresh and commits them.</summary>
    public LiveArgsPlan ApplyArgs(object value)
    {
        var next = (BigQueryJobHistoryArgs)value;
        bool canRecompute;
        lock (gate)
        {
            canRecompute = CanRecomputeArgsLocked(next);
            pending = next;
            cancelForFilterOnly = canRecompute;
            // Off the update's lock: the cancellation's callbacks end HTTP requests.
            if (superseding is { } running) _ = running.CancelAsync();
        }
        return canRecompute ? new([Probe], []) : new([], [Probe]);
    }

    /// <summary>New args: the sample under way stops (its pages so far are kept) and writes under them.</summary>
    public void Apply(object value)
    {
        var next = (BigQueryJobHistoryArgs)value;
        lock (gate)
        {
            cancelForFilterOnly = CanRecomputeArgsLocked(next);
            pending = next;
            // Off the update's lock: the cancellation's callbacks end HTTP requests.
            if (superseding is { } running) _ = running.CancelAsync();
        }
    }

    /// <summary>Rebuilds the jobs snapshot in memory from held jobs when only filters, prices, text search or collapsed
    /// scripts changed (zero REST calls; works while paused or load-guarded).</summary>
    public LiveSampleBatch Recompute(IReadOnlyList<(LiveDue Due, bool Resort)> probes, bool beginTick = true)
    {
        BigQueryJobHistoryArgs args;
        lock (gate)
        {
            args = pending;
            if (!view.Landed || failed || !CanRecomputeArgsLocked(args))
                return new([], [], Unrecomputed: [.. probes.Where(entry => entry.Due.Probe.Spec.Id == Probe).Select(entry => entry.Due.Probe.Spec.Id)]);
        }
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Retarget(args, now);
        lock (gate) activeArgs = view.Args;
        if (beginTick) tables.BeginTick();
        var samples = new List<LiveSample>();
        var errors = new List<LiveProbeError>();
        foreach (var (item, _) in probes)
        {
            if (item.Probe.Spec.Id != Probe) continue;
            var rows = Rows(view, now);
            var write = tables.Snapshot(item.Probe.Spec, 0).Write(rows, new(item.Sort, item.Filter, null, item.Tracks.GetValueOrDefault(0), Refiltered: true));
            // Resorted samples must carry only snapshot tables (no status/metrics) per main's live.tick schema.
            if (write.Sample is { } table) samples.Add(new LiveSample(Probe, 0, item.EffectiveIntervalMs, Tables: [table], Resorted: true));
            if (write.Budget) errors.Add(LiveErrors.Create(Probe, "BUDGET", LiveErrors.BudgetMessage) with { Tables = [0] });
        }
        return new(samples, errors);
    }

    public Task<LiveOpening> OpenAsync(IReadOnlyList<LiveProbeState> probes, IReadOnlyList<LiveCursor> resume, CancellationToken token) =>
        Task.FromResult(new LiveOpening([.. probes.Select(probe => new LiveOpenedProbe(probe.Spec.Id, probe.IntervalMs, probe.Spec.IntervalMs.Min, probe.Spec.IntervalMs.Max, "ok"))]));

    /// <summary>The view under new args: the same listing keeps everything (filters only change what is written); a wider live
    /// range of the same scope keeps what it holds and lists the slices it adds; anything else lists from scratch.</summary>
    private void Retarget(BigQueryJobHistoryArgs args, long now)
    {
        if (args.SameListing(view.Args)) { view.Args = args; return; }
        var widening = args.Scope == view.Args.Scope && args.Pinned is null && view.Args.Pinned is null && args.From is null && view.Args.From is null && !view.AllUsersDenied;
        if (!widening) { view = new(args); return; }
        view.Args = args;
        var (min, _) = Range(args, now);
        if (view.RangeMin == long.MaxValue) return;
        if (min < view.RangeMin)
        {
            AddSlices(view, min, view.RangeMin, now);
            view.RangeMin = min;
        }
        // Narrower: what it leaves out goes now, so rows written at once are already the new range's.
        else Slide(view, min);
    }

    /// <summary>The slices of [<paramref name="min"/>, <paramref name="max"/>] (null: up to now), newest first, each at most a slice long.</summary>
    private static void AddSlices(View state, long min, long? max, long now)
    {
        var top = max ?? now;
        var end = top;
        var first = true;
        do
        {
            var start = Math.Max(min, end - BigQueryJobHistory.SliceMs);
            state.Slices.Add(new Slice(start, first ? max : end, top));
            (first, end) = (false, start);
        }
        while (end > min);
    }

    public async Task<LiveSampleBatch> SampleAsync(IReadOnlyList<LiveDue> due, CancellationToken token)
    {
        BigQueryJobHistoryArgs args;
        // Not disposed: Apply may still be cancelling it as the sample ends, and it holds no timer.
        var stop = new CancellationTokenSource();
        lock (gate)
        {
            args = pending;
            superseding = stop;
            cancelForFilterOnly = false;
        }
        try
        {
            // Filters alone changed on a view that has rows: they are written now, before any listing, without hurrying a
            // redundant REST refresh when the range is already loaded.
            // Not after a failure (the retry must reach BigQuery, so the back-off holds), nor for a newly expanded script, whose
            // statements are read by the refresh.
            var expanded = view.Args.Expand?.Select(job => job.JobId).ToHashSet(StringComparer.Ordinal) ?? [];
            var quick = view.Landed && !failed && !ReferenceEquals(args, view.Args) && args.SameListing(view.Args) && (args.Expand ?? []).All(job => expanded.Contains(job.JobId));
            Retarget(args, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            lock (gate) { activeArgs = view.Args; landed = view.Landed; }
            tables.BeginTick();
            var samples = new List<LiveSample>();
            var errors = new List<LiveProbeError>();
            foreach (var item in due)
            {
                if (item.Probe.Spec.Id != Probe) continue;
                var started = Environment.TickCount64;
                var connection = service.Find(connectionId) ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
                using var lease = connection.Lease() ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
                using var budget = CancellationTokenSource.CreateLinkedTokenSource(token, stop.Token);
                budget.CancelAfter(Math.Max(1000, item.BudgetMs));
                var loading = false;
                var superseded = false;
                LiveProbeError? failure = null;
                var answered = Interlocked.Read(ref answers);
                stuck = 0;
                throttled = null;
                try
                {
                    if (quick) loading = !view.Loaded;
                    else
                    {
                        loading = !await RefreshAsync(connection, view, item.BudgetMs, budget.Token);
                        stalls = 0;
                        pageSize = Math.Min(view.PageCeiling, pageSize * 2);
                    }
                }
                catch (OperationCanceledException) when (!token.IsCancellationRequested && stop.IsCancellationRequested)
                {
                    // New args: what was read is kept (each page's token is saved as it lands); the rows are written under them now.
                    loading = superseded = true;
                }
                catch (OperationCanceledException) when (!token.IsCancellationRequested)
                {
                    loading = true;
                    var progressed = Interlocked.Read(ref answers) != answered;
                    if (!progressed && Volatile.Read(ref throttled) is { } limited)
                    {
                        // The client's retries absorbed BigQuery's rate limit until the budget ran out: say so, and fail, so the
                        // schedule backs off. A refusal says nothing about the page size, so it is kept; BigQuery did answer, so the
                        // run of stalls ends.
                        failure = Failure(limited, connection.Options.Project);
                        stalls = 0;
                    }
                    else
                    {
                        // Every stalled sample past the threshold fails, so the schedule's back-off grows; an answer starts the count again.
                        stalls = progressed ? 0 : stalls + 1;
                        // Also when another listing answered first: the cut one is stuck.
                        if (stalls > 0 || Volatile.Read(ref stuck) > 0) pageSize = Math.Max(1, pageSize / 4);
                    }
                    if (failure is null && stalls >= StallsBeforeTimeout)
                    {
                        failure = LiveErrors.Create(Probe, "TIMEOUT", "BigQuery did not answer the job listing within the refresh's time budget, several times in a row.");
                    }
                }
                catch (Exception error) when (!token.IsCancellationRequested && error is not OperationCanceledException)
                {
                    failure = Failure(error, connection.Options.Project);
                    // A refusal BigQuery sent (a Google API answer, not a lost transport) ends a run of stalls too.
                    if (error is Google.GoogleApiException) stalls = 0;
                }
                failed = failure is not null;
                if (failure is not null)
                {
                    lock (gate) { lastFailed = true; landed = view.Landed; }
                    errors.Add(failure);
                    idle = hurry = false;
                    continue;
                }
                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var filterOnlyCancel = false;
                if (superseded)
                {
                    lock (gate) { args = pending; filterOnlyCancel = cancelForFilterOnly; }
                    Retarget(args, now);
                    if (filterOnlyCancel) loading = !view.Loaded;
                }
                lock (gate) { activeArgs = view.Args; landed = view.Landed; lastFailed = false; }
                var rows = Rows(view, now);
                // Idle only once nothing followed is open; the status line counts what the filters show.
                idle = !loading && !view.Held.Values.Any(job => job.Open) && view.Children.Values.All(children => !children.Items.Any(child => child.Open));
                // Back to back while the range loads (when progress was made or quick-filtered mid-load), or when superseded by a
                // new listing/expand; never hurry a redundant REST refresh for a filter-only change on a loaded range.
                hurry = superseded && (!filterOnlyCancel || !view.Loaded)
                    || !view.Loaded && (quick || loading && Interlocked.Read(ref answers) != answered);
                var status = StatusOf(view, loading || !view.Loaded, now);
                var write = tables.Snapshot(item.Probe.Spec, 0).Write(rows, new(item.Sort, item.Filter, null, item.Tracks.GetValueOrDefault(0), Refiltered: quick || superseded));
                var cost = (int)Math.Min(int.MaxValue, Environment.TickCount64 - started);
                samples.Add(new LiveSample(Probe, cost, item.Probe.IntervalMs, item.ElapsedMs, item.Gap, item.Skipped, null, write.Sample is { } table ? [table] : null, null, status));
                if (write.Budget)
                {
                    errors.Add(LiveErrors.Create(Probe, "BUDGET", LiveErrors.BudgetMessage) with { Tables = [0] });
                    // The write is what failed: the next keeps the budget's retry interval rather than follow at once.
                    hurry = false;
                }
            }
            return new LiveSampleBatch(samples, errors);
        }
        finally
        {
            lock (gate) superseding = null;
        }
    }

    private static List<LiveStatus> StatusOf(View state, bool loading, long now)
    {
        var shown = state.Held.Values.Where(job => Shown(state.Args, job)).ToList();
        var open = shown.Count(job => job.Open);
        var unreachable = string.Join(", ", state.Unreachable);
        var (progress, reached) = Progress(state, now);
        return
        [
            new("held", shown.Count), new("more", state.More ? 1 : 0), new("loading", loading ? 1 : 0),
            new("unreachable", unreachable.Length <= 128 ? unreachable : unreachable[..127] + "…"), new("open", open), new("allUsersDenied", state.AllUsersDenied ? 1 : 0),
            new("progress", progress), new("reached", reached)
        ];
    }

    /// <summary>How much of the range is loaded (0 to 100, by creation time) and the creation time back to which every job is
    /// (epoch ms; the range's start once whole). A pinned view is whole once its jobs are read.</summary>
    private static (int Progress, long Reached) Progress(View state, long now)
    {
        if (state.Slices.Count == 0) return (100, state.RangeMin == long.MaxValue ? 0 : state.RangeMin);
        var top = state.Slices[0].Max ?? now;
        var span = Math.Max(1, top - state.RangeMin);
        long left = 0;
        foreach (var slice in state.Slices) if (!slice.Done) left += Math.Max(0, Math.Min(slice.Reached, slice.Max ?? now) - slice.Min);
        var reached = top;
        foreach (var slice in state.Slices)
        {
            if (!slice.Done) { reached = Math.Min(reached, slice.Reached); break; }
            reached = Math.Min(reached, slice.Min);
        }
        return ((int)Math.Clamp(100 - left * 100 / span, 0, 100), reached);
    }

    /// <summary>A failure as the probe's error: BigQuery's refusals by their codes (AUTH_EXPIRED, PERMISSION_DENIED, QUOTA,
    /// API_DISABLED, NOT_FOUND, TIMEOUT, CONNECTION_LOST), anything else as a failed read with its message.</summary>
    static LiveProbeError Failure(Exception error, string project)
    {
        var mapped = BigQueryErrors.Map(error, project, "bigquery.jobs.list");
        var request = mapped as RequestException ?? new RequestException("BACKEND_ERROR", "BigQuery could not list the jobs.");
        var code = request.Code switch
        {
            "AUTH_EXPIRED" or "AUTH_KEY_FILE" => "AUTH_EXPIRED",
            "AUTH_IDENTITY" => "AUTH_IDENTITY",
            "PERMISSION_DENIED" or "QUOTA" or "API_DISABLED" or "NOT_FOUND" or "TIMEOUT" or "CONNECTION_LOST" => request.Code,
            _ => "SQL_ERROR"
        };
        return LiveErrors.Create(Probe, code, request.Message);
    }

    /// <summary>One sample's reads; false when the budget stopped a listing before it was whole (it goes on next time).</summary>
    private async Task<bool> RefreshAsync(BigQueryConnection connection, View state, int budgetMs, CancellationToken token)
    {
        long bytes = BigQueryJobHistory.ResponseBytes;
        // Every loop asks Left() before its next request: past three quarters of the time budget it answers 0, so a listing stops
        // between pages. Each listing saves its page token as each page lands, so the budget's cancellation, the backstop, loses
        // only the request it cut. A new view's first sample stops sooner, so its first rows show at once.
        var fresh = !state.Landed && state.Held.Count == 0;
        var deadline = Environment.TickCount64 + Math.Max(1000, budgetMs) * (fresh ? 1 : 3) / 4;
        early = Environment.TickCount64 + Math.Max(1000, budgetMs) / 4;
        int Left() => Environment.TickCount64 >= deadline ? 0 : (int)Math.Clamp(Interlocked.Read(ref bytes), 0, int.MaxValue);
        void Spend(long spent) { Interlocked.Add(ref bytes, -spent); Interlocked.Increment(ref answers); }
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var args = state.Args;
        var (min, max) = Range(args, now);
        if (args.Pinned is { } pinned)
        {
            var whole = await PinnedAsync(connection, state, pinned, token, Left, Spend);
            if (!whole) return false;
        }
        else if (args.AllUsers && state.AllUsersDenied)
        {
            // BigQuery refused All users: nothing to list until the renderer turns the toggle off (new args).
            return true;
        }
        else
        {
            if (state.RangeMin == long.MaxValue)
            {
                AddSlices(state, min, max, now);
                state.RangeMin = min;
            }
            Slide(state, min);
            var listing = new HistoryListing(args.AllUsers, min, max);
            var whole = true;
            try
            {
                // An open jobs' listing under way goes on first, so a listing that fills each sample does not leave it behind for ever.
                // A slice that became whole this sample read its jobs just now: they are refreshed and followed from the next one.
                var opening = state.Open is not null;
                var (loaded, newest) = (state.Loaded, state.NewestDone);
                if (opening && !await FinishedAsync(connection, state, listing, token, Left, Spend)) whole = false;
                if (!await SlicesAsync(connection, state, token, Left, Spend)) whole = false;
                if (newest)
                {
                    // A stopped refresh goes on from its page with its own window; a new one starts at the newest job read whole.
                    state.Since ??= listing with { MinCreated = Math.Max(min, state.Newest - BigQueryJobHistory.OverlapMs) };
                    var done = await ListAsync(connection, state, state.Since, state.SinceToken, next => state.SinceToken = next, token, Left, Spend);
                    if (done)
                    {
                        (state.Since, state.SinceToken) = (null, null);
                        Whole(state);
                    }
                    else whole = false;
                }
                if (!opening && (loaded || !state.Loaded) && !await FinishedAsync(connection, state, listing, token, Left, Spend)) whole = false;
            }
            finally { Trim(state); }
            if (args.AllUsers && !state.AllUsersDenied && !await ClassifyAsync(connection, state, token, Left, Spend)) whole = false;
            return await ExpandAsync(connection, state, token, Left, Spend) && whole && state.Loaded;
        }
        return await ExpandAsync(connection, state, token, Left, Spend);
    }

    /// <summary>What leaves the range as it slides (Last hour and the rest are counted back from now), or as it narrows, leaves the
    /// view: its jobs and the slices that held only them.</summary>
    private static void Slide(View state, long min)
    {
        if (min <= state.RangeMin) return;
        state.RangeMin = min;
        // Every job the safety bound dropped is now outside the range: what is left is whole.
        if (state.Cutoff is { } cutoff && cutoff < min) (state.More, state.Cutoff) = (false, null);
        foreach (var old in state.Held.Values.Where(job => job.Created is { } created && created < min).Select(job => job.Id).ToList()) Drop(state, old);
        state.Slices.RemoveAll(slice => slice.Max is { } end && end < min && !slice.Taken);
        foreach (var slice in state.Slices) if (slice.Min < min && !slice.Taken && slice.Token is null) slice.Min = min;
    }

    private static void Drop(View state, string id)
    {
        state.Held.Remove(id);
        state.Children.Remove(id);
    }

    /// <summary>The range's slices: one at a time until a page of this view has landed, then up to
    /// <see cref="BigQueryJobHistory.Slices"/> at once, each worker taking the newest slice not yet whole. Whether every slice is
    /// whole.</summary>
    private async Task<bool> SlicesAsync(BigQueryConnection connection, View state, CancellationToken token, Func<int> left, Action<long> spend)
    {
        if (state.Loaded) return true;
        var workers = state.Landed ? BigQueryJobHistory.Slices : 1;
        Slice? Next()
        {
            lock (state)
            {
                var slice = state.Slices.FirstOrDefault(slice => !slice.Done && !slice.Taken);
                if (slice is not null) slice.Taken = true;
                return slice;
            }
        }
        async Task Work()
        {
            while (left() > 0 && Next() is { } slice)
            {
                try
                {
                    var newest = ReferenceEquals(slice, state.Slices[0]);
                    var done = await ListAsync(connection, state, slice.Listing(state.Args.AllUsers), slice.Token, next => slice.Token = next, token, left, spend, slice);
                    lock (state)
                    {
                        if (done) slice.Done = true;
                        // The newest slice whole: refreshes list from its newest job (from its start when it held none, so a
                        // quiet day does not make each refresh list the whole range again).
                        if (done && newest)
                        {
                            state.Candidate = Math.Max(state.Candidate, slice.Min);
                            Whole(state);
                        }
                    }
                    if (!done) return;
                }
                finally { slice.Taken = false; }
            }
        }
        await Task.WhenAll(Enumerable.Range(0, workers).Select(_ => Work()));
        return state.Loaded;
    }

    /// <summary>The range's creation window in epoch ms: hours back from now, or a custom from and to kept within BigQuery's
    /// retention.</summary>
    internal static (long Min, long? Max) Range(BigQueryJobHistoryArgs args, long now)
    {
        var oldest = now - BigQueryJobHistory.RetentionMs;
        if (args.From is { } from && args.To is { } to) return (Math.Max(from, oldest), Math.Max(to, oldest));
        return (Math.Max(now - (args.Hours ?? 24) * 3_600_000L, oldest), null);
    }

    /// <summary>Whether a job passes the type, statement and Started from Varia filters (the state filter applies with them as rows
    /// are written).</summary>
    internal static bool Passes(BigQueryJobHistoryArgs args, HistoryJob job) =>
        (args.Types is not { } types || types.Contains(job.Type, StringComparer.Ordinal))
        && (args.Statements is not { } statements || job.Statement is { } statement && statements.Contains(statement, StringComparer.Ordinal))
        && (args.Varia is not true || job.Varia);

    /// <summary>Pages of a listing merged into the view. Returns whether it read to the end; <paramref name="save"/> gets the token
    /// to go on from as each page lands. A slice's listing moves its progress and stops once the jobs it reaches are older than
    /// the view keeps.</summary>
    private async Task<bool> ListAsync(BigQueryConnection connection, View state, HistoryListing listing, string? pageToken, Action<string?> save, CancellationToken token,
        Func<int> left, Action<long> spend, Slice? slice = null)
    {
        var size = pageSize;
        var landed = false;
        // A slice's listing, and the refresh's, end once they reach jobs older than the view keeps (the safety bound) or older than
        // the range (a slice or refresh that began before the range narrowed goes on from its page with its old window).
        var bounded = slice is not null || ReferenceEquals(listing, state.Since);
        while (true)
        {
            token.ThrowIfCancellationRequested();
            if (left() <= 0) return false;
            HistoryPage? page;
            var early = !landed && Environment.TickCount64 < this.early;
            if (early) Interlocked.Increment(ref stuck);
            try { page = await ListPageAsync(connection, state, listing, pageToken, size, left(), token); }
            catch (BigQueryOverLimit)
            {
                if (early) Interlocked.Decrement(ref stuck);
                // A page larger than a whole job's answer could be: kept for the samples after (doubling back as they finish, up to half
                // this size), so each does not download the large page again. One that only passed what was left of the bytes is not.
                if (size > 1 && left() >= BigQueryJobHistory.JobBytes)
                {
                    lock (state) state.PageCeiling = Math.Max(1, Math.Min(state.PageCeiling, size / 2));
                    size = pageSize = Math.Max(1, size / 4);
                    continue;
                }
                return false;
            }
            if (early) Interlocked.Decrement(ref stuck);
            landed = true;
            if (page is null) return true;
            spend(page.Bytes);
            lock (state)
            {
                state.Landed = true;
                foreach (var place in page.Unreachable) state.Reporting.Add(place);
                var oldest = long.MaxValue;
                foreach (var job in page.Items)
                {
                    if (job.Parent is not null) continue;
                    // Every top-level job of the newest window moves the watermark.
                    if ((slice is null || ReferenceEquals(slice, state.Slices[0])) && job.Created is { } created && created > state.Candidate) state.Candidate = created;
                    if (job.Created is { } at)
                    {
                        oldest = Math.Min(oldest, at);
                        if (slice is not null) slice.Reached = Math.Min(slice.Reached, at);
                        if (bounded && at < state.RangeMin) continue;
                    }
                    Merge(state, job);
                }
                Trim(state);
                if (page.Next is not null && bounded && (oldest < state.RangeMin || state.Cutoff is { } cutoff && oldest <= cutoff))
                {
                    // What this listing would read next is older than the jobs the view keeps.
                    save(null);
                    return true;
                }
            }
            pageToken = page.Next;
            save(pageToken);
            if (pageToken is null) return true;
        }
    }

    /// <summary>A listing read to its end: its newest job and its unreachable locations stand.</summary>
    private static void Whole(View state)
    {
        state.Newest = Math.Max(state.Newest, state.Candidate);
        state.Unreachable.Clear();
        state.Unreachable.UnionWith(state.Reporting);
        state.Reporting.Clear();
    }

    /// <summary>One page; a refused All users listing (PERMISSION_DENIED) marks the view denied and answers null (an empty list),
    /// so the renderer turns the toggle off and says why. A VPC Service Controls refusal is no missing permission: it fails the read.</summary>
    private async Task<HistoryPage?> ListPageAsync(BigQueryConnection connection, View state, HistoryListing listing, string? pageToken, int size, int limit, CancellationToken token)
    {
        try { return await service.ListHistoryAsync(connection, listing, pageToken, size, limit, token, Throttled); }
        catch (Exception error) when (listing.AllUsers && !token.IsCancellationRequested && error is not BigQueryOverLimit
            && BigQueryErrors.Map(error, connection.Options.Project) is RequestException { Code: "PERMISSION_DENIED" } denied && !BigQueryErrors.IsPerimeter(denied))
        {
            lock (state)
            {
                state.AllUsersDenied = true;
                state.Held.Clear();
                foreach (var slice in state.Slices) slice.Done = true;
            }
            return null;
        }
    }

    /// <summary>A listed top-level job into the view, whatever the filters say. A finished job never opens again (an older answer,
    /// as the refresh's overlap gives, does not undo what jobs.get read), and an answer without the query text (the reads that
    /// follow a held job) keeps the SQL already read.</summary>
    private static void Merge(View state, HistoryJob job)
    {
        if (job.Parent is not null) return;
        if (state.Held.TryGetValue(job.Id, out var held))
        {
            if (job.Open && !held.Open) return;
            if (job.Sql is null && !job.Hidden && held.Sql is not null) job = job with { Sql = held.Sql };
        }
        state.Held[job.Id] = job;
    }

    /// <summary>The safety bound: past <see cref="BigQueryJobHistory.MaxJobs"/> the oldest jobs go and the view says the range holds
    /// more; <see cref="View.Cutoff"/> is the newest creation time dropped, past which nothing needs listing.</summary>
    private static void Trim(View state)
    {
        if (state.Held.Count > BigQueryJobHistory.MaxJobs)
        {
            var dropped = state.Held.Values.OrderByDescending(job => job.Created ?? 0).ThenBy(job => job.Id, StringComparer.Ordinal).Skip(BigQueryJobHistory.MaxJobs).ToList();
            foreach (var job in dropped) Drop(state, job.Id);
            state.More = true;
            state.Cutoff = Math.Max(state.Cutoff ?? 0, dropped.Max(job => job.Created ?? 0));
        }
        // Slices older than every job kept need no reading.
        if (state.Cutoff is { } cutoff)
            foreach (var slice in state.Slices.Where(slice => !slice.Done && !slice.Taken && (slice.Max ?? long.MaxValue) <= cutoff)) slice.Done = true;
        // What the view no longer holds needs no classification kept (All users would otherwise remember every job it saw).
        if (state.Classified.Count > state.Held.Count) state.Classified.IntersectWith(state.Held.Keys);
        if (state.Mine.Count > state.Held.Count) state.Mine.IntersectWith(state.Held.Keys);
    }

    /// <summary>The open jobs: a pending and running listing without the query text updates them (their bytes and slot time move
    /// while they run), and those missing from it have finished since, read by jobs.get without the query text (the principal's
    /// own, and others' unless BigQuery refused that once) or by one done listing of each one's creation millisecond.</summary>
    private async Task<bool> FinishedAsync(BigQueryConnection connection, View state, HistoryListing listing, CancellationToken token, Func<int> left, Action<long> spend)
    {
        var held = state.Held.Values.Where(job => job.Open).ToList();
        if (held.Count == 0 && state.Open is null) return true;
        if (state.Open is null)
        {
            // Over the held open jobs' own window: an open job created before the oldest of them is new, and the refresh lists it.
            var start = listing.MinCreated ?? 0;
            var oldest = held.All(job => job.Created is not null) ? held.Min(job => job.Created!.Value) : start;
            state.Open = listing with { States = ["pending", "running"], MinCreated = Math.Max(start, oldest), Light = true };
            state.OpenIds.UnionWith(held.Select(job => job.Id));
        }
        var size = pageSize;
        var landed = false;
        while (true)
        {
            if (left() <= 0) return false;
            HistoryPage? page;
            var early = !landed && Environment.TickCount64 < this.early;
            if (early) Interlocked.Increment(ref stuck);
            try { page = await ListPageAsync(connection, state, state.Open, state.OpenToken, size, left(), token); }
            catch (BigQueryOverLimit)
            {
                if (early) Interlocked.Decrement(ref stuck);
                if (size > 1 && left() >= BigQueryJobHistory.JobBytes) { size = pageSize = Math.Max(1, size / 4); continue; }
                return false;
            }
            if (early) Interlocked.Decrement(ref stuck);
            landed = true;
            if (page is null) { EndOpen(state); return true; }
            spend(page.Bytes);
            lock (state)
            {
                state.OpenUnreachable.UnionWith(page.Unreachable);
                foreach (var job in page.Items)
                {
                    state.OpenSeen.Add(job.Id);
                    // Only jobs the view holds: the answer has no query text, and a new job comes from the refresh listing with it.
                    if (state.Held.ContainsKey(job.Id)) Merge(state, job);
                }
            }
            // Kept as each page lands, so a listing larger than one sample goes on from here rather than start again.
            state.OpenToken = page.Next;
            if (state.OpenToken is null) break;
        }
        // Missing from the whole answer is finished, unless its location could not be read: it stays open till the next listing.
        var finished = state.OpenIds.Where(id => !state.OpenSeen.Contains(id) && state.Held.TryGetValue(id, out var job) && job.Open
            && (job.Location is null || !state.OpenUnreachable.Contains(job.Location))).Select(id => state.Held[id]).ToList();
        EndOpen(state);
        if (finished.Count == 0) return true;
        var others = new List<HistoryJob>();
        var reads = 0;
        foreach (var job in finished)
        {
            var own = !state.Args.AllUsers || state.Mine.Contains(job.Id);
            if (!own && state.GetDenied) { others.Add(job); continue; }
            // The read's limit is what is left (a job without its details is small); an over-long answer stops it till next time.
            if (reads++ >= FinishedReads || left() <= 0) return false;
            var limit = Math.Min(left(), BigQueryJobHistory.JobBytes);
            try
            {
                var read = await service.ReadHistoryJobAsync(connection, job.Id, job.Location, limit, detail: false, token, Throttled, light: true);
                spend(read.Bytes);
                if (read.Job is { } done && done.Id == job.Id) lock (state) Merge(state, done);
            }
            catch (BigQueryOverLimit) when (limit < BigQueryJobHistory.JobBytes) { return false; }
            // Larger than a job's whole limit: its own done listing, which may take what is left of the sample, reads it.
            catch (BigQueryOverLimit) { others.Add(job); }
            // A VPC Service Controls refusal is no refused or missing job: it fails the sample with its own error.
            catch (Exception error) when (!token.IsCancellationRequested && BigQueryErrors.Map(error, connection.Options.Project) is RequestException { Code: var code } mapped
                && code is "PERMISSION_DENIED" or "NOT_FOUND" && !BigQueryErrors.IsPerimeter(mapped))
            {
                if (code == "NOT_FOUND") lock (state) Drop(state, job.Id);
                else if (own) throw;
                else { state.GetDenied = true; others.Add(job); }
            }
        }
        if (others.Count == 0) return true;
        // Others' jobs that finished, where jobs.get is refused: one done listing over their creation window.
        // Each one's own millisecond, so an old one is never starved behind the pages of every job that finished since.
        foreach (var other in others)
        {
            var window = listing with { States = ["done"], MinCreated = other.Created ?? 0, MaxCreated = (other.Created ?? 0) + 1, Light = true };
            string? pageToken = null;
            size = pageSize;
            while (true)
            {
                if (left() <= 0) return false;
                HistoryPage? page;
                try { page = await ListPageAsync(connection, state, window, pageToken, size, left(), token); }
                catch (BigQueryOverLimit)
                {
                    if (size > 1 && left() >= BigQueryJobHistory.JobBytes) { size = Math.Max(1, size / 4); continue; }
                    return false;
                }
                if (page is null) return true;
                spend(page.Bytes);
                if (page.Items.FirstOrDefault(job => job.Id == other.Id) is { } done) { lock (state) Merge(state, done); break; }
                pageToken = page.Next;
                if (pageToken is null) break;
            }
        }
        return true;
    }

    private static void EndOpen(View state)
    {
        (state.Open, state.OpenToken) = (null, null);
        state.OpenIds.Clear();
        state.OpenSeen.Clear();
        state.OpenUnreachable.Clear();
    }

    /// <summary>Which held jobs are the principal's, from minimal My jobs listings: All users lists the creation window of those
    /// not yet asked about, going on from its page next time when the budget stops it; pinned jobs (<paramref name="narrow"/>),
    /// which can be months apart, list each one's own millisecond rather than every job between them. Never an email
    /// comparison.</summary>
    private async Task<bool> ClassifyAsync(BigQueryConnection connection, View state, CancellationToken token, Func<int> left, Action<long> spend, bool narrow = false)
    {
        var unknown = state.Held.Values.Where(job => !state.Classified.Contains(job.Id) && job.Created is not null).ToList();
        if (unknown.Count == 0 && state.Classifying is null) return true;
        if (narrow)
        {
            foreach (var job in unknown)
            {
                if (!await MineAsync(connection, state, new HistoryListing(false, job.Created!.Value, job.Created.Value + 1, Minimal: true), null, _ => { }, token, left, spend)) return false;
                state.Classified.Add(job.Id);
            }
            return true;
        }
        if (state.Classifying is null)
        {
            state.Classifying = new HistoryListing(false, unknown.Min(job => job.Created!.Value), unknown.Max(job => job.Created!.Value) + 1, Minimal: true);
            state.ClassifyIds = [.. unknown.Select(job => job.Id)];
        }
        if (!await MineAsync(connection, state, state.Classifying, state.ClassifyToken, next => state.ClassifyToken = next, token, left, spend)) return false;
        // Only the jobs held when the window began: one listed since waits for the next window.
        state.Classified.UnionWith(state.ClassifyIds!.Where(state.Held.ContainsKey));
        (state.Classifying, state.ClassifyToken, state.ClassifyIds) = (null, null, null);
        return true;
    }

    /// <summary>Pages of a minimal My jobs listing, each held job marked the principal's; whether it read to the end, with
    /// <paramref name="save"/> getting the token to go on from as each page lands.</summary>
    private async Task<bool> MineAsync(BigQueryConnection connection, View state, HistoryListing listing, string? pageToken, Action<string?> save, CancellationToken token,
        Func<int> left, Action<long> spend)
    {
        while (true)
        {
            if (left() <= 0) return false;
            HistoryPage page;
            try { page = await service.ListHistoryAsync(connection, listing, pageToken, BigQueryJobHistory.PageJobs, left(), token, Throttled); }
            catch (BigQueryOverLimit) { return false; }
            spend(page.Bytes);
            foreach (var job in page.Items.Where(job => state.Held.ContainsKey(job.Id))) state.Mine.Add(job.Id);
            pageToken = page.Next;
            save(pageToken);
            if (pageToken is null) return true;
        }
    }

    /// <summary>Pinned jobs (a Messages link, records without a tab): each read with jobs.get whatever its age, again (without the
    /// query text) only while it is open, and marked the principal's by a minimal My jobs listing over their creation window.</summary>
    private async Task<bool> PinnedAsync(BigQueryConnection connection, View state, BigQueryJobReference[] pinned, CancellationToken token, Func<int> left, Action<long> spend)
    {
        var start = state.PinnedStart++ % pinned.Length;
        foreach (var reference in pinned.Skip(start).Concat(pinned.Take(start)))
        {
            var known = state.Held.TryGetValue(reference.JobId, out var held);
            if (state.Missing.Contains(reference.JobId) || known && !held!.Open) continue;
            if (left() <= 0) return false;
            var limit = Math.Min(left(), BigQueryJobHistory.JobBytes);
            try
            {
                var read = await service.ReadHistoryJobAsync(connection, reference.JobId, reference.Location, limit, detail: false, token, Throttled, light: known);
                spend(read.Bytes);
                // A pinned view shows its jobs whatever the other filters say.
                if (read.Job is { } job && job.Id == reference.JobId) state.Held[job.Id] = known && job.Sql is null && !job.Hidden ? job with { Sql = held!.Sql } : job;
                else state.Missing.Add(reference.JobId);
            }
            // Over what was left of this sample's budget: next time. Over a job's whole limit: it is never shown.
            catch (BigQueryOverLimit) when (limit < BigQueryJobHistory.JobBytes) { return false; }
            catch (BigQueryOverLimit) { state.Missing.Add(reference.JobId); }
            catch (Exception error) when (!token.IsCancellationRequested && BigQueryErrors.Map(error, connection.Options.Project) is RequestException { Code: "NOT_FOUND" or "PERMISSION_DENIED" } mapped
                && !BigQueryErrors.IsPerimeter(mapped))
            {
                state.Missing.Add(reference.JobId);
            }
        }
        return await ClassifyAsync(connection, state, token, left, spend, narrow: true);
    }

    /// <summary>The children of expanded scripts, read again only while the script runs (or until a read was whole).</summary>
    private async Task<bool> ExpandAsync(BigQueryConnection connection, View state, CancellationToken token, Func<int> left, Action<long> spend)
    {
        var expanded = state.Args.Expand?.Select(job => job.JobId).ToHashSet(StringComparer.Ordinal) ?? [];
        foreach (var gone in state.Children.Keys.Where(id => !expanded.Contains(id)).ToList()) state.Children.Remove(gone);
        foreach (var id in expanded)
        {
            if (!state.Held.TryGetValue(id, out var parent) || !parent.Script)
            {
                // A script the view no longer holds (slid out of the range) keeps no children, which would otherwise keep the probe
                // from ever going idle.
                state.Children.Remove(id);
                continue;
            }
            // Read once after the script finished; again only while a budget cut its statements short of the cap.
            if (state.Children.TryGetValue(id, out var cached) && !parent.Open && cached.Items.All(child => !child.Open)
                && (!cached.More || cached.Items.Count >= BigQueryJobHistory.Children)) continue;
            if (left() <= 0) return false;
            var before = left();
            var allUsers = state.Args.AllUsers && !state.Mine.Contains(id) && !state.AllUsersDenied;
            try
            {
                // Past the soft deadline it keeps the statements read so far, with More, and reads them again next time.
                var (items, more, spent) = await service.ChildJobsAsync(connection, id, allUsers, before, token, () => left() <= 0, Throttled);
                state.Children[id] = (items, more);
                spend(spent);
            }
            catch (Exception error) when (!token.IsCancellationRequested && error is not OperationCanceledException
                && BigQueryErrors.Map(error, connection.Options.Project) is RequestException { Code: "PERMISSION_DENIED" or "NOT_FOUND" } mapped && !BigQueryErrors.IsPerimeter(mapped))
            {
                state.Children[id] = ([], false);
            }
        }
        return true;
    }

    /// <summary>Whether a held job is a row: it passes the filters, or the view is pinned, which shows its jobs whatever they say.</summary>
    private static bool Shown(BigQueryJobHistoryArgs args, HistoryJob job) =>
        args.Pinned is not null || Passes(args, job) && (args.States is not { } states || states.Contains(job.State, StringComparer.Ordinal));

    /// <summary>The grid's rows: held jobs newest first that pass the filters, each expanded script's children under it in
    /// statement order.</summary>
    private static List<LiveRow> Rows(View state, long now)
    {
        var args = state.Args;
        var rows = new List<LiveRow>();
        var expanded = args.Expand?.Select(job => job.JobId).ToHashSet(StringComparer.Ordinal) ?? [];
        // A pinned statement of a script that is pinned and expanded too shows under its script alone: a row's key is its job id.
        var under = expanded.Where(state.Held.ContainsKey).SelectMany(id => state.Children.TryGetValue(id, out var listed) ? listed.Items : []).Select(child => child.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var job in state.Held.Values.Where(job => Shown(args, job)).OrderByDescending(job => job.Created ?? 0).ThenBy(job => job.Id, StringComparer.Ordinal))
        {
            if (under.Contains(job.Id)) continue;
            var mine = args.AllUsers || args.Pinned is not null ? state.Mine.Contains(job.Id) : true;
            var open = expanded.Contains(job.Id) && state.Children.TryGetValue(job.Id, out var children) ? children.Items : null;
            // A directly pinned child stands alone in the grid but still belongs to its script.
            rows.Add(Row(job, now, mine, args.Prices != false, job.Script ? open is null ? "▸ " : "▾ " : "", job.Parent));
            foreach (var child in open ?? []) rows.Add(Row(child, now, mine, args.Prices != false, "    ↳ ", job.Id));
        }
        return rows;
    }

    private static readonly Dictionary<string, string> StateLabels = new(StringComparer.Ordinal)
    {
        ["running"] = "Running", ["pending"] = "Pending", ["done"] = "Done", ["failed"] = "Failed", ["cancelled"] = "Canceled"
    };
    private static readonly Dictionary<string, string> TypeLabels = new(StringComparer.Ordinal)
    {
        ["query"] = "Query", ["load"] = "Load", ["extract"] = "Extract", ["copy"] = "Copy", ["other"] = "Other"
    };

    /// <summary>One row in the catalogue's column order (jobHistoryColumns). What a job does not have (a load's statement, a
    /// pending job's duration) is an empty cell, not a database NULL.</summary>
    internal static LiveRow Row(HistoryJob job, long now, bool mine, bool prices, string prefix, string? parent)
    {
        var duration = BigQueryJobHistory.DurationOf(job, now);
        LiveCell Bytes(long? value) => value is { } bytes ? new LiveCell(bytes, BigQueryCost.Bytes(bytes)) : LiveCell.Null;
        LiveCell Time(long? value) => value is { } ms ? new LiveCell(ms, BigQueryCost.SlotTime(ms)) : LiveCell.Null;
        var hidden = job.Hidden && !mine;
        LiveCell[] shown = [
            LiveCell.Of(StateLabels[job.State]),
            LiveCell.Of(prefix + job.Id),
            LiveCell.Of(TypeLabels[job.Type]),
            LiveCell.Of(job.Statement),
            LiveCell.Of(job.User),
            job.Created is { } created ? LiveCell.DateTime2(DateTimeOffset.FromUnixTimeMilliseconds(created).LocalDateTime, 0) : LiveCell.Null,
            Time(duration),
            Bytes(job.Processed),
            Bytes(job.Billed),
            prices && job.Billed is { } billed ? new LiveCell(billed, BigQueryCost.Dollars(billed)) : LiveCell.Null,
            Time(job.SlotMs),
            LiveCell.Of(job.CacheHit switch { true => "Yes", false => "No", null => null }),
            LiveCell.Of(job.Location),
            LiveCell.Of(job.Varia ? "Varia" : null),
            LiveCell.Of(job.Destination),
            LiveCell.Of(job.ErrorMessage is null ? null : (job.ErrorReason is null ? "" : job.ErrorReason + ": ") + job.ErrorMessage),
            LiveCell.Of(hidden ? "Details hidden by BigQuery" : job.Sql)
        ];
        return new LiveRow([
            .. shown.Select(cell => cell.IsNull ? LiveCell.Blank : cell),
            LiveCell.Of(job.Id),
            LiveCell.Of(parent),
            LiveCell.Bit(mine),
            LiveCell.Bit(hidden),
            LiveCell.Of(job.Children),
            LiveCell.Of(job.State switch { "running" => "running", "failed" => "error", "cancelled" => "muted", _ => null })
        ]);
    }

    /// <summary>A job the view holds, for the checks.</summary>
    internal HistoryJob? HeldJob(string id) => view.Held.GetValueOrDefault(id);

    /// <summary>A new sort: the table's held rows when they fit its hold allowance; otherwise (a range of thousands of jobs) the rows
    /// are written again from the jobs the view holds, without listing, rather than wait for the next sample. Either way under the
    /// filters the rows shown were written with: new ones are the next sample's.</summary>
    public LiveSampleBatch Resort(IReadOnlyList<LiveDue> probes)
    {
        var batch = tables.Resort(probes);
        if (batch.Samples.Count > 0 || batch.Errors.Count > 0 || !view.Landed && view.Held.Count == 0) return batch;
        var samples = new List<LiveSample>();
        var errors = new List<LiveProbeError>();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        foreach (var item in probes.Where(item => item.Probe.Spec.Id == Probe))
        {
            // Held rows the table re-sorted itself, or found already in this order: nothing to write.
            if (tables.Snapshot(item.Probe.Spec, 0).Holding) continue;
            var write = tables.Snapshot(item.Probe.Spec, 0).Write(Rows(view, now), new(item.Sort, item.Filter, null, item.Tracks.GetValueOrDefault(0)));
            if (write.Sample is { } table) samples.Add(new LiveSample(Probe, 0, item.EffectiveIntervalMs, Tables: [table], Resorted: true));
            if (write.Budget) errors.Add(LiveErrors.Create(Probe, "BUDGET", LiveErrors.BudgetMessage) with { Tables = [0] });
        }
        return new LiveSampleBatch(samples, errors);
    }
    public uint[] Keep() => tables.Keep(tables.Limits.Kept);
    public void Release() => tables.Release();
    public void Dispose() { }
}
