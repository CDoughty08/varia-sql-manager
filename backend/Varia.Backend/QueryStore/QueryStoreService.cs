using System.Collections.Concurrent;
using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using Microsoft.Data.SqlClient;
using Varia.Backend.Common;
using Varia.Backend.Explorer;

namespace Varia.Backend.QueryStore;

/// <summary>What QueryStoreService needs from SqlService: a connection's profile and a database-scoped read-only pooled connection.</summary>
internal interface IQueryStoreHost
{
    ServerProfile Profile(string connectionId);
    /// <summary>An unopened pooled connection scoped directly to <paramref name="database"/> (never cross-DB USE).</summary>
    SqlConnection Connection(string connectionId, string database);
    Task OpenAsync(SqlConnection connection, CancellationToken token);
}

/// <summary>queryStore.query read service: executes constant parameterized DMVs on DB-scoped pooled connections
/// under bounded concurrency and deadline budgets. Failures are returned as QueryStoreError values.</summary>
internal sealed class QueryStoreService : IDisposable
{
    private readonly IQueryStoreHost host;
    private readonly ExplorerCatalog explorer;
    private readonly RequestRegistry running;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> perConnection = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim globalGate;
    private int disposed;

    public const int PerConnectionLimit = 2;
    public const int GlobalLimit = 6;
    public const int MaxRegistered = 128;
    public TimeSpan ReadBudget { get; set; } = TimeSpan.FromSeconds(30);
    /// <summary>Set by the live checks to measure the windows from a chosen time in place of the server's.</summary>
    internal Func<DateTimeOffset>? Clock { get; set; }

    public QueryStoreService(IQueryStoreHost host, ExplorerCatalog? explorer = null)
    {
        this.host = host;
        this.explorer = explorer ?? ExplorerCatalog.Current;
        globalGate = new SemaphoreSlim(GlobalLimit);
        running = new RequestRegistry(MaxRegistered, "Query Store");
    }

    public void Forget(string connectionId)
    {
        running.Forget(connectionId);
        perConnection.TryRemove(connectionId, out _);
    }

    public void Dispose()
    {
        Volatile.Write(ref disposed, 1);
        running.ForgetAll();
        perConnection.Clear();
        // Do not dispose globalGate: in-flight QueryAsync calls may still release it in finally (matching ActionService.Dispose).
    }

    private static RequestException Invalid(string detail) => new("INVALID_PARAMS", "Invalid Query Store request: " + detail);

