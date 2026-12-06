using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.BigQuery;

/// <summary>
/// The index's billed bulk path (docs/object-search.md, BigQuery, Bulk index): region-scoped INFORMATION_SCHEMA queries
/// (<see cref="BigQueryBulkSql"/>) in place of pass 2's per-object calls, opt-in (textEditor.googleSql.bulkIndex). bigquery.indexEstimate
/// lists the projects' dataset locations and dry-runs each location's queries (free); the renderer shows the cost prompts and only then
/// sends explorer.index with those locations, the cap and the estimate as the build's budget. A location's jobs run one at a time, each
/// with Varia's own id, the location, no cache and a cap that leaves the later jobs their floors inside what is left of the budget, so
/// the build never bills more than the estimate shown; leaving a read early cancels its jobs.
/// </summary>
internal sealed partial class BigQueryService
{
    /// <summary>One location's queries' own time limit, every page included and the build's filing of each dataset not, inside the build;
    /// past it the location falls back to the free calls.</summary>
    internal TimeSpan BulkLimit { get; set; } = TimeSpan.FromMinutes(5);
    /// <summary>The estimate's own time limit inside its 120 s deadline.</summary>
    internal TimeSpan BulkEstimateLimit { get; set; } = TimeSpan.FromSeconds(110);
    private const int MaxEstimateDatasetConcurrency = 8;

