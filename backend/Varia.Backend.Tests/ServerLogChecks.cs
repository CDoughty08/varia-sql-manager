using Varia.Backend.Actions;
using Varia.Backend.Agent;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of SQL Server Error Logs (QOL-15): server.errorLog live source &amp; Express/MI/cloud gates,
/// widened multi-shape AgentCatalog.MasterReadShapes, ServerLogReader mapping (LogDate, ProcessInfo, Text), Managed Instance
/// oldest-first ordering, in-memory recompute &amp; Reset generation guard, agent.errorLogs source='server' with Linux fallback,
/// recycleServerErrorLog validation &amp; strict box-only gating (refusing MI and Azure SQL DB), and Management › SQL Server Logs listing.</summary>
internal static class ServerLogChecks
{
    public const string Argument = "--server-log-checks";
    private static readonly DateTime Day = new(2026, 11, 22, 12, 0, 0);

    public static async Task RunAsync(Action<bool, string> check)
    {
        CatalogAndLint(check);
        await ReaderAsync(check);
        await ListAndRecycleAsync(check);
        await ExplorerFolderAsync(check);
    }

    private static void CatalogAndLint(Action<bool, string> check)
    {
        var live = LiveCatalog.Current;
        var probe = live.Probes[ServerLogReader.ReadProbe];
        check(live.Sources.ContainsKey(ServerLogReader.Source)
            && probe.Source == ServerLogReader.Source
            && probe.Gates is { MinMajor: 13 } gates
            && gates.Editions.ToHashSet().SetEquals([1, 2, 3, 4, 8])
            && !gates.Editions.Contains(5),
            "server.errorLog is gated to SQL Server 2016+ editions [1,2,3,4,8] (including Express 4 and MI 8, excluding Azure SQL DB 5)");

        var catalog = AgentCatalog.Current;
        check(catalog.MasterReadShapes["xp_enumerrorlogs"].Count == 2
            && catalog.MasterReadShapes["xp_readerrorlog"].Count == 2
            && catalog.MasterReadShapes["sp_readmierrorlog"].Count == 2
            && catalog.WriteProcedures.Values.All(db => db == "msdb")
            && !catalog.WriteProcedures.ContainsKey("sp_cycle_errorlog"),
            "AgentCatalog.MasterReadShapes loads both log-type-1 and log-type-2 shapes per procedure while keeping writeProcedures msdb-only");

        check(AgentSql.Lint(AgentSql.ServerErrorLogs, null).Count == 0
            && AgentSql.Lint(AgentSql.ServerErrorLogs, CatalogSql.Prologue).Count == 0
            && AgentSql.Lint(AgentSql.ServerErrorLogs, LiveSql.UncommittedPrologue).Count == 0
            && AgentSql.Lint(AgentSql.ServerErrorLog, LiveSql.UncommittedPrologue).Count == 0
            && AgentSql.Lint(AgentSql.ServerErrorLogMi, LiveSql.UncommittedPrologue).Count == 0
            && AgentSql.Known(AgentSql.ServerErrorLogs)
            && AgentSql.Known(AgentSql.ServerErrorLog)
            && AgentSql.Known(AgentSql.ServerErrorLogMi),
            "SQL Server error log statements are known and pass AgentSql.Lint under their callers");

        check(AgentSql.LintServerRecycle(AgentSql.ServerRecycle).Count == 0
            && AgentSql.LintServerRecycle(AgentSql.Recycle).Count > 0
            && AgentSql.LintServerRecycle(AgentSql.ServerRecycle.Replace("sp_cycle_errorlog;", "sp_cycle_errorlog @x = 1;", StringComparison.Ordinal)).Count > 0
            && AgentSql.LintServerRecycle(AgentSql.ServerRecycle.Replace("master.dbo.", "msdb.dbo.", StringComparison.Ordinal)).Count > 0
            && AgentSql.LintServerRecycle(AgentSql.ServerRecycle + "\nEXEC master.dbo.xp_servicecontrol N'Stop', N'MSSQLSERVER';").Count > 0
            && AgentSql.LintServerRecycle(AgentSql.ServerRecycle[..AgentSql.ServerRecycle.IndexOf("\nIF @@ERROR", StringComparison.Ordinal)]).Count > 0,
            "ServerRecycle passes LintServerRecycle, which refuses Agent's proc, arguments, wrong database, xp_servicecontrol and missing return-code check");
    }

