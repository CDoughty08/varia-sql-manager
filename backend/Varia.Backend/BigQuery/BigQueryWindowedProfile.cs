using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Google;
using Google.Apis.Bigquery.v2.Data;

namespace Varia.Backend.BigQuery;

internal sealed record BigQueryWindowedProfileArgs(
    string ConnectionId,
    uint ResultId,
    int Generation,
    bool DryRun,
    int[]? Columns = null,
    string? RequestId = null,
    long? ApprovedMaxBytesBilled = null,
    int? TimeoutSeconds = null);

internal sealed record BigQueryWindowedColumnProfile(
    int Column,
    string Name,
    string Type,
    long NullCount,
    long NonNullCount,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? DistinctApprox = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Min = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Max = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? StatsSkippedReason = null);

internal sealed record BigQueryWindowedProfileResult(
    bool DryRun,
    long BytesProcessed,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? BytesBilled,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? Faked,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TotalRows,
    int ProfiledColumns,
    long SkippedColumns,
    List<string> SkippedStatsColumns,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<BigQueryWindowedColumnProfile>? Columns = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? JobId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Location = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? CacheHit = null);

internal static class BigQueryWindowedProfileSql
{
    /// <summary>Matches limits.profile.maxColumns (32) in src/shared/ipc/wire/protocol.ts.</summary>
    public const int MaxColumns = 32;
    public const int MaxValueChars = 256;

    /// <summary>Whether MIN, MAX, and APPROX_COUNT_DISTINCT are supported by BigQuery for this column.
    /// Skips ARRAY (REPEATED), STRUCT/RECORD, JSON, GEOGRAPHY, RANGE, INTERVAL, and unknown types so the push-down
    /// query never throws on BigQuery.</summary>
    public static bool SupportsStats(BigQueryField field) => BigQueryViewSql.Orderable(field);

    public static string? SkippedReason(BigQueryField field)
    {
        if (SupportsStats(field)) return null;
        var label = field.Repeated ? "ARRAY" : field.Kind switch
        {
            BigQueryKind.Struct => "STRUCT",
            BigQueryKind.Json => "JSON",
            BigQueryKind.Geography => "GEOGRAPHY",
            BigQueryKind.Range => "RANGE",
            BigQueryKind.Interval => "INTERVAL",
            _ => field.TypeText(32)
        };
        return $"Complex type ({label}): null count only";
    }

    /// <summary>Builds a single-pass push-down profile SQL query against an unexpired BigQuery destination table.
    /// Every table and column identifier is strictly quoted via BqNames; non-orderable/non-hashable complex types run
    /// COUNTIF(col IS NULL) only.</summary>
    public static string Build(
        TableReference table,
        IReadOnlyList<BigQueryField> fields,
        IReadOnlyList<int> selectedIndices,
        out List<string> skippedStatsColumns)
    {
        if (selectedIndices.Count > MaxColumns)
            throw new RequestException("INVALID_PARAMS", $"Windowed profiling supports at most {MaxColumns} columns per request.");

        skippedStatsColumns = [];
        var sb = new StringBuilder("SELECT COUNT(*) AS total_rows");
        for (var i = 0; i < selectedIndices.Count; i++)
        {
            var colIndex = selectedIndices[i];
            if (colIndex < 0 || colIndex >= fields.Count)
                throw new RequestException("INVALID_PARAMS", "The column index is outside the result's columns.");
            var field = fields[colIndex];
            var quoted = BqNames.QuoteColumn(field.Name);
            sb.Append(", COUNTIF(").Append(quoted).Append(" IS NULL) AS n_").Append(i);
            if (SupportsStats(field))
            {
                sb.Append(", APPROX_COUNT_DISTINCT(").Append(quoted).Append(") AS d_").Append(i);
                if (field.Kind == BigQueryKind.Bytes)
                {
                    sb.Append(", SUBSTR(TO_HEX(MIN(").Append(quoted).Append(")), 1, 514) AS lo_").Append(i);
                    sb.Append(", SUBSTR(TO_HEX(MAX(").Append(quoted).Append(")), 1, 514) AS hi_").Append(i);
                }
                else
                {
                    sb.Append(", SUBSTR(CAST(MIN(").Append(quoted).Append(") AS STRING), 1, 257) AS lo_").Append(i);
                    sb.Append(", SUBSTR(CAST(MAX(").Append(quoted).Append(") AS STRING), 1, 257) AS hi_").Append(i);
                }
            }
            else
            {
                skippedStatsColumns.Add(field.Name);
            }
        }
        sb.Append(" FROM ").Append(BqNames.TablePath(table.ProjectId, table.DatasetId, table.TableId));
        return sb.ToString();
    }
}