    public static void Validate(QueryStoreQueryArgs args)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        if (!ExplorerRefs.Ident(args.Database)) throw Invalid("database.");
        if (args.Operation is not ("overview" or "ranked" or "detail" or "planXml")) throw Invalid("operation.");
        if (args.View is not null && !QueryStoreSql.Views.Contains(args.View, StringComparer.Ordinal)) throw Invalid("view.");
        if (args.Window is not null && !QueryStoreSql.Windows.Contains(args.Window, StringComparer.Ordinal)) throw Invalid("window.");
        var effectiveView = args.View is null or "overview" ? "regressed" : args.View;
        if (args.Operation == "ranked" && effectiveView == "regressed" && args.Window is not null && !QueryStoreSql.RegressedWindows.Contains(args.Window, StringComparer.Ordinal))
            throw Invalid("window for regressed (supported: 5m, 15m, 1h, 24h, 7d).");
        if (args.Metric is not null && !QueryStoreSql.Metrics.Contains(args.Metric, StringComparer.Ordinal)) throw Invalid("metric.");
        if (args.Statistic is not null && !QueryStoreSql.Statistics.Contains(args.Statistic, StringComparer.Ordinal)) throw Invalid("statistic.");
        if (args.Metric == "waitTime" && args.Statistic is not null && !QueryStoreSql.WaitStatistics.Contains(args.Statistic, StringComparer.Ordinal))
            throw Invalid("statistic for waitTime (supported: total, avg).");
        if (args.Top is { } top && (top < 1 || top > QueryStoreSql.MaxQueries)) throw Invalid("top.");
        if (args.SearchText is { Length: > 200 }) throw Invalid("searchText.");
        if (args.QueryId is <= 0) throw Invalid("queryId.");
        if (args.PlanId is <= 0) throw Invalid("planId.");
        if (args.Operation == "detail" && args.QueryId is not > 0) throw Invalid("queryId.");
        if (args.Operation == "planXml" && (args.QueryId is not > 0 || args.PlanId is not > 0)) throw Invalid("queryId and planId.");
    }

    public async Task<QueryStoreQueryResult> QueryAsync(QueryStoreQueryArgs args, CancellationToken token)
    {
        Validate(args);
        var watch = Stopwatch.StartNew();
        var profile = host.Profile(args.ConnectionId);
        var exp = profile.Explorer(explorer);
        var major = profile.Major;
        var edition = profile.EngineEdition;
        if (!QueryStoreSql.SupportsQueryStore(major, edition, exp.Band))
        {
            return Failed(args, watch, "NOT_SUPPORTED",
                "Query Store requires SQL Server 2016 or later, Azure SQL Database, or Azure SQL Managed Instance.", false);
        }
        var supportsWaitStats = QueryStoreSql.SupportsWaitStats(major, edition);
        var metric = args.Metric ?? "duration";
        if (metric == "waitTime" && !supportsWaitStats)
        {
            return Failed(args, watch, "NOT_SUPPORTED",
                "Wait Time statistics require SQL Server 2017 or later, Azure SQL Database, or Azure SQL Managed Instance.", false);
        }

        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(args.RequestId, args.ConnectionId, source);
        var connGate = perConnection.GetOrAdd(args.ConnectionId, _ => new SemaphoreSlim(PerConnectionLimit));
        var acquiredConn = false;
        var acquiredGlobal = false;
        try
        {
            if (Volatile.Read(ref disposed) != 0) throw new RequestException("CANCELLED", "The Query Store request was canceled.");
            token.ThrowIfCancellationRequested();
            source.CancelAfter(ReadBudget);
            await connGate.WaitAsync(source.Token);
            acquiredConn = true;
            await globalGate.WaitAsync(source.Token);
            acquiredGlobal = true;

            await using var connection = host.Connection(args.ConnectionId, args.Database);
            await host.OpenAsync(connection, source.Token);

            var result = args.Operation switch
            {
                "overview" => await ReadOverviewAsync(connection, args, exp.Band, supportsWaitStats, source.Token),
                "ranked" => await ReadRankedAsync(connection, args, metric, supportsWaitStats, await NowAsync(connection, source.Token), source.Token),
                "detail" => await ReadDetailAsync(connection, args, metric, supportsWaitStats, await NowAsync(connection, source.Token), source.Token),
                "planXml" => await ReadPlanXmlAsync(connection, args, source.Token),
                _ => throw Invalid("operation.")
            };
            return result with { ElapsedMs = watch.ElapsedMilliseconds };
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && source.IsCancellationRequested && !token.IsCancellationRequested)
        {
            if (entry.Forgotten) throw new RequestException("CANCELLED", "The Query Store request was canceled.");
            return Failed(args, watch, "TIMEOUT", "Reading Query Store timed out after " + (int)ReadBudget.TotalSeconds + " seconds.", true);
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new OperationCanceledException(token);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            return Failed(args, watch, ClassifySqlError(error, args.Database));
        }
        finally
        {
            if (acquiredGlobal) globalGate.Release();
            if (acquiredConn) connGate.Release();
            running.Unregister(args.RequestId, entry);
        }
    }

    private async Task<DateTimeOffset> NowAsync(SqlConnection connection, CancellationToken token)
    {
        if (Clock is { } clock) return clock();
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = QueryStoreSql.ServerTimeSql;
        return (DateTimeOffset)(await command.ExecuteScalarAsync(token))!;
    }

    private static async Task<QueryStoreQueryResult> ReadOverviewAsync(SqlConnection connection, QueryStoreQueryArgs args, int band, bool supportsWaitStats, CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandTimeout = 0;
        cmd.CommandText = QueryStoreSql.OverviewSql(band, supportsWaitStats);
        await using var reader = await cmd.ExecuteReaderAsync(token);

        bool isReadOnly = false;
        if (await reader.ReadAsync(token))
        {
            isReadOnly = !reader.IsDBNull(0) && reader.GetBoolean(0);
        }

        QueryStoreOptionsDto? options = null;
        if (await reader.NextResultAsync(token) && await reader.ReadAsync(token))
        {
            options = new QueryStoreOptionsDto(
                ActualState: ToInt(reader, 0),
                ActualStateDesc: Str(reader, 1) ?? "OFF",
                DesiredState: ToInt(reader, 2),
                DesiredStateDesc: Str(reader, 3) ?? "OFF",
                ReadonlyReason: ToInt(reader, 4),
                CurrentStorageSizeMb: ToLong(reader, 5),
                MaxStorageSizeMb: ToLong(reader, 6),
                FlushIntervalSeconds: ToLong(reader, 7),
                IntervalLengthMinutes: ToLong(reader, 8),
                StaleQueryThresholdDays: ToLong(reader, 9),
                MaxPlansPerQuery: ToLong(reader, 10),
                QueryCaptureModeDesc: Str(reader, 11) ?? "AUTO",
                SizeBasedCleanupModeDesc: Str(reader, 12) ?? "AUTO",
                WaitStatsCaptureModeDesc: supportsWaitStats ? Str(reader, 13) : null);
        }

        QueryStoreSummaryDto? summary = null;
        if (await reader.NextResultAsync(token) && await reader.ReadAsync(token))
        {
            summary = new QueryStoreSummaryDto(
                TotalQueries: ToLong(reader, 0),
                TotalPlans: ToLong(reader, 1),
                ForcedPlans: ToLong(reader, 2),
                FailedForcedPlans: ToLong(reader, 3));
        }

        // Reading Query Store DMVs succeeded, so the login has read permission; ALTER permission is enforced by
        // SQL Server (229/297) when plan procedures execute (no lock-taking HAS_PERMS_BY_NAME or DATABASEPROPERTYEX).
        // readonly_reason bit 8 indicates a secondary replica (Always On / Azure SQL geo-replica).
        var isSecondaryReplica = options is not null && (options.ReadonlyReason & 8) != 0;
        var writableReplica = !isReadOnly && !isSecondaryReplica;
        var qsWritable = options?.ActualState == 2;
        var canWrite = writableReplica && qsWritable;
        string? writeBlockedReason = null;
        if (!canWrite)
        {
            if (!writableReplica) writeBlockedReason = "The database is read-only or on a secondary replica.";
            else if (options is null || options.ActualState == 0) writeBlockedReason = "Query Store is turned off for this database.";
            else if (options.ActualState == 1) writeBlockedReason = "Query Store is in Read Only mode.";
            else writeBlockedReason = "Query Store is not in Read Write mode.";
        }

        var caps = new QueryStoreCapabilitiesDto(supportsWaitStats, CanRead: true, canWrite, writeBlockedReason);
        return new QueryStoreQueryResult("overview", args.Database, 0, Options: options, Capabilities: caps, Summary: summary);
    }

    private static async Task<QueryStoreQueryResult> ReadRankedAsync(SqlConnection connection, QueryStoreQueryArgs args, string metric, bool supportsWaitStats, DateTimeOffset nowUtc, CancellationToken token)
    {
        var view = args.View is null or "overview" ? "regressed" : args.View;
        var statistic = args.Statistic ?? "avg";
        var top = Math.Clamp(args.Top ?? 50, 1, QueryStoreSql.MaxQueries);
        var minutes = QueryStoreSql.WindowMinutes(args.Window);
        var search = string.IsNullOrWhiteSpace(args.SearchText) ? null : CatalogSql.EscapeLike(args.SearchText.Trim());
        var trackedFilter = view == "tracked"
            ? args.QueryId is not null ? TrackedFilterKind.QueryId : search is not null ? TrackedFilterKind.SearchText : TrackedFilterKind.None
            : TrackedFilterKind.None;

        await using var cmd = connection.CreateCommand();
        cmd.CommandTimeout = 0;
        cmd.CommandText = QueryStoreSql.RankedSql(view, metric, statistic, supportsWaitStats, trackedFilter);
        cmd.Parameters.Add(new SqlParameter("@top", SqlDbType.Int) { Value = top + 1 });
        if (view == "regressed")
        {
            var (endUtc, recentStartUtc, histStartUtc) = QueryStoreSql.RegressedBounds(args.Window, nowUtc);
            cmd.Parameters.Add(new SqlParameter("@end_utc", SqlDbType.DateTimeOffset) { Value = endUtc + QueryStoreSql.EndSlack });
            cmd.Parameters.Add(new SqlParameter("@recent_start_utc", SqlDbType.DateTimeOffset) { Value = recentStartUtc });
            cmd.Parameters.Add(new SqlParameter("@hist_start_utc", SqlDbType.DateTimeOffset) { Value = histStartUtc });
        }
        else
        {
            cmd.Parameters.Add(new SqlParameter("@end_utc", SqlDbType.DateTimeOffset) { Value = nowUtc + QueryStoreSql.EndSlack });
            cmd.Parameters.Add(new SqlParameter("@start_utc", SqlDbType.DateTimeOffset) { Value = nowUtc.AddMinutes(-minutes) });
        }
        if (trackedFilter == TrackedFilterKind.QueryId)
            cmd.Parameters.Add(new SqlParameter("@query_id", SqlDbType.BigInt) { Value = args.QueryId!.Value });
        else if (trackedFilter == TrackedFilterKind.SearchText)
            cmd.Parameters.Add(new SqlParameter("@search", SqlDbType.NVarChar, 400) { Value = search! });

        var rows = new List<QueryStoreRankedRowDto>();
        var truncated = false;
        await using var reader = await cmd.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
        {
            if (rows.Count >= top)
            {
                truncated = true;
                break;
            }
            rows.Add(new QueryStoreRankedRowDto(
                QueryId: ToLong(reader, 0),
                ObjectId: ToInt(reader, 1),
                ObjectName: Str(reader, 2),
                SqlPreview: NormalizePreview(Str(reader, 3)),
                Executions: ToLong(reader, 4),
                MetricValue: ToDouble(reader, 5),
                RecentMetricValue: ToNullableDouble(reader, 6),
                HistoryMetricValue: ToNullableDouble(reader, 7),
                RegressionDelta: ToNullableDouble(reader, 8),
                PlanCount: ToInt(reader, 9),
                HasForcedPlan: ToBool(reader, 10),
                HasForceFailure: ToBool(reader, 11),
                LastExecutionTime: ToIsoTime(reader, 12)));
        }

        return new QueryStoreQueryResult("ranked", args.Database, 0, Rows: rows, Truncated: truncated ? true : null);
    }

    private static async Task<QueryStoreQueryResult> ReadDetailAsync(SqlConnection connection, QueryStoreQueryArgs args, string metric, bool supportsWaitStats, DateTimeOffset nowUtc, CancellationToken token)
    {
        var statistic = args.Statistic ?? "avg";
        var minutes = QueryStoreSql.WindowMinutes(args.Window);
        var startUtc = nowUtc.AddMinutes(-minutes);

        await using var cmd = connection.CreateCommand();
        cmd.CommandTimeout = 0;
        cmd.CommandText = QueryStoreSql.DetailSql(metric, statistic, supportsWaitStats);
        cmd.Parameters.Add(new SqlParameter("@query_id", SqlDbType.BigInt) { Value = args.QueryId!.Value });
        cmd.Parameters.Add(new SqlParameter("@start_utc", SqlDbType.DateTimeOffset) { Value = startUtc });
        cmd.Parameters.Add(new SqlParameter("@end_utc", SqlDbType.DateTimeOffset) { Value = nowUtc + QueryStoreSql.EndSlack });

        await using var reader = await cmd.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token))
        {
            return new QueryStoreQueryResult("detail", args.Database, 0,
                Error: new QueryStoreError("NOT_FOUND", $"Query ID {args.QueryId} was not found in Query Store.", false));
        }

        var queryId = ToLong(reader, 0);
        var objectId = ToInt(reader, 1);
        var objectName = Str(reader, 2);
        var sqlText = Str(reader, 3) ?? "";
        var sqlTruncated = ToBool(reader, 4);

        var plans = new List<QueryStorePlanDto>();
        var plansTruncated = false;
        if (await reader.NextResultAsync(token))
        {
            while (await reader.ReadAsync(token))
            {
                if (plans.Count >= QueryStoreSql.MaxPlansPerQuery)
                {
                    plansTruncated = true;
                    break;
                }
                plans.Add(new QueryStorePlanDto(
                    PlanId: ToLong(reader, 0),
                    QueryId: ToLong(reader, 1),
                    IsForcedPlan: ToBool(reader, 2),
                    ForceFailureCount: ToInt(reader, 3),
                    LastForceFailureReasonDesc: Str(reader, 4),
                    IsTrivialPlan: ToBool(reader, 5),
                    IsParallelPlan: ToBool(reader, 6),
                    CompatibilityLevel: ToInt(reader, 7),
                    EngineVersion: Str(reader, 8),
                    CountCompiles: ToLong(reader, 9),
                    LastExecutionTime: ToIsoTime(reader, 10),
                    Executions: ToLong(reader, 11),
                    MetricValue: ToDouble(reader, 12),
                    AvgDurationMs: ToDouble(reader, 13),
                    AvgCpuMs: ToDouble(reader, 14),
                    AvgLogicalReads: ToDouble(reader, 15),
                    AvgWaitTimeMs: supportsWaitStats ? ToNullableDouble(reader, 16) : null));
            }
        }

        var intervals = new List<QueryStoreIntervalPointDto>();
        var distinctIntervals = new HashSet<long>();
        var intervalsTruncated = false;
        if (await reader.NextResultAsync(token))
        {
            while (await reader.ReadAsync(token))
            {
                var intervalId = ToLong(reader, 0);
                if (!distinctIntervals.Contains(intervalId))
                {
                    if (distinctIntervals.Count >= QueryStoreSql.MaxIntervals)
                    {
                        intervalsTruncated = true;
                        break;
                    }
                    distinctIntervals.Add(intervalId);
                }
                intervals.Add(new QueryStoreIntervalPointDto(
                    IntervalId: intervalId,
                    StartTime: ToIsoTime(reader, 1) ?? "",
                    EndTime: ToIsoTime(reader, 2) ?? "",
                    PlanId: ToLong(reader, 3),
                    Executions: ToLong(reader, 4),
                    MetricValue: ToDouble(reader, 5),
                    AvgDurationMs: ToDouble(reader, 6),
                    AvgCpuMs: ToDouble(reader, 7),
                    AvgLogicalReads: ToDouble(reader, 8),
                    AvgWaitTimeMs: supportsWaitStats ? ToNullableDouble(reader, 9) : null));
            }
        }
        // Return chronological order (start_time ASC, interval_id ASC, plan_id ASC) for timeline plotting.
        intervals.Sort(static (a, b) =>
        {
            var cmp = string.CompareOrdinal(a.StartTime, b.StartTime);
            if (cmp != 0) return cmp;
            cmp = a.IntervalId.CompareTo(b.IntervalId);
            return cmp != 0 ? cmp : a.PlanId.CompareTo(b.PlanId);
        });

        return new QueryStoreQueryResult("detail", args.Database, 0,
            Detail: new QueryStoreDetailDto(queryId, objectId, objectName, sqlText, sqlTruncated ? true : null, plans, intervals,
                intervalsTruncated ? true : null, plansTruncated ? true : null, AsOf: nowUtc.ToString("O", CultureInfo.InvariantCulture)));
    }

    private static async Task<QueryStoreQueryResult> ReadPlanXmlAsync(SqlConnection connection, QueryStoreQueryArgs args, CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandTimeout = 0;
        cmd.CommandText = QueryStoreSql.PlanXmlSql;
        cmd.Parameters.Add(new SqlParameter("@query_id", SqlDbType.BigInt) { Value = args.QueryId!.Value });
        cmd.Parameters.Add(new SqlParameter("@plan_id", SqlDbType.BigInt) { Value = args.PlanId!.Value });

        await using var reader = await cmd.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token))
        {
            return new QueryStoreQueryResult("planXml", args.Database, 0,
                Error: new QueryStoreError("NOT_FOUND", $"Plan ID {args.PlanId} for Query ID {args.QueryId} was not found in Query Store.", false));
        }

        if (reader.IsDBNull(2))
        {
            return new QueryStoreQueryResult("planXml", args.Database, 0,
                Error: new QueryStoreError("NOT_FOUND", "No Showplan XML is stored in Query Store for this plan.", false));
        }

        var xmlBytes = ToLong(reader, 2);
        var planXml = Str(reader, 3);
        if (xmlBytes > QueryStoreSql.MaxPlanXmlUtf16Bytes || planXml is null)
        {
            return new QueryStoreQueryResult("planXml", args.Database, 0,
                Error: new QueryStoreError("TOO_LARGE", "Showplan XML exceeds the 16 MiB Query Store limit.", false));
        }
        var utf8Bytes = Encoding.UTF8.GetByteCount(planXml);
        if (utf8Bytes > QueryStoreSql.MaxPlanXmlBytes)
        {
            return new QueryStoreQueryResult("planXml", args.Database, 0,
                Error: new QueryStoreError("TOO_LARGE", "Showplan XML exceeds the 16 MiB Query Store limit.", false));
        }

        return new QueryStoreQueryResult("planXml", args.Database, 0,
            Plan: new QueryStorePlanXmlDto(ToLong(reader, 0), ToLong(reader, 1), planXml, utf8Bytes));
    }

    internal static QueryStoreError ClassifySqlError(SqlException error, string database) => error.Number switch
    {
        229 or 297 or 300 => new QueryStoreError("PERMISSION_DENIED",
            $"VIEW DATABASE STATE (or VIEW DATABASE PERFORMANCE STATE) permission is required to read Query Store in {database}.", false),
        911 or 916 or 924 or 942 or 945 or 952 or 4060 => new QueryStoreError("DATABASE_UNAVAILABLE",
            $"Database {database} is unavailable or cannot be opened.", true),
        1222 => new QueryStoreError("BLOCKED", "Reading Query Store was blocked by another session's lock. Retry.", true),
        -2 => new QueryStoreError("TIMEOUT", "Reading Query Store timed out.", true),
        12406 or 12407 => new QueryStoreError("QUERY_STORE_OFF", $"Query Store is not enabled for {database}.", false),
        _ when error.Class >= 20 => new QueryStoreError("CONNECTION_LOST", "The connection to SQL Server was lost while reading Query Store.", true),
        _ => new QueryStoreError("SQL_ERROR", ExplorerLabels.Clip(error.Message, 512), true)
    };

    private static QueryStoreQueryResult Failed(QueryStoreQueryArgs args, Stopwatch watch, string code, string message, bool retryable) =>
        new(args.Operation, args.Database, watch.ElapsedMilliseconds, Error: new QueryStoreError(code, message, retryable));

    private static QueryStoreQueryResult Failed(QueryStoreQueryArgs args, Stopwatch watch, QueryStoreError error) =>
        new(args.Operation, args.Database, watch.ElapsedMilliseconds, Error: error);

    private static string NormalizePreview(string? sql)
    {
        if (string.IsNullOrWhiteSpace(sql)) return "";
        var flat = string.Join(' ', sql.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return flat.Length > QueryStoreSql.MaxSqlPreviewChars ? flat[..QueryStoreSql.MaxSqlPreviewChars] : flat;
    }

    private static int ToInt(SqlDataReader r, int i) => r.IsDBNull(i) ? 0 : Convert.ToInt32(r.GetValue(i), CultureInfo.InvariantCulture);
    private static long ToLong(SqlDataReader r, int i) => r.IsDBNull(i) ? 0L : Convert.ToInt64(r.GetValue(i), CultureInfo.InvariantCulture);
    private static double ToDouble(SqlDataReader r, int i) => r.IsDBNull(i) ? 0.0 : Convert.ToDouble(r.GetValue(i), CultureInfo.InvariantCulture);
    private static double? ToNullableDouble(SqlDataReader r, int i) => r.IsDBNull(i) ? null : Convert.ToDouble(r.GetValue(i), CultureInfo.InvariantCulture);
    private static bool ToBool(SqlDataReader r, int i) => !r.IsDBNull(i) && Convert.ToBoolean(r.GetValue(i), CultureInfo.InvariantCulture);
    private static string? Str(SqlDataReader r, int i) => r.IsDBNull(i) ? null : Convert.ToString(r.GetValue(i), CultureInfo.InvariantCulture);
    private static string? ToIsoTime(SqlDataReader r, int i)
    {
        if (r.IsDBNull(i)) return null;
        var val = r.GetValue(i);
        return val switch
        {
            DateTimeOffset dto => dto.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture),
            DateTime dt => DateTime.SpecifyKind(dt, DateTimeKind.Utc).ToString("O", CultureInfo.InvariantCulture),
            _ => Convert.ToString(val, CultureInfo.InvariantCulture)
        };
    }
}
