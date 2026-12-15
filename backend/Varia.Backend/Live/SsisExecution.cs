using System.Data;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Ssis;

namespace Varia.Backend.Live;

/// <summary>Validates ssis.execution args (src/shared/ssis/schema.ts ssisExecutionLiveArgsSchema).</summary>
internal static class SsisExecutionLiveArgsCheck
{
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    public static SsisExecutionLiveArgs Check(SsisExecutionLiveArgs args, SsisCatalog catalog)
    {
        static RequestException Invalid() => new("INVALID_PARAMS", "Invalid arguments for this source.");
        if (args.ExecutionId is < 1 or > MaxSafeInteger) throw Invalid();
        if (args.Types is { } types && (types.Length == 0 || types.Length > catalog.MessageTypes.Count
            || types.Any(type => !catalog.MessageTypes.ContainsKey(type)) || types.Distinct().Count() != types.Length))
            throw Invalid();
        if (args.Source is { } source && (source.Length == 0 || source.Length > catalog.Limit("executionMessageChars")))
            throw Invalid();
        return args;
    }
}

/// <summary>One message kept in SsisExecutionWindow, keyed by event_message_id.</summary>
internal sealed record SsisLiveMessage(long Id, DateTimeOffset Time, int Type, int? SourceType, string? Source, string? Package, string? Event, string? Path, int? Code, string Message)
{
    public bool Incomplete => Event is null && Source is null;
}

/// <summary>Incremental message window for one live SSIS execution: merges rows above the settled id plus re-read
/// incomplete rows (event_name IS NULL when operation_messages commits before event_messages, item 14.3), trims to the
/// newest <c>limit</c> rows and settles ids after the catalogue's settle window (2 ticks / 5 s). Pure: testable offline.</summary>
internal sealed class SsisExecutionMessageWindow(SsisCatalog catalog, LiveSettleJson settle, int limit)
{
    private readonly SortedDictionary<long, SsisLiveMessage> rows = [];
    private readonly Dictionary<long, (long Tick, long Ms)> seen = [];
    private long settled, ticks;
    private bool refiltering;

    public long SettledId => settled;
    public int Count => rows.Count;
    public bool Truncated { get; private set; }

    public void Reset(bool refilter = false)
    {
        rows.Clear();
        seen.Clear();
        settled = 0;
        Truncated = false;
        refiltering = refilter;
    }

    /// <summary>Ids whose event columns were NULL when last read and are still within the settle window (at most 256).</summary>
    public long[] IncompleteIds() => [.. rows.Values.Where(row => row.Incomplete && seen.ContainsKey(row.Id)).Select(row => row.Id).Take(256)];

    public bool Merge(IReadOnlyList<SsisLiveMessage> read, long nowMs, bool more)
    {
        ticks++;
        var modified = false;
        if (more) Truncated = true;
        foreach (var row in read)
        {
            // The settle window rereads messages. Equal instants with different offsets display differently.
            if (!rows.TryGetValue(row.Id, out var old) || old != row || old.Time.Offset != row.Time.Offset)
            {
                rows[row.Id] = row;
                modified = true;
            }
            seen.TryAdd(row.Id, (ticks, nowMs));
        }
        Settle(nowMs);
        Trim();
        return modified;
    }

    private void Settle(long nowMs)
    {
        var next = settled;
        bool Due((long Tick, long Ms) first) => ticks - first.Tick >= settle.Ticks && nowMs - first.Ms >= settle.Ms;
        foreach (var (id, first) in seen)
        {
            if (id > next && Due(first) && (!rows.TryGetValue(id, out var row) || !row.Incomplete || nowMs - first.Ms >= settle.Ms * 2L))
                next = id;
        }
        foreach (var (id, first) in seen.ToList())
        {
            if (!rows.TryGetValue(id, out var row)) { seen.Remove(id); continue; }
            var incompleteExpired = row.Incomplete && nowMs - first.Ms >= settle.Ms * 2L;
            if (id <= next && (!row.Incomplete || incompleteExpired)) seen.Remove(id);
        }
        settled = next;
    }