    /// <summary>bigquery.indexEstimate: the locations a full build's bulk path would read and what their queries would bill.</summary>
    public async Task<BigQueryIndexEstimateResult> IndexEstimateAsync(BigQueryIndexEstimateArgs args, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        if (!Guid.TryParse(args.ConnectionId, out _)) throw new RequestException("INVALID_PARAMS", "Invalid connection id.");
        if (args.StarredProjects is { } rawStarred && (rawStarred.Count > BigQueryIndexLimits.StarredProjects || rawStarred.Any(project => !BqNames.IsProject(project))))
            throw new RequestException("INVALID_PARAMS", "Starred projects must be at most " + BigQueryIndexLimits.StarredProjects + " project ids.");
        var connection = Find(args.ConnectionId) ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
        IBigQueryIndexSource source = this;
        var billing = source.BillingProject(args.ConnectionId);
        List<string> projects = [billing, .. (args.StarredProjects ?? []).Where(project => project != billing).Distinct(StringComparer.Ordinal)];
        var definitions = args.Definitions ?? true;
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
        budget.CancelAfter(BulkEstimateLimit);
        try
        {
            var perProject = await ListEstimateLocationsAsync(source, args.ConnectionId, projects, budget.Token);
            var locations = new List<BigQueryIndexLocation>();
            var cut = false;
            for (var index = 0; index < projects.Count; index++)
            {
                if (perProject[index] is not { } projectLocations) continue;
                foreach (var location in projectLocations)
                {
                    if (locations.Count == BigQueryBulkSql.MaxLocations) { cut = true; break; }
                    locations.Add(new(projects[index], location));
                }
                if (cut) break;
            }
            // Each location's dry runs at once, through the principal's limiter; a location whose dry run fails is left out, so its
            // datasets get the free calls rather than a query no estimate covered.
            var estimates = await Task.WhenAll(locations.Select(async item =>
            {
                long bytes = 0;
                string? incomplete = null;
                try
                {
                    foreach (var (sql, views) in BigQueryBulkSql.Queries(item.Project, item.Location, definitions))
                    {
                        var dryRun = environment.Emulator ? new BigQueryEstimate(0, Faked: true)
                            : Estimate(await MetadataAsync(connection, BqMethod.JobsInsert, t => DryRunAsync(connection.Client, billing, item.Location, sql, null, t), budget.Token));
                        // INFORMATION_SCHEMA reports no bytes for a view it bills at its floor: the floor is the figure, not an incomplete one.
                        if (dryRun.Incomplete is { } reason and not "zeroBytes") incomplete ??= reason;
                        bytes += BigQueryBulkSql.Billed(dryRun.BytesProcessed, views);
                    }
                    return (Item: item, Bytes: bytes, Incomplete: incomplete, Ok: true);
                }
                catch (Exception error) when (!budget.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" })
                {
                    return (Item: item, Bytes: 0L, Incomplete: (string?)null, Ok: false);
                }
            }));
            var kept = estimates.Where(value => value.Ok).ToList();
            var total = kept.Aggregate(0L, (sum, value) => Math.Min(BigQueryLimits.MaxSafeInteger, sum + value.Bytes));
            return new([.. kept.Select(value => value.Item)], new(total, kept.Select(value => value.Incomplete).FirstOrDefault(value => value is not null), "SELECT", environment.Emulator),
                cut, watch.ElapsedMilliseconds);
        }
        catch (OperationCanceledException) when (budget.IsCancellationRequested && !token.IsCancellationRequested)
        {
            throw new RequestException("TIMEOUT", "BigQuery did not answer the estimate in time.");
        }
    }

    /// <summary>Location ids are case-insensitive; each is kept as datasets.list spelled it first.</summary>
    static string[] DistinctLocations(BigQueryDatasetList list) =>
        [.. (list.Locations?.Values ?? []).Distinct(StringComparer.OrdinalIgnoreCase).Order(StringComparer.OrdinalIgnoreCase)];

    /// <summary>Lists every project's dataset locations concurrently (bounded concurrency) while preserving the caller's
    /// project ordering, skipping per-project failures, failing fast on NOT_CONNECTED, and cancelling trailing projects
    /// once a contiguous prefix already exceeds <see cref="BigQueryBulkSql.MaxLocations"/>.</summary>
    static async Task<string[]?[]> ListEstimateLocationsAsync(IBigQueryIndexSource source, string connectionId, List<string> projects, CancellationToken budgetToken)
    {
        if (projects.Count == 1)
        {
            try { return [DistinctLocations(await source.DatasetsAsync(connectionId, projects[0], budgetToken))]; }
            catch (Exception error) when (!budgetToken.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" }) { return [null]; }
        }

        using var listCancel = CancellationTokenSource.CreateLinkedTokenSource(budgetToken);
        using var gate = new SemaphoreSlim(Math.Min(MaxEstimateDatasetConcurrency, projects.Count));
        var done = new bool[projects.Count];
        var locationCounts = new int[projects.Count];
        var prefixGate = new Lock();
        var prefixNext = 0;
        var prefixTotal = 0;

        void MarkComplete(int index, int count)
        {
            var cancelRest = false;
            lock (prefixGate)
            {
                locationCounts[index] = count;
                done[index] = true;
                while (prefixNext < projects.Count && done[prefixNext])
                {
                    prefixTotal += locationCounts[prefixNext++];
                    if (prefixTotal > BigQueryBulkSql.MaxLocations)
                    {
                        cancelRest = true;
                        break;
                    }
                }
            }
            if (cancelRest) listCancel.Cancel();
        }

        async Task<string[]?> FetchOneAsync(int index)
        {
            var acquired = false;
            try
            {
                await gate.WaitAsync(listCancel.Token);
                acquired = true;
                var list = await source.DatasetsAsync(connectionId, projects[index], listCancel.Token);
                var distinct = DistinctLocations(list);
                MarkComplete(index, distinct.Length);
                return distinct;
            }
            catch (RequestException error) when (error.Code == "NOT_CONNECTED")
            {
                listCancel.Cancel();
                throw;
            }
            catch (OperationCanceledException) when (listCancel.IsCancellationRequested && !budgetToken.IsCancellationRequested)
            {
                return null;
            }
            // A project whose datasets cannot be listed is skipped by the build too: there is nothing of it to estimate.
            catch (Exception) when (!budgetToken.IsCancellationRequested)
            {
                MarkComplete(index, 0);
                return null;
            }
            finally
            {
                if (acquired) gate.Release();
            }
        }

        var tasks = new Task<string[]?>[projects.Count];
        for (var i = 0; i < projects.Count; i++) tasks[i] = FetchOneAsync(i);
        return await Task.WhenAll(tasks);
    }

    Job BulkJob(BigQueryConnection connection, string sql, string location, long? cap) => new()
    {
        JobReference = new JobReference { ProjectId = connection.Options.Project, JobId = NewJobId(), Location = location },
        Configuration = new JobConfiguration
        {
            Labels = new Dictionary<string, string>(Labels),
            Query = new JobConfigurationQuery { Query = sql, UseLegacySql = false, UseQueryCache = false, MaximumBytesBilled = cap }
        }
    };

    async IAsyncEnumerable<BigQueryBulkDataset> IBigQueryIndexSource.BulkAsync(string connectionId, string project, string location, bool definitions, long? cap,
        BigQueryBulkBudget budget, Func<string, string, bool> wanted, [EnumeratorCancellation] CancellationToken token)
    {
        var connection = Connection(connectionId);
        // Keep the client open past a concurrent Disconnect so finally's CancelDdlAsync can still lease it and cancel billed jobs.
        using var lease = connection.Lease() ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
        var limit = connection.Options.MaximumBytesBilled ?? cap;
        var queries = BigQueryBulkSql.Queries(project, location, definitions);
        // A location the budget cannot give every job its floor is not started: its datasets get the free calls.
        var floors = queries.Sum(query => query.Views * BigQueryBulkSql.FloorBytes);
        if (budget.Remaining < floors)
            throw new RequestException("COST_CAP", "What is left of the estimate does not cover this location's INFORMATION_SCHEMA queries.");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(BulkLimit);
        var stop = deadline.Token;
        // Time spent waiting on BigQuery; it pauses while the build files a dataset's rows.
        var waited = Stopwatch.StartNew();
        var references = new List<JobReference>();
        var cursors = new List<BulkCursor>();
        var finished = false;
        try
        {
            for (var index = 0; index < queries.Count; index++)
            {
                var (sql, read) = queries[index];
                floors -= read * BigQueryBulkSql.FloorBytes;
                // The job may bill what is left but the later jobs' floors; a lower cap of the connection's or the prompt's wins.
                var room = budget.Remaining - floors;
                var billed = limit is { } own ? Math.Min(own, room) : room;
                if (billed < read * BigQueryBulkSql.FloorBytes)
                    throw new RequestException("COST_CAP", "The maximum bytes billed is below the INFORMATION_SCHEMA floor of " + BigQueryCost.Bytes(read * BigQueryBulkSql.FloorBytes) + ".");
                var request = BulkJob(connection, sql, location, billed);
                // The whole cap leaves the budget before the job starts: a job that never reports its bill (a time limit, a failed
                // read, Stop) may still bill up to its cap, so the next location never counts on it.
                budget.Remaining -= billed;
                references.Add(request.JobReference);
                var reference = request.JobReference;
                try
                {
                    var job = await InsertJobAsync(connection, request, null, stop);
                    reference = job.JobReference ?? reference;
                    if (BigQueryJobException.Of(job) is { } refused) throw BigQueryErrors.Job(refused.Result, refused.Errors, project, billed);
                    var cursor = new BulkCursor(this, connection, reference, location, billed, project, stop);
                    cursors.Add(cursor);
                    // The next job starts only once this one finished: a failed column job bills nothing more.
                    await cursor.StartAsync();
                }
                catch (Exception) when (!stop.IsCancellationRequested)
                {
                    // A job that failed may have billed nothing: once BigQuery says it is done, what it did not bill returns, so a
                    // refused location leaves the next one its budget.
                    if (await BilledAsync(connection, reference, location, token) is { } failedBill) budget.Remaining += billed - Math.Min(billed, failedBill);
                    throw;
                }
                // What it did not bill (its cap less jobs.get's totalBytesBilled, free) returns to the budget. Bytes processed are no
                // guide: INFORMATION_SCHEMA can report none for a view it bills at its floor. When the bill cannot be read, the whole
                // cap stays charged.
                if (await BilledAsync(connection, reference, location, stop) is { } actual) budget.Remaining += billed - Math.Min(billed, actual);
            }
            var columns = cursors[0];
            var views = cursors.ElementAtOrDefault(1);
            var routines = cursors.ElementAtOrDefault(2);
            while (true)
            {
                // The smallest dataset name any query is at: every query is in dataset order, so each dataset is gathered once.
                string? next = null;
                foreach (var cursor in cursors)
                    if (await cursor.DatasetAsync() is { } dataset && (next is null || string.CompareOrdinal(dataset, next) < 0)) next = dataset;
                if (next is null) break;
                // Only the objects the build still needs are kept (not a sharded group's older shards, nor objects with reused details),
                // under the dataset's character budget and the build allowance (K22).
                var rows = new BigQueryBulkDataset(next, budget.TryChargeMemory, budget.ReleaseMemory);
                try
                {
                    await columns.TakeAsync(next, row =>
                    {
                        if (BulkCursor.TryReadColumn(row, next, wanted, out var table, out var tableType, out var path, out var type, out var description, out var ordinal, out var nullable))
                            rows.Add(table, tableType, new(path, type, description, ordinal, nullable));
                    });
                    if (views is not null) await views.TakeAsync(next, row => { if (BulkCursor.TryReadText(row, next, wanted, out var name, out var text)) rows.AddText(rows.Views, name, text); });
                    if (routines is not null) await routines.TakeAsync(next, row => { if (BulkCursor.TryReadText(row, next, wanted, out var name, out var text)) rows.AddText(rows.Routines, name, text); });
                }
                catch
                {
                    rows.Dispose();
                    throw;
                }
                // The time limit is BigQuery's: it stops while the build files the dataset's rows (and reads what they lack).
                waited.Stop();
                deadline.CancelAfter(Timeout.InfiniteTimeSpan);
                try { yield return rows; }
                finally { rows.Dispose(); }
                waited.Start();
                var left = BulkLimit - waited.Elapsed;
                if (left <= TimeSpan.Zero) deadline.Cancel();
                else deadline.CancelAfter(left);
            }
            finished = true;
        }
        finally
        {
            foreach (var cursor in cursors) cursor.Dispose();
            // A read left early (Stop, the time limit, a failure, a superseded build) bills nothing more.
            if (!finished) foreach (var reference in references) _ = CancelDdlAsync(connection, reference);
        }
    }

    /// <summary>A finished job's totalBytesBilled (jobs.get, free), or null when it is not done, BigQuery does not say, or the read fails.</summary>
    async Task<long?> BilledAsync(BigQueryConnection connection, JobReference job, string location, CancellationToken token)
    {
        try
        {
            var read = await GetJobAsync(connection, job.ProjectId, job.JobId, job.Location ?? location, token);
            return read.Status?.State == "DONE" && read.Statistics?.Query?.TotalBytesBilled is >= 0 and var bytes ? bytes : null;
        }
        catch (Exception error) when (!token.IsCancellationRequested && error is not RequestException { Code: "NOT_CONNECTED" }) { return null; }
    }

    /// <summary>One bulk job's rows, a page at a time (jobs.getQueryResults), skipping rows whose dataset name is not one.</summary>
    sealed class BulkCursor(BigQueryService service, BigQueryConnection connection, JobReference job, string location, long? cap, string project, CancellationToken token) : IDisposable
    {
        BigQueryPage? page;
        JsonElement.ArrayEnumerator rows;
        bool hasRows;
        JsonElement? peeked;
        string? peekedDataset;
        bool ended;

        static string? CellString(JsonElement cell) =>
            cell.TryGetProperty("v", out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

        static string? FirstCell(JsonElement row)
        {
            if (!row.TryGetProperty("f", out var cells) || cells.ValueKind != JsonValueKind.Array) return null;
            var enumerator = cells.EnumerateArray();
            return enumerator.MoveNext() ? CellString(enumerator.Current) : null;
        }

        /// <summary>Reads a column query row's cells in a single forward pass over <c>f</c>, avoiding repeated indexed lookups.</summary>
        public static bool TryReadColumn(JsonElement row, string dataset, Func<string, string, bool> wanted, out string table, out string? tableType,
            out string path, out string type, out string? description, out long ordinal, out bool nullable)
        {
            table = "";
            tableType = null;
            path = "";
            type = "";
            description = null;
            ordinal = long.MaxValue;
            nullable = true;
            if (!row.TryGetProperty("f", out var cells) || cells.ValueKind != JsonValueKind.Array) return false;
            var enumerator = cells.EnumerateArray();
            // Cell 0: dataset (already matched by TakeAsync).
            if (!enumerator.MoveNext()) return false;
            // Cell 1: table name.
            if (!enumerator.MoveNext() || CellString(enumerator.Current) is not { } tableName || !wanted(dataset, tableName)) return false;
            // Cell 2: table type.
            if (!enumerator.MoveNext()) return false;
            tableType = CellString(enumerator.Current);
            // Cell 3: ordinal position.
            if (!enumerator.MoveNext()) return false;
            if (long.TryParse(CellString(enumerator.Current), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsedOrdinal))
                ordinal = parsedOrdinal;
            // Cell 4: is_nullable ("NO" means NOT NULL; avoid allocating a managed string for "YES"/"NO").
            if (!enumerator.MoveNext()) return false;
            var isNo = enumerator.Current.TryGetProperty("v", out var nullableValue) && nullableValue.ValueKind == JsonValueKind.String && nullableValue.ValueEquals("NO");
            // Cell 5: field path.
            if (!enumerator.MoveNext() || CellString(enumerator.Current) is not { } fieldPath) return false;
            // Cell 6: data type.
            if (!enumerator.MoveNext() || CellString(enumerator.Current) is not { } dataType) return false;
            // Cell 7: description (optional).
            if (enumerator.MoveNext()) description = CellString(enumerator.Current);
            table = tableName;
            path = fieldPath;
            type = dataType;
            // tables.get's REPEATED mode is nullable to pass 2 (Mode != REQUIRED), while COLUMNS says an array is never NULL.
            nullable = !isNo || dataType.StartsWith("ARRAY<", StringComparison.OrdinalIgnoreCase);
            return true;
        }

        /// <summary>Reads a view or routine row's (name, text) cells in a single forward pass over <c>f</c>.</summary>
        public static bool TryReadText(JsonElement row, string dataset, Func<string, string, bool> wanted, out string name, out string text)
        {
            name = "";
            text = "";
            if (!row.TryGetProperty("f", out var cells) || cells.ValueKind != JsonValueKind.Array) return false;
            var enumerator = cells.EnumerateArray();
            // Cell 0: dataset (already matched by TakeAsync).
            if (!enumerator.MoveNext()) return false;
            // Cell 1: object name.
            if (!enumerator.MoveNext() || CellString(enumerator.Current) is not { } objectName || !wanted(dataset, objectName)) return false;
            // Cell 2: definition text.
            if (!enumerator.MoveNext() || CellString(enumerator.Current) is not { } body) return false;
            name = objectName;
            text = body;
            return true;
        }

        void AttachPage(BigQueryPage loaded)
        {
            page = loaded;
            peeked = null;
            peekedDataset = null;
            var element = loaded.Rows;
            if (element.ValueKind == JsonValueKind.Array)
            {
                rows = element.EnumerateArray();
                hasRows = true;
            }
            else
            {
                rows = default;
                hasRows = false;
            }
        }

        async Task<JsonElement?> PeekAsync()
        {
            if (peeked is { } current) return current;
            while (true)
            {
                if (page is not null)
                {
                    if (hasRows)
                    {
                        while (rows.MoveNext())
                        {
                            var candidate = rows.Current;
                            var dataset = FirstCell(candidate);
                            if (BqNames.IsDataset(dataset))
                            {
                                peeked = candidate;
                                peekedDataset = dataset;
                                return candidate;
                            }
                        }
                    }
                    var next = page.PageToken;
                    page.Dispose();
                    page = null;
                    rows = default;
                    hasRows = false;
                    if (next is null) ended = true;
                    else AttachPage(await ReadAsync(next));
                    continue;
                }
                if (ended) return null;
                AttachPage(await ReadAsync(null));
            }
        }

        /// <summary>A page; the first waits for the job to finish.</summary>
        async Task<BigQueryPage> ReadAsync(string? pageToken)
        {
            try
            {
                while (true)
                {
                    var fresh = await service.QueryResultsAsync(connection, job.ProjectId, job.JobId, job.Location ?? location, pageToken, service.PageRows, 10_000, token);
                    if (fresh.JobComplete) return fresh;
                    fresh.Dispose();
                    await Task.Delay(service.DdlPoll, token);
                }
            }
            catch (BigQueryJobException failed) { throw BigQueryErrors.Job(failed.Result, failed.Errors, project, cap); }
        }

        public JobReference Job => job;

        /// <summary>Waits for the job to finish and keeps its first page.</summary>
        public async Task StartAsync()
        {
            if (page is null && !ended) AttachPage(await ReadAsync(null));
        }

        public async Task<string?> DatasetAsync() => await PeekAsync() is not null ? peekedDataset : null;

        public async Task TakeAsync(string dataset, Action<JsonElement> each)
        {
            while (await PeekAsync() is { } row && peekedDataset == dataset)
            {
                each(row);
                peeked = null;
                peekedDataset = null;
            }
        }

        public void Dispose()
        {
            page?.Dispose();
            page = null;
            rows = default;
            hasRows = false;
            peeked = null;
            peekedDataset = null;
        }
    }
}