    private static object?[] ServerRow(int minutesAgo, string processInfo, string text) => [Day.AddMinutes(-minutesAgo), processInfo, text];

    private static AgentReader Fake(List<string> ran, List<object?> searches, Func<AgentStatement, int, int, AgentResult?>? answer = null, bool oldestFirst = false) => new()
    {
        TestRun = (statement, values, cap) =>
        {
            ran.Add(statement.Id + (values.TryGetValue("@log", out var log) ? ":" + log : ""));
            if (values.ContainsKey("@search1")) searches.Add(values["@search1"]);
            var archive = log is int number ? number : -1;
            if (answer?.Invoke(statement, archive, cap) is { } given) return Task.FromResult(given);
            List<object?[]> rows = statement.Id switch
            {
                "clock" => [[Day]],
                "serverErrorLog" or "serverErrorLogMi" => archive switch
                {
                    0 => [
                        ServerRow(5, "Logon", "Login failed for user 'sa'.\r\n"),
                        ServerRow(15, "Logon", "Error: 18456, Severity: 14, State: 8."),
                        ServerRow(30, "spid52", "Warning: I/O is frozen on database Sales."),
                        ServerRow(3 * 24 * 60, "Server", "SQL Server is now ready for client connections.")
                    ],
                    1 => [
                        ServerRow(10 * 24 * 60, "Server", "SQL Server is terminating because of a system shutdown."),
                        ServerRow(11 * 24 * 60, "spid18", "Transaction was deadlocked as deadlock victim.")
                    ],
                    _ => []
                },
                _ => []
            };
            if (oldestFirst) rows.Reverse();
            var truncated = rows.Count > cap;
            return Task.FromResult(new AgentResult(statement.Columns, truncated ? rows.Take(cap).ToList() : rows, truncated));
        }
    };

    private static LiveDue Due() => new(new LiveProbeState(LiveCatalog.Current.Probes[ServerLogReader.ReadProbe], 30000), null, null, null, null, new Dictionary<int, LiveTrackArgs>());
    private static string[] Texts(LiveRow row) => [.. row.Cells.Select(cell => cell.Text ?? "NULL")];

