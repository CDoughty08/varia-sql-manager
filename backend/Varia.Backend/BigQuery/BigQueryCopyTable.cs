using System.Diagnostics;
using System.Net;
using Google;
using Google.Apis.Bigquery.v2.Data;

namespace Varia.Backend.BigQuery;

internal sealed record BigQueryCopyDestination(string Project, string Dataset, string Table);

internal sealed record BigQueryCopyToTableArgs(
    string ConnectionId,
    BigQueryCopyDestination Destination,
    string WriteDisposition,
    uint? ResultId = null,
    int? Generation = null,
    string? JobId = null,
    string? Location = null,
    bool? ReadOnly = null);

internal sealed record BigQueryCopyToTableResult(
    string JobId,
    string? Location,
    BigQueryCopyDestination Destination,
    string WriteDisposition,
    long? RowsCopied,
    long? BytesCopied,
    long ElapsedMs);

internal sealed partial class BigQueryService
{
    private static readonly string[] AllowedWriteDispositions = ["WRITE_EMPTY", "WRITE_APPEND", "WRITE_TRUNCATE"];
    internal TimeSpan CopyPollDelay { get; set; } = TimeSpan.FromMilliseconds(250);
    internal TimeSpan CopyPollMaxDelay { get; set; } = TimeSpan.FromSeconds(3);
    internal TimeSpan CopyDeadlineMargin { get; set; } = TimeSpan.FromSeconds(5);
    internal TimeSpan CopyDefaultPollBudget { get; set; } = TimeSpan.FromSeconds(115);
    internal int CopyMaxPolls { get; set; } = 480;

