using Varia.Backend.Actions;
using Varia.Backend.Agent;
using Varia.Backend.Live;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of the Log File Viewer (AG-5a): agent.history's args, the grouping of history rows into runs, AgentHistoryReader
/// against a fake server (tables, filters, regrouping without SQL, refusals as values), and Delete History's batch lint and validation.</summary>
internal static class AgentHistoryChecks
{
    private static readonly Guid Nightly = Guid.Parse("11111111-1111-1111-1111-111111111111");
    private static readonly Guid Backup = Guid.Parse("22222222-2222-2222-2222-222222222222");
    private static readonly DateTime Day = new(2026, 11, 15);

    public static async Task RunAsync(Action<bool, string> check)
    {
        Args(check);
        var prefix = new string('x', 510);
        check(AgentHistoryReader.Cut(prefix + "😀 more", 512) == prefix + "…", "A grid prefix never splits a surrogate pair");
        check(AgentHistoryReader.Cut(prefix + "😀", 512) == prefix + "😀", "An exact-fit message keeps the whole pair");
        check(AgentHistoryReader.Cut(prefix + "a more", 512) == prefix + "a…", "A regular grid prefix uses the full width");
        Grouping(check);
        Lint(check);
        Validation(check);
        await ReaderAsync(check);
        await FixedRunAsync(check);
        await DiscoveryAsync(check);
        await CachingAndIdleAsync(check);
        await FailuresAsync(check);
        await UsualAsync(check);
    }

