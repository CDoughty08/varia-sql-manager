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

    private static AgentReader Fake(List<string> ran, List<object?> searches, Func<AgentStatement, int, AgentResult?>? answer = null, bool oldestFirst = false) => new()
    {
        TestRun = (statement, values, cap) =>
        {
            ran.Add(statement.Id + (values.TryGetValue("@log", out var log) ? ":" + log : ""));
            if (values.ContainsKey("@search1")) searches.Add(values["@search1"]);
            var archive = log is int number ? number : -1;
            if (answer?.Invoke(statement, archive) is { } given) return Task.FromResult(given);
            List<object?[]> rows = statement.Id switch
            {
                "clock" => [[Day]],
                "serverErrorLog" or "serverErrorLogMi" => archive switch
                {
                    0 => [
                        ServerRow(5, "Logon", "Error: 18456, Severity: 14, State: 8. Login failed for user 'sa'.\r\n"),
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
        check(rows.Select(row => row[1] + ":" + row[2] + ":" + row[4]).SequenceEqual(["Current:Logon:0:3", "Current:spid52:0:2", "Current:Server:0:1", "Archive #1:Server:1:2", "Archive #1:spid18:1:1"])
            && rows[0][6] == "error" && rows[1][6] == "warning" && rows[2][6] == "NULL" && rows[4][6] == "error"
            && rows[0][3] == "Error: 18456, Severity: 14, State: 8. Login failed for user 'sa'." && rows[3][5] == "1",
            "ServerLogReader maps (LogDate, ProcessInfo, Text), trims line breaks, infers error/warning tones and merges archives newest first");

        // In-memory recompute on window change; SQL reread on text change.
        ran.Clear();
        var narrow = new AgentErrorLogLiveArgs([0, 1], 1);
        var withText = new AgentErrorLogLiveArgs([0, 1], 1, "Login");
        check(reader.Recomputes(narrow).SequenceEqual([ServerLogReader.ReadProbe]) && reader.Rereads(narrow)?.Count == 0
            && reader.Recomputes(withText).Count == 0 && reader.Rereads(withText) is null,
            "ServerLogReader recomputes date-window changes in memory and rereads SQL on text changes");
        reader.Apply(narrow);
        var recomputed = reader.Recompute(Due());
        check(ran.Count == 0 && recomputed is { Status: null, Tables: [{ Rows.Count: 2 }] },
            "ServerLogReader in-memory Recompute narrows the date window with zero SQL");

        // Managed Instance oldest-first ordering.
        var ranMi = new List<string>();
        var mi = new ServerLogReader(new([0])) { Reader = Fake(ranMi, [], oldestFirst: true), ManagedInstance = true };
        var miSample = await mi.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(ranMi.SequenceEqual(["clock", "serverErrorLogMi:0"]) && miSample.Status is [{ Id: "errorLogOldestFirst" }]
            && miSample.Tables[0].Rows.Select(row => row.Cells[4].Text).SequenceEqual(["0:3", "0:2", "0:1"]),
            "on Managed Instance ServerLogReader uses sp_readmierrorlog (log type 1), emits errorLogOldestFirst, and lists rows newest first");

        // Permission refusal as value.
        var denied = new ServerLogReader(new([0]))
        {
            Reader = Fake([], [], (statement, _) => statement.Id == "serverErrorLog"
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
        var express = new ServerProfile(17, null, 4, null, false, false, false, 17).Explorer(catalog);
        var azure = new ServerProfile(12, null, 5, null, false, false, false, 16).Explorer(catalog);
        check(catalog.Served("management", express) && catalog.Served("sqlServerLogs", express)
            && !catalog.Served("management", azure) && !catalog.Served("sqlServerLogs", azure)
            && catalog.Subfolders("management", express).SequenceEqual(["sqlServerLogs"]),
            "Management › SQL Server Logs is served on Express and box/MI and gated off Azure SQL Database");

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
    }
}
