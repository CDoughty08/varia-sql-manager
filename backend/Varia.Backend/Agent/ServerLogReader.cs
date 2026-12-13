using System.Data;
using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Agent;

/// <summary>
/// The server.errorLog live source (QOL-15, docs/sql-server-agent.md, Log File Viewer): its one probe reads the checked SQL Server
/// error logs through master.dbo.xp_readerrorlog (log type 1; sp_readmierrorlog on Managed Instance) by <see cref="AgentReader"/>,
/// including SQL Server Express (EngineEdition == 4) and gated off Azure SQL Database (EngineEdition == 5). Maps (LogDate, ProcessInfo, Text)
/// into the entries snapshot table, merges rows newest first across archives, handles Managed Instance oldest-first truncation, and
/// recomputes date-window changes in memory on non-truncated reads. Nothing is logged.
/// </summary>
internal sealed partial class ServerLogReader(AgentErrorLogLiveArgs? args = null, AgentCatalog? catalog = null) : ILiveSqlReader
{
    public const string Source = "server.errorLog";
    public const string ReadProbe = "server.errorLog.read";

    private readonly AgentCatalog catalog = catalog ?? AgentCatalog.Current;
    private readonly Lock gate = new();
    private AgentErrorLogLiveArgs current = args ?? new();
    private Read? last;
    private long generation;
    private bool managedInstance;
    private bool enumUnsupported;

    /// <summary>The reader the probe runs its statements through (offline checks give one with a TestRun).</summary>
    internal AgentReader Reader { get; init; } = new();

    /// <summary>The args in force (the checks read them).</summary>
    internal AgentErrorLogLiveArgs Current { get { lock (gate) return current; } }

    /// <summary>Whether this server reads its SQL Server error log through sp_readmierrorlog (offline checks set it).</summary>
    internal bool ManagedInstance { get => managedInstance; init => managedInstance = value; }

    private sealed record Read(string Key, List<Entry> Entries, bool Truncated, DateTime? ServerNow);
    private sealed record Entry(int Archive, int Place, string Key, DateTime? When, string? ProcessInfo, string? Message);