    /// <summary>The job document's History (AG-6d): args.usual for one job, and the usual durations table.</summary>
    private static async Task UsualAsync(Action<bool, string> check)
    {
        var catalog = AgentCatalog.Current;
        bool Refused(AgentHistoryLiveArgs args)
        {
            try { AgentHistoryArgs.Check(args, catalog); return false; }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return true; }
        }
        var id = Nightly.ToString();
        check(!Refused(new([id], Usual: true)) && Refused(new(Usual: true)) && Refused(new([], Usual: true)) && Refused(new([id, Backup.ToString()], Usual: true)) && Refused(new([id], Usual: false)),
            "agent.history's usual durations are asked for one checked job, as main's schema does");
        check(AgentHistoryReader.Median([5]) == 5 && AgentHistoryReader.Median([9, 1, 5]) == 5 && AgentHistoryReader.Median([1, 2]) == 2 && AgentHistoryReader.Median([10, 20, 30, 40]) == 25,
            "the median is the middle value, or the two middle values' mean rounded half up");
        // Twelve succeeded runs of growing duration (newest longest), one failed run and one with a retried step: the usual times come from the
        // newest ten succeeded runs only, a step's rows in a run added up.
        var rows = new List<AgentHistoryRow>();
        var instance = 0;
        AgentHistoryRow At(int step, int status, int day, int duration) => new(++instance, Nightly, step, step == 0 ? null : "Step " + step, 0, 0, "m", status, Day.AddDays(day), duration, 0);
        for (var day = 0; day < 12; day++) { rows.Add(At(1, 1, day, 10 + day)); rows.Add(At(2, 1, day, 100)); rows.Add(At(0, 1, day, 110 + day)); }
        rows.Add(At(1, 1, 12, 5)); rows.Add(At(1, 1, 12, 7)); rows.Add(At(2, 1, 12, 100)); rows.Add(At(0, 1, 12, 112));
        rows.Add(At(1, 0, 13, 1)); rows.Add(At(0, 0, 13, 1));
        var runs = AgentHistoryReader.Group(rows, new Dictionary<Guid, AgentHistoryJobState>(), AgentOrphanLabel.Unknown);
        var usual = AgentHistoryReader.UsualRows(runs).Select(Texts).ToList();
        // Newest ten succeeded: day 12 (job 112 s, step 1 12 s) and days 3 to 11 (job 113..121 s, step 1 13..21 s); durations are hhmmss, so 112 is 1:12.
        var jobSeconds = new long[] { 72, 73, 74, 75, 76, 77, 78, 79, 80, 81 };
        check(usual.Select(row => row[0]).SequenceEqual(["0", "1", "2"]) && usual.All(row => row[2] == "10") && usual[0][1] == AgentHistoryReader.Median([.. jobSeconds]).ToString(System.Globalization.CultureInfo.InvariantCulture)
            && usual[1][1] == AgentHistoryReader.Median([12, 13, 14, 15, 16, 17, 18, 19, 20, 21]).ToString(System.Globalization.CultureInfo.InvariantCulture) && usual[2][1] == "60",
            "the usual durations are the median of the newest ten succeeded runs, for the job and each step (a retried step's rows added up): " + string.Join(" | ", usual.Select(row => string.Join(",", row))));
        var ran = new List<string>();
        var reader = new AgentHistoryReader(new([id], Usual: true)) { Reader = Fake(ran), TestService = () => (1, 4) };
        var sample = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var plain = await new AgentHistoryReader(new([id])) { Reader = Fake([]), TestService = () => (1, 4) }.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(sample.Tables.Count == 4 && sample.Tables[3].Table == 3 && sample.Tables[3].Rows.Select(Texts).Select(row => row[0] + ":" + row[1] + ":" + row[2]).SequenceEqual(["0:5:1", "1:5:1"])
            && plain.Tables.Count == 4 && plain.Tables[3].Rows.Count == 0,
            "with args.usual the fourth table holds the checked job's usual durations; without it the table is sent empty");
    }

    private static void Args(Action<bool, string> check)
    {
        var catalog = AgentCatalog.Current;
        bool Refused(AgentHistoryLiveArgs args)
        {
            try { AgentHistoryArgs.Check(args, catalog); return false; }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return true; }
        }
        var id = Nightly.ToString();
        var many = Enumerable.Range(0, (int)catalog.Limit("historyJobs") + 1).Select(at => new Guid(at, 0, 0, new byte[8]).ToString()).ToArray();
        var fixedRun = new AgentHistoryLiveArgs([id], Run: new(id, 3), Fixed: true);
        var discovery = new AgentHistoryLiveArgs([id], Discover: true);
        check(!Refused(discovery) && Refused(discovery with { Discover = false }) && Refused(discovery with { Jobs = null })
            && Refused(discovery with { Jobs = [id, Backup.ToString()] }) && Refused(discovery with { Usual = true })
            && Refused(discovery with { Run = new(id, 3) }) && Refused(discovery with { Step = 0 })
            && Refused(discovery with { Days = 1 }) && Refused(discovery with { Outcome = "failed" }) && Refused(discovery with { Text = "error" }),
            "Current run discovery takes exactly one job and no history filters, usual durations or run");
        check(!Refused(fixedRun) && !Refused(fixedRun with { Usual = true }) && Refused(fixedRun with { Fixed = false })
            && Refused(fixedRun with { Jobs = null }) && Refused(fixedRun with { Jobs = [id, Backup.ToString()] })
            && Refused(fixedRun with { Run = null }) && Refused(fixedRun with { Run = new(Backup.ToString(), 3) })
            && Refused(fixedRun with { Outcome = "failed" }) && Refused(fixedRun with { Days = 7 })
            && Refused(fixedRun with { Step = 1 }) && Refused(fixedRun with { Text = "search" }),
            "fixed history requires the same single checked job and an observed row, without filters");
        check(!Refused(new()) && !Refused(new([], 7, "failed", "error", 2, new(id, 15))) && !Refused(new([id, Backup.ToString()], 3650, Step: 0))
            && Refused(new(["not-a-uuid"])) && Refused(new([id, id.ToUpperInvariant()])) && Refused(new(many)) && Refused(new(Days: 0)) && Refused(new(Days: 3651))
            && Refused(new(Outcome: "xpsOff")) && Refused(new(Text: "")) && Refused(new(Text: new string('x', (int)catalog.Limit("searchChars") + 1)))
            && Refused(new(Step: -1)) && Refused(new(Step: 1001)) && Refused(new(Run: new("nope", 1))) && Refused(new(Run: new(id, 0))),
            "agent.history's args take up to historyJobs distinct job ids, a 1 to 3650 day window, one of the viewer's outcomes, a 1 to searchChars text, a 0 to 1000 step and a run by job id and instance, as main's schema does");
    }

    private static AgentHistoryRow Row(Guid job, int instance, int step, int status, int hour, int minute = 0, string? message = null) =>
        new(instance, job, step, step == 0 ? "(Job outcome)" : "Step " + step, 0, 0, message ?? (step == 0 ? "The job " + (status == 1 ? "succeeded." : "failed.") : "ok"), status, Day.AddHours(hour).AddMinutes(minute), 5, 0);

    private static void Grouping(Action<bool, string> check)
    {
        List<AgentHistoryRow> rows = [
            // Nightly: two finished runs, then a step of the run in progress.
            Row(Nightly, 1, 1, 1, 2), Row(Nightly, 2, 0, 1, 2),
            Row(Nightly, 3, 1, 1, 3), Row(Nightly, 4, 2, 0, 3, 1), Row(Nightly, 5, 0, 0, 3),
            Row(Nightly, 6, 1, 1, 4),
            // Backup: a step left by a run Agent never finished (it started before the next run's outcome row), then a run, then a step after it.
            Row(Backup, 10, 1, 1, 1), Row(Backup, 11, 1, 1, 2), Row(Backup, 12, 0, 1, 2), Row(Backup, 13, 1, 0, 5)
        ];
        var states = new Dictionary<Guid, AgentHistoryJobState> { [Nightly] = new(true, Day.AddHours(4)), [Backup] = new(false, null) };
        var runs = AgentHistoryReader.Group(rows, states, AgentOrphanLabel.Unknown);
        string Describe(AgentHistoryRun run) => run.Job == Nightly ? "N" : "B";
        var shape = runs.Select(run => Describe(run) + run.Key + ":" + run.OutcomeId + ":" + string.Join(",", run.Rows.Select(row => row.Instance))).ToList();
        check(shape.SequenceEqual(["N2:succeeded:2,1", "N5:failed:5,3,4", "N6:inProgress:6", "B12:succeeded:12,11", "B10:unknown:10", "B13:unknown:13"]),
            "a run is its job outcome row (listed first, keyed by its instance) with the step rows after the job's previous outcome row that started at or after it; a step of a running job after its last outcome row is In progress; one between outcome rows, or after the last of a job not running, is Unknown: "
            + string.Join(" | ", shape));
        var off = AgentHistoryReader.Group(rows, new Dictionary<Guid, AgentHistoryJobState>(), AgentOrphanLabel.XpsOff);
        check(off.Single(run => run.Job == Backup && run.Key == 13).OutcomeId == "xpsOff" && off.Single(run => run.Job == Nightly && run.Key == 6).OutcomeId == "xpsOff"
            && off.Single(run => run.Job == Backup && run.Key == 10).OutcomeId == "unknown",
            "with Agent XPs off and the service not read as stopped, steps after a job's last outcome row read In progress or unknown; steps between outcome rows stay Unknown");
        var earlier = new Dictionary<Guid, AgentHistoryJobState> { [Nightly] = new(true, Day.AddHours(5)) };
        var stale = AgentHistoryReader.Group(rows.Where(row => row.Job == Nightly), earlier, AgentOrphanLabel.Unknown);
        var unread = AgentHistoryReader.Group(rows.Where(row => row.Job == Nightly), new Dictionary<Guid, AgentHistoryJobState> { [Nightly] = new(true, null) }, AgentOrphanLabel.Unknown);
        check(stale.Single(run => run.Key == 6).OutcomeId == "unknown" && unread.Single(run => run.Key == 6).OutcomeId == "inProgress",
            "a running job's steps that started before its current start are an unfinished older run (Unknown); with the start unreadable they all read In progress");
        var bounded = AgentHistoryReader.Group([Row(Backup, 20, 2, 1, 0), Row(Backup, 21, 0, 1, 1), Row(Backup, 22, 1, 1, 6), Row(Backup, 23, 0, 1, 6)], states, AgentOrphanLabel.Unknown);
        var windowIdle = AgentHistoryReader.Group([Row(Backup, 40, 2, 1, 1), Row(Backup, 41, 3, 1, 2)], states, AgentOrphanLabel.Unknown);
        var windowRunning = AgentHistoryReader.Group([Row(Backup, 40, 2, 1, 1), Row(Backup, 41, 3, 1, 2)], new Dictionary<Guid, AgentHistoryJobState> { [Backup] = new(true, Day) }, AgentOrphanLabel.Unknown);
        check(windowIdle is [{ OutcomeId: "unknown", Key: 40 }] && windowRunning is [{ OutcomeId: "inProgress" }],
            "an idle job's steps with no outcome row are a run Agent never finished (Unknown), in a date window too; a running job's are In progress");
        // A long run that started before a date-window read: its outcome row and first steps are older than the read, its later steps are in it.
        var longRun = AgentHistoryReader.Group([Row(Backup, 40, 2, 1, 1), Row(Backup, 50, 0, 1, 6), Row(Backup, 51, 1, 1, 2), Row(Backup, 60, 0, 1, 3)], states, AgentOrphanLabel.Unknown, windowed: true);
        var fullLong = AgentHistoryReader.Group([Row(Backup, 40, 2, 1, 1)], states, AgentOrphanLabel.Unknown);
        check(longRun.Single(run => run.Key == 40).BeforeRead && longRun.Single(run => run.Key == 51).BeforeRead == false && fullLong is [{ BeforeRead: false }],
            "in a date-window read, step rows with no outcome row older than all their job's outcome rows say their outcome row may predate the read; later gaps and full reads do not");
        check(bounded.Select(run => run.OutcomeId + run.Key).SequenceEqual(["succeeded21", "unknown20", "succeeded23"]),
            "a step row before an outcome row that started earlier than its run is a crashed run of its own (Unknown), whichever window was read; the window filter keeps or drops it by its start");
        var running = AgentHistoryReader.Group([Row(Backup, 30, 0, 1, 1), Row(Backup, 31, 1, 1, 2), Row(Backup, 32, 2, 1, 3)],
            new Dictionary<Guid, AgentHistoryJobState> { [Backup] = new(true, Day.AddHours(2)) }, AgentOrphanLabel.Unknown);
        check(running.Single(run => run.OutcomeId == "inProgress").Key == 31,
            "an In progress run is keyed by its first step row, so it keeps its key (and the grid its selection) as the running job writes more steps");
        var xpsOff = off.Single(run => run.Job == Backup && run.Key == 13);
        check(AgentHistoryReader.Passes(xpsOff, new(Outcome: "unknown"), null) && AgentHistoryReader.Passes(xpsOff, new(Outcome: "inProgress"), null) && !AgentHistoryReader.Passes(xpsOff, new(Outcome: "failed"), null),
            "the Unknown and In progress outcome filters keep the runs that read In progress or unknown with Agent XPs off");
        var args = new AgentHistoryLiveArgs(Outcome: "failed", Text: "FAILED", Step: 2);
        var nightly5 = runs.Single(run => run.Job == Nightly && run.Key == 5);
        check(AgentHistoryReader.Passes(nightly5, args, Day.AddHours(1)) && !AgentHistoryReader.Passes(nightly5, args, Day.AddHours(5))
            && !AgentHistoryReader.Passes(runs[0], args, null) && AgentHistoryReader.Passes(runs[0], new(Text: "SUCCEEDED"), null) && !AgentHistoryReader.Passes(runs[0], new(Step: 2), null),
            "the filters keep whole runs: started in the window, of the outcome, with any row's message containing the text (case-insensitive) and with a row of the step");
    }

    private static void Lint(Action<bool, string> check)
    {
        var writes = AgentSql.LintHistoryWrites().ToList();
        check(writes.Count == 6 && writes.All(item => item.Problems.Count == 0), "Delete History's batches pass their lint at 1, 2 and historyJobs jobs, all and older-than: "
            + string.Join("; ", writes.Where(item => item.Problems.Count > 0).Select(item => item.Name + ": " + string.Join(", ", item.Problems))));
        var all = AgentSql.HistoryDelete(2, older: false);
        var older = AgentSql.HistoryDelete(2, older: true);
        bool Refuses(string text) => AgentSql.LintHistoryDelete(text).Count > 0;
        check(Refuses(all.Replace("sp_purge_jobhistory @job_id = @job_id", "sp_purge_jobhistory", StringComparison.Ordinal))
            && Refuses(all.Replace("sp_purge_jobhistory", "sp_delete_job", StringComparison.Ordinal))
            && Refuses(all.Replace("= @job2;", "= @job1;", StringComparison.Ordinal))
            && Refuses(all.Replace("COMMIT TRANSACTION;", "DROP TABLE x;\nCOMMIT TRANSACTION;", StringComparison.Ordinal))
            && Refuses(all.Replace("@job_id = @job_id;", "@job_id = @job_id, @oldest_date = @oldest_date;", StringComparison.Ordinal))
            && Refuses(older.Replace(", @oldest_date = @oldest_date", "", StringComparison.Ordinal))
            && Refuses(all.Replace("THROW 50012", "THROW 50011", StringComparison.Ordinal))
            && Refuses(all.Replace(AgentSql.HistoryJobGoneMessage, "gone", StringComparison.Ordinal))
            && Refuses(all.Replace("BEGIN TRANSACTION;\n", "", StringComparison.Ordinal))
            && Refuses(AgentSql.HistoryAllHead + AgentSql.HistoryTail)
            && Refuses(AgentSql.HistoryAllHead + string.Concat(Enumerable.Range(1, (int)AgentCatalog.Current.Limit("historyJobs") + 1).Select(at => AgentSql.HistoryJobPart(at, false))) + AgentSql.HistoryTail),
            "Delete History's lint refuses a purge without @job_id (msdb would purge every job), another procedure, a job resolved twice, any other statement, a cut-off the batch never computed or one left out, other THROWs or messages, no transaction, no job and more than historyJobs jobs");
        check(older.Contains("DATEADD(", StringComparison.Ordinal) && older.IndexOf("sp_purge_jobhistory", StringComparison.Ordinal) > older.IndexOf("BEGIN TRANSACTION;", StringComparison.Ordinal)
            && AgentSql.HistoryDeleteParameters(2, true).Select(parameter => parameter.Name).SequenceEqual(["@job1", "@job2", "@count", "@unit", "@before"])
            && AgentSql.HistoryDeleteParameters(1, false).Select(parameter => parameter.Name).SequenceEqual(["@job1"])
            && AgentSql.Lint(AgentSql.HistoryAllSince, null).Count == 0 && AgentSql.Lint(AgentSql.HistoryMessage, null).Count == 0
            && AgentSql.Known(AgentSql.HistoryMessageFallback) && AgentSql.Lint(AgentSql.HistoryMessageFallback, null).Count == 0
            && AgentSql.Known(AgentSql.HistoryAllMessageFallback) && AgentSql.Lint(AgentSql.HistoryAllMessageFallback, null).Count == 0,
            "older-than computes its cut-off from the server's clock before the transaction, binds @job1..@jobN then @count, @unit and @before, and the history reads (including narrowed message fallbacks) pass the Agent read lint");
    }

    private static void Validation(Action<bool, string> check)
    {
        var id = Nightly.ToString();
        var max = (int)AgentCatalog.Current.Limit("historyJobs");
        var many = Enumerable.Range(0, max + 1).Select(at => new Guid(at, 0, 0, new byte[8]).ToString()).ToList();
        check(ActionService.HistoryDeleteValid(new([id], All: true)) && ActionService.HistoryDeleteValid(new([id, Backup.ToString()], OlderThan: new(30, 1, "2026-11-15T02:30:00")))
            && !ActionService.HistoryDeleteValid(new([], All: true)) && !ActionService.HistoryDeleteValid(new(null, All: true)) && !ActionService.HistoryDeleteValid(new(many, All: true))
            && !ActionService.HistoryDeleteValid(new([id, id.ToUpperInvariant()], All: true)) && !ActionService.HistoryDeleteValid(new(["x"], All: true))
            && !ActionService.HistoryDeleteValid(new([id])) && !ActionService.HistoryDeleteValid(new([id], All: true, OlderThan: new(1, 1))) && !ActionService.HistoryDeleteValid(new([id], All: false))
            && !ActionService.HistoryDeleteValid(new([id], OlderThan: new(0, 1))) && !ActionService.HistoryDeleteValid(new([id], OlderThan: new(1, 4)))
            && !ActionService.HistoryDeleteValid(new([id], OlderThan: new(1, 1, "2026-11-15 02:30:00"))),
            "Delete History takes 1 to historyJobs distinct job ids and exactly one of all and older-than (Agent Properties' purge bounds), as main's schema does");
        var values = ActionService.HistoryDeleteValues(new([id, Backup.ToString()], OlderThan: new(2, 3, "2026-11-15T02:30:00")));
        check(values.Length == 5 && values[0] is Guid first && first == Nightly && values[1] is Guid second && second == Backup && values[2] is 2 && values[3] is 3 && values[4] is DateTime before && before == Day.AddHours(2).AddMinutes(30),
            "Delete History's values follow its parameters: the job ids, then the count, the unit and the confirmed cut-off");
        var cid = Guid.NewGuid().ToString();
        var rid = Guid.NewGuid().ToString();
        bool MsgRefused(AgentHistoryMessageArgs args)
        {
            try { ActionService.Validate(args); return false; }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return true; }
        }
        check(!MsgRefused(new(cid, rid, id, 1))
            && !MsgRefused(new(cid, rid, id, 1, StepId: 0, RunDate: 19900101))
            && !MsgRefused(new(cid, rid, id, 1, StepId: int.MaxValue, RunDate: 20240229))
            && !MsgRefused(new(cid, rid, id, 1, RunDate: 99991231))
            && MsgRefused(new(cid, rid, id, 1, StepId: -1))
            && MsgRefused(new(cid, rid, id, 1, RunDate: 19891231))
            && MsgRefused(new(cid, rid, id, 1, RunDate: 20260229))
            && MsgRefused(new(cid, rid, id, 1, RunDate: 20261301))
            && MsgRefused(new(cid, rid, id, 1, RunDate: 20260010))
            && MsgRefused(new(cid, rid, id, 1, RunDate: 0)),
            "agent.historyMessage validates optional stepId (>= 0) and calendar runDate (yyyymmdd in 19900101..99991231)");
    }

    private static object?[] JobRow(AgentStatement statement, Guid id, string name, int status) => [.. statement.Columns.Select(column => (object?)(column switch
    {
        "job_id" => id, "name" => name, "enabled" => (byte)1, "owner" => "sa", "current_execution_status" => status, _ => null
    }))];

    private static object?[] HistoryRow(AgentStatement statement, AgentHistoryRow row) => [.. statement.Columns.Select(column => (object?)(column switch
    {
        "instance_id" => row.Instance, "job_id" => row.Job, "step_id" => row.Step, "step_name" => row.StepName, "sql_message_id" => row.MessageId, "sql_severity" => row.Severity, "message" => row.Message,
        "run_status" => row.Status, "run_date" => row.Started is { } date ? date.Year * 10000 + date.Month * 100 + date.Day : 0,
        "run_time" => row.Started is { } time ? time.Hour * 10000 + time.Minute * 100 + time.Second : 0, "run_duration" => row.Duration, "retries_attempted" => row.Retries, _ => null
    }))];

    private static readonly List<AgentHistoryRow> History = [
        Row(Nightly, 1, 1, 1, 2), Row(Nightly, 2, 0, 1, 2), Row(Nightly, 3, 1, 1, 3), Row(Nightly, 4, 2, 0, 3, 1, "Violation of PRIMARY KEY constraint " + new string('x', 600)), Row(Nightly, 5, 0, 0, 3),
        Row(Backup, 10, 1, 1, 1), Row(Backup, 11, 0, 1, 1), Row(Backup, 12, 1, 1, 9)
    ];

    private static AgentReader Fake(List<string> ran, Func<AgentStatement, AgentResult?>? answer = null) => new()
    {
        TestRun = (statement, values, _) =>
        {
            ran.Add(statement.Id);
            if (answer?.Invoke(statement) is { } given) return Task.FromResult(given);
            var job = values.GetValueOrDefault("@job_id") as Guid?;
            List<object?[]> rows = statement.Id switch
            {
                "jobActivity" => [JobRow(statement, Nightly, "Nightly", 4), JobRow(statement, Backup, "Backup", 1)],
                "activities" => [[Backup, Day.AddHours(9), null]],
                "clock" => [[Day.AddHours(10)]],
                "properties" => [[1000, 100, null, null]],
                "history" or "historySince" or "historyAll" or "historyAllSince" => [.. History.Where(row => job is null || row.Job == job).OrderByDescending(row => row.Instance).Select(row => HistoryRow(statement, row))],
                _ => []
            };
            return Task.FromResult(new AgentResult(statement.Columns, rows, false));
        }
    };

    private static LiveDue Due(bool refresh = false) => new(new LiveProbeState(LiveCatalog.Current.Probes[AgentHistoryReader.ListProbe], 15000), null, null, null, null, new Dictionary<int, LiveTrackArgs>(), Refresh: refresh);
    private static string[] Texts(LiveRow row) => [.. row.Cells.Select(cell => cell.Text ?? "NULL")];

    private static async Task DiscoveryAsync(Action<bool, string> check)
    {
        foreach (var (job, expected) in new[] { (Nightly, 5), (Backup, 12), (Guid.NewGuid(), 0) })
        {
            var reader = new AgentHistoryReader(new([job.ToString()], Discover: true)) { Reader = Fake([]), TestService = () => (1, 4) };
            for (var tick = 0; tick < 2; tick++)
            {
                var sample = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
                var runs = sample.Tables[0].Rows;
                var jobs = sample.Tables[2].Rows;
                check(sample.Tables[1].Rows.Count == 0 && sample.Tables[3].Rows.Count == 0
                    && (expected == 0 ? runs.Count == 0 && jobs.Count == 0
                        : runs.Count == 1 && runs[0].Cells[6].Text == job + ":" + expected && jobs.Count == 1 && jobs[0].Cells[0].Text == job.ToString()),
                    "Current run discovery emits only the latest candidate and its job, including reused reads");
            }
        }
        var args = new AgentHistoryLiveArgs([Backup.ToString()], Discover: true);
        var rollback = new AgentHistoryReader(args)
        {
            Reader = Fake([], statement => statement.Id == "history" ? new(statement.Columns, [
                HistoryRow(statement, Row(Backup, 12, 1, 1, 9, 5)),
                HistoryRow(statement, Row(Backup, 11, 0, 1, 9, 55))
            ], false) : null),
            TestService = () => (1, 4)
        };
        var current = await rollback.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(current.Tables[0].Rows.Single().Cells[6].Text == Backup + ":12",
            "Current run discovery follows the newer step when the local clock moves backwards");
        rollback.Apply(args with { Discover = null });
        var list = rollback.Recompute(Due())!;
        check(list.Tables[0].Rows.Count == 2 && list.Tables[0].Rows[0].Cells[6].Text == Backup + ":11" && list.Tables[2].Rows.Count == 2,
            "leaving discovery restores the full date-sorted history and job list from the cached read");
        rollback.Apply(args);
        var again = rollback.Recompute(Due())!;
        check(again.Tables[0].Rows.Single().Cells[6].Text == Backup + ":12" && again.Tables[2].Rows.Single().Cells[0].Text == Backup.ToString(),
            "returning to discovery narrows both cached tables to the running job");
    }

    // Isolate production grouping and table construction. Build the synthetic SQL result sets before timing.
    internal static async Task BenchAsync()
    {
        var id = Backup.ToString();
        var message = new string('x', 260);
        AgentResult? jobs = null, history = null;
        var data = Fake([], statement => statement.Id switch
        {
            "jobActivity" => jobs ??= new(statement.Columns, [JobRow(statement, Backup, "Backup", 1),
                .. Enumerable.Range(1, 499).Select(i => JobRow(statement, new Guid(i, 0, 0, new byte[8]), "Other " + i, 4))], false),
            "history" => history ??= new(statement.Columns, [.. Enumerable.Range(1, 10_000).Reverse().Select(i =>
                HistoryRow(statement, Row(Backup, i, i > 9996 ? i - 9996 : i % 4, 1, i > 9996 ? 9 : 2, message: message)))], false),
            _ => null
        });
        foreach (var discovery in new[] { false, true })
        {
            var args = discovery ? new AgentHistoryLiveArgs([id], Discover: true) : new AgentHistoryLiveArgs([id], Run: new(id, 9997), Fixed: true);
            var reader = new AgentHistoryReader(args) { Reader = data, TestService = () => (1, 4) };
            var elapsed = new List<double>();
            for (var tick = 0; tick < 17; tick++)
            {
                var start = System.Diagnostics.Stopwatch.GetTimestamp();
                var sample = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(refresh: true), null, CancellationToken.None);
                if (tick >= 2) elapsed.Add(System.Diagnostics.Stopwatch.GetElapsedTime(start).TotalMilliseconds);
                if (sample.Tables[0].Rows.Count != 1 || sample.Tables[0].Rows[0].Cells[6].Text != id + ":9997"
                    || sample.Tables[1].Rows.Count != (discovery ? 0 : 4) || sample.Tables[2].Rows.Count != (discovery ? 1 : 0))
                    throw new InvalidOperationException("History benchmark lost the running job or emitted unrelated rows.");
            }
            var metric = discovery ? "node.agent.discoveryMs" : "node.agent.fixedMs";
            Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(new { id = metric, value = elapsed.Order().ElementAt(7), unit = "ms" }));
        }
    }

    private static async Task FixedRunAsync(Action<bool, string> check)
    {
        var job = Backup.ToString();
        var args = new AgentHistoryLiveArgs([job], Run: new(job, 12), Fixed: true);
        List<AgentHistoryRow> rows = [Row(Backup, 12, 1, 2, 9)];
        var ran = new List<string>();
        var cut = false;
        var activity = true;
        var reader = new AgentHistoryReader(args)
        {
            Reader = Fake(ran, statement => statement.Id switch
            {
                "history" => new(statement.Columns, [.. rows.Select(row => HistoryRow(statement, row))], cut),
                "activities" when !activity => new(statement.Columns, [], false),
                _ => null
            }),
            TestService = () => (1, 4)
        };
        Task<LiveReaderSample> Read() => reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        bool Owns(LiveReaderSample sample, string key, params string[] instances)
        {
            var runs = sample.Tables.Single(table => table.Table == 0);
            var steps = sample.Tables.Single(table => table.Table == 1);
            return runs.Rows.Count == 1 && runs.Rows[0].Cells[6].Text == job + ":" + key
                && steps.Rows.Select(row => row.Cells[9].Text).SequenceEqual(instances)
                && steps.Rows.All(row => row.Cells[11].Text == job + ":" + key);
        }
        static bool Missing(LiveReaderSample sample) => sample.Tables[0].Rows.Count == 0 && sample.Tables[1].Rows.Count == 0;
        check(Owns(await Read(), "12", "12"), "the current first step owns the uncompleted fixed run");
        rows.AddRange([Row(Backup, 13, 1, 1, 9), Row(Backup, 14, 0, 1, 9), Row(Backup, 15, 1, 1, 9)]);
        check(Owns(await Read(), "14", "14", "12", "13"), "the same-second successor cannot claim a retry after the original job outcome arrives");
        ran.Clear();
        reader.Apply(args with { Run = new(job, 15) });
        check(Owns(reader.Recompute(Due())!, "15", "15"), "a recomputed fixed sample also emits both the run and its members");
        reader.Apply(args);
        check(Owns(reader.Recompute(Due())!, "14", "14", "12", "13") && ran.Count == 0,
            "the observed step promotes by membership on a cached read without SQL");
        reader.Apply(args with { Fixed = null });
        var regular = reader.Recompute(Due())!;
        check(regular.Tables[0].Rows.Count == 2 && regular.Tables[1].Rows.Count == 0,
            "leaving fixed mode restores the list and preserves the viewer's canonical-only step lookup");
        reader.Apply(args);
        rows.RemoveAt(0);
        check(Missing(await Read()) && Missing(reader.Recompute(Due())!), "a deleted step never follows its neighbour or a same-time run");
        rows = [Row(Backup, 12, 0, 1, 9)];
        check(Owns(await Read(), "12", "12"), "an outcome-only run remains available by its own instance");
        cut = true;
        var truncated = await Read();
        check(Missing(truncated) && truncated.Tables[0].More == 1 && Missing(reader.Recompute(Due())!),
            "an outcome on the oldest truncated boundary gives no fixed identity");
        rows = [Row(Backup, 12, 1, 1, 9), Row(Backup, 13, 0, 1, 9), Row(Backup, 14, 1, 1, 9)];
        check(Missing(await Read()), "a boundary step cannot promote when the beginning of the run was cut");
        rows.Add(Row(Backup, 11, 0, 1, 8));
        var complete = await Read();
        check(Owns(complete, "13", "13", "12") && complete.Tables[0].More == 0 && complete.Tables[2].Rows.Count == 0,
            "a previous outcome bounds a complete promoted run and fixed reads omit the job list");
        reader.Apply(args with { Run = new(job, 14) });
        check(Owns(await Read(), "14", "14") && Owns(reader.Recompute(Due())!, "14", "14"),
            "the newest running job remains available when only its older history is truncated");
        reader.Apply(args);
        rows = [Row(Backup, 12, 0, 1, 9)];
        cut = false;
        rows.Add(Row(Backup, 12, 1, 1, 9));
        check(Missing(await Read()), "duplicate membership is ambiguous");
        rows = [Row(Nightly, 12, 0, 1, 9)];
        check(Missing(await Read()), "a reused instance on a different job does not match");
        rows = [Row(Backup, 12, 1, 1, 8)];
        check(Missing(await Read()), "a pre-restart orphan is not the running job");
        activity = false;
        check(Missing(await Read()), "without a readable active start the viewer's best-effort orphan group cannot establish fixed ownership");
        activity = true;
        rows = [Row(Backup, 12, 1, 1, 9), Row(Backup, 13, 0, 1, 9) with { Started = null }];
        check(Missing(await Read()), "a missing outcome start cannot attach a previously observed step to that outcome");
        rows = [.. Enumerable.Range(12, LiveCatalog.Current.Probes[AgentHistoryReader.ListProbe].Tables[1].RowCap + 1)
            .Select(instance => Row(Backup, instance, 1, 1, 9))];
        var tooMany = await Read();
        check(Missing(tooMany) && tooMany.Tables[0].More == 1, "do not publish a fixed run whose members would be cut at the step cap");
    }

    private static async Task ReaderAsync(Action<bool, string> check)
    {
        var spec = LiveCatalog.Current.Probes[AgentHistoryReader.ListProbe];
        var ran = new List<string>();
        var reader = new AgentHistoryReader(new()) { Reader = Fake(ran), TestService = () => (1, 4) };
        var sample = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var runs = sample.Tables[0].Rows.Select(Texts).ToList();
        check(sample.Sampled && sample.Errors.Count == 0 && ran.SequenceEqual(["jobActivity", "activities", "clock", "properties", "historyAll"])
            && sample.Tables.Select(table => table.Rows.FirstOrDefault()?.Cells.Length ?? spec.Tables[table.Table].Columns.Count).SequenceEqual(spec.Tables.Select(table => table.Columns.Count)),
            "with every job and no window the probe reads sp_help_job, the running job's start and the clock, the history caps, then every job's history, building each table in the catalogue's column count: " + string.Join(", ", ran));
        check(runs.Select(row => row[1] + ":" + row[2] + ":" + row[6]).SequenceEqual(["Backup:In progress:" + Backup.ToString("D") + ":12", "Nightly:Failed:" + Nightly.ToString("D") + ":5", "Nightly:Succeeded:" + Nightly.ToString("D") + ":2", "Backup:Succeeded:" + Backup.ToString("D") + ":11"])
            && runs[0][8] == "running" && runs[1][8] == "error" && runs[3][8] == "NULL" && runs[1][4] == "2" && runs[0][3] == "NULL" && runs[1][3] == "00:00:05" && runs[0][5] == AgentHistoryReader.InProgressMessage,
            "the runs are newest first, keyed job:instance, with the outcome's label, tone and duration, their step count and message; a running job's newest steps are In progress: " + string.Join(" | ", runs.Select(row => string.Join(",", row))));
        check(sample.Tables[1].Rows.Count == 0 && sample.Tables[2].Rows.Select(row => row.Cells[1].Text).SequenceEqual(["Backup", "Nightly"]) && sample.Tables[2].Rows[0].Cells[3].Text == "Yes"
            && sample.Status?.Any(status => status.Id == "historyMaxRows" && Equals(status.Value, 1000L)) == true && sample.Status.Any(status => status.Id == "historyMaxRowsPerJob" && Equals(status.Value, 100L)),
            "with no run selected the steps table is empty; the jobs table lists every job by name with whether it runs; the status carries Agent's history caps");
        reader.Apply(new AgentHistoryLiveArgs(Outcome: "failed", Run: new(Nightly.ToString(), 5)));
        ran.Clear();
        var failed = reader.Recompute(Due())!;
        var steps = failed.Tables[1].Rows.Select(Texts).ToList();
        check(ran.Count == 0 && failed.Tables[0].Rows.Count == 1 && failed.Tables[0].Rows[0].Cells[6].Text!.EndsWith(":5", StringComparison.Ordinal)
            && steps.Select(row => row[0]).SequenceEqual(["0", "1", "2"]) && steps[0][1] == AgentHistoryReader.OutcomeStepName && steps[2][2] == "Failed" && steps[2][12] == "error"
            && steps.All(row => row[11] == Nightly + ":5")
            && steps[2][8].Length == (int)AgentCatalog.Current.Limit("gridMessageChars") && steps[2][8].EndsWith('…') && steps[2][9] == "4",
            "an outcome filter and a selected run regroup the last read via Recompute without SQL; the steps table lists the run's outcome row first, then its steps, messages cut to gridMessageChars: "
            + string.Join(", ", ran) + " | " + string.Join(" | ", steps.Select(row => string.Join(",", row))));
        // Typing a job's name in the text filter keeps its runs: no message names the job, and a name's prefix that happens to occur in a
        // message must not be the only way it matches (the run showed for "SSIS Server Ma", matching a step's message, then went at "Mai").
        reader.Apply(new AgentHistoryLiveArgs(Text: "nightly"));
        ran.Clear();
        var named = reader.Recompute(Due())!;
        reader.Apply(new AgentHistoryLiveArgs(Text: "STEP 2"));
        var stepNamed = reader.Recompute(Due())!;
        check(ran.Count == 0 && named.Tables[0].Rows.Select(row => row.Cells[1].Text + ":" + row.Cells[6].Text![^1..]).SequenceEqual(["Nightly:5", "Nightly:2"])
            && stepNamed.Tables[0].Rows.Select(row => row.Cells[1].Text + ":" + row.Cells[6].Text![^1..]).SequenceEqual(["Nightly:5"]),
            "the text filter keeps runs whose job name, a step name or a message contains it (case-insensitive), regrouping the last read via Recompute without SQL: "
            + string.Join(" | ", named.Tables[0].Rows.Select(row => string.Join(",", Texts(row)))));
        reader.Apply(new AgentHistoryLiveArgs(Outcome: "failed", Run: new(Nightly.ToString(), 5)));
        ran.Clear();
        var polled = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(ran.SequenceEqual(["jobActivity", "activities", "clock", "historyAll"]) && polled.Tables[0].Rows.Count == 1 && polled.Tables[1].Rows.Count == 3,
            "a due SQL poll or explicit refresh (ReadAsync) after an in-memory Apply still queries SQL rather than reusing the cached rows: " + string.Join(", ", ran));
        reader.Apply(new AgentHistoryLiveArgs([Nightly.ToString()], 7));
        ran.Clear();
        var one = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(ran.SequenceEqual(["jobActivity", "clock", "historySince"]) && one.Tables[0].Rows.All(row => row.Cells[1].Text == "Nightly") && one.Tables[2].Rows.Count == 2,
            "one checked job with a window reads only that job's history from the window's start (and the clock, for the window), and still lists every job: " + string.Join(", ", ran));
        reader.Apply(new AgentHistoryLiveArgs([Nightly.ToString(), Backup.ToString()]));
        ran.Clear();
        var two = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(ran.SequenceEqual(["jobActivity", "activities", "clock", "history", "history"]) && two.Tables[0].Rows.Count == 4 && two.Tables[0].More == 0,
            "two checked jobs read each job's history by its id, so other jobs' rows never use up the cap: " + string.Join(", ", ran));
        var full = new List<string>();
        // Nightly (the lower id) is read first and fills the cap with its own rows, so Backup is never read.
        var filling = Fake(full);
        var rowsCap = (int)AgentCatalog.Current.Limit("historyRows");
        var cappedJobs = new AgentHistoryReader(new([Nightly.ToString(), Backup.ToString()]))
        {
            Reader = new AgentReader
            {
                TestRun = (statement, values, cap) =>
                {
                    if (statement.Id != "history") return filling.TestRun!(statement, values, cap);
                    full.Add(statement.Id);
                    var job = (Guid)values["@job_id"]!;
                    return Task.FromResult(new AgentResult(statement.Columns, [.. Enumerable.Range(1, rowsCap).Select(index => HistoryRow(statement, new(index, job, 0, null, null, null, "Run " + index, 1, Day.AddMinutes(-index), 5, 0)))], false));
                }
            },
            TestService = () => (1, 4)
        };
        var stopped = await cappedJobs.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(full.Count(id => id == "history") == 1 && stopped.Tables[0].More == 1 && stopped.Tables[0].Rows.Count == rowsCap
            && stopped.Status?.Any(status => status.Id == "historySkippedJobs" && Equals(status.Value, 1L)) == true,
            "once the checked jobs' rows reach historyRows the jobs not yet read are left out and the runs say they were cut: " + string.Join(", ", full));
        // A checked job deleted since (msdb 14262 by @job_id, NOT_FOUND) is skipped: the other checked job's runs still show.
        var gone = Guid.Parse("99999999-9999-9999-9999-999999999999");
        var goneRan = new List<string>();
        var goneFake = Fake(goneRan);
        var goneReader = new AgentHistoryReader(new([gone.ToString(), Backup.ToString()]))
        {
            Reader = new AgentReader
            {
                TestRun = (statement, values, cap) => statement.Id == "history" && values["@job_id"] is Guid job && job == gone
                    ? throw ConnectionFailureChecks.Sql(14262, 1, 16, "server", "The specified @job_id does not exist.")
                    : goneFake.TestRun!(statement, values, cap)
            },
            TestService = () => (1, 4)
        };
        var goneSample = await goneReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(goneSample.Errors.Count == 0 && goneSample.Tables[0].Rows.Count > 0 && goneSample.Tables[0].Rows.All(row => row.Cells[1].Text == "Backup"),
            "a checked job that no longer exists is skipped and the other checked jobs' runs still read");
        reader.Apply(new AgentHistoryLiveArgs([]));
        ran.Clear();
        var none = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        // A multi-server job by @job_id: msdb answers its target servers (NULL instance and step), so its history comes from the every-job read.
        var msx = new List<string>();
        var msxReader = new AgentHistoryReader(new([Nightly.ToString()])) { Reader = Fake(msx, statement => statement.Id == "history"
            ? new(statement.Columns, [[null, Nightly, null, null, null, null, null, 1, 20261115, 20000, 5, null]], false) : null), TestService = () => (1, 4) };
        var msxSample = await msxReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(msx.SequenceEqual(["jobActivity", "properties", "history", "historyAll"]) && msxSample.Tables[0].Rows.Count == 2 && msxSample.Tables[0].Rows.All(row => row.Cells[1].Text == "Nightly")
            && msxSample.Tables[0].Rows.All(row => !row.Cells[6].Text!.EndsWith(":0", StringComparison.Ordinal)),
            "a multi-server job's target-server rows by @job_id are dropped and its history read from every job's, keeping only its rows: " + string.Join(", ", msx));
        // SQL Server Agent's history limits (sp_jobhistory_row_limiter) and history purges delete rows but leave sysjobservers, so a job's last run
        // (sp_help_job's last_run_*) can be in no history row: the runs table lists it as a removed last run. Nightly's last run is its outcome
        // row 5 (03:00); Backup's last run at 08:00 has no outcome row; Remote is a multi-server job (type 2), whose history lives on its targets.
        var remote = Guid.Parse("33333333-3333-3333-3333-333333333333");
        object?[] LastRun(AgentStatement statement, Guid id, string name, int? time, int outcome, int type) => [.. statement.Columns.Select(column => (object?)(column switch
        {
            "job_id" => id, "name" => name, "enabled" => (byte)1, "owner" => "sa", "current_execution_status" => 4, "last_run_date" => time is null ? 0 : 20261115,
            "last_run_time" => time ?? 0, "last_run_outcome" => outcome, "type" => type, _ => null
        }))];
        AgentReader Retained(bool clock = true, bool cut = false) => Fake([], statement => statement.Id switch
        {
            "jobActivity" => new(statement.Columns, [LastRun(statement, Nightly, "Nightly", 30000, 0, 1), LastRun(statement, Backup, "Backup", 80000, 1, 1), LastRun(statement, remote, "Remote", 90000, 1, 2)], false),
            "clock" when !clock => throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The SELECT permission was denied."),
            "historyAll" when cut => new(statement.Columns, [.. History.OrderByDescending(row => row.Instance).Select(row => HistoryRow(statement, row))], true),
            _ => null
        });
        async Task<LiveReaderSample> Sample(AgentHistoryLiveArgs args, AgentReader agent) =>
            await new AgentHistoryReader(args) { Reader = agent, TestService = () => (1, 4) }.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        static List<string[]> Removed(LiveReaderSample sample) => [.. sample.Tables[0].Rows.Select(Texts).Where(row => row[6].EndsWith(":0", StringComparison.Ordinal))];
        static long? RemovedCount(LiveReaderSample sample) => sample.Status?.FirstOrDefault(status => status.Id == "historyRemovedRuns")?.Value as long?;
        var retained = await Sample(new(), Retained());
        var listed = retained.Tables[0].Rows.Select(Texts).ToList();
        var removedRow = Removed(retained);
        // Backup's unfinished step row at 09:00 is a newer (Unknown) run, so the removed 08:00 run is second, by its start.
        check(removedRow.Count == 1 && removedRow[0][1] == "Backup" && removedRow[0][0].StartsWith("2026-11-15 08:00:00", StringComparison.Ordinal)
            && removedRow[0][2] == "Succeeded" + AgentHistoryReader.RemovedOutcomeSuffix && removedRow[0][3] == "" && removedRow[0][4] == "" && removedRow[0][5] == AgentHistoryReader.RemovedMessage
            && removedRow[0][6] == Backup.ToString("D") + ":0" && removedRow[0][8] == "NULL" && listed.FindIndex(row => row[6].EndsWith(":0", StringComparison.Ordinal)) == 1 && RemovedCount(retained) == 1,
            "a local job whose last run (sp_help_job) has no outcome row in a whole history read is listed as a removed last run in start order, with its start, job and outcome tagged "
            + "history deleted, blank duration and steps, the removed message, the key job:0 and no tone, and counted in the status; a job whose last run is read, and a multi-server job, are not: "
            + string.Join(" | ", listed.Select(row => string.Join(",", row))));
        var failedOnly = await Sample(new(Outcome: "failed"), Retained());
        var byName = await Sample(new(Text: "backup"), Retained());
        var byTag = await Sample(new(Text: "HISTORY DELETED"), Retained());
        // "purge" is in the removed message's own words (and in jobs such as syspolicy_purge_history): it must not bring back Backup's row.
        var byMessageWord = await Sample(new(Text: "purge"), Retained());
        var stepOnly = await Sample(new(Step: 1), Retained());
        var usualOnly = await Sample(new([Backup.ToString()], Usual: true), Retained());
        check(Removed(failedOnly).Count == 0 && Removed(byName).Count == 1 && Removed(byTag).Count == 1 && Removed(byMessageWord).Count == 0 && Removed(stepOnly).Count == 0
            && Removed(usualOnly).Count == 0 && RemovedCount(failedOnly) is null,
            "a removed last run passes the outcome filter by its outcome and the text by its job's name or its history deleted tag (not the removed message's words), never a step filter, and the job document's History (usual) lists none");
        // A removed last run older than the historyRows newest runs is cut with them, and the status counts only the removed runs the table shows.
        var capRows = (int)AgentCatalog.Current.Limit("historyRows");
        var crowded = await Sample(new([Backup.ToString()]), Fake([], statement => statement.Id switch
        {
            "jobActivity" => new(statement.Columns, [[.. statement.Columns.Select(column => (object?)(column switch
            {
                "job_id" => Backup, "name" => "Backup", "enabled" => (byte)1, "owner" => "sa", "current_execution_status" => 4, "last_run_date" => 20261001, "last_run_time" => 0,
                "last_run_outcome" => 1, "type" => 1, _ => null
            }))]], false),
            "history" => new(statement.Columns, [.. Enumerable.Range(1, capRows).Select(index => HistoryRow(statement, new(capRows + 1 - index, Backup, 0, null, null, null, "Run", 1, Day.AddMinutes(-index), 5, 0)))], false),
            _ => null
        }));
        check(crowded.Tables[0].Rows.Count == capRows && crowded.Tables[0].More == 1 && Removed(crowded).Count == 0 && RemovedCount(crowded) is null,
            "a removed last run past the runs table's cap is cut with the oldest runs, and the status does not count it");
        var windowRead = await Sample(new([Backup.ToString()], 1), Retained());
        var noClock = await Sample(new([Backup.ToString()], 1), Retained(clock: false));
        var weekAgo = await Sample(new([Backup.ToString()], 7), Fake([], statement => statement.Id switch
        {
            "jobActivity" => new(statement.Columns, [LastRun(statement, Backup, "Backup", 80000, 1, 1)], false),
            "clock" => new(statement.Columns, [[Day.AddDays(30)]], false),
            _ => null
        }));
        check(Removed(windowRead).Count == 1 && Removed(noClock).Count == 0 && Removed(weekAgo).Count == 0,
            "a checked job's last run in the window with no outcome row is listed; with no clock read the window's start is unknown, and a last run before the window is not looked for, so neither is");
        // A cut every-job read ends at an instance_id, the time a row was written, while an outcome row carries its run's start: its oldest start
        // bounds no other job's runs, so it lists no removed last run (here Backup's would otherwise be).
        var cutAll = await Sample(new(), Retained(cut: true));
        // A cut read of one checked job holds its history whole only back to its oldest row: a last run older than that may not have been read.
        var cutRead = await Sample(new([Backup.ToString()]), Fake([], statement => statement.Id switch
        {
            "jobActivity" => new(statement.Columns, [LastRun(statement, Backup, "Backup", 0, 1, 1)], false),
            "history" => new(statement.Columns, [HistoryRow(statement, Row(Backup, 11, 0, 1, 1))], true),
            _ => null
        }));
        check(Removed(cutAll).Count == 0 && Removed(cutRead).Count == 0,
            "a history read cut at the cap lists no removed last run for every job, and none older than a checked job's oldest row read");
        // sp_help_jobactivity's start keeps milliseconds; run_time is whole seconds, so the running job's first step must still be In progress.
        var ms = new AgentHistoryReader(new()) { Reader = Fake([], statement => statement.Id == "activities" ? new(statement.Columns, [[Backup, Day.AddHours(9).AddMilliseconds(437), null]], false) : null), TestService = () => (1, 4) };
        var msSample = await ms.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(msSample.Tables[0].Rows.Count(row => row.Cells[1].Text == "Backup" && row.Cells[2].Text == AgentHistoryReader.InProgressLabel) == 1
            && msSample.Tables[0].Rows.All(row => row.Cells[2].Text != AgentHistoryReader.UnknownLabel || row.Cells[1].Text != "Backup" || !row.Cells[6].Text!.EndsWith(":12", StringComparison.Ordinal)),
            "a running job whose start has milliseconds keeps the step that started in the same second in its In progress run");
        check(ran.SequenceEqual(["jobActivity"]) && none.Tables[0].Rows.Count == 0 && none.Tables[2].Rows.Count == 2, "no checked job reads no history, only the jobs: " + string.Join(", ", ran));
        var offReader = new AgentHistoryReader(new([Backup.ToString()])) { Reader = Fake([], statement => statement.Id == "jobActivity" ? new(statement.Columns, [JobRow(statement, Backup, "Backup", 4)], false) : null), TestService = () => (0, 4) };
        var off = await offReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(off.Tables[0].Rows.Select(row => row.Cells[2].Text).SequenceEqual([AgentHistoryReader.XpsOffLabel, "Succeeded"]),
            "with Agent XPs off (sp_help_job then reports every job idle) and the service not read as stopped, steps with no outcome row read In progress or unknown");

        // Instant in-memory Recompute: selecting a run emits only table 1 (steps) with zero SQL; changing filters emits tables 0 and 1;
        // changing checked jobs or the window triggers a SQL reread instead; a selection arriving while SQL is in flight is built directly.
        var recRan = new List<string>();
        var recReader = new AgentHistoryReader(new()) { Reader = Fake(recRan), TestService = () => (1, 4) };
        check(recReader.Recomputes(new AgentHistoryLiveArgs(Run: new(Nightly.ToString(), 5))).Count == 0 && recReader.Rereads(new AgentHistoryLiveArgs(Run: new(Nightly.ToString(), 5))) is null,
            "before the first read, agent.history cannot recompute in memory and requests a SQL reread");
        await recReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        recRan.Clear();
        var pickNightly = new AgentHistoryLiveArgs(Run: new(Nightly.ToString(), 5));
        check(recReader.Recomputes(pickNightly).SequenceEqual([AgentHistoryReader.ListProbe]) && recReader.Rereads(pickNightly)?.Count == 0,
            "selecting a run on a cached read schedules an in-memory recompute with no SQL reread");
        recReader.Apply(pickNightly);
        var onlySteps = recReader.Recompute(Due());
        var pickBackup = new AgentHistoryLiveArgs(Run: new(Backup.ToString(), 11));
        recReader.Apply(pickBackup);
        var switchedSteps = recReader.Recompute(Due());
        var filterFailed = new AgentHistoryLiveArgs(Outcome: "failed", Run: new(Nightly.ToString(), 5));
        var filterPlan = recReader.ApplyArgs(filterFailed);
        var filtered = recReader.Recompute(Due());
        // If table 0 hit BUDGET on that recompute, OnTableBudget clears emitted so the next Recompute re-emits table 0.
        recReader.OnTableBudget(AgentHistoryReader.ListProbe, [0]);
        var afterBudget = recReader.Recompute(Due());
        var changeWindow = new AgentHistoryLiveArgs(Days: 7);
        var windowPlan = recReader.ApplyArgs(changeWindow);
        check(recRan.Count == 0
            && filterPlan.Recomputes.SequenceEqual([AgentHistoryReader.ListProbe]) && filterPlan.Rereads?.Count == 0
            && onlySteps is { Tables: [{ Table: 1, Rows.Count: 3 }], Status: null }
            && switchedSteps is { Tables: [{ Table: 1, Rows.Count: 2 }] } && switchedSteps.Tables[0].Rows.All(row => string.Equals(row.Cells[10].Text, Backup.ToString("D"), StringComparison.OrdinalIgnoreCase))
            && filtered is { Tables: [{ Table: 0, Rows.Count: 1 }, { Table: 1, Rows.Count: 3 }] }
            && afterBudget is { Tables: [{ Table: 0, Rows.Count: 1 }, { Table: 1, Rows.Count: 3 }, { Table: 3 }] }
            && windowPlan.Recomputes.Count == 0 && windowPlan.Rereads is null,
            "ApplyArgs atomically classifies and commits args; Recompute emits only table 1 when only the selected run changed, emits tables 0 and 1 when in-memory filters change or after a table-0 BUDGET, runs zero SQL, and leaves job/window changes to SQL reread");

        // In-flight race: a run selected while ReadServerAsync is still running is built directly into the completing sample.
        AgentHistoryReader? racing = null;
        var raceFake = Fake([]);
        racing = new AgentHistoryReader(new())
        {
            Reader = new AgentReader
            {
                TestRun = (statement, values, cap) =>
                {
                    if (statement.Id == "historyAll") racing!.Apply(new AgentHistoryLiveArgs(Run: new(Nightly.ToString(), 5)));
                    return raceFake.TestRun!(statement, values, cap);
                }
            },
            TestService = () => (1, 4)
        };
        var raced = await racing.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(raced.Tables[1].Rows.Count == 3 && raced.Tables[1].Rows[0].Cells[9].Text == "5",
            "a run selection arriving while a SQL read is in flight is built directly into that sample");
    }

    private static async Task CachingAndIdleAsync(Action<bool, string> check)
    {
        object?[] IdleJob(AgentStatement statement, Guid id, string name, int status = 4, int date = 20261115, int time = 30000, int outcome = 1) =>
            [.. statement.Columns.Select(column => (object?)(column switch
            {
                "job_id" => id, "name" => name, "enabled" => (byte)1, "owner" => "sa", "current_execution_status" => status,
                "last_run_date" => date, "last_run_time" => time, "last_run_outcome" => outcome, "type" => 1, _ => null
            }))];

        var nightlyTime = 30000;
        var nightlyOutcome = 0;
        var backupStatus = 4;
        var backupTime = 10000;
        var ran = new List<string>();
        var reader = new AgentHistoryReader(new())
        {
            Reader = Fake(ran, statement => statement.Id == "jobActivity"
                ? new(statement.Columns, [IdleJob(statement, Nightly, "Nightly", 4, 20261115, nightlyTime, nightlyOutcome), IdleJob(statement, Backup, "Backup", backupStatus, 20261115, backupTime, 1)], false)
                : null),
            TestService = () => (1, 4)
        };

        // Tick 1: initial read hits historyAll; ticks 2..4 reuse cached rows when all jobs are idle and unchanged; tick 5 forces full re-read.
        var tick1 = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var tick1History = ran.Count(id => id == "historyAll");
        var reusedCounts = new List<int>();
        for (var i = 0; i < AgentHistoryReader.FullRereadEveryTicks - 1; i++)
        {
            ran.Clear();
            var tick = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
            reusedCounts.Add(ran.Count(id => id == "historyAll"));
            if (tick.Tables[0].Rows.Count != tick1.Tables[0].Rows.Count) reusedCounts.Add(-1);
        }
        ran.Clear();
        await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var periodicReread = ran.Count(id => id == "historyAll");
        check(tick1History == 1 && reusedCounts.SequenceEqual([0, 0, 0]) && periodicReread == 1 && reader.HasCache,
            "idle unchanged jobs skip sp_help_jobhistory across ticks and force a full re-read every FullRereadEveryTicks ticks: " + string.Join(",", reusedCounts) + " -> " + periodicReread);

        // Manual refresh forces an immediate re-read even when idle and unchanged.
        ran.Clear();
        await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(refresh: true), null, CancellationToken.None);
        var manualRefresh = ran.Count(id => id == "historyAll");

        // Changing last_run_time or last_run_outcome forces an immediate re-read; running -> idle transition also forces a re-read.
        nightlyTime = 40000;
        ran.Clear();
        await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var onTimeChange = ran.Count(id => id == "historyAll");
        backupStatus = 1;
        ran.Clear();
        await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var onRunning = ran.Count(id => id == "historyAll");
        backupStatus = 4;
        ran.Clear();
        await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        var onRunningToIdle = ran.Count(id => id == "historyAll");
        check(manualRefresh == 1 && onTimeChange == 1 && onRunning == 1 && onRunningToIdle == 1,
            "manual refresh, last_run change, running job, and running->idle transition all trigger immediate sp_help_jobhistory re-reads");

        // Per-job partial reuse: when two jobs are checked and only Backup is running, Nightly reuses its cached rows.
        var perJobCalls = new List<Guid>();
        var perJobFake = Fake([]);
        var perJobReader = new AgentHistoryReader(new([Nightly.ToString(), Backup.ToString()]))
        {
            Reader = new AgentReader
            {
                TestRun = (statement, values, cap) =>
                {
                    if (statement.Id == "jobActivity")
                        return Task.FromResult(new AgentResult(statement.Columns, [IdleJob(statement, Nightly, "Nightly", 4, 20261115, 30000, 0), IdleJob(statement, Backup, "Backup", backupStatus, 20261115, 10000, 1)], false));
                    if (statement.Id == "history" && values["@job_id"] is Guid jobId) perJobCalls.Add(jobId);
                    return perJobFake.TestRun!(statement, values, cap);
                }
            },
            TestService = () => (1, 4)
        };
        backupStatus = 4;
        await perJobReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        perJobCalls.Clear();
        backupStatus = 1;
        await perJobReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(perJobCalls.SequenceEqual([Backup]),
            "with multiple checked jobs, an idle unchanged job reuses its cached history while a running job re-reads: " + string.Join(",", perJobCalls));

        // Idle() clears the cached full-message rows (agent-2), causes Recompute to return null, and seamlessly re-reads on resume;
        // Idle() called while ReadAsync is in flight does not repopulate the cache.
        reader.Idle();
        var afterIdleRecompute = reader.Recompute(Due());
        var afterIdlePlan = reader.Recomputes(new AgentHistoryLiveArgs(Text: "xxxxxx"));
        ran.Clear();
        // Full 600-char message search still works after resume re-reads.
        reader.Apply(new AgentHistoryLiveArgs(Text: new string('x', 550)));
        var resumed = await reader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(!afterIdlePlan.Any() && afterIdleRecompute is null && ran.Count(id => id == "historyAll") == 1 && resumed.Tables[0].Rows.Count == 1 && reader.HasCache,
            "Idle() releases cached history rows so Recompute returns null, and resume seamlessly re-reads full searchable messages");

        AgentHistoryReader? inflight = null;
        var inflightFake = Fake([]);
        inflight = new AgentHistoryReader(new())
        {
            Reader = new AgentReader
            {
                TestRun = (statement, values, cap) =>
                {
                    if (statement.Id == "historyAll") inflight!.Idle();
                    return inflightFake.TestRun!(statement, values, cap);
                }
            },
            TestService = () => (1, 4)
        };
        await inflight.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(!inflight.HasCache, "Idle() arriving while ReadAsync is in flight keeps cached rows cleared");

        // Multi-server jobs (type = 2, Local == false) never qualify for idle cache reuse because sp_help_job only reports local sysjobservers metadata.
        object?[] MultiServerJob(AgentStatement statement, Guid id, string name) =>
            [.. statement.Columns.Select(column => (object?)(column switch
            {
                "job_id" => id, "name" => name, "enabled" => (byte)1, "owner" => "sa", "current_execution_status" => 4,
                "last_run_date" => 20261115, "last_run_time" => 30000, "last_run_outcome" => 1, "type" => 2, _ => null
            }))];
        var msxRan = new List<string>();
        var msxCachedReader = new AgentHistoryReader(new())
        {
            Reader = Fake(msxRan, statement => statement.Id == "jobActivity"
                ? new(statement.Columns, [IdleJob(statement, Nightly, "Nightly", 4, 20261115, 30000, 0), MultiServerJob(statement, Backup, "Backup")], false)
                : null),
            TestService = () => (1, 4)
        };
        await msxCachedReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        msxRan.Clear();
        await msxCachedReader.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(msxRan.Count(id => id == "historyAll") == 1,
            "multi-server jobs (type = 2) never reuse cached history across idle ticks: " + string.Join(", ", msxRan));
    }

    private static async Task FailuresAsync(Action<bool, string> check)
    {
        var denied = new AgentHistoryReader { Reader = Fake([], statement => statement.Id == "jobActivity" ? throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The EXECUTE permission was denied on the object 'sp_help_job'.") : null) };
        var sample = await denied.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(!sample.Sampled && sample.Errors is [{ Code: "PERMISSION_DENIED" }] && !sample.Errors[0].Message.Contains("sp_", StringComparison.Ordinal),
            "a login msdb refuses sp_help_job fails the probe with PERMISSION_DENIED, naming no procedure");
        // agent.historyMessage below sysadmin: sysjobhistory refused, the job's history through msdb; a row past that read's cap is not "gone".
        using (var service = new ActionService(new ActionChecks.FakeHost()))
        {
            AgentReader Below(bool truncated) => Fake([], statement => statement.Id == "historyMessage" ? throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The SELECT permission was denied on the object 'sysjobhistory'.")
                : statement.Id == "history" ? new(statement.Columns, [.. History.Where(row => row.Job == Nightly).Select(row => HistoryRow(statement, row))], truncated) : null);
            var found = await service.ReadHistoryMessageAsync(Below(false), null, Nightly, 2, CancellationToken.None);
            var gone = await service.ReadHistoryMessageAsync(Below(false), null, Nightly, 999, CancellationToken.None);
            var beyond = await service.ReadHistoryMessageAsync(Below(true), null, Nightly, 999, CancellationToken.None);
            check(found is { Error: null, Message: not null } && gone.Error is { Code: "NOT_FOUND", Message: ActionService.HistoryMessageGone } && beyond.Error is { Code: "NOT_FOUND", Message: ActionService.HistoryMessageBeyond },
                "below sysadmin the message reads through the job's history; a row missing from a full read is gone, and one past a capped read says it is too old to read here");
            // With optional stepId/runDate, the non-sysadmin fallback uses HistoryMessageFallback (and HistoryAllMessageFallback for multi-server jobs) binding @step_id and @run_date.
            var called = new List<(string Id, object? Step, object? Date)>();
            var narrowedReader = new AgentReader
            {
                TestRun = (statement, values, _) =>
                {
                    if (statement.Id == "historyMessage") throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The SELECT permission was denied on the object 'sysjobhistory'.");
                    called.Add((statement.Id, values.GetValueOrDefault("@step_id"), values.GetValueOrDefault("@run_date")));
                    if (statement.Id == "historyMessageFallback")
                        return Task.FromResult(new AgentResult(statement.Columns, [.. History.Where(row => row.Job == Nightly && row.Step == 2).Select(row => HistoryRow(statement, row))], false));
                    return Task.FromResult(new AgentResult(statement.Columns, [], false));
                }
            };
            var narrowed = await service.ReadHistoryMessageAsync(narrowedReader, null, Nightly, 4, CancellationToken.None, stepId: 2, runDate: 20261115);
            var distCalled = new List<(string Id, object? Step, object? Date)>();
            var distributedReader = new AgentReader
            {
                TestRun = (statement, values, _) =>
                {
                    if (statement.Id == "historyMessage") throw ConnectionFailureChecks.Sql(229, 5, 14, "server", "The SELECT permission was denied on the object 'sysjobhistory'.");
                    distCalled.Add((statement.Id, values.GetValueOrDefault("@step_id"), values.GetValueOrDefault("@run_date")));
                    if (statement.Id == "historyMessageFallback")
                        return Task.FromResult(new AgentResult(statement.Columns, [[.. statement.Columns.Select(col => (object?)(col == "job_id" ? Nightly : null))]], false));
                    if (statement.Id == "historyAllMessageFallback")
                        return Task.FromResult(new AgentResult(statement.Columns, [HistoryRow(statement, History.Single(row => row.Instance == 4))], false));
                    return Task.FromResult(new AgentResult(statement.Columns, [], false));
                }
            };
            var distNarrowed = await service.ReadHistoryMessageAsync(distributedReader, null, Nightly, 4, CancellationToken.None, stepId: 2, runDate: 20261115);
            check(narrowed is { Error: null, Message: { Length: > 500 } }
                && called.SequenceEqual([("historyMessageFallback", 2, 20261115)])
                && distNarrowed is { Error: null, Message: { Length: > 500 } }
                && distCalled.SequenceEqual([("historyMessageFallback", 2, 20261115), ("historyAllMessageFallback", 2, 20261115)]),
                "below sysadmin with stepId/runDate, ReadHistoryMessageAsync uses narrowed sp_help_jobhistory fallback statements (including multi-server jobs)");
        }
        var partial = new AgentHistoryReader { Reader = Fake([], statement => statement.Id == "historyAll" ? throw ConnectionFailureChecks.Sql(15281, 1, 16, "server", "SQL Server blocked access to procedure 'dbo.sp_help_jobhistory' of component 'Agent XPs'.") : null), TestService = () => (1, 4) };
        var some = await partial.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(some.Sampled && some.Tables[0].Rows.Count == 0 && some.Tables[1].Rows.Count == 0 && some.Tables[2].Rows.Count == 2 && some.Errors is [{ Code: "AGENT_DISABLED", Tables: [0, 1, 3] }] && some.Tables[3].Rows.Count == 0,
            "a refused history read leaves the runs, steps and usual durations empty with its error (naming those tables) and still lists the jobs");
        var capped = new AgentHistoryReader { Reader = Fake([], statement => statement.Id == "historyAll" ? new(statement.Columns, [.. History.Select(row => HistoryRow(statement, row))], true) : null), TestService = () => (1, 4) };
        var cut = await capped.ReadAsync(null!, LiveSql.UncommittedPrologue, Due(), null, CancellationToken.None);
        check(cut.Tables[0].More == 1, "a history read past historyRows marks the runs table truncated");
    }
}
