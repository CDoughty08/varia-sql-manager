using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Activity;

/// <summary>Implements <c>deadlocks.list</c> and <c>deadlocks.get</c> over SQL Server's <c>system_health</c>
/// Extended Events session (materializing <c>ring_buffer</c> once into <c>@doc xml</c> before server-side
/// <c>.nodes()</c> shredding with truncation detection and salvage + newest-first bounded single-rollover <c>.xel</c>
/// read with its own linked time budget and <c>OPTION (MAXDOP 1)</c>). Cleanly gates off Azure SQL Database
/// (<c>EngineEdition == 5</c>) with guidance pointing to <c>master.sys.event_log</c> / database-scoped Extended
/// Events. Never logs SQL or object names.</summary>
internal sealed class DeadlockReader
{
    public const int DefaultLimit = 25;
    public const int MaxLimit = 50;
    public const int MaxCacheEntriesPerConnection = 50;
    public const long MaxCacheBytesPerConnection = 8L * 1024 * 1024;
    public const long MaxListReadChars = 16L * 1024 * 1024;
    public const int XelBudgetReserveMs = 2_000;
    public const int SingleOffsetMaxRows = 16;
    public const string AzureSqlDbNote =
        "Server-level system_health Extended Events are not available on Azure SQL Database. Inspect deadlocks using master.sys.event_log (WHERE event_type = 'deadlock') or a database-scoped Extended Events session, or open a saved .xdl file.";
    public const string UnsupportedServerNote =
        "Live system_health deadlock collection requires SQL Server 2016 or later (or Azure SQL Managed Instance). You can still open saved .xdl files directly.";

    private readonly IActivityHost host;
    private readonly LiveService live;
    private readonly ConcurrentDictionary<string, ConnectionDeadlockCache> caches = new(StringComparer.Ordinal);
    private int poolClears;

    internal int ListBudgetMs { get; set; } = 15_000;
    internal int GetBudgetMs { get; set; } = 15_000;
    internal long ListReadCharBudget { get; set; } = MaxListReadChars;
    internal int PoolClears => Volatile.Read(ref poolClears);

    /// <summary>Optional offline statement runner for unit checks (exercises full validation, edition gating,
    /// ring_buffer truncation fallback, bounded .xel reads, and XML parsing without opening a live SqlConnection).</summary>
    internal Func<DeadlockStatement, IReadOnlyDictionary<string, object?>, CancellationToken, Task<List<object?[]>>>? TestReadAsync { get; set; }

    public DeadlockReader(IActivityHost host, LiveService live)
    {
        this.host = host;
        this.live = live;
    }

    public void Forget(string connectionId) => caches.TryRemove(connectionId, out _);

    private static RequestException Invalid(string detail) => new("INVALID_PARAMS", "Invalid deadlock request: " + detail);

    public static int Validate(DeadlocksListArgs args)
    {
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        var limit = args.Limit ?? DefaultLimit;
        if (limit < 1 || limit > MaxLimit) throw Invalid("limit.");
        return limit;
    }

    public static void Validate(DeadlocksGetArgs args)
    {
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (string.IsNullOrWhiteSpace(args.DeadlockId) || args.DeadlockId.Length > DeadlockXmlParser.MaxIdChars
            || args.DeadlockId.Any(c => c < 0x20 || c == 0x7f))
            throw Invalid("deadlockId.");
        if (args.Source is not null and not ("ring_buffer" or "xel"))
            throw Invalid("source.");
    }

    /// <summary>Checks whether the connected server supports server-level system_health XE. Returns a non-null note
    /// when unsupported (Azure SQL DB EngineEdition == 5, other cloud editions, or SQL Server &lt; 2016).</summary>
    internal static string? UnsupportedReason(ServerProfile profile)
    {
        if (profile.EngineEdition == 5) return AzureSqlDbNote;
        // Supported: box SQL Server (1, 2, 3, 4) and Azure SQL Managed Instance (8), SQL Server 2016+ (major >= 13 or MI).
        var supportedEdition = profile.EngineEdition is 1 or 2 or 3 or 4 or 8;
        if (!supportedEdition) return UnsupportedServerNote;
        if (profile.EngineEdition != 8 && profile.Major < 13) return UnsupportedServerNote;
        return null;
    }

    private static bool IsPermissionError(SqlException error) => error.Number is 297 or 300 or 229;