    private void Trim()
    {
        if (rows.Count <= limit) return;
        Truncated = true;
        var drop = rows.Count - limit;
        foreach (var id in rows.Keys.Take(drop).ToList())
        {
            rows.Remove(id);
            seen.Remove(id);
        }
    }

    public LiveReaderTable ToTable(Func<SsisLiveMessage, bool>? predicate = null, bool forceRefilter = false)
    {
        var refiltered = refiltering || forceRefilter;
        refiltering = false;
        var list = new List<LiveRow>(rows.Count);
        foreach (var row in rows.Values.Reverse()) if (predicate is null || predicate(row)) list.Add(FormatRow(row));
        return new(0, list, Refiltered: refiltered);
    }

    private LiveRow FormatRow(SsisLiveMessage row)
    {
        var ev = catalog.MessageEvents.TryGetValue(row.Type, out var eventName) ? eventName : "Unknown";
        var srcType = row.SourceType is { } st && catalog.MessageSourceTypes.TryGetValue(st, out var stLabel) ? stLabel : row.SourceType is { } code ? "Type " + code.ToString(CultureInfo.InvariantCulture) : null;
        var tone = catalog.MessageTones.TryGetValue(row.Type, out var t) ? t : null;
        return new LiveRow([
            LiveCell.Of(FormatMessageTime(row.Time)),
            LiveCell.Of(ev),
            LiveCell.Of(row.Source),
            LiveCell.Of(row.Message),
            LiveCell.Of(row.Path),
            LiveCell.Of(srcType),
            LiveCell.Of(row.Package),
            LiveCell.Of(row.Id),
            LiveCell.Of((short)row.Type),
            row.Code is { } c ? LiveCell.Of(c) : LiveCell.Null,
            tone is null ? LiveCell.Null : LiveCell.Of(tone)
        ]);
    }

    internal static string FormatMessageTime(DateTimeOffset time)
    {
        var offset = time.Offset;
        var sign = offset < TimeSpan.Zero ? "-" : "+";
        var abs = offset.Duration();
        return time.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture) + " " + sign + abs.Hours.ToString("00", CultureInfo.InvariantCulture) + ":" + abs.Minutes.ToString("00", CultureInfo.InvariantCulture);
    }
}

/// <summary>Live reader for source <c>ssis.execution</c> (probe <c>ssis.execution.live</c>): streams one active SSIS execution's
/// status, incremental messages, live task timeline (combining executable_statistics with PreExecute/PostExecute/Progress events),
/// data flow row counts and message counts. After reaching a final status, runs 2 settle ticks then emits settled = 1.</summary>
internal sealed partial class SsisExecutionReader(SsisCatalog catalog, SsisExecutionLiveArgs args, Func<string> catalogDatabase, bool ignoreLinux = false, Func<long>? clock = null) : ILiveSqlReader
{
    public const string Source = "ssis.execution";
    private readonly Lock gate = new();
    private readonly SsisExecutionMessageWindow window = new(catalog, LiveCatalog.Current.Probes[LiveSql.ExecutionLiveProbe].Tables[0].Settle ?? new(2, 5000), catalog.Limit("executionMessages"));
    private readonly Func<long> now = clock ?? (() => Environment.TickCount64);
    private SsisExecutionLiveArgs current = args;
    private SsisExecutionLiveArgs fetched = args;
    private SsisExecutionLiveArgs display = args;
    private bool changed;
    private bool hasRead;
    private string? prologue;
    private int finalTicks;
    internal LiveSnapshotTable? MessageSnapshot { private get; set; }
    private long beforeProjection;
    private SsisExecutionLiveArgs? projected;
    private LiveTrackArgs? projectedTrack;

    public string? Prologue => prologue;