    private static async Task ReaderAsync(Action<bool, string> check)
    {
        var filtered = new ServerLogReader(new([0], Text: "NoSuchLine"))
        {
            Reader = Fake([], [], (statement, _, _) => statement.Id == "serverErrorLog" ? AgentReader.NoResultSet(statement) : null)
        };
        var empty = await filtered.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(empty.Sampled && empty.Errors.Count == 0 && empty.Tables[0].Rows.Count == 0,
            "ServerLog stays live when xp_readerrorlog returns no result set for a search");
        var mixed = new ServerLogReader(new([0, 1]))
        {
            Reader = Fake([], [], (statement, archive, _) => statement.Id == "serverErrorLog" && archive == 1 ? AgentReader.NoResultSet(statement) : null)
        };
        var combined = await mixed.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(combined.Sampled && combined.Errors.Count == 0 && combined.Tables[0].Rows.Count == 4,
            "ServerLog keeps Current when an empty archive returns no result set");

        var spec = LiveCatalog.Current.Probes[ServerLogReader.ReadProbe];
        var ran = new List<string>();
        var searches = new List<object?>();
        var reader = new ServerLogReader(new([1, 0])) { Reader = Fake(ran, searches) };
        var sample = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var rows = sample.Tables[0].Rows.Select(Texts).ToList();
        check(sample.Sampled && sample.Errors.Count == 0 && ran.SequenceEqual(["clock", "serverErrorLog:0", "serverErrorLog:1"])
            && searches.All(value => value is null) && sample.Tables[0].More == 0
            && rows.All(row => row.Length == spec.Tables[0].Columns.Count) && (sample.Status ?? []).Count == 0,
            "ServerLogReader reads clock and checked archives in order and matches server.errorLog.read columns: " + string.Join(", ", ran));
        check(rows.Select(row => row[1] + ":" + row[2] + ":" + row[4]).SequenceEqual(["Current:Logon:0:4", "Current:Logon:0:3", "Current:spid52:0:2", "Current:Server:0:1", "Archive #1:Server:1:2", "Archive #1:spid18:1:1"])
            && rows[0][6] == "error" && rows[1][6] == "warning" && rows[2][6] == "warning" && rows[3][6] == "NULL" && rows[5][6] == "error"
            && rows[0][3] == "Login failed for user 'sa'." && rows[4][5] == "1",
            "ServerLogReader maps (LogDate, ProcessInfo, Text), trims line breaks, infers error/warning tones and merges archives newest first");

        // Severity-first tone classification: Severity decides (>=16 error, 11-15 warning, <=10 none); keywords apply only when no Severity is present.
        check(ServerLogReader.ToneOf("Error: 15457, Severity: 0, State: 1. Configuration option 'show advanced options' changed.") is null
            && ServerLogReader.ToneOf("Error: 12345, Severity: 10, State: 1. Informational message.") is null
            && ServerLogReader.ToneOf("Error: 50000, Severity: 11, State: 1. Object was not found.") == "warning"
            && ServerLogReader.ToneOf("Error: 18456, Severity: 14, State: 8.") == "warning"
            && ServerLogReader.ToneOf("Error: 823, Severity: 16, State: 2. I/O error detected.") == "error"
            && ServerLogReader.ToneOf("Error: 824, Severity: 24, State: 2. Logical consistency-based I/O error.") == "error"
            && ServerLogReader.ToneOf("Error: 9002 occurred while growing transaction log.") == "error"
            && ServerLogReader.ToneOf("Login failed for user 'sa'.") == "error"
            && ServerLogReader.ToneOf("Transaction was deadlocked as deadlock victim.") == "error"
            && ServerLogReader.ToneOf("Backup failed with error 3041.") == "error"
            && ServerLogReader.ToneOf("Warning: I/O is frozen on database Sales.") == "warning"
            && ServerLogReader.ToneOf("SQL Server has encountered 1 occurrence(s) of I/O requests taking longer than 15 seconds.") == "warning"
            && ServerLogReader.ToneOf("SQL Server is now ready for client connections.") is null
            && ServerLogReader.ToneOf(null) is null,
            "ServerLogReader.ToneOf classifies parsed Severity first (<=10 none, 11-15 warning, >=16 error) and uses keyword heuristics only without Severity");

        // In-memory recompute on window change; SQL reread on text change.
        ran.Clear();
        var narrow = new AgentErrorLogLiveArgs([0, 1], 1);
        var withText = new AgentErrorLogLiveArgs([0, 1], 1, "Login");
        check(reader.Recomputes(narrow).SequenceEqual([ServerLogReader.ReadProbe]) && reader.Rereads(narrow)?.Count == 0
            && reader.Recomputes(withText).Count == 0 && reader.Rereads(withText) is null,
            "ServerLogReader recomputes date-window changes in memory and rereads SQL on text changes");
        reader.Apply(narrow);
        var recomputed = reader.Recompute(Due());
        check(ran.Count == 0 && recomputed is { Status: null, Tables: [{ Rows.Count: 3 }] },
            "ServerLogReader in-memory Recompute narrows the date window with zero SQL");

        // Cap / overflow check (newest-first): hitting logRows marks More == 1, keeps newest rows with timestamp keys, and skips later archives.
        var cap = (int)AgentCatalog.Current.Limit("logRows");
        var capRan = new List<string>();
        var many = Enumerable.Range(0, cap + 5).Select(at => ServerRow(at, "Server", "row " + at)).ToList();
        var full = new ServerLogReader(new([0, 1]))
        {
            Reader = Fake(capRan, [], (statement, archive, limit) => statement.Id == "serverErrorLog" && archive == 0
                ? new(statement.Columns, many.Take(limit).ToList(), many.Count > limit) : null)
        };
        var cut = await full.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(cut.Tables[0].More == 1 && cut.Tables[0].Rows.Count == cap && cut.Tables[0].Rows[0].Cells[3].Text == "row 0"
            && cut.Tables[0].Rows[0].Cells[4].Text?.StartsWith("0:t", StringComparison.Ordinal) == true
            && cut.Tables[0].Rows.Select(row => row.Cells[4].Text).Distinct().Count() == cap
            && capRan.SequenceEqual(["clock", "serverErrorLog:0"])
            && full.Recomputes(new AgentErrorLogLiveArgs([0, 1], 1)).Count == 0,
            "ServerLogReader marks a capped read More == 1, keeps newest rows with unique timestamp keys, stops before later archives, and does not cache truncated reads");

        // Shared row budget across archives: Archive 0 reads (cap - 1) rows, Archive 1 receives remaining budget == 1, Archive 2 is never read.
        var budgetRan = new List<string>();
        var budgetCaps = new List<int>();
        var archive0 = Enumerable.Range(0, cap - 1).Select(at => ServerRow(at, "Server", "a0 " + at)).ToList();
        var archive1 = Enumerable.Range(0, 50).Select(at => ServerRow(cap + at, "Server", "a1 " + at)).ToList();
        var budgeted = new ServerLogReader(new([0, 1, 2]))
        {
            Reader = Fake(budgetRan, [], (statement, archive, limit) =>
            {
                if (statement.Id != "serverErrorLog") return null;
                budgetCaps.Add(limit);
                var source = archive == 0 ? archive0 : archive1;
                var over = source.Count > limit;
                return new(statement.Columns, over ? source.Take(limit).ToList() : source, over);
            })
        };
        var budgetSample = await budgeted.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(budgetSample.Tables[0].More == 1 && budgetSample.Tables[0].Rows.Count == cap
            && budgetRan.SequenceEqual(["clock", "serverErrorLog:0", "serverErrorLog:1"])
            && budgetCaps.SequenceEqual([cap, 1]),
            "ServerLogReader enforces one shared logRows budget across archives (passing remaining cap to each read and never reading Archive #2 once exhausted)");

        // Out-of-window rows still count against the shared budget when archive dates are unavailable (e.g. Linux): Archive 1 is not scanned,
        // and Linux NOT_SUPPORTED is memoized so subsequent ticks do not retry xp_enumerrorlogs 1.
        var windowBudgetRan = new List<string>();
        var oldRows = Enumerable.Range(0, cap + 10).Select(at => ServerRow(10 * 24 * 60 + at, "Server", "old " + at)).ToList();
        var windowBudgeted = new ServerLogReader(new([0, 1], 1))
        {
            Reader = Fake(windowBudgetRan, [], (statement, archive, limit) => statement.Id switch
            {
                "serverErrorLogs" => throw new AgentShapeException("NOT_SUPPORTED", AgentReader.MissingMessage),
                "serverErrorLog" when archive == 0 => new(statement.Columns, oldRows.Take(limit).ToList(), oldRows.Count > limit),
                _ => null
            })
        };
        var windowBudgetSample = await windowBudgeted.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(windowBudgetSample.Sampled && windowBudgetSample.Tables[0].More == 1 && windowBudgetSample.Tables[0].Rows.Count == 0
            && windowBudgetRan.SequenceEqual(["clock", "serverErrorLogs", "serverErrorLog:0"]),
            "ServerLogReader counts out-of-window rows against the shared logRows budget and skips later archives once exhausted");
        windowBudgetRan.Clear();
        await windowBudgeted.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(windowBudgetRan.SequenceEqual(["clock", "serverErrorLog:0"]),
            "ServerLogReader memoizes Linux xp_enumerrorlogs NOT_SUPPORTED and does not retry it on subsequent ticks");

        // Date-window archive skipping via xp_enumerrorlogs 1: rotated archives >2h before `since` are skipped, while an archive within the 2h DST slack is still read.
        var skipRan = new List<string>();
        var skipper = new ServerLogReader(new([0, 1, 2], 1))
        {
            Reader = Fake(skipRan, [], (statement, archive, limit) => statement.Id == "serverErrorLogs"
                ? new(statement.Columns, [
                    [0, Day.AddMinutes(-5), 8192],
                    [1, Day.AddDays(-1).AddMinutes(-90), 4096], // within 2h DST slack of since (Day - 1d) -> MUST NOT skip
                    [2, Day.AddDays(-10), 4096]               // well before since -> MUST skip
                ], false)
                : null)
        };
        var skipSample = await skipper.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(skipSample.Sampled && skipSample.Tables[0].More == 0 && skipSample.Tables[0].Rows.Count == 3
            && skipRan.SequenceEqual(["clock", "serverErrorLogs", "serverErrorLog:0", "serverErrorLog:1"])
            && skipper.Recomputes(new AgentErrorLogLiveArgs([0, 1, 2], null)).Count == 0,
            "ServerLogReader skips rotated archives >2h older than since, keeps archives within the 2h DST slack, and drops cache so widening rereads SQL");

        // Managed Instance disables xp_enumerrorlogs date-skipping (instance timezone can differ from UTC by up to ±14h).
        var miNoSkipRan = new List<string>();
        var miNoSkip = new ServerLogReader(new([0, 1], 1)) { Reader = Fake(miNoSkipRan, [], oldestFirst: true), ManagedInstance = true };
        await miNoSkip.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(miNoSkipRan.SequenceEqual(["clock", "serverErrorLogMi:0", "serverErrorLogMi:1"]),
            "on Managed Instance ServerLogReader does not run xp_enumerrorlogs archive-date skipping");

        // Managed Instance oldest-first ordering and truncation (including BuildRows TakeLast when over cap).
        var ranMi = new List<string>();
        var mi = new ServerLogReader(new([0])) { Reader = Fake(ranMi, [], oldestFirst: true), ManagedInstance = true };
        var miSample = await mi.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(ranMi.SequenceEqual(["clock", "serverErrorLogMi:0"]) && miSample.Status is [{ Id: "errorLogOldestFirst" }]
            && miSample.Tables[0].Rows.Select(row => row.Cells[4].Text).SequenceEqual(["0:4", "0:3", "0:2", "0:1"]),
            "on Managed Instance ServerLogReader uses sp_readmierrorlog (log type 1), emits errorLogOldestFirst, and lists rows newest first");

        var ranMiCap = new List<string>();
        var miMany = Enumerable.Range(0, cap + 5).Select(at => ServerRow(cap + 10 - at, "Server", "mi " + at)).ToList(); // oldest first
        var miFull = new ServerLogReader(new([0, 1]))
        {
            Reader = Fake(ranMiCap, [], (statement, archive, limit) => statement.Id == "serverErrorLogMi" && archive == 0
                ? new(statement.Columns, miMany.Take(limit).ToList(), miMany.Count > limit) : null, oldestFirst: true),
            ManagedInstance = true
        };
        var miCut = await miFull.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(miCut.Tables[0].More == 1 && miCut.Tables[0].Rows.Count == cap && miCut.Status is [{ Id: "errorLogOldestFirst" }]
            && miCut.Tables[0].Rows[0].Cells[3].Text == "mi " + (cap - 1) && miCut.Tables[0].Rows[^1].Cells[3].Text == "mi 0"
            && miCut.Tables[0].Rows[0].Cells[4].Text == "0:" + cap && miCut.Tables[0].Rows[^1].Cells[4].Text == "0:1"
            && ranMiCap.SequenceEqual(["clock", "serverErrorLogMi:0"]),
            "on Managed Instance a capped read marks More == 1, keeps the oldest logRows entries keyed from oldest, and skips Archive #1");

        // Defensive BuildRows TakeLast on Managed Instance when a test/source supplies more than cap rows.
        var miOver = new ServerLogReader(new([0]))
        {
            Reader = Fake([], [], (statement, archive, _) => statement.Id == "serverErrorLogMi" && archive == 0
                ? new(statement.Columns, miMany, false) : null, oldestFirst: true),
            ManagedInstance = true
        };
        var miOverSample = await miOver.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(miOverSample.Tables[0].More == 1 && miOverSample.Tables[0].Rows.Count == cap
            && miOverSample.Tables[0].Rows[^1].Cells[3].Text == "mi 0" && miOverSample.Tables[0].Rows[0].Cells[3].Text == "mi " + (cap - 1),
            "on Managed Instance BuildRows TakeLast trims over-cap rows keeping the oldest logRows entries");

        // Permission refusal as value.
        var denied = new ServerLogReader(new([0]))
        {
            Reader = Fake([], [], (statement, _, _) => statement.Id == "serverErrorLog"
                ? throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The EXECUTE permission was denied on the object 'xp_readerrorlog'.") : null)
        };
        var refused = await denied.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(!refused.Sampled && refused.Errors is [{ Code: "PERMISSION_DENIED" }]
            && refused.Errors[0].Message == "This login does not have permission to read the SQL Server error log."
            && !refused.Errors[0].Message.Contains("Agent", StringComparison.OrdinalIgnoreCase)
            && !refused.Errors[0].Message.Contains("xp_", StringComparison.Ordinal),
            "ServerLogReader reports permission refusal as PERMISSION_DENIED with SQL Server error log wording (never Agent or procedure name)");

        // Reset() generation guard during an in-flight read.
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var racing = new ServerLogReader(new([0, 1], null))
        {
            Reader = new AgentReader
            {
                TestRun = async (statement, parameters, limitCap) =>
                {
                    if (statement.Id == "serverErrorLog")
                    {
                        entered.TrySetResult();
                        await release.Task.WaitAsync(TimeSpan.FromSeconds(5));
                    }
                    return await Fake([], []).TestRun!(statement, parameters, limitCap);
                }
            }
        };
        var inFlight = racing.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        racing.Reset();
        release.TrySetResult();
        await inFlight.WaitAsync(TimeSpan.FromSeconds(5));
        check(racing.Recomputes(new AgentErrorLogLiveArgs([0, 1], 1)).Count == 0 && racing.Recompute(Due()) is null,
            "ServerLogReader Reset() bumps generation so stale in-flight reads do not repopulate cache");
    }

    private static async Task ListAndRecycleAsync(Action<bool, string> check)
    {
        using var box = new ActionService(new ActionChecks.FakeHost());
        string? seenId = null;
        var listed = await box.ReadErrorLogsAsync(new AgentReader
        {
            TestRun = (statement, _, _) =>
            {
                seenId = statement.Id;
                return Task.FromResult(new AgentResult(statement.Columns,
                    [[1, "11/20/2026  09:15", 4096], [0, "11/22/2026  14:35", 8192]], false));
            }
        }, null, CancellationToken.None, server: true);
        check(seenId == AgentSql.ServerErrorLogs.Id && listed is { Archives: true, Error: null }
            && listed.Logs.Select(log => log.Archive + "@" + log.Date + "/" + log.Bytes).SequenceEqual(["0@2026-11-22T14:35:00/8192", "1@2026-11-20T09:15:00/4096"]),
            "agent.errorLogs with source='server' runs xp_enumerrorlogs 1 and returns archives in order");

        var linux = await box.ReadErrorLogsAsync(new AgentReader
        {
            TestRun = (_, _, _) => throw new AgentShapeException("NOT_SUPPORTED", AgentReader.MissingMessage)
        }, null, CancellationToken.None, server: true);
        check(linux is { Archives: false, Error: null, Logs: [{ Archive: 0, Date: null }] },
            "agent.errorLogs source='server' falls back to Current alone on Linux when xp_enumerrorlogs returns no list");

        var deniedList = await box.ReadErrorLogsAsync(new AgentReader
        {
            TestRun = (_, _, _) => throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The EXECUTE permission was denied on the object 'xp_enumerrorlogs'.")
        }, null, CancellationToken.None, server: true);
        var failedList = await box.ReadErrorLogsAsync(new AgentReader
        {
            TestRun = (_, _, _) => throw ConnectionFailureChecks.Sql(50000, 1, 16, "server", "Unexpected failure.")
        }, null, CancellationToken.None, server: true);
        check(deniedList.Error is { Code: "PERMISSION_DENIED", Message: "This login does not have permission to read the SQL Server error log." }
            && failedList.Error is { Code: "SQL_ERROR", Message: "SQL Server could not read the SQL Server error log." }
            && !deniedList.Error.Message.Contains("Agent", StringComparison.OrdinalIgnoreCase)
            && !failedList.Error.Message.Contains("Agent", StringComparison.OrdinalIgnoreCase),
            "agent.errorLogs source='server' maps permission and SQL failures to SQL Server error log wording (never Agent)");

        // Invalid source is rejected; cloud (Azure SQL DB) is refused with NOT_SUPPORTED.
        var badSourceRejected = false;
        try { await box.ErrorLogsAsync(new AgentErrorLogsArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "bogus"), CancellationToken.None); }
        catch (RequestException error) when (error.Code == "INVALID_PARAMS") { badSourceRejected = true; }
        using var cloud = new ActionService(new ActionChecks.FakeHost(5));
        var cloudList = await cloud.ErrorLogsAsync(new AgentErrorLogsArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "server"), CancellationToken.None);
        check(badSourceRejected && cloudList is { Logs: [], Error.Code: "NOT_SUPPORTED" },
            "agent.errorLogs rejects unknown source values and refuses Azure SQL DB (EngineEdition 5) with NOT_SUPPORTED");