    public async Task<DeadlocksListResult> ListAsync(DeadlocksListArgs args, CancellationToken token)
    {
        var limit = Validate(args);
        var watch = Stopwatch.StartNew();
        var profile = host.Profile(args.ConnectionId) ?? throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        if (UnsupportedReason(profile) is { } unsupported)
            return new DeadlocksListResult("unsupported", [], watch.ElapsedMilliseconds, Note: unsupported);

        var permission = LiveConnections.ServerStatePermission(profile);
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
        budget.CancelAfter(ListBudgetMs);
        var gated = false;
        try
        {
            return await live.RunGatedAsync(args.ConnectionId, ListBudgetMs, inside =>
            {
                gated = true;
                return ReadListAsync(args.ConnectionId, limit, permission, watch, inside, token);
            }, budget.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!gated && budget.IsCancellationRequested && !token.IsCancellationRequested)
        {
            throw new RequestException("BUSY", SessionActions.DetailsBusy);
        }
        catch (Exception error) when (budget.IsCancellationRequested && !token.IsCancellationRequested && error is OperationCanceledException or SqlException or InvalidOperationException)
        {
            return new DeadlocksListResult("error", [], watch.ElapsedMilliseconds,
                Error: ActivityErrors.Create("TIMEOUT", $"Reading system_health deadlocks timed out after {ListBudgetMs / 1000} s."));
        }
    }

    private async Task<DeadlocksListResult> ReadListAsync(
        string connectionId,
        int limit,
        string permission,
        Stopwatch watch,
        CancellationToken token,
        CancellationToken callerToken)
    {
        var candidates = new List<CachedDeadlock>();
        var ringBufferTruncated = false;
        var ringBufferSalvaged = false;
        var usedRingBuffer = false;
        var usedXel = false;
        var hasEventFileTarget = false;
        var truncatedList = false;
        var xelFailed = false;
        // Split the 16 Mi-char per-refresh read budget so ring_buffer takes at most half (8 Mi chars, already 2x
        // the 8 MiB UTF-16 cache limit) while .xel is guaranteed at least 8 Mi chars (and up to the full 16 Mi chars
        // when ring_buffer is small) with its own row-0 floor so stale ring_buffer rows never starve newer .xel rows.
        var halfBudget = Math.Max(1L, ListReadCharBudget / 2);
        var ringBudget = new ReadCharBudget(halfBudget);
        ReadCharBudget? xelBudget = null;
        string? note = null;

        SqlConnection? connection = null;
        var opened = false;
        var healthy = false;
        var anyQueryAborted = false;
        try
        {
            if (TestReadAsync is null)
            {
                connection = host.MonitorConnection(connectionId);
                try
                {
                    await host.OpenAsync(connection, token).ConfigureAwait(false);
                    opened = true;
                }
                catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
                {
                    return new DeadlocksListResult("error", [], watch.ElapsedMilliseconds, Error: ActivityErrors.SignIn(error));
                }
                catch (SqlException error) when (!token.IsCancellationRequested)
                {
                    return new DeadlocksListResult("error", [], watch.ElapsedMilliseconds, Error: ActivityErrors.From(error, permission, connecting: true));
                }
            }

            // 1. Read system_health ring_buffer first by materializing target_data once into @doc xml before server-side
            // .nodes() shredding (avoids per-row XML re-casting/re-shredding; detects both valid-XML truncated="1" output
            // capping and invalid-XML NULL / error 9400 truncation).
            try
            {
                var (ringRows, ringCancelled) = await QueryAsync(connection, DeadlockSql.RingBuffer,
                    new Dictionary<string, object?>
                    {
                        ["@row_cap"] = limit + 1,
                        ["@max_chars"] = DeadlockXmlParser.MaxXmlChars
                    }, limit + 1, token, ringBudget).ConfigureAwait(false);
                if (ringCancelled) anyQueryAborted = true;
                if (ringRows.Count > 0)
                {
                    usedRingBuffer = true;
                    if (ringRows.Count > limit) truncatedList = true;
                    var firstRow = ringRows[0];
                    var wasTruncated = firstRow[1] is true or 1;
                    var outputTruncated = firstRow.Length > 3 && firstRow[3] is true or 1;
                    if (wasTruncated)
                    {
                        ringBufferTruncated = true;
                        ringBufferSalvaged = true;
                        var rawTarget = firstRow[2] as string;
                        var salvaged = DeadlockXmlParser.SalvageRingBufferEvents(rawTarget, MaxLimit);
                        AddParsedCandidates(candidates, salvaged, "ring_buffer", fileName: null, fileOffset: null);
                    }
                    else
                    {
                        if (outputTruncated)
                            ringBufferTruncated = true;
                        foreach (var row in ringRows.Take(limit))
                        {
                            var eventXml = row[0] as string;
                            if (string.IsNullOrWhiteSpace(eventXml)) continue;
                            if (DeadlockXmlParser.ExtractDeadlockFromEventXml(eventXml) is { } extracted)
                            {
                                AddParsedCandidates(candidates, [extracted], "ring_buffer", fileName: null, fileOffset: null);
                            }
                        }
                    }
                }
            }
            catch (SqlException error) when (error.Number == 9400)
            {
                // SQL Server invalid-XML ring_buffer truncation fallback: read raw text and salvage complete events.
                ringBufferTruncated = true;
                ringBufferSalvaged = true;
                usedRingBuffer = true;
                try
                {
                    var (rawRows, rawCancelled) = await QueryAsync(connection, DeadlockSql.RingBufferRawFallback,
                        new Dictionary<string, object?> { ["@max_chars"] = DeadlockXmlParser.MaxXmlChars }, 1, token, ringBudget).ConfigureAwait(false);
                    if (rawCancelled) anyQueryAborted = true;
                    if (rawRows.Count > 0 && rawRows[0][0] is string raw)
                    {
                        var salvaged = DeadlockXmlParser.SalvageRingBufferEvents(raw, MaxLimit);
                        AddParsedCandidates(candidates, salvaged, "ring_buffer", fileName: null, fileOffset: null);
                    }
                }
                catch (SqlException fallbackError) when (IsPermissionError(fallbackError))
                {
                    return new DeadlocksListResult("permissionDenied", [], watch.ElapsedMilliseconds,
                        Note: $"Viewing system_health deadlocks requires {permission}.",
                        Error: ActivityErrors.From(fallbackError, permission));
                }
                catch (SqlException fallbackError) when (!token.IsCancellationRequested)
                {
                    return new DeadlocksListResult("error", [], watch.ElapsedMilliseconds, Error: ActivityErrors.From(fallbackError, permission));
                }
            }
            catch (SqlException error) when (IsPermissionError(error))
            {
                return new DeadlocksListResult("permissionDenied", [], watch.ElapsedMilliseconds,
                    Note: $"Viewing system_health deadlocks requires {permission}.",
                    Error: ActivityErrors.From(error, permission));
            }
            catch (SqlException error) when (!token.IsCancellationRequested)
            {
                return new DeadlocksListResult("error", [], watch.ElapsedMilliseconds, Error: ActivityErrors.From(error, permission));
            }

            // 2. If ring_buffer was truncated (output_truncated="1" or salvage) or returned fewer than limit entries,
            // read the single latest rollover .xel file newest-first with its own guaranteed read budget and linked
            // time budget (leaving headroom before ListBudgetMs and main's 20 s IPC deadline) so a slow .xel scan
            // preserves already-parsed ring_buffer results instead of failing the refresh with TIMEOUT.
            if (ringBufferTruncated || candidates.Count < limit)
            {
                using var xelBudgetCts = CancellationTokenSource.CreateLinkedTokenSource(token);
                var xelTimedOut = false;
                if (usedRingBuffer)
                {
                    var reserveMs = Math.Min(XelBudgetReserveMs, Math.Max(100, ListBudgetMs / 3));
                    var xelTimeoutMs = ListBudgetMs - watch.ElapsedMilliseconds - reserveMs;
                    if (xelTimeoutMs <= 0)
                        xelTimedOut = true;
                    else
                        xelBudgetCts.CancelAfter((int)Math.Min(int.MaxValue, xelTimeoutMs));
                }

                callerToken.ThrowIfCancellationRequested();
                if (xelTimedOut)
                {
                    xelFailed = true;
                    truncatedList = true;
                    note ??= "The system_health event_file target could not be read within the time budget; showing ring_buffer results.";
                }
                else
                {
                    var xelToken = xelBudgetCts.Token;
                    try
                    {
                        var (targetRows, targetCancelled) = await QueryAsync(connection, DeadlockSql.EventFileTarget,
                            new Dictionary<string, object?> { ["@max_chars"] = 65_536 }, 1, xelToken).ConfigureAwait(false);
                        if (targetCancelled) anyQueryAborted = true;
                        var xelPath = targetRows.Count > 0 ? DeadlockXmlParser.ExtractEventFilePath(targetRows[0][0] as string) : null;
                        if (!string.IsNullOrEmpty(xelPath))
                        {
                            hasEventFileTarget = true;
                            var xelBudgetCap = Math.Max(halfBudget, ListReadCharBudget - ringBudget.CharsRead);
                            xelBudget = new ReadCharBudget(xelBudgetCap);
                            var (xelRows, xelCancelled) = await QueryAsync(connection, DeadlockSql.XelFileList,
                                new Dictionary<string, object?>
                                {
                                    ["@row_cap"] = limit + 1,
                                    ["@max_chars"] = DeadlockXmlParser.MaxXmlChars,
                                    ["@xel_file"] = xelPath,
                                    ["@initial_file"] = DBNull.Value,
                                    ["@initial_offset"] = DBNull.Value
                                }, limit + 1, xelToken, xelBudget).ConfigureAwait(false);
                            if (xelCancelled) anyQueryAborted = true;
                            if (xelRows.Count > 0 || !xelBudget.Exceeded)
                                usedXel = true;
                            if (xelRows.Count > limit) truncatedList = true;
                            foreach (var row in xelRows.Take(limit))
                            {
                                var fileName = row[0] as string;
                                var fileOffset = row[1] is long l ? l : row[1] is int iv ? (long?)iv : null;
                                var eventXml = row[2] as string;
                                if (DeadlockXmlParser.ExtractDeadlockFromEventXml(eventXml) is { } extracted)
                                    AddParsedCandidates(candidates, [extracted], "xel", fileName, fileOffset);
                            }
                        }
                    }
                    catch (SqlException error) when (IsPermissionError(error))
                    {
                        if (!usedRingBuffer)
                        {
                            return new DeadlocksListResult("permissionDenied", [], watch.ElapsedMilliseconds,
                                Note: $"Viewing system_health deadlocks requires {permission}.",
                                Error: ActivityErrors.From(error, permission));
                        }
                        xelFailed = true;
                        anyQueryAborted = true;
                        truncatedList = true;
                        note = $"The system_health event_file target could not be read ({permission} required); showing ring_buffer results only.";
                    }
                    catch (Exception error) when (usedRingBuffer && !callerToken.IsCancellationRequested
                        && (xelBudgetCts.IsCancellationRequested || error is SqlException { Number: -2 })
                        && error is OperationCanceledException or SqlException or InvalidOperationException)
                    {
                        // Ring buffer already succeeded; preserve its entries instead of failing with TIMEOUT.
                        xelFailed = true;
                        anyQueryAborted = true;
                        truncatedList = true;
                        note ??= "The system_health event_file target could not be read within the time budget; showing ring_buffer results.";
                    }
                    catch (SqlException) when (usedRingBuffer && !callerToken.IsCancellationRequested)
                    {
                        // Ring buffer already succeeded; tolerate inaccessible .xel path (e.g., restricted filesystem / MI).
                        xelFailed = true;
                        anyQueryAborted = true;
                        truncatedList = true;
                        note ??= "The system_health event_file target could not be read; showing ring_buffer results.";
                    }
                    catch (SqlException error) when (!token.IsCancellationRequested)
                    {
                        return new DeadlocksListResult("error", [], watch.ElapsedMilliseconds, Error: ActivityErrors.From(error, permission));
                    }
                }
            }
            healthy = opened && !anyQueryAborted && !token.IsCancellationRequested;
        }
        finally
        {
            await ReleaseConnectionAsync(connection, opened, healthy, token).ConfigureAwait(false);
        }

        if (!usedRingBuffer && !usedXel)
        {
            return new DeadlocksListResult("unavailable", [], watch.ElapsedMilliseconds,
                Note: "The system_health Extended Events session is not running or has no active ring_buffer or event_file target on this server.");
        }

        // Deduplicate by canonical parsed graph hash + timestamp, prefer xel metadata if both saw the same event, newest first.
        var deduped = new Dictionary<string, CachedDeadlock>(StringComparer.Ordinal);
        foreach (var item in candidates)
        {
            if (!deduped.TryGetValue(item.DedupeKey, out var existing)
                || (existing.Entry.Source == "ring_buffer" && item.Entry.Source == "xel"))
            {
                deduped[item.DedupeKey] = item;
            }
        }

        var ordered = deduped.Values
            .OrderByDescending(c => c.Entry.TimestampUtc, StringComparer.Ordinal)
            .ThenByDescending(c => c.Entry.FileOffset ?? 0)
            .ToList();
        if (ordered.Count > limit)
        {
            truncatedList = true;
            ordered = ordered.Take(limit).ToList();
        }

        // Enforce honest UTF-16 memory cache budget: omit uncacheable rb:-id entries (which have no re-fetch path)
        // rather than listing entries that deadlocks.get would fail with notFound on every refresh. Once the budget is
        // exhausted for rb: entries, omit all subsequent older rb: entries in order so newer ones are never skipped
        // in favor of older smaller ones.
        var kept = new List<CachedDeadlock>(ordered.Count);
        var toCache = new List<CachedDeadlock>(ordered.Count);
        long cachedBytes = 0;
        var rbBudgetExhausted = false;
        foreach (var item in ordered)
        {
            var isRefetchableXel = item.Entry.Id.StartsWith("xel:", StringComparison.Ordinal);
            var fitsInCache = toCache.Count < MaxCacheEntriesPerConnection
                && (cachedBytes + item.MemoryBytes <= MaxCacheBytesPerConnection || toCache.Count == 0);
            if (!isRefetchableXel && rbBudgetExhausted)
            {
                truncatedList = true;
                continue;
            }
            if (fitsInCache)
            {
                toCache.Add(item);
                cachedBytes += item.MemoryBytes;
                kept.Add(item);
            }
            else if (isRefetchableXel)
            {
                kept.Add(item);
            }
            else
            {
                rbBudgetExhausted = true;
                truncatedList = true;
            }
        }

        // Update bounded per-connection cache for fast deadlocks.get, guarded against racing DisconnectAsync / Forget().
        if (host.Profile(connectionId) is not null)
        {
            var cache = caches.GetOrAdd(connectionId, _ => new ConnectionDeadlockCache());
            cache.Replace(toCache);
            if (host.Profile(connectionId) is null)
                caches.TryRemove(connectionId, out _);
        }

        var readBudgetExceeded = ringBudget.Exceeded || (xelBudget?.Exceeded ?? false);
        if (readBudgetExceeded)
            truncatedList = true;

        var sourceUsed = usedRingBuffer && usedXel ? "both" : usedXel ? "xel" : "ring_buffer";
        if (ringBufferTruncated)
        {
            if (usedXel)
            {
                note = ringBufferSalvaged
                    ? "The system_health ring_buffer XML was truncated; complete events were salvaged and supplemented from the latest .xel rollover file."
                    : "The system_health ring_buffer hit SQL Server's output cap (truncated=\"1\"), omitting its newest events; results were supplemented from the latest .xel rollover file.";
            }
            else if (note is not null)
            {
                note = ringBufferSalvaged
                    ? $"The system_health ring_buffer XML was truncated and the newest ring_buffer events were left out; complete events were salvaged. {note}"
                    : $"The system_health ring_buffer hit SQL Server's output cap (truncated=\"1\"), so the newest ring_buffer events were left out. {note}";
            }
            else if (hasEventFileTarget && (xelBudget?.Exceeded ?? false))
            {
                note = ringBufferSalvaged
                    ? "The system_health ring_buffer XML was truncated and reading the event_file target was capped by the per-refresh read budget; complete events were salvaged, and the newest ring_buffer events were left out."
                    : "The system_health ring_buffer hit SQL Server's output cap (truncated=\"1\") and reading the event_file target was capped by the per-refresh read budget, so the newest ring_buffer events were left out.";
            }
            else
            {
                note = ringBufferSalvaged
                    ? "The system_health ring_buffer XML was truncated and no event_file target was available; complete events were salvaged, and the newest ring_buffer events were left out."
                    : "The system_health ring_buffer hit SQL Server's output cap (truncated=\"1\") and no event_file target was available, so the newest ring_buffer events were left out.";
            }
        }
        if (readBudgetExceeded)
        {
            var readBudgetNote = "Stopped reading additional deadlock events after reaching the 16 Mi-character per-refresh read budget.";
            note = note is null ? readBudgetNote : $"{note} {readBudgetNote}";
        }
        if (rbBudgetExhausted)
        {
            var budgetNote = "Older ring_buffer deadlocks beyond the 8 MiB in-memory cache budget were omitted.";
            note = note is null ? budgetNote : $"{note} {budgetNote}";
        }

        var coverageLost = xelFailed
            || (ringBufferTruncated && !usedXel)
            || readBudgetExceeded
            || rbBudgetExhausted;

        var entries = kept.Select(c => c.Entry).ToList();
        return new DeadlocksListResult(
            State: entries.Count > 0 ? "ok" : "empty",
            Entries: entries,
            ElapsedMs: watch.ElapsedMilliseconds,
            SourceUsed: sourceUsed,
            Truncated: truncatedList ? true : null,
            RingBufferTruncated: ringBufferTruncated ? true : null,
            CoverageLost: coverageLost ? true : null,
            Note: note);
    }

    public async Task<DeadlocksGetResult> GetAsync(DeadlocksGetArgs args, CancellationToken token)
    {
        Validate(args);
        var watch = Stopwatch.StartNew();
        var profile = host.Profile(args.ConnectionId) ?? throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first.");
        if (UnsupportedReason(profile) is { } unsupported)
            return new DeadlocksGetResult("unsupported", args.DeadlockId, watch.ElapsedMilliseconds, Note: unsupported);

        // Fast path: served directly from bounded per-connection XML cache populated by deadlocks.list.
        // Returns XML only (not duplicated parsed graph) so wire payloads stay well under the 16 MiB response cap.
        if (caches.TryGetValue(args.ConnectionId, out var cache) && cache.TryGet(args.DeadlockId, out var cached))
        {
            return new DeadlocksGetResult(
                State: "present",
                DeadlockId: cached.Entry.Id,
                ElapsedMs: watch.ElapsedMilliseconds,
                TimestampUtc: cached.Entry.TimestampUtc,
                Source: cached.Entry.Source,
                Xml: cached.Xml,
                XmlBytes: cached.XmlBytes);
        }

        // Rollover .xel scan filtered by file_offset + hash for xel:<offset>:<hash> ids if cache was evicted or skipped.
        if (TryParseXelId(args.DeadlockId, out var offset, out var expectedHash))
        {
            var permission = LiveConnections.ServerStatePermission(profile);
            using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
            budget.CancelAfter(GetBudgetMs);
            var gated = false;
            try
            {
                return await live.RunGatedAsync(args.ConnectionId, GetBudgetMs, inside =>
                {
                    gated = true;
                    return ReadSingleXelAsync(args.ConnectionId, args.DeadlockId, offset, expectedHash, permission, watch, inside);
                }, budget.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!gated && budget.IsCancellationRequested && !token.IsCancellationRequested)
            {
                throw new RequestException("BUSY", SessionActions.DetailsBusy);
            }
            catch (Exception error) when (budget.IsCancellationRequested && !token.IsCancellationRequested && error is OperationCanceledException or SqlException or InvalidOperationException)
            {
                return new DeadlocksGetResult("error", args.DeadlockId, watch.ElapsedMilliseconds,
                    Error: ActivityErrors.Create("TIMEOUT", $"Reading deadlock graph timed out after {GetBudgetMs / 1000} s."));
            }
        }

        return new DeadlocksGetResult("notFound", args.DeadlockId, watch.ElapsedMilliseconds,
            Note: "The requested deadlock is no longer in the recent buffer. Refresh the deadlock list to reload.");
    }

    private async Task<DeadlocksGetResult> ReadSingleXelAsync(
        string connectionId,
        string deadlockId,
        long offset,
        string expectedHash,
        string permission,
        Stopwatch watch,
        CancellationToken token)
    {
        SqlConnection? connection = null;
        var opened = false;
        var healthy = false;
        var anyQueryAborted = false;
        try
        {
            if (TestReadAsync is null)
            {
                connection = host.MonitorConnection(connectionId);
                try
                {
                    await host.OpenAsync(connection, token).ConfigureAwait(false);
                    opened = true;
                }
                catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
                {
                    return new DeadlocksGetResult("error", deadlockId, watch.ElapsedMilliseconds, Error: ActivityErrors.SignIn(error));
                }
                catch (SqlException error) when (!token.IsCancellationRequested)
                {
                    return new DeadlocksGetResult("error", deadlockId, watch.ElapsedMilliseconds, Error: ActivityErrors.From(error, permission, connecting: true));
                }
            }
            var (targetRows, targetCancelled) = await QueryAsync(connection, DeadlockSql.EventFileTarget,
                new Dictionary<string, object?> { ["@max_chars"] = 65_536 }, 1, token).ConfigureAwait(false);
            if (targetCancelled) anyQueryAborted = true;
            var xelPath = targetRows.Count > 0 ? DeadlockXmlParser.ExtractEventFilePath(targetRows[0][0] as string) : null;
            if (string.IsNullOrEmpty(xelPath))
            {
                healthy = opened && !anyQueryAborted && !token.IsCancellationRequested;
                return new DeadlocksGetResult("notFound", deadlockId, watch.ElapsedMilliseconds, Note: "No active system_health event_file target was found.");
            }

            // Pass DBNull.Value for @initial_file/@initial_offset because SQL Server's fn_xe_file_target_read_file
            // skips rows with file_offset <= @initial_offset. Fetch up to 16 events sharing @target_offset and match by hash.
            var (rows, rowsCancelled) = await QueryAsync(connection, DeadlockSql.XelFileSingle,
                new Dictionary<string, object?>
                {
                    ["@max_chars"] = DeadlockXmlParser.MaxXmlChars,
                    ["@xel_file"] = xelPath,
                    ["@initial_file"] = DBNull.Value,
                    ["@initial_offset"] = DBNull.Value,
                    ["@target_offset"] = offset
                }, SingleOffsetMaxRows, token).ConfigureAwait(false);
            if (rowsCancelled) anyQueryAborted = true;
            healthy = opened && !anyQueryAborted && !token.IsCancellationRequested;

            (string TimestampUtc, string DeadlockXml)? matched = null;
            foreach (var row in rows)
            {
                if (DeadlockXmlParser.ExtractDeadlockFromEventXml(row[2] as string) is not { } candidate) continue;
                if (string.Equals(ShortHash(candidate.DeadlockXml), expectedHash, StringComparison.OrdinalIgnoreCase))
                {
                    matched = candidate;
                    break;
                }
            }

            if (matched is not { } extracted)
                return new DeadlocksGetResult("notFound", deadlockId, watch.ElapsedMilliseconds, Note: "The deadlock event could not be located at that .xel file offset.");

            if (extracted.DeadlockXml.Length > DeadlockXmlParser.MaxXmlChars)
                return new DeadlocksGetResult("tooLarge", deadlockId, watch.ElapsedMilliseconds, Note: "The deadlock XML exceeds the 4 MiB viewer limit.");

            string displayXml;
            try
            {
                _ = DeadlockXmlParser.ParseReport(extracted.DeadlockXml, out displayXml);
            }
            catch (RequestException error)
            {
                return new DeadlocksGetResult("error", deadlockId, watch.ElapsedMilliseconds,
                    Error: ActivityErrors.Create("SQL_ERROR", error.Message));
            }

            var xmlBytes = Encoding.UTF8.GetByteCount(displayXml);
            return new DeadlocksGetResult("present", deadlockId, watch.ElapsedMilliseconds,
                TimestampUtc: extracted.TimestampUtc, Source: "xel", Xml: displayXml, XmlBytes: xmlBytes);
        }
        catch (SqlException error) when (IsPermissionError(error))
        {
            return new DeadlocksGetResult("permissionDenied", deadlockId, watch.ElapsedMilliseconds,
                Note: $"Viewing system_health deadlocks requires {permission}.",
                Error: ActivityErrors.From(error, permission));
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            return new DeadlocksGetResult("error", deadlockId, watch.ElapsedMilliseconds, Error: ActivityErrors.From(error, permission));
        }
        finally
        {
            await ReleaseConnectionAsync(connection, opened, healthy, token).ConfigureAwait(false);
        }
    }

    /// <summary>Matches <see cref="SessionActions"/> pool teardown: a cancelled open never clears the shared monitor pool,
    /// while any timed-out, cancelled, early-aborted, or failed connection is probed with <see cref="LiveConnections.AnswersAsync"/>
    /// and evicted via <see cref="SqlConnection.ClearPool"/> when unhealthy.</summary>
    internal async Task ReleaseConnectionAsync(SqlConnection? connection, bool opened, bool healthy, CancellationToken token)
    {
        if (connection is null) return;
        if (!healthy && !opened && token.IsCancellationRequested) healthy = true;
        else if (!healthy) healthy = await LiveConnections.AnswersAsync(connection).ConfigureAwait(false);
        if (!healthy)
        {
            Interlocked.Increment(ref poolClears);
            try { SqlConnection.ClearPool(connection); }
            catch (InvalidOperationException) { /* A connection string SqlClient cannot pool: nothing pooled. */ }
        }
        await connection.DisposeAsync().ConfigureAwait(false);
    }

    private static void AddParsedCandidates(
        List<CachedDeadlock> into,
        List<(string TimestampUtc, string DeadlockXml)> events,
        string source,
        string? fileName,
        long? fileOffset)
    {
        foreach (var (timestamp, rawXml) in events)
        {
            if (string.IsNullOrWhiteSpace(rawXml) || rawXml.Length > DeadlockXmlParser.MaxXmlChars) continue;
            DeadlockGraphDto? graph;
            string xml;
            try
            {
                graph = DeadlockXmlParser.ParseReport(rawXml, out xml);
            }
            catch (RequestException)
            {
                continue;
            }

            var boundedOffset = fileOffset is >= 0 and <= DeadlockXmlParser.MaxSafeJsInteger ? fileOffset : null;
            var hash = ShortHash(rawXml);
            var id = source == "xel" && boundedOffset is { } off
                ? $"xel:{off.ToString(CultureInfo.InvariantCulture)}:{hash}"
                : $"rb:{hash}";
            var dedupeKey = graph is null ? $"{timestamp}|raw:{hash}" : $"{timestamp}|{CanonicalGraphHash(graph)}";
            var victim = graph?.Processes.FirstOrDefault(p => p.IsVictim);
            var db = victim?.CurrentDbName ?? graph?.Processes.FirstOrDefault(p => !string.IsNullOrEmpty(p.CurrentDbName))?.CurrentDbName;
            var safeFileName = ExtractSafeFileName(fileName);
            var entry = new DeadlockListEntryDto(
                Id: id,
                TimestampUtc: timestamp,
                Source: source,
                ProcessCount: graph?.Processes.Count ?? 0,
                ResourceCount: graph?.Resources.Count ?? 0,
                Summary: graph is null ? "This report could not be read. Choose Open XML to inspect it." : DeadlockXmlParser.SummarizeGraph(graph),
                VictimSpid: victim?.Spid,
                VictimLogin: victim?.LoginName,
                VictimApp: victim?.ClientApp,
                Database: db,
                FileName: safeFileName,
                FileOffset: boundedOffset);
            var xmlBytes = Encoding.UTF8.GetByteCount(xml);
            var memoryBytes = Math.Max(xmlBytes, xml.Length * 2L);
            into.Add(new CachedDeadlock(dedupeKey, entry, xml, xmlBytes, memoryBytes));
        }
    }

    /// <summary>Strips both Windows ('\\') and POSIX ('/') directory prefixes regardless of host OS so Windows SQL Server
    /// paths never leak directory names when Varia runs on Linux/macOS.</summary>
    internal static string? ExtractSafeFileName(string? fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName)) return null;
        var sep = fileName.LastIndexOfAny(['\\', '/']);
        var leaf = sep >= 0 ? fileName[(sep + 1)..] : fileName;
        return DeadlockXmlParser.Bound(leaf, 260);
    }