    internal static bool Covers(SsisExecutionLiveArgs source, SsisExecutionLiveArgs next) =>
        source.ExecutionId == next.ExecutionId
        && (source.Types is null || next.Types is not null && next.Types.All(type => Array.IndexOf(source.Types, type) >= 0))
        && (source.Source is null || string.Equals(source.Source, next.Source, StringComparison.OrdinalIgnoreCase));

    internal static bool Matches(SsisLiveMessage row, SsisExecutionLiveArgs filter, SsisCatalog catalog) =>
        (filter.Source is null || string.Equals(row.Source, filter.Source, StringComparison.OrdinalIgnoreCase))
        && (filter.Types is null
            || Array.IndexOf(filter.Types, row.Type) >= 0
            || filter.Types.Any(code => code < 0) && !catalog.MessageTypes.ContainsKey(row.Type));

    private bool CanRecomputeLocked(SsisExecutionLiveArgs next) => hasRead && !changed && !window.Truncated && Covers(fetched, next);

    [GeneratedRegex(@"\b(100|[1-9]?[0-9])\s*(?:%|percent\b)|\bpercent\s+complete\D{0,6}(100|[1-9]?[0-9])\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PercentPattern();

    internal static string DataFlowKey(string task, string path, string src, string dst, Dictionary<string, int> seen)
    {
        var raw = task + "\u001f" + path + "\u001f" + src + "\u001f" + dst;
        var baseKey = raw.Length <= 256 ? raw : "h:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(raw)));
        if (!seen.TryGetValue(baseKey, out var n)) { seen[baseKey] = 1; return baseKey; }
        seen[baseKey] = n + 1;
        return baseKey + "#" + n.ToString(CultureInfo.InvariantCulture);
    }

    internal static string TaskKey(string path, int maxLen, Dictionary<string, int> seen)
    {
        var baseKey = path.Length <= maxLen ? path : SsisService.Clip(path, maxLen);
        if (!seen.TryGetValue(baseKey, out var n)) { seen[baseKey] = 1; return baseKey; }
        seen[baseKey] = n + 1;
        var suffix = " #" + (n + 1).ToString(CultureInfo.InvariantCulture);
        var keep = Math.Max(0, maxLen - suffix.Length);
        return (baseKey.Length <= keep ? baseKey : baseKey[..keep]) + suffix;
    }

    internal static int? ParsePercent(string? message)
    {
        if (string.IsNullOrEmpty(message)) return null;
        var m = PercentPattern().Match(message);
        if (!m.Success) return null;
        var text = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
        return int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pct) ? Math.Clamp(pct, 0, 100) : null;
    }

    public async Task<(int Spid, bool ServerState)> SessionAsync(SqlConnection connection, string scopePrologue, string permission, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = scopePrologue + LiveSql.SsisSession;
        command.Parameters.Add(new SqlParameter("@catalog", SqlDbType.NVarChar, 128) { Value = catalogDatabase() });
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, token).ConfigureAwait(false);
        if (!await reader.ReadAsync(token).ConfigureAwait(false)) throw new InvalidOperationException("The session probe returned no row.");
        var spid = Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
        var rcsi = !reader.IsDBNull(1) && Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture) == 1;
        prologue = LiveSql.Prologue("ssisdb", rcsi);
        return (spid, true);
    }

    public (string Reason, string Note)? Unavailable(LiveProbeJson spec, ServerProfile profile) =>
        profile.Linux && !ignoreLinux ? ("NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux.")
        : profile.EngineEdition != 5 && profile.EngineEdition != 8 && profile.Major is > 0 and < 13 ? ("NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later.")
        : null;

    public LiveArgsPlan ApplyArgs(object value)
    {
        var next = (SsisExecutionLiveArgs)value;
        lock (gate)
        {
            if (CanRecomputeLocked(next))
            {
                display = next;
                return new([LiveSql.ExecutionLiveProbe], []);
            }
            current = display = next;
            changed = true;
            hasRead = false;
            finalTicks = 0;
            return new([], [LiveSql.ExecutionLiveProbe]);
        }
    }

    public IReadOnlyCollection<string> Recomputes(object value)
    {
        var next = (SsisExecutionLiveArgs)value;
        lock (gate) return CanRecomputeLocked(next) ? [LiveSql.ExecutionLiveProbe] : [];
    }

    public IReadOnlyCollection<string>? Rereads(object value)
    {
        var next = (SsisExecutionLiveArgs)value;
        lock (gate) return CanRecomputeLocked(next) ? [] : [LiveSql.ExecutionLiveProbe];
    }

    public void Apply(object value)
    {
        var next = (SsisExecutionLiveArgs)value;
        lock (gate)
        {
            current = display = next;
            changed = true;
            hasRead = false;
            finalTicks = 0;
        }
    }

    public void Reset()
    {
        lock (gate)
        {
            current = display;
            changed = true;
            hasRead = false;
        }
    }

    public LiveReaderSample? Recompute(LiveDue item)
    {
        if (item.Probe.Spec.Id != LiveSql.ExecutionLiveProbe) return null;
        lock (gate)
        {
            if (!CanRecomputeLocked(display)) return null;
            return new(null, [ProjectMessages(display, item, refilter: true)], []);
        }
    }

    /// <summary>Seeds the reader's message cache (offline checks only).</summary>
    internal void SeedCacheForTest(IReadOnlyList<SsisLiveMessage> read, long nowMs, bool more = false)
    {
        lock (gate)
        {
            window.Reset(refilter: false);
            window.Merge(read, nowMs, more);
            fetched = current;
            hasRead = true;
            changed = false;
        }
    }

    /// <summary>Takes the current filter as ReadAsync does (offline checks only, for mid-flight ApplyArgs race tests).</summary>
    internal SsisExecutionLiveArgs TakeForTest()
    {
        lock (gate)
        {
            if (changed) window.Reset(refilter: true);
            changed = false;
            return current;
        }
    }

    /// <summary>Completes a read taken by <see cref="TakeForTest"/> (offline checks only).</summary>
    internal LiveReaderTable? CompleteReadForTest(SsisExecutionLiveArgs filter, IReadOnlyList<SsisLiveMessage> read, long nowMs, bool more = false, LiveDue? item = null)
    {
        lock (gate) return FinishReadLocked(filter, read, nowMs, more, item, out _);
    }

    private LiveReaderTable ProjectMessages(SsisExecutionLiveArgs showing, LiveDue? item, bool refilter)
    {
        beforeProjection = MessageSnapshot?.Revision ?? 0;
        projected = showing;
        projectedTrack = item?.Tracks.GetValueOrDefault(0);
        return window.ToTable(!refilter && ReferenceEquals(showing, fetched) ? null : row => Matches(row, showing, catalog), refilter);
    }

    private LiveReaderTable? FinishReadLocked(SsisExecutionLiveArgs filter, IReadOnlyList<SsisLiveMessage> readMessages, long nowMs, bool moreMessages, LiveDue? item, out bool truncated)
    {
        var modified = window.Merge(readMessages, nowMs, moreMessages);
        var first = !hasRead;
        fetched = filter;
        truncated = window.Truncated;
        // If a non-recomputable ApplyArgs arrived mid-flight (changed == true), keep hasRead = false and do not project
        // the old execution's messages through the new incompatible display filter.
        hasRead = !changed;
        // If the window truncated while displaying a narrower in-memory filter, schedule SQL to narrow on the next tick.
        if (!changed && truncated && !ReferenceEquals(display, fetched))
        {
            current = display;
            changed = true;
            hasRead = false;
        }
        var showing = !changed && !ReferenceEquals(display, fetched) && Covers(fetched, display) ? display : fetched;
        // A missing table leaves its latest result readable. Keep sampling status, tasks and counts
        // without formatting or storing another complete copy of the same message window.
        if (!first && !changed && !modified && item is { Refresh: false } && ReferenceEquals(projected, showing)
            && ReferenceEquals(projectedTrack, item.Tracks.GetValueOrDefault(0))
            && MessageSnapshot?.HasCompleteSnapshotAfter(beforeProjection, item.Sort) == true)
            return null;
        return ProjectMessages(showing, item, refilter: false);
    }

    public async Task<LiveReaderSample> ReadAsync(SqlConnection connection, string scopePrologue, LiveDue item, Func<string, string, string>? testText, CancellationToken token)
    {
        SsisExecutionLiveArgs filter;
        lock (gate)
        {
            if (changed) { window.Reset(refilter: true); changed = false; }
            filter = current;
        }

        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        var text = (prologue ?? scopePrologue) + LiveSql.ExecutionLive(catalog);
        command.CommandText = testText?.Invoke(item.Probe.Spec.Id, text) ?? text;
        var chars = catalog.Limit("executionMessageChars");
        var keyMax = Math.Min(chars, LiveCatalog.Current.Limits.KeyCharacters);
        var take = catalog.Limit("executionMessages");
        var taskTake = catalog.Limit("executionTasks");
        var flowTake = catalog.Limit("executionDataFlows");
        var incomplete = window.IncompleteIds();
        var xmlIncomplete = string.Concat(incomplete.Select(id => "<i>" + id.ToString(CultureInfo.InvariantCulture) + "</i>"));

        command.Parameters.Add(new SqlParameter("@execution_id", SqlDbType.BigInt) { Value = filter.ExecutionId });
        command.Parameters.Add(new SqlParameter("@after", SqlDbType.BigInt) { Value = window.SettledId });
        command.Parameters.Add(new SqlParameter("@incomplete", SqlDbType.Xml) { Value = xmlIncomplete });
        command.Parameters.Add(new SqlParameter("@take", SqlDbType.Int) { Value = take + 1 });
        command.Parameters.Add(new SqlParameter("@aggTake", SqlDbType.Int) { Value = 64 + taskTake + 1 });
        command.Parameters.Add(new SqlParameter("@taskTake", SqlDbType.Int) { Value = taskTake + 1 });
        command.Parameters.Add(new SqlParameter("@flowTake", SqlDbType.Int) { Value = flowTake });
        command.Parameters.Add(new SqlParameter("@chars", SqlDbType.Int) { Value = chars });
        command.Parameters.Add(new SqlParameter("@source", SqlDbType.NVarChar, chars) { Value = (object?)filter.Source ?? DBNull.Value });
        foreach (var code in catalog.MessageTypes.Keys.Order())
            command.Parameters.Add(new SqlParameter(SsisSql.TypeParameter(code), SqlDbType.Bit) { Value = filter.Types is null || Array.IndexOf(filter.Types, code) >= 0 });

        int status;
        string? started, ended, stoppedBy, serverNow;
        var counts = new List<(int Type, long Count)>();
        var readMessages = new List<SsisLiveMessage>();
        var moreMessages = false;
        var rawTasks = new List<(string Path, string Name, string? Started, string? Ended, long? Duration, long Runs, bool Failed)>();
        var tasksTruncated = false;
        var liveEvents = new Dictionary<string, (string Name, string? Started, string? Ended, long Pre, long Post, bool Failed)>(StringComparer.OrdinalIgnoreCase);
        var percents = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var dataFlowRows = new List<LiveRow>();
        long totalRows = 0;

        await using (var reader = await command.ExecuteReaderAsync(token).ConfigureAwait(false))
        {
            if (!await reader.ReadAsync(token).ConfigureAwait(false))
            {
                return new(null, [], [new LiveProbeError(item.Probe.Spec.Id, "NOT_FOUND", SsisService.ExecutionGone(filter.ExecutionId), null, 0, true)], Sampled: false);
            }
            status = reader.GetInt32(0);
            started = SsisService.Time(reader, 1);
            ended = SsisService.Time(reader, 2);
            stoppedBy = reader.IsDBNull(3) ? null : reader.GetString(3);
            serverNow = SsisService.Iso(reader.GetDateTimeOffset(4));

            // Result set 2: unified single-pass GROUPING SETS over catalog.event_messages
            // (row_kind == 0 -> message counts by type; row_kind == 1 -> per-path Pre/Post/TaskFailed + latest Progress).
            await reader.NextResultAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                var rowKind = Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
                if (rowKind == 0)
                {
                    if (counts.Count < 64 && !reader.IsDBNull(1))
                        counts.Add((reader.GetInt16(1), reader.GetInt64(2)));
                }
                else
                {
                    if (reader.IsDBNull(3)) continue;
                    var path = SsisService.Clip(reader.GetString(3), keyMax);
                    var preCnt = reader.IsDBNull(7) ? 0L : reader.GetInt64(7);
                    var postCnt = reader.IsDBNull(8) ? 0L : reader.GetInt64(8);
                    var failed = !reader.IsDBNull(9) && reader.GetInt32(9) == 1;
                    if (preCnt > 0 || postCnt > 0 || failed)
                    {
                        var name = reader.IsDBNull(4) ? path : SsisService.Clip(reader.GetString(4), chars);
                        liveEvents[path] = (name, SsisService.Time(reader, 5), SsisService.Time(reader, 6), preCnt, postCnt, failed);
                    }
                    if (!reader.IsDBNull(10))
                    {
                        var pct = ParsePercent(reader.GetString(10));
                        if (pct is { } p) percents[path] = p;
                    }
                }
            }

            // Result set 3: incremental delta messages above @after + incomplete retries.
            await reader.NextResultAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                if (readMessages.Count == take) { moreMessages = true; continue; }
                var id = reader.IsDBNull(0) ? 0L : reader.GetInt64(0);
                if (id <= 0) continue;
                var msgTime = reader.GetDateTimeOffset(1);
                var msgType = reader.GetInt16(2);
                var srcType = reader.IsDBNull(3) ? (int?)null : reader.GetInt16(3);
                var src = reader.IsDBNull(4) ? null : reader.GetString(4);
                var pkg = reader.IsDBNull(5) ? null : reader.GetString(5);
                var ev = reader.IsDBNull(6) ? null : reader.GetString(6);
                var path = reader.IsDBNull(7) ? null : SsisService.Clip(reader.GetString(7), chars);
                var code = reader.IsDBNull(8) ? (int?)null : reader.GetInt32(8);
                var msg = reader.IsDBNull(9) ? "" : SsisService.Clip(reader.GetString(9), chars);
                readMessages.Add(new(id, msgTime, msgType, srcType, src, pkg, ev, path, code, msg));
            }

            // Result set 4: executables + executable_statistics.
            await reader.NextResultAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                if (rawTasks.Count == taskTake) { tasksTruncated = true; continue; }
                rawTasks.Add((reader.IsDBNull(0) ? "" : SsisService.Clip(reader.GetString(0), keyMax), reader.IsDBNull(1) ? "" : SsisService.Clip(reader.GetString(1), chars),
                    SsisService.Time(reader, 2), SsisService.Time(reader, 3), reader.IsDBNull(4) ? null : reader.GetInt64(4), reader.GetInt64(5), !reader.IsDBNull(6) && reader.GetInt32(6) == 1));
            }

            // Result set 5: execution_data_statistics.
            await reader.NextResultAsync(token).ConfigureAwait(false);
            var seenFlows = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                var task = reader.IsDBNull(0) ? "" : SsisService.Clip(reader.GetString(0), chars);
                var path = reader.IsDBNull(1) ? "" : SsisService.Clip(reader.GetString(1), chars);
                var src = reader.IsDBNull(2) ? "" : SsisService.Clip(reader.GetString(2), chars);
                var dst = reader.IsDBNull(3) ? "" : SsisService.Clip(reader.GetString(3), chars);
                var rowsSent = reader.IsDBNull(4) ? 0L : reader.GetInt64(4);
                var buffers = reader.IsDBNull(5) ? 0L : reader.GetInt64(5);
                totalRows += rowsSent;
                var key = DataFlowKey(task, path, src, dst, seenFlows);
                dataFlowRows.Add(new LiveRow([LiveCell.Of(key), LiveCell.Of(task), LiveCell.Of(path), LiveCell.Of(src), LiveCell.Of(dst), LiveCell.Of(rowsSent), LiveCell.Of(buffers)]));
            }
        }

        LiveReaderTable? messagesTable;
        bool truncated;
        lock (gate)
        {
            messagesTable = FinishReadLocked(filter, readMessages, now(), moreMessages, item, out truncated);
        }

        var openRun = catalog.OpenStatuses.Contains(status);
        if (!openRun) finalTicks++; else finalTicks = 0;
        var settled = !openRun && finalTicks >= 2;

        var taskRows = new List<LiveRow>(rawTasks.Count);
        var seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenTaskKeys = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var t in rawTasks)
        {
            seenPaths.Add(t.Path);
            liveEvents.TryGetValue(t.Path, out var ev);
            var running = openRun && ev.Pre > ev.Post && !ev.Failed && !t.Failed;
            var tStart = t.Started ?? ev.Started;
            var tEnd = running ? null : (t.Ended ?? ev.Ended);
            var pct = running && percents.TryGetValue(t.Path, out var p) ? (int?)p : null;
            var rowKey = TaskKey(t.Path, keyMax, seenTaskKeys);
            taskRows.Add(new LiveRow([
                LiveCell.Of(rowKey), LiveCell.Of(t.Name), LiveCell.Of(tStart), LiveCell.Of(tEnd),
                t.Duration is { } d ? LiveCell.Of(d) : LiveCell.Null, LiveCell.Of(t.Runs),
                LiveCell.Bit(t.Failed || ev.Failed), LiveCell.Bit(running), pct is { } pv ? LiveCell.Of(pv) : LiveCell.Null
            ]));
        }
        foreach (var (path, ev) in liveEvents)
        {
            if (seenPaths.Contains(path) || taskRows.Count >= taskTake) continue;
            var running = openRun && ev.Pre > ev.Post && !ev.Failed;
            var pct = running && percents.TryGetValue(path, out var p) ? (int?)p : null;
            var rowKey = TaskKey(path, keyMax, seenTaskKeys);
            taskRows.Add(new LiveRow([
                LiveCell.Of(rowKey), LiveCell.Of(ev.Name), LiveCell.Of(ev.Started), LiveCell.Of(running ? null : ev.Ended),
                LiveCell.Null, LiveCell.Of(ev.Post), LiveCell.Bit(ev.Failed), LiveCell.Bit(running), pct is { } pv ? LiveCell.Of(pv) : LiveCell.Null
            ]));
        }

        var countRows = counts.Select(c => new LiveRow([LiveCell.Of(c.Type), LiveCell.Of(c.Count)])).ToList();
        var errorCount = counts.Where(c => catalog.ErrorMessageTypes.Contains(c.Type)).Sum(c => c.Count);
        var warningCount = counts.Where(c => catalog.WarningMessageTypes.Contains(c.Type)).Sum(c => c.Count);
        var totalMessages = counts.Sum(c => c.Count);

        var statusList = new List<LiveStatus>
        {
            new("status", status),
            new("started", started ?? ""),
            new("ended", ended ?? ""),
            new("stoppedBy", stoppedBy is { Length: > 128 } sb ? sb[..128] : (stoppedBy ?? "")),
            new("now", serverNow),
            new("totalRows", totalRows),
            new("truncated", truncated ? 1 : 0),
            new("tasksTruncated", tasksTruncated ? 1 : 0),
            new("settled", settled ? 1 : 0),
            new("errors", errorCount),
            new("warnings", warningCount),
            new("totalMessages", totalMessages)
        };

        var tables = new List<LiveReaderTable>(4);
        if (messagesTable is not null) tables.Add(messagesTable);
        tables.Add(new(1, taskRows));
        tables.Add(new(2, dataFlowRows));
        tables.Add(new(3, countRows));
        return new(null, tables, [], Status: statusList);
    }
}