        // recycleServerErrorLog validation and strict box-only gating (refuses MI 8 and Azure SQL DB 5, accepts Express 4 validation).
        var serverTarget = new ObjectRefDto("server");
        ActionArgs Args(ObjectRefDto target) => new(ActionService.RecycleServerErrorLogAction, Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), target);
        string ValidateAnswer(ActionService service, ActionArgs args, bool script = false)
        {
            try { service.Validate(args, script); return "accepted"; }
            catch (RequestException error) { return error.Code; }
        }
        using var express = new ActionService(new ActionChecks.FakeHost(4));
        check(ValidateAnswer(box, Args(serverTarget)) == "accepted"
            && ValidateAnswer(express, Args(serverTarget)) == "accepted"
            && ValidateAnswer(box, Args(serverTarget), script: true) == "INVALID_PARAMS"
            && ValidateAnswer(box, Args(new ObjectRefDto("agent"))) == "INVALID_PARAMS"
            && ValidateAnswer(box, Args(new ObjectRefDto("serverErrorLog", Name: "0"))) == "INVALID_PARAMS"
            && ValidateAnswer(box, Args(serverTarget) with { NewName = "x" }) == "INVALID_PARAMS",
            "recycleServerErrorLog validates target='server' with no script or extra args on box and Express");

        using var managed = new ActionService(new ActionChecks.FakeHost(8));
        var miRecycle = await managed.ExecuteAsync(Args(serverTarget), CancellationToken.None);
        var cloudRecycle = await cloud.ExecuteAsync(Args(serverTarget), CancellationToken.None);
        check(miRecycle.Error is { Code: "NOT_SUPPORTED", Message: ActionService.RecycleServerManagedInstanceMessage } && miRecycle.Steps.Count == 0
            && cloudRecycle.Error is { Code: "NOT_SUPPORTED" } && cloudRecycle.Steps.Count == 0,
            "recycleServerErrorLog refuses both Managed Instance (EngineEdition 8) and Azure SQL DB (EngineEdition 5) before opening a connection");
    }

    private static async Task ExplorerFolderAsync(Action<bool, string> check)
    {
        var catalog = ExplorerCatalog.Current;
        var box = new ServerProfile(17, null, 3, null, false, false, false, 17).Explorer(catalog);
        var express = new ServerProfile(17, null, 4, null, false, false, false, 17).Explorer(catalog);
        var managedInstance = new ServerProfile(12, null, 8, null, false, false, false, 16).Explorer(catalog);
        var azure = new ServerProfile(12, null, 5, null, false, false, false, 16).Explorer(catalog);
        check(managedInstance.Engine == "box" && managedInstance.ServerEngine == "managedInstance"
            && catalog.Served("management", box) && catalog.Served("sqlServerLogs", box)
            && catalog.Served("management", express) && catalog.Served("sqlServerLogs", express)
            && catalog.Served("management", managedInstance) && catalog.Served("sqlServerLogs", managedInstance)
            && catalog.Children("server", null, managedInstance).Any(child => child.Folder == "management")
            && !catalog.Served("management", azure) && !catalog.Served("sqlServerLogs", azure)
            && catalog.Subfolders("management", express).SequenceEqual(["sqlServerLogs"])
            && catalog.Subfolders("management", managedInstance).SequenceEqual(["sqlServerLogs"]),
            "Management › SQL Server Logs is served on box, Express, and Azure SQL Managed Instance (Engine == box, ServerEngine == managedInstance) and gated off Azure SQL Database");

        string? listedStatement = null;
        var linuxReader = new AgentReader
        {
            TestRun = (statement, _, _) =>
            {
                listedStatement = statement.Id;
                throw new AgentShapeException("NOT_SUPPORTED", AgentReader.MissingMessage);
            }
        };
        var host = new ExplorerChecks.FakeHost(17, 4) { Opening = (_, _) => Task.CompletedTask };
        using var explorer = new ExplorerService(host, new ExplorerOptions { AgentReader = linuxReader });
        var result = await explorer.ChildrenAsync(new ExplorerChildrenArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(),
            new NodeRefDto("folder", Owner: new ObjectRefDto("server"), Folder: "sqlServerLogs")), CancellationToken.None);
        check(listedStatement == AgentSql.ServerErrorLogs.Id
            && result is { Error: null, Total: 1, Nodes: [{ Label: "Current", Ref.Object: { Kind: "serverErrorLog", Name: "0" } }] },
            "Management › SQL Server Logs lists serverErrorLog nodes through ServerErrorLogs with Linux Current fallback");

        // Managed Instance lists Management › SQL Server Logs via ExplorerService as well.
        var miHost = new ExplorerChecks.FakeHost(12, 8, 16) { Opening = (_, _) => Task.CompletedTask };
        var miReader = new AgentReader
        {
            TestRun = (statement, _, _) => Task.FromResult(new AgentResult(statement.Columns,
                [[0, "11/22/2026  14:35", 8192], [1, "11/20/2026  09:15", 4096]], false))
        };
        using var miExplorer = new ExplorerService(miHost, new ExplorerOptions { AgentReader = miReader });
        var miResult = await miExplorer.ChildrenAsync(new ExplorerChildrenArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(),
            new NodeRefDto("folder", Owner: new ObjectRefDto("server"), Folder: "sqlServerLogs")), CancellationToken.None);
        check(miResult is { Error: null, Total: 2, Nodes: [{ Label: "Current - 2026-11-22 14:35", Ref.Object: { Kind: "serverErrorLog", Name: "0" } }, { Label: "Archive #1 - 2026-11-20 09:15", Ref.Object: { Kind: "serverErrorLog", Name: "1" } }] },
            "Management › SQL Server Logs lists serverErrorLog archives on Azure SQL Managed Instance");
    }
}