    internal static string ShortHash(string xml)
    {
        Span<byte> digest = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(xml), digest);
        return Convert.ToHexString(digest[..8]).ToLowerInvariant();
    }

    /// <summary>Produces a formatting-independent canonical hash of a parsed deadlock graph so ring_buffer and .xel
    /// copies of the same deadlock always deduplicate even when SQL Server serializes XML whitespace differently.</summary>
    internal static string CanonicalGraphHash(DeadlockGraphDto graph)
    {
        var sb = new StringBuilder(512);
        sb.Append("V:");
        foreach (var v in graph.VictimIds.OrderBy(static x => x, StringComparer.Ordinal))
            sb.Append(v).Append(',');
        sb.Append("|P:");
        foreach (var p in graph.Processes.OrderBy(static x => x.Id, StringComparer.Ordinal))
        {
            sb.Append(p.Id).Append('#')
              .Append(p.Spid?.ToString(CultureInfo.InvariantCulture) ?? "").Append('#')
              .Append(p.IsVictim ? '1' : '0').Append('#')
              .Append(p.WaitTimeMs?.ToString(CultureInfo.InvariantCulture) ?? "").Append('#')
              .Append(p.LoginName ?? "").Append('#')
              .Append(p.WaitResource ?? "").Append(';');
        }
        sb.Append("|R:");
        foreach (var r in graph.Resources.OrderBy(static x => x.DisplayName, StringComparer.Ordinal).ThenBy(static x => x.Kind, StringComparer.Ordinal))
            sb.Append(r.Kind).Append('#').Append(r.DisplayName).Append('#').Append(r.Mode ?? "").Append(';');
        sb.Append("|E:");
        foreach (var e in graph.Edges.OrderBy(static x => x.Kind, StringComparer.Ordinal).ThenBy(static x => x.ProcessId, StringComparer.Ordinal).ThenBy(static x => x.Mode, StringComparer.Ordinal))
            sb.Append(e.Kind).Append('#').Append(e.ProcessId).Append('#').Append(e.Mode).Append(';');
        return ShortHash(sb.ToString());
    }

    internal static bool TryParseXelId(string id, out long offset, out string expectedHash)
    {
        offset = 0;
        expectedHash = "";
        if (!id.StartsWith("xel:", StringComparison.Ordinal)) return false;
        var secondColon = id.IndexOf(':', 4);
        if (secondColon <= 4 || secondColon + 1 >= id.Length) return false;
        if (!long.TryParse(id.AsSpan(4, secondColon - 4), NumberStyles.None, CultureInfo.InvariantCulture, out offset))
            return false;
        var hashSpan = id.AsSpan(secondColon + 1);
        if (hashSpan.Length == 0 || hashSpan.Length > 64) return false;
        for (var i = 0; i < hashSpan.Length; i++)
        {
            var c = hashSpan[i];
            var isHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!isHex) return false;
        }
        expectedHash = hashSpan.ToString();
        return true;
    }

    private async Task<(List<object?[]> Rows, bool CancelledEarly)> QueryAsync(
        SqlConnection? connection,
        DeadlockStatement statement,
        IReadOnlyDictionary<string, object?> values,
        int rowCap,
        CancellationToken token,
        ReadCharBudget? readBudget = null)
    {
        if (TestReadAsync is not null)
        {
            var testRows = await TestReadAsync(statement, values, token).ConfigureAwait(false);
            if (readBudget is null) return (testRows, false);
            var bounded = new List<object?[]>(Math.Min(testRows.Count, rowCap));
            var early = false;
            foreach (var row in testRows)
            {
                if (bounded.Count >= rowCap) { early = true; break; }
                if (!readBudget.TryAccept(row)) { early = true; break; }
                bounded.Add(row);
            }
            return (bounded, early);
        }

        await using var command = connection!.CreateCommand();
        command.CommandText = statement.Text;
        command.CommandTimeout = 0;
        foreach (var param in statement.Parameters)
        {
            var sqlParam = param.Size > 0
                ? new SqlParameter(param.Name, param.Type, param.Size)
                : new SqlParameter(param.Name, param.Type);
            sqlParam.Value = values.TryGetValue(param.Name, out var v) && v is not null ? v : DBNull.Value;
            command.Parameters.Add(sqlParam);
        }

        token.ThrowIfCancellationRequested();
        using var cancel = token.Register(() => CancelCommand(command));
        var reader = await command.ExecuteReaderAsync(CommandBehavior.SequentialAccess, CancellationToken.None).ConfigureAwait(false);
        return await ReadBoundedRowsAsync(reader, rowCap, readBudget, () => CancelCommand(command), token).ConfigureAwait(false);
    }

    internal static async Task<(List<object?[]> Rows, bool CancelledEarly)> ReadBoundedRowsAsync(
        DbDataReader reader,
        int rowCap,
        ReadCharBudget? readBudget,
        Action cancelCommand,
        CancellationToken token)
    {
        var cancelledEarly = false;
        try
        {
            var rows = new List<object?[]>();
            while (await reader.ReadAsync(CancellationToken.None).ConfigureAwait(false))
            {
                token.ThrowIfCancellationRequested();
                if (rows.Count >= rowCap)
                {
                    cancelledEarly = true;
                    TryCancel(cancelCommand);
                    break;
                }
                var row = new object?[reader.FieldCount];
                for (var i = 0; i < row.Length; i++)
                    row[i] = await reader.IsDBNullAsync(i, CancellationToken.None).ConfigureAwait(false) ? null : reader.GetValue(i);
                if (readBudget is not null && !readBudget.TryAccept(row))
                {
                    cancelledEarly = true;
                    TryCancel(cancelCommand);
                    break;
                }
                rows.Add(row);
            }
            token.ThrowIfCancellationRequested();
            return (rows, cancelledEarly);
        }
        finally
        {
            try { await reader.DisposeAsync().ConfigureAwait(false); }
            catch (Exception error) when ((cancelledEarly || token.IsCancellationRequested) && error is SqlException or InvalidOperationException or IOException) { }
        }
    }

    private static void CancelCommand(SqlCommand command) => TryCancel(command.Cancel);

    private static void TryCancel(Action cancel)
    {
        try { cancel(); }
        catch (Exception error) when (error is InvalidOperationException or SqlException or ObjectDisposedException) { }
    }

    /// <summary>Stops reading additional rows once a source crosses its character share (always accepting row 0 so
    /// one large event still surfaces). Because each row is read via <see cref="SqlDataReader.GetValue"/> before
    /// <see cref="TryAccept"/> drops an over-budget row, peak allocation is bounded to roughly 16 Mi chars plus up to
    /// one in-flight row (at most 4 Mi chars) per source.</summary>
    internal sealed class ReadCharBudget(long maxChars)
    {
        private int rowsAccepted;
        public long MaxChars { get; } = maxChars;
        public long CharsRead { get; private set; }
        public bool Exceeded { get; private set; }

        public bool TryAccept(object?[] row)
        {
            long rowChars = 0;
            for (var i = 0; i < row.Length; i++)
            {
                if (row[i] is string s) rowChars += s.Length;
            }
            if (rowsAccepted > 0 && CharsRead + rowChars > MaxChars)
            {
                Exceeded = true;
                return false;
            }
            CharsRead += rowChars;
            rowsAccepted++;
            return true;
        }
    }

    private sealed record CachedDeadlock(string DedupeKey, DeadlockListEntryDto Entry, string Xml, long XmlBytes, long MemoryBytes);

    private sealed class ConnectionDeadlockCache
    {
        private readonly object gate = new();
        private readonly Dictionary<string, CachedDeadlock> items = new(StringComparer.Ordinal);

        public void Replace(List<CachedDeadlock> ordered)
        {
            lock (gate)
            {
                items.Clear();
                long totalBytes = 0;
                foreach (var item in ordered)
                {
                    if (items.Count >= MaxCacheEntriesPerConnection) break;
                    if (totalBytes + item.MemoryBytes > MaxCacheBytesPerConnection && items.Count > 0) break;
                    items[item.Entry.Id] = item;
                    totalBytes += item.MemoryBytes;
                }
            }
        }

        public bool TryGet(string id, out CachedDeadlock value)
        {
            lock (gate) return items.TryGetValue(id, out value!);
        }
    }
}