internal sealed partial class BigQueryService
{
    /// <summary>Opt-in push-down quick profiling over an unexpired windowed BigQuery result table.
    /// Step 1 (DryRun = true): free dryRun estimate returning bytesProcessed, profiledColumns, and skippedStatsColumns
    /// (skips tables.get because dryRun already reports expired/missing destination tables).
    /// Step 2 (DryRun = false): executes the push-down aggregate query pinned to approvedMaxBytesBilled (capped by
    /// connection/query MaximumBytesBilled), honoring timeoutSeconds, and returns per-column statistics + job spend metadata.</summary>
    internal async Task<BigQueryWindowedProfileResult> WindowedProfileAsync(
        BigQueryConnection connection,
        TableReference table,
        string? location,
        IReadOnlyList<BigQueryField> fields,
        long knownTotalRows,
        BigQueryWindowedProfileArgs args,
        CancellationToken token,
        long? queryMaxBytesBilled = null,
        bool prices = true)
    {
        if (args.ConnectionId is not { Length: 36 } || !Guid.TryParseExact(args.ConnectionId, "D", out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connection id.");
        if (args.RequestId is not { Length: 36 } || !Guid.TryParseExact(args.RequestId, "D", out _))
            throw new RequestException("INVALID_PARAMS", "Invalid request id.");
        if (args.ResultId == 0)
            throw new RequestException("INVALID_PARAMS", "Invalid result id.");
        if (args.Generation < 1)
            throw new RequestException("INVALID_PARAMS", "Invalid result generation.");
        if (args.TimeoutSeconds is < 0 or > 86_400)
            throw new RequestException("INVALID_PARAMS", "Invalid profile timeout.");
        if (!args.DryRun && args.ApprovedMaxBytesBilled is not >= 1)
            throw new RequestException("INVALID_PARAMS", "Billed windowed profile runs require approvedMaxBytesBilled from the dry-run estimate.");

        List<int> selected;
        if (args.Columns is { Length: > 0 } requested)
        {
            if (requested.Length > BigQueryWindowedProfileSql.MaxColumns)
                throw new RequestException("INVALID_PARAMS", $"Windowed profiling is capped at {BigQueryWindowedProfileSql.MaxColumns} columns.");
            var seen = new HashSet<int>();
            selected = new List<int>(requested.Length);
            foreach (var col in requested)
            {
                if (col < 0 || col >= fields.Count || !seen.Add(col))
                    throw new RequestException("INVALID_PARAMS", "Each column index must be valid and unique.");
                selected.Add(col);
            }
        }
        else
        {
            var count = Math.Min(fields.Count, BigQueryWindowedProfileSql.MaxColumns);
            selected = [.. Enumerable.Range(0, count)];
        }

        var skippedColumns = Math.Max(0, fields.Count - selected.Count);
        var sql = BigQueryWindowedProfileSql.Build(table, fields, selected, out var skippedStats);

        using var lease = connection.Lease() ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");

        // Step 1: Dry run skips tables.get (dryRun against an expired table already fails with notFound).
        if (args.DryRun)
        {
            try
            {
                var estimate = await EstimateAsync(connection, sql, token, location: location);
                return new BigQueryWindowedProfileResult(
                    DryRun: true,
                    BytesProcessed: estimate.BytesProcessed,
                    BytesBilled: null,
                    Faked: estimate.Faked ? true : null,
                    TotalRows: knownTotalRows >= 0 ? knownTotalRows : null,
                    ProfiledColumns: selected.Count,
                    SkippedColumns: skippedColumns,
                    SkippedStatsColumns: skippedStats,
                    Columns: null);
            }
            catch (RequestException ex) when (ex.Code == "NOT_FOUND"
                || (ex.Code == "SQL_ERROR" && ex.Message.Contains("Not found: Table", StringComparison.OrdinalIgnoreCase)))
            {
                throw new RequestException("REMOTE_EXPIRED", "BigQuery no longer has this windowed result table. Re-run the query to profile it.");
            }
        }

        // Check expiry before running the billed push-down query.
        try
        {
            var meta = await MetadataAsync(connection, BqMethod.TablesGet,
                t => connection.Client.Service.Tables.Get(table.ProjectId, table.DatasetId, table.TableId).ExecuteAsync(t), token);
            if (meta.ExpirationTime is { } expiryMs && expiryMs > 0 && expiryMs <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                throw new RequestException("REMOTE_EXPIRED", "BigQuery no longer has this windowed result table. Re-run the query to profile it.");
            location ??= meta.Location;
        }
        catch (GoogleApiException error) when (error.HttpStatusCode == HttpStatusCode.NotFound)
        {
            throw new RequestException("REMOTE_EXPIRED", "BigQuery no longer has this windowed result table. Re-run the query to profile it.");
        }
        catch (Exception error) when (error is not RequestException)
        {
            throw BigQueryErrors.Map(error, table.ProjectId, "bigquery.tables.get", token: token);
        }

        var billingProject = connection.Options.Project;
        var policyCap = connection.Options.MaximumBytesBilled ?? queryMaxBytesBilled;
        var approvedCap = args.ApprovedMaxBytesBilled!.Value;
        var cap = policyCap is { } p ? Math.Min(p, approvedCap) : approvedCap;

        var jobId = NewJobId();
        var jobLocationInit = location ?? connection.Location;
        var job = new Job
        {
            JobReference = new JobReference { ProjectId = billingProject, JobId = jobId, Location = jobLocationInit },
            Configuration = new JobConfiguration
            {
                Labels = new Dictionary<string, string>(Labels),
                Query = new JobConfigurationQuery
                {
                    Query = sql,
                    UseLegacySql = false,
                    MaximumBytesBilled = cap
                }
            }
        };

        using var timeoutCts = args.TimeoutSeconds is > 0 ? CancellationTokenSource.CreateLinkedTokenSource(token) : null;
        if (args.TimeoutSeconds is > 0) timeoutCts!.CancelAfter(TimeSpan.FromSeconds(args.TimeoutSeconds.Value));
        var runToken = timeoutCts?.Token ?? token;

        string? activeLocation = jobLocationInit;
        var insertedOk = false;
        var cancelDispatched = 0;
        void DispatchCancel()
        {
            if (Interlocked.Exchange(ref cancelDispatched, 1) == 0)
                CancelJob(connection, billingProject, jobId, Volatile.Read(ref activeLocation), maybeUnborn: !Volatile.Read(ref insertedOk));
        }
        using var cancelReg = runToken.Register(DispatchCancel);
        try
        {
            var inserted = await InsertJobAsync(connection, job, dataset: null, runToken);
            var jobLocation = inserted.JobReference?.Location ?? jobLocationInit;
            Volatile.Write(ref activeLocation, jobLocation);
            Volatile.Write(ref insertedOk, true);
            if (BigQueryJobException.Of(inserted) is { } failedAtInsert) throw failedAtInsert;

            BigQueryPage? page = null;
            try
            {
                while (true)
                {
                    page?.Dispose();
                    page = await QueryResultsAsync(connection, billingProject, jobId, jobLocation, null, 1, 10_000, runToken);
                    if (page.JobComplete) break;
                }

                var done = await GetJobAsync(connection, billingProject, jobId, jobLocation, runToken);
                if (BigQueryJobException.Of(done) is { } failed) throw failed;
                var stats = done.Statistics?.Query;
                var bytesProcessed = Math.Max(0, done.Statistics?.TotalBytesProcessed ?? stats?.TotalBytesProcessed ?? 0);
                var bytesBilled = stats?.TotalBytesBilled is { } billed and >= 0 ? billed : (long?)null;
                var cacheHit = stats?.CacheHit == true ? true : (bool?)null;
                var (totalRows, profiles) = ParseProfileRow(page.Root, fields, selected);

                return new BigQueryWindowedProfileResult(
                    DryRun: false,
                    BytesProcessed: bytesProcessed,
                    BytesBilled: bytesBilled,
                    Faked: null,
                    TotalRows: totalRows,
                    ProfiledColumns: selected.Count,
                    SkippedColumns: skippedColumns,
                    SkippedStatsColumns: skippedStats,
                    Columns: profiles,
                    JobId: done.JobReference?.JobId ?? jobId,
                    Location: done.JobReference?.Location ?? jobLocation,
                    CacheHit: cacheHit);
            }
            finally
            {
                page?.Dispose();
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException) when (timeoutCts is { IsCancellationRequested: true })
        {
            throw new RequestException("TIMEOUT", $"The push-down profile query exceeded its time limit of {args.TimeoutSeconds} seconds.");
        }
        catch (BigQueryJobException jobEx)
        {
            throw BigQueryErrors.Job(jobEx.Result, jobEx.Errors, billingProject, cap, prices);
        }
        catch (Exception error) when (error is not RequestException)
        {
            if (token.IsCancellationRequested && HasNestedCancellation(error))
                throw new OperationCanceledException("The push-down profile query was cancelled.", error, token);
            if (timeoutCts is { IsCancellationRequested: true } && HasNestedCancellation(error))
                throw new RequestException("TIMEOUT", $"The push-down profile query exceeded its time limit of {args.TimeoutSeconds} seconds.");
            var wasInserted = Volatile.Read(ref insertedOk);
            var mapped = BigQueryErrors.Map(error, billingProject, cap: cap, token: runToken, prices: prices);
            if (wasInserted || error is BigQueryJobMayExist)
            {
                DispatchCancel();
                if (mapped is RequestException req)
                    throw new RequestException(req.Code, $"{req.Message} (BigQuery job {jobId})", req.Details);
                throw new RequestException("BACKEND_ERROR", $"The push-down profile query failed after reaching BigQuery (job {jobId}).");
            }
            throw mapped;
        }
    }

    internal static (long TotalRows, List<BigQueryWindowedColumnProfile> Profiles) ParseProfileRow(
        JsonElement root,
        IReadOnlyList<BigQueryField> fields,
        IReadOnlyList<int> selectedIndices)
    {
        JsonElement cells = default;
        if (root.TryGetProperty("rows", out var rowsEl) && rowsEl.ValueKind == JsonValueKind.Array && rowsEl.GetArrayLength() > 0)
        {
            var row = rowsEl[0];
            if (row.ValueKind == JsonValueKind.Object && row.TryGetProperty("f", out var fEl) && fEl.ValueKind == JsonValueKind.Array)
                cells = fEl;
        }

        string? CellText(int index)
        {
            if (cells.ValueKind != JsonValueKind.Array || index < 0 || index >= cells.GetArrayLength()) return null;
            var cell = cells[index];
            if (cell.ValueKind != JsonValueKind.Object || !cell.TryGetProperty("v", out var val)) return null;
            return val.ValueKind switch
            {
                JsonValueKind.String => val.GetString(),
                JsonValueKind.Number => val.GetRawText(),
                JsonValueKind.True => "true",
                JsonValueKind.False => "false",
                _ => null
            };
        }

        long CellLong(int index) =>
            long.TryParse(CellText(index), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) && parsed >= 0
                ? Math.Min(parsed, BigQueryLimits.MaxSafeInteger)
                : 0;

        var totalRows = CellLong(0);
        var profiles = new List<BigQueryWindowedColumnProfile>(selectedIndices.Count);
        var cursor = 1;
        foreach (var colIndex in selectedIndices)
        {
            var field = fields[colIndex];
            var nullCount = Math.Min(totalRows, CellLong(cursor++));
            var nonNullCount = Math.Max(0, totalRows - nullCount);
            if (BigQueryWindowedProfileSql.SupportsStats(field))
            {
                var distinctApprox = CellLong(cursor++);
                var min = BigQueryJobHistory.Clip(CellText(cursor++), BigQueryWindowedProfileSql.MaxValueChars);
                var max = BigQueryJobHistory.Clip(CellText(cursor++), BigQueryWindowedProfileSql.MaxValueChars);
                profiles.Add(new BigQueryWindowedColumnProfile(
                    colIndex,
                    field.Name,
                    field.TypeText(64),
                    nullCount,
                    nonNullCount,
                    DistinctApprox: distinctApprox,
                    Min: min,
                    Max: max));
            }
            else
            {
                profiles.Add(new BigQueryWindowedColumnProfile(
                    colIndex,
                    field.Name,
                    field.TypeText(64),
                    nullCount,
                    nonNullCount,
                    StatsSkippedReason: BigQueryWindowedProfileSql.SkippedReason(field)));
            }
        }
        return (totalRows, profiles);
    }
}