    [GeneratedRegex(@"\bSeverity:\s*(\d+)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SeverityPattern();

    [GeneratedRegex(@"\b(?:Error:\s*\d+|Login failed\b|deadlock victim\b|failed with error\b)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ErrorPattern();

    [GeneratedRegex(@"\b(?:Warning\b|taking longer than\b)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex WarningPattern();

    /// <summary>Infers a row tone from a SQL Server error log line's text (SQL Server log rows carry ProcessInfo rather than numeric ErrorLevel).
    /// When the line carries a parsed Severity, that decides the tone (>=16 error, 11-15 warning, <=10 none); keywords apply only when no Severity is present.</summary>
    internal static string? ToneOf(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        if (SeverityPattern().Match(text) is { Success: true } match
            && int.TryParse(match.Groups[1].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out var severity))
        {
            return severity >= 16 ? "error" : severity >= 11 ? "warning" : null;
        }
        if (ErrorPattern().IsMatch(text)) return "error";
        if (WarningPattern().IsMatch(text)) return "warning";
        return null;
    }

    private static string ReadKey(AgentErrorLogLiveArgs args) =>
        (args.Logs is null ? "" : string.Join(",", args.Logs.Order())) + "|" + (args.Text ?? "");

    private bool CanRecompute(AgentErrorLogLiveArgs next) =>
        last is { Truncated: false } && ReadKey(next) == last.Key && (next.Days is null || last.ServerNow is not null);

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
        managedInstance = profile.EngineEdition == 8;
        return null;
    }

    public LiveArgsPlan ApplyArgs(object value)
    {
        var next = (AgentErrorLogLiveArgs)value;
        lock (gate)
        {
            var canRecompute = CanRecompute(next);
            current = next;
            return canRecompute ? new([ReadProbe], []) : new([], null);
        }
    }

    public IReadOnlyCollection<string> Recomputes(object value)
    {
        lock (gate) return CanRecompute((AgentErrorLogLiveArgs)value) ? [ReadProbe] : [];
    }

    public IReadOnlyCollection<string>? Rereads(object value)
    {
        lock (gate) return CanRecompute((AgentErrorLogLiveArgs)value) ? [] : null;
    }

    public void Apply(object value)
    {
        lock (gate) current = (AgentErrorLogLiveArgs)value;
    }

    public void Reset()
    {
        lock (gate) { last = null; generation++; enumUnsupported = false; }
    }

    public LiveReaderSample? Recompute(LiveDue item)
    {
        if (item.Probe.Spec.Id != ReadProbe) return null;
        Read? cached;
        AgentErrorLogLiveArgs now;
        lock (gate)
        {
            if (!CanRecompute(current)) return null;
            cached = last!;
            now = current;
        }
        return Build(cached, now, includeStatus: false);
    }

    public async Task<LiveReaderSample> ReadAsync(SqlConnection connection, string prologue, LiveDue item, Func<string, string, string>? testText, CancellationToken token)
    {
        if (item.Probe.Spec.Id != ReadProbe) throw new RequestException("BACKEND_ERROR", "server.errorLog has no such probe.");
        AgentErrorLogLiveArgs now;
        long startedGeneration;
        lock (gate) { now = current; startedGeneration = generation; }
        return await ReadLogsAsync(connection, prologue, now, token, startedGeneration).ConfigureAwait(false);
    }

    /// <summary>One sample: the server's clock (so switching from All dates to a window recomputes in memory), then each checked log in archive order until the rows reach logRows.</summary>
    internal async Task<LiveReaderSample> ReadLogsAsync(SqlConnection? connection, string prologue, AgentErrorLogLiveArgs now, CancellationToken token, long? startedGeneration = null)
    {
        long readGeneration;
        if (startedGeneration is { } captured) readGeneration = captured;
        else lock (gate) readGeneration = generation;

        var cap = (int)catalog.Limit("logRows");
        var statement = managedInstance ? AgentSql.ServerErrorLogMi : AgentSql.ServerErrorLog;
        DateTime? serverNow = null;
        DateTime? since = null;
        {
            var (clock, refused) = await Reader.ReadAsync(connection, prologue, [AgentSql.ServerClock], (_, _) => null, token).ConfigureAwait(false);
            if (clock.TryGetValue(AgentSql.ServerClock.Id, out var time) && time.Rows.Count > 0 && time.Value(time.Rows[0], "server_now") is DateTime stamp)
            {
                serverNow = stamp;
                if (now.Days is { } days) since = stamp.AddDays(-days);
            }
            else if (now.Days is not null)
            {
                return !clock.ContainsKey(AgentSql.ServerClock.Id)
                    ? Failed(refused[0])
                    : Failed(new AgentReadError(AgentSql.ServerClock.Id, "SQL_ERROR", 0, "The server's clock could not be read for the window."));
            }
        }
        var checkedLogs = (now.Logs ?? []).Order().ToArray();
        // On box SQL Server, when a date window is active and rotated archives (> 0) are checked, best-effort inspect
        // xp_enumerrorlogs 1 so archives whose last-write timestamp predates the window are skipped without scanning them.
        // Disabled on Managed Instance (instance timezone can differ from UTC by up to ±14h), and skipped once Linux reports NOT_SUPPORTED.
        Dictionary<int, DateTime>? archiveDates = null;
        bool skipEnum;
        lock (gate) skipEnum = enumUnsupported;
        if (since is not null && !managedInstance && !skipEnum && checkedLogs.Any(log => log > 0))
        {
            var (listed, listErrors) = await Reader.ReadAsync(connection, prologue, [AgentSql.ServerErrorLogs], (_, _) => null, token).ConfigureAwait(false);
            if (listErrors is [{ Code: "NOT_SUPPORTED" }])
            {
                lock (gate) if (generation == readGeneration) enumUnsupported = true;
            }
            else if (listed.TryGetValue(AgentSql.ServerErrorLogs.Id, out var enumResult) && enumResult.Rows.Count > 0)
            {
                archiveDates = new Dictionary<int, DateTime>();
                foreach (var row in enumResult.Rows)
                {
                    if (enumResult.Value(row, "Archive #") is { } num && Actions.ActionService.ErrorLogTime(enumResult.Value(row, "Date")) is { } date)
                        archiveDates[Convert.ToInt32(num, CultureInfo.InvariantCulture)] = date;
                }
            }
        }
        var rows = new List<Entry>();
        var allEntries = new List<Entry>();
        var fetched = 0;
        var truncated = false;
        var allRead = true;
        foreach (var log in checkedLogs)
        {
            // Allow 2 hours of slack to cover DST fall-back and xp_enumerrorlogs minute-level truncation before skipping a rotated archive.
            if (since is { } cutoff && log > 0 && archiveDates is not null && archiveDates.TryGetValue(log, out var lastWrite) && lastWrite.AddHours(2) < cutoff)
            {
                allRead = false;
                allEntries.Clear();
                continue;
            }
            var remaining = cap - fetched;
            if (remaining <= 0) { truncated = true; allRead = false; allEntries.Clear(); break; }
            var (results, refused) = await Reader.ReadAsync(connection, prologue, [statement],
                (_, parameter) => parameter.Name switch { "@log" => log, "@search1" => now.Text, _ => null }, token, maxRows: remaining).ConfigureAwait(false);
            if (!results.TryGetValue(statement.Id, out var result)) return Failed(refused[0]);
            fetched += result.Rows.Count;
            truncated |= result.Truncated;
            if (result.Truncated) { allRead = false; allEntries.Clear(); }
            var count = result.Rows.Count;
            var seen = new Dictionary<DateTime, int>();
            var keys = new string[count];
            for (var at = 0; at < count; at++)
            {
                var index = managedInstance ? at : count - 1 - at;
                if (managedInstance || !result.Truncated) { keys[index] = (at + 1).ToString(CultureInfo.InvariantCulture); continue; }
                var stamp = result.Value(result.Rows[index], "LogDate") as DateTime? ?? DateTime.MinValue;
                seen[stamp] = seen.GetValueOrDefault(stamp) + 1;
                keys[index] = "t" + stamp.ToString("yyyyMMddHHmmssfff", CultureInfo.InvariantCulture) + "." + seen[stamp].ToString(CultureInfo.InvariantCulture);
            }
            for (var index = 0; index < count; index++)
            {
                var row = result.Rows[index];
                var when = result.Value(row, "LogDate") as DateTime?;
                var outside = since is { } start && when is { } at && at < start;
                if (allRead && allEntries.Count >= cap) { allRead = false; allEntries.Clear(); }
                if (outside && !allRead) continue;
                var processInfo = (result.Value(row, "ProcessInfo") as string)?.Trim();
                var entry = new Entry(log, index + 1, keys[index], when, string.IsNullOrEmpty(processInfo) ? null : processInfo, AgentErrorLogReader.Message(result.Value(row, "Text") as string));
                if (allRead) allEntries.Add(entry);
                if (!outside) rows.Add(entry);
            }
        }
        var cacheable = allRead && !truncated && allEntries.Count <= cap;
        var cached = cacheable ? new Read(ReadKey(now), allEntries, Truncated: false, serverNow) : null;
        AgentErrorLogLiveArgs buildFor;
        lock (gate)
        {
            if (generation == readGeneration)
            {
                last = cached;
                buildFor = cached is not null && ReadKey(current) == cached.Key && (current.Days is null || cached.ServerNow is not null) ? current : now;
            }
            else
            {
                buildFor = now;
            }
        }
        return cached is not null ? Build(cached, buildFor, includeStatus: true) : BuildRows(rows, truncated, includeStatus: true);
    }

    private LiveReaderSample Build(Read read, AgentErrorLogLiveArgs now, bool includeStatus)
    {
        var since = now.Days is { } days && read.ServerNow is { } clock ? clock.AddDays(-days) : (DateTime?)null;
        var filtered = since is null ? read.Entries : read.Entries.Where(entry => entry.When is not { } at || at >= since).ToList();
        return BuildRows(filtered, read.Truncated, includeStatus);
    }

    private LiveReaderSample BuildRows(List<Entry> rows, bool truncated, bool includeStatus)
    {
        var cap = (int)catalog.Limit("logRows");
        var ordered = rows.OrderByDescending(row => row.When ?? DateTime.MinValue).ThenBy(row => row.Archive).ThenBy(row => managedInstance ? -row.Place : row.Place).ToList();
        if (ordered.Count > cap) { truncated = true; ordered = managedInstance ? ordered.TakeLast(cap).ToList() : ordered.Take(cap).ToList(); }
        var status = includeStatus && managedInstance ? new List<LiveStatus> { new("errorLogOldestFirst", 1L) } : null;
        return new(null, [new(0, [.. ordered.Select(Row)], truncated ? 1 : 0)], [], Status: status);
    }

    private static LiveRow Row(Entry entry)
    {
        var archive = entry.Archive.ToString(CultureInfo.InvariantCulture);
        var tone = ToneOf(entry.Message);
        return new LiveRow([
            entry.When is { } when ? LiveCell.DateTime2(when, 0) : LiveCell.Null,
            LiveCell.Of(entry.Archive == 0 ? "Current" : "Archive #" + archive),
            entry.ProcessInfo is null ? LiveCell.Null : LiveCell.Of(entry.ProcessInfo),
            LiveCell.Of(entry.Message),
            LiveCell.Of(archive + ":" + entry.Key),
            LiveCell.Of((long)entry.Archive),
            tone is null ? LiveCell.Null : LiveCell.Of(tone)
        ]);
    }

    /// <summary>Rewrites AgentReader's Agent-worded error sentences into SQL Server error log wording (naming no procedure or object).</summary>
    internal static AgentReadError NormalizeError(AgentReadError error) => error.Code switch
    {
        "PERMISSION_DENIED" => error with { Message = "This login does not have permission to read the SQL Server error log." },
        "NOT_SUPPORTED" => error with { Message = "This server does not expose the SQL Server error log." },
        "NOT_FOUND" => error with { Message = "The requested SQL Server error log archive no longer exists." },
        "AGENT_DISABLED" => error with { Code = "SQL_ERROR", Message = "SQL Server could not read the SQL Server error log." },
        "SQL_ERROR" when error.Message == AgentReader.FailedMessage => error with { Message = "SQL Server could not read the SQL Server error log." },
        _ => error
    };

    private static LiveReaderSample Failed(AgentReadError error)
    {
        var normalized = NormalizeError(error);
        return new(null, [], [LiveErrors.Create(ReadProbe, normalized.Code, normalized.Message, normalized.Number == 0 ? null : normalized.Number)], Sampled: false);
    }
}