    /// <summary>Validates bigquery.copyToTable inputs strictly on the backend.</summary>
    internal static void CheckCopyArgs(BigQueryCopyToTableArgs args)
    {
        if (args.ConnectionId is not { Length: 36 } || !Guid.TryParseExact(args.ConnectionId, "D", out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connection id.");
        var hasResult = args.ResultId is > 0 && args.Generation is >= 1;
        var hasJob = args.JobId is not null;
        if (hasResult == hasJob || (args.ResultId is not null && !hasResult) || (args.Generation is not null && !hasResult))
            throw new RequestException("INVALID_PARAMS", "Specify either an owned result or a completed jobId.");
        if (hasJob && !BigQueryJobLimits.IsJobId(args.JobId))
            throw new RequestException("INVALID_PARAMS", "Invalid BigQuery job id.");
        if (!BigQueryJobLimits.IsLocation(args.Location))
            throw new RequestException("INVALID_PARAMS", "Invalid BigQuery location.");
        if (args.Destination is null
            || !BqNames.IsProject(args.Destination.Project)
            || !BqNames.IsDataset(args.Destination.Dataset)
            || !BqNames.IsTable(args.Destination.Table))
            throw new RequestException("INVALID_PARAMS", "Invalid destination BigQuery table reference.");
        if (Array.IndexOf(AllowedWriteDispositions, args.WriteDisposition) < 0)
            throw new RequestException("INVALID_PARAMS", "Write disposition must be WRITE_EMPTY, WRITE_APPEND, or WRITE_TRUNCATE.");
    }

    static bool HasNestedCancellation(Exception error)
    {
        for (var cur = error; cur is not null; cur = cur.InnerException)
        {
            if (cur is OperationCanceledException) return true;
            if (cur is AggregateException agg && agg.InnerExceptions.Any(HasNestedCancellation)) return true;
        }
        return false;
    }

    Task<Job> GetCopyJobStatusAsync(BigQueryConnection connection, string project, string jobId, string? location, CancellationToken token) =>
        ReadAsync(t =>
        {
            var req = GetJobRequest(connection, project, jobId, location);
            req.Fields = "status,jobReference";
            return req.ExecuteAsync(t);
        }, token);

    /// <summary>Zero-requery copy of an unexpired anonymous (or named) query result table via a free BigQuery copy job
    /// (jobs.insert configuration.copy). Enforces expiry check, SCRIPT/no-destination rejection, and dataset location match.</summary>
    internal async Task<BigQueryCopyToTableResult> CopyToTableAsync(
        BigQueryConnection connection,
        TableReference? resolvedSourceTable,
        string? resolvedSourceLocation,
        BigQueryCopyToTableArgs args,
        CancellationToken token,
        TimeSpan? remaining = null,
        Func<bool>? isDeadlineCancel = null)
    {
        CheckCopyArgs(args);
        if (args.ReadOnly == true)
            throw new RequestException("READ_ONLY_VIOLATION", "This query tab is locked Read-Only. Unlock Read-Only to copy query results to a table.");
        using var lease = connection.Lease() ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
        var watch = Stopwatch.StartNew();
        var pollBudget = remaining is { } rem
            ? TimeSpan.FromTicks(Math.Max(0, (rem - CopyDeadlineMargin).Ticks))
            : CopyDefaultPollBudget;
        var billingProject = connection.Options.Project;
        var sourceTable = resolvedSourceTable;
        var sourceLocation = resolvedSourceLocation;

        // When invoked by jobId (non-windowed completed job), resolve the authoritative destination table from BigQuery.
        if (sourceTable is null)
        {
            Job sourceJob;
            try
            {
                sourceJob = await MetadataAsync(connection, BqMethod.JobsGet,
                    t => GetJobAsync(connection, billingProject, args.JobId!, args.Location ?? connection.Location, t), token);
            }
            catch (Exception error)
            {
                throw BigQueryErrors.Map(error, billingProject, "bigquery.jobs.get", token: token);
            }

            if (!string.Equals(sourceJob.Status?.State, "DONE", StringComparison.Ordinal))
                throw new RequestException("INVALID_PARAMS", "Only completed BigQuery jobs can be copied to a table.");
            if (sourceJob.Status?.ErrorResult is not null)
                throw new RequestException("INVALID_PARAMS", "Failed or cancelled BigQuery jobs cannot be copied to a table.");
            if (sourceJob.Statistics?.NumChildJobs is > 0
                || string.Equals(sourceJob.Statistics?.Query?.StatementType, "SCRIPT", StringComparison.Ordinal))
                throw new RequestException("INVALID_PARAMS", "Multi-statement SCRIPT jobs do not have a single destination table. Select an individual query result set instead.");

            sourceTable = sourceJob.Configuration?.Query?.DestinationTable;
            if (sourceTable is null || string.IsNullOrEmpty(sourceTable.ProjectId) || string.IsNullOrEmpty(sourceTable.DatasetId) || string.IsNullOrEmpty(sourceTable.TableId))
                throw new RequestException("INVALID_PARAMS", "This job has no query destination table to copy.");

            sourceLocation ??= sourceJob.JobReference?.Location ?? args.Location ?? connection.Location;
        }

        // Guard 1: Verify the source result table still exists and has not expired (tables.get, free).
        Table sourceMeta;
        try
        {
            sourceMeta = await MetadataAsync(connection, BqMethod.TablesGet,
                t => connection.Client.Service.Tables.Get(sourceTable.ProjectId, sourceTable.DatasetId, sourceTable.TableId).ExecuteAsync(t), token);
        }
        catch (GoogleApiException error) when (error.HttpStatusCode == HttpStatusCode.NotFound)
        {
            throw new RequestException("REMOTE_EXPIRED", "The temporary query result table has expired or no longer exists in BigQuery. Re-run the query to save its results.");
        }
        catch (Exception error)
        {
            throw BigQueryErrors.Map(error, sourceTable.ProjectId, "bigquery.tables.get", token: token);
        }

        if (sourceMeta.ExpirationTime is { } expiryMs && expiryMs > 0 && expiryMs <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
            throw new RequestException("REMOTE_EXPIRED", "The temporary query result table has expired in BigQuery. Re-run the query to save its results.");

        sourceLocation ??= sourceMeta.Location;

        // Guard 2: Verify destination dataset exists and matches source location (datasets.get, free).
        Dataset destDataset;
        try
        {
            destDataset = await MetadataAsync(connection, BqMethod.DatasetsGet,
                t => connection.Client.Service.Datasets.Get(args.Destination.Project, args.Destination.Dataset).ExecuteAsync(t), token);
        }
        catch (GoogleApiException error) when (error.HttpStatusCode == HttpStatusCode.NotFound)
        {
            throw new RequestException("NOT_FOUND", $"Destination dataset {args.Destination.Project}.{args.Destination.Dataset} was not found.");
        }
        catch (Exception error)
        {
            throw BigQueryErrors.Map(error, args.Destination.Project, "bigquery.datasets.get", token: token);
        }

        var destLocation = destDataset.Location;
        if (!string.IsNullOrEmpty(sourceLocation) && !string.IsNullOrEmpty(destLocation)
            && !string.Equals(sourceLocation, destLocation, StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException("LOCATION_MISMATCH",
                $"Dataset location mismatch: the query result is in {sourceLocation}, but destination dataset {args.Destination.Project}.{args.Destination.Dataset} is in {destLocation}. BigQuery copy jobs require matching locations.");
        }

        var copyLocation = destLocation ?? sourceLocation ?? connection.Location;
        var copyJobId = NewJobId();
        var destRef = new TableReference
        {
            ProjectId = args.Destination.Project,
            DatasetId = args.Destination.Dataset,
            TableId = args.Destination.Table
        };

        var copyJob = new Job
        {
            JobReference = new JobReference { ProjectId = billingProject, JobId = copyJobId, Location = copyLocation },
            Configuration = new JobConfiguration
            {
                Labels = new Dictionary<string, string>(Labels),
                Copy = new JobConfigurationTableCopy
                {
                    SourceTable = new TableReference
                    {
                        ProjectId = sourceTable.ProjectId,
                        DatasetId = sourceTable.DatasetId,
                        TableId = sourceTable.TableId
                    },
                    DestinationTable = destRef,
                    WriteDisposition = args.WriteDisposition,
                    CreateDisposition = "CREATE_IF_NEEDED"
                }
            }
        };

        var budgetLeft = pollBudget - watch.Elapsed;
        if (remaining is not null && budgetLeft <= TimeSpan.Zero)
        {
            throw new RequestException("TIMEOUT",
                "Not enough time remained in the request budget to start the BigQuery copy job. No copy job was created; try again.");
        }

        Job settled;
        string? activeLocation = copyLocation;
        var insertedOk = false;
        // Bound insert and poll calls with a linked CTS at pollBudget (ahead of RequestContext's deadline by
        // CopyDeadlineMargin) so this handler always settles with a detailed TIMEOUT naming copyJobId before
        // ProtocolHost.Cancelled can answer with a generic time-limit error.
        using var budgetCts = CancellationTokenSource.CreateLinkedTokenSource(token);
        if (budgetLeft > TimeSpan.Zero)
            budgetCts.CancelAfter(budgetLeft);
        else
            budgetCts.Cancel();
        var opToken = budgetCts.Token;
        // Cancel the copy job ONLY on explicit user/disconnect cancellation — never on a deadline timeout, because BigQuery
        // copy jobs are free and atomic and may finish cleanly in Job History.
        using var cancelReg = token.Register(() =>
        {
            if (isDeadlineCancel?.Invoke() == true) return;
            CancelJob(connection, billingProject, copyJobId, Volatile.Read(ref activeLocation), maybeUnborn: !Volatile.Read(ref insertedOk));
        });
        try
        {
            settled = await InsertJobAsync(connection, copyJob, dataset: null, opToken);
            Volatile.Write(ref activeLocation, settled.JobReference?.Location ?? copyLocation);
            Volatile.Write(ref insertedOk, true);
            for (var poll = 0; !string.Equals(settled.Status?.State, "DONE", StringComparison.Ordinal) && poll < CopyMaxPolls; poll++)
            {
                var left = pollBudget - watch.Elapsed;
                if (left <= TimeSpan.Zero) break;
                var backoffMs = Math.Min(
                    CopyPollMaxDelay.TotalMilliseconds,
                    CopyPollDelay.TotalMilliseconds * (1 << Math.Min(poll, 4)));
                var wait = TimeSpan.FromMilliseconds(Math.Max(1, Math.Min(backoffMs, left.TotalMilliseconds)));
                await Task.Delay(wait, opToken);
                settled = await GetCopyJobStatusAsync(connection, billingProject, copyJobId, Volatile.Read(ref activeLocation), opToken);
            }
            if (!string.Equals(settled.Status?.State, "DONE", StringComparison.Ordinal))
            {
                throw CopyPollTimeout(copyJobId);
            }
            if (BigQueryJobException.Of(settled) is { } failed)
                throw failed;
        }
        catch (Exception error) when (error is not RequestException)
        {
            if (token.IsCancellationRequested && HasNestedCancellation(error))
            {
                if (isDeadlineCancel?.Invoke() == true && Volatile.Read(ref insertedOk))
                    throw CopyPollTimeout(copyJobId);
                throw new OperationCanceledException("The BigQuery copy job was cancelled.", error, token);
            }
            if (budgetCts.IsCancellationRequested && HasNestedCancellation(error))
            {
                throw Volatile.Read(ref insertedOk) ? CopyPollTimeout(copyJobId) : CopyInsertTimeout(copyJobId);
            }
            throw MapCopyError(error, args.Destination, billingProject, copyJobId, Volatile.Read(ref insertedOk), token);
        }

        long? rowsCopied = sourceMeta.NumRows is { } r && r <= (ulong)BigQueryLimits.MaxSafeInteger ? (long)r : null;
        long? bytesCopied = sourceMeta.NumBytes is { } b and >= 0 and <= BigQueryLimits.MaxSafeInteger ? b : null;

        return new BigQueryCopyToTableResult(
            settled.JobReference?.JobId ?? copyJobId,
            settled.JobReference?.Location ?? copyLocation,
            args.Destination,
            args.WriteDisposition,
            rowsCopied,
            bytesCopied,
            Math.Max(0, watch.ElapsedMilliseconds));
    }

    static RequestException CopyPollTimeout(string copyJobId) => new("TIMEOUT",
        $"BigQuery copy job {copyJobId} did not finish before the wait budget elapsed. The copy job is still running and may complete in BigQuery — check Job History for job {copyJobId} before retrying.");

    static RequestException CopyInsertTimeout(string copyJobId) => new("TIMEOUT",
        $"BigQuery copy job {copyJobId} did not confirm before the wait budget elapsed. The copy job may still be running in BigQuery — check Job History for job {copyJobId} before retrying.");

    static Exception MapCopyError(
        Exception error,
        BigQueryCopyDestination dest,
        string billingProject,
        string copyJobId,
        bool insertedOk,
        CancellationToken token)
    {
        if (error is BigQueryJobException jobEx)
        {
            var jobMapped = BigQueryErrors.Job(jobEx.Result, jobEx.Errors, billingProject, cap: null, prices: true);
            if (BigQueryErrors.IsPerimeter(jobMapped)) return jobMapped;

            var reason = jobEx.Result.Reason ?? "";
            var rawMsg = BigQueryErrors.Sanitize(jobEx.Result.Message);
            if (jobMapped.Code == "PERMISSION_DENIED"
                || string.Equals(reason, "accessDenied", StringComparison.OrdinalIgnoreCase)
                || rawMsg.Contains("bigquery.tables.create", StringComparison.OrdinalIgnoreCase)
                || rawMsg.Contains("bigquery.tables.updateData", StringComparison.OrdinalIgnoreCase))
            {
                return new RequestException("PERMISSION_DENIED",
                    $"BigQuery denied writing to {dest.Project}.{dest.Dataset}.{dest.Table}: {rawMsg} Ensure you have bigquery.tables.create and bigquery.tables.updateData on the destination dataset.");
            }
            if (string.Equals(reason, "duplicate", StringComparison.OrdinalIgnoreCase)
                || rawMsg.Contains("Already Exists", StringComparison.OrdinalIgnoreCase))
            {
                return new RequestException("SQL_ERROR",
                    $"Destination table {dest.Project}.{dest.Dataset}.{dest.Table} already exists. Choose Append rows or Overwrite table (WRITE_TRUNCATE).");
            }
            if (string.Equals(reason, "notFound", StringComparison.OrdinalIgnoreCase))
            {
                return new RequestException("REMOTE_EXPIRED",
                    $"The source query result table or destination dataset was not found: {rawMsg}");
            }
            return jobMapped;
        }

        var mapped = BigQueryErrors.Map(error, billingProject, "bigquery.tables.create / bigquery.tables.updateData", token: token);
        if (mapped is OperationCanceledException) return mapped;

        if (error is BigQueryJobMayExist || insertedOk)
        {
            var code = mapped is RequestException req && !string.IsNullOrEmpty(req.Code) ? req.Code : "BACKEND_ERROR";
            var detail = mapped is RequestException reqMsg ? reqMsg.Message : "The connection to BigQuery failed.";
            return new RequestException(code,
                $"BigQuery copy job {copyJobId} encountered an ambiguous failure and may still have completed in BigQuery. Check Job History for job {copyJobId} before retrying. ({detail})");
        }

        if (mapped is RequestException mappedReq) return mappedReq;
        return new RequestException("BACKEND_ERROR", "The BigQuery copy job failed.");
    }
}
