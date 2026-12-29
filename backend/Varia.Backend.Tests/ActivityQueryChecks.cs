using Microsoft.Data.SqlClient;
using Varia.Backend.Activity;
using Varia.Backend.Explorer;
using Varia.Backend.Live;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of the query statistics probe (Recent Expensive Queries): per-statement totals kept between samples
/// within queryDeltaKeys (the one seen least recently dropped first, and none charged across a cut sample), grouping by
/// query_hash with rates over the window, a first sample without rates, plan facts from every kept statement, the text cache
/// filled textBatch per statement and textBatchesPerTick statements per sample, and the reader's statements, parameters,
/// refused texts and filter box. Results are built by hand, as the statements return them.</summary>
internal static class ActivityQueryChecks
{
    private static readonly ActivityCatalog Catalog = ActivityCatalog.Current;
    private static readonly DateTime Noon = new(2026, 11, 9, 12, 0, 0, DateTimeKind.Unspecified);
    private static readonly ActivityRender Render = new(17, "box", TotalSpills: true);

    public static void Run(Action<bool, string> check)
    {
        Statements(check);
        Deltas(check);
        Texts(check);
        Grouping(check);
        Clock(check);
        Cuts(check);
        Batching(check);
        Reader(check);
        Timeout(check);
        RankAndRecompute(check);
        VariasOwn(check);
    }

    private static ActivityStatement Statement(string id, ActivityRender? render = null) =>
        ActivitySql.Statements(ActivityReader.QueriesProbe, render ?? Render).Single(statement => statement.Id == id);

    private static ActivityResult Result(ActivityStatement statement, IEnumerable<Dictionary<string, object?>> rows) =>
        new(statement.Columns, [.. rows.Select(row => statement.Columns.Select(column => row.GetValueOrDefault(column)).ToArray())]);

    private static byte[] Bytes(int value, int length = 8)
    {
        var bytes = new byte[length];
        BitConverter.GetBytes(value).CopyTo(bytes, 0);
        return bytes;
    }

    /// <summary>A stats row: statement <paramref name="id"/> of query hash <paramref name="hash"/> under plan <paramref name="plan"/>,
    /// with totals scaled from its executions (each 10 ms of CPU, 20 ms elapsed, 100 logical reads, 2 physical, 1 write, 5 rows,
    /// 1,024 KB of grant, 3 spilled pages), the last execution one of them.</summary>
    private static Dictionary<string, object?> Row(int id, int hash, long executions, int plan = 1, DateTime? created = null, DateTime? lastRun = null, long cpuEach = 10_000, long maxElapsed = 50_000) => new()
    {
        ["query_hash"] = Bytes(hash), ["query_plan_hash"] = Bytes(plan), ["sql_handle"] = Bytes(id, 44), ["plan_handle"] = Bytes(id * 100 + plan, 64),
        ["statement_start_offset"] = 0, ["statement_end_offset"] = -1, ["creation_time"] = created ?? Noon.AddHours(-1), ["last_execution_time"] = lastRun ?? Noon,
        ["execution_count"] = executions, ["total_worker_time"] = executions * cpuEach, ["total_elapsed_time"] = executions * 20_000, ["total_logical_reads"] = executions * 100,
        ["total_physical_reads"] = executions * 2, ["total_logical_writes"] = executions, ["total_rows"] = executions * 5, ["total_grant_kb"] = executions * 1_024,
        ["max_elapsed_time"] = maxElapsed, ["total_spills"] = executions * 3,
        ["last_worker_time"] = cpuEach, ["last_elapsed_time"] = 20_000L, ["last_logical_reads"] = 100L, ["last_physical_reads"] = 2L, ["last_logical_writes"] = 1L, ["last_rows"] = 5L,
        ["last_grant_kb"] = 1_024L, ["last_spills"] = 3L
    };

    private static string? Cell(ActivityQueryRows rows, LiveRow row, string column) => rows.Writer.Reader(row)(column);

    private static void Statements(Action<bool, string> check)
    {
        var text = Statement("stats").Text;
        check(text.Contains("DATEADD(second, CONVERT(int, q.last_elapsed_time / 1000000) + 1, q.last_execution_time) AS last_end", StringComparison.Ordinal)
            && text.Contains("WHERE e.last_end >= @since", StringComparison.Ordinal) && text.Contains("ORDER BY e.last_end DESC", StringComparison.Ordinal)
            && !text.Contains("q.last_execution_time >= @since", StringComparison.Ordinal),
            "the stats statement reads statements by when their last execution ended (its start plus its elapsed time, rounded up), so one that ran longer than a window is read when it ends, and the newest ends survive a cut");
    }

    private static StatementKey Key(int id) => new(Bytes(id, 44), 0, -1, Bytes(id, 64));

    private static QueryStatement Statement(int id, double[] totals, DateTime? created = null, int hash = 1) =>
        new(Key(id), (ulong)hash, 1, created ?? Noon.AddHours(-1), Noon, totals, null);

    private static void Deltas(Action<bool, string> check)
    {
        var deltas = new QueryDeltas(3);
        deltas.Next(cut: false);
        foreach (var id in new[] { 1, 2, 3 }) deltas.Apply(Statement(id, [1, 10]), whole: false);
        deltas.Next(cut: false);
        var changed = deltas.Apply(Statement(2, [3, 40]), whole: false);
        deltas.Apply(Statement(4, [1, 1]), whole: false);
        check(changed is [2, 30] && deltas.Count == 3 && !deltas.Contains(Key(1)) && deltas.Contains(Key(2)) && deltas.Contains(Key(3)) && deltas.Contains(Key(4)),
            "a statement's change is measured from its kept totals, and past queryDeltaKeys the statement seen least recently goes first (1, not 2, which was just seen)");
        var recached = deltas.Apply(Statement(3, [5, 50], Noon.AddMinutes(-30)), whole: false);
        var fell = deltas.Apply(Statement(4, [0, 0]), whole: false);
        var cachedInWindow = deltas.Apply(Statement(5, [4, 8], Noon), whole: true);
        deltas.Next(cut: false);
        check(recached is null && fell is null && cachedInWindow is [4, 8] && deltas.Apply(Statement(5, [6, 9], Noon), whole: true) is [2, 1],
            "a plan cached again or totals that went down start again (no change known), a plan cached within the window counts whole, and then from its kept totals");
        var counters = Enumerable.Range(1, QueryStatement.Count).Select(index => (double)index).ToArray();
        deltas.Apply(Statement(6, counters), whole: false);
        var growth = counters.Select(value => value * 3).ToArray();
        var all = deltas.Apply(Statement(6, growth), whole: false);
        var reset = (double[])growth.Clone();
        reset[^1]--;
        check(all is not null && all.SequenceEqual(counters.Select(value => value * 2)) && deltas.Apply(Statement(6, reset), whole: false) is null,
            "every query counter contributes its own change and a fall in even the final counter invalidates the baseline");
        check(Catalog.Limit("queryDeltaKeys") == 20_000 && Catalog.Limit("textCache") == 2_000 && Catalog.Limit("textBatch") == ActivitySql.TextSlots && ActivityQueryRows.FirstLookback == TimeSpan.FromMinutes(10),
            "the statements kept, the text cache and the text statement's slots come from the catalogue's limits, and a first sample reads the last 10 minutes (as docs/activity-monitor.md says)");
        check(new StatementKey(Bytes(7, 44), 2, 40, null).Equals(new StatementKey(Bytes(7, 44), 2, 40, null)) && !Key(7).Equals(new StatementKey(Bytes(7, 44), 0, -1, null))
            && Key(7).GetHashCode() == Key(7).GetHashCode() && QueryStatement.HashText(0x0800000000000000) == "0x0800000000000000",
            "a statement's key compares its handles' bytes and offsets (no hex text kept per statement), and a hash shows as 0x and 16 hex digits");
    }

    private static void Texts(Action<bool, string> check)
    {
        var texts = new LruMap<string, QueryText>(2);
        texts.Set("a", new("SELECT 1", "db"));
        texts.Set("b", new("SELECT 2", "db"));
        texts.TryGet("a", out _);
        texts.Set("c", new(null, null));
        check(texts.Count == 2 && texts.TryGet("a", out var a) && a.Statement == "SELECT 1" && !texts.Contains("b") && texts.TryGet("c", out var c) && c.Statement is null,
            "the text cache keeps textCache texts, dropping the one used least recently, and keeps a text SQL Server no longer has as null so it is not asked for again");
    }

    private static void Grouping(Action<bool, string> check)
    {
        var stats = Statement("stats");
        var rows = new ActivityQueryRows(Catalog);
        // First sample: hash 7 has two statements (two plans), hash 8 one; no window, so no rates.
        var since = rows.Since(Noon);
        var first = rows.Apply(Result(stats, [Row(1, 7, 10, plan: 1), Row(2, 7, 10, plan: 2), Row(3, 8, 100)]), 0, Noon, spills: true);
        var firstRows = rows.Rows(first);
        check(since == Noon - ActivityQueryRows.FirstLookback && first.WindowMs is null && firstRows.Count == 2 && Cell(rows, firstRows[0], "queryHash") == "0x0800000000000000"
            && firstRows.All(row => Cell(rows, row, "cpuRate") is null && Cell(rows, row, "executionsPerMinute") is null && Cell(rows, row, "spills") is null)
            && Cell(rows, firstRows[1], "avgCpuMs") == "10.0" && Cell(rows, firstRows[1], "planCount") == "2" && Cell(rows, firstRows[1], "query") == ActivityQueryRows.Loading,
            "a first sample reads the last 10 minutes and shows its groups by their plans' total CPU with no rate (blank, not zero), per-execution values from the totals, and Loading text… until the texts arrive");

        // 30 s later: hash 7's first statement ran 30 more times (its second did not run, so the stats statement does not read
        // it), hash 8 not at all; a plan of hash 9 was cached in the window, and a statement of hash 10 that the kept totals never
        // saw ran in it, from an old plan: its last execution, which ended in the window, counts.
        var later = Noon.AddSeconds(30);
        var second = rows.Since(later);
        var window = rows.Apply(Result(stats,
        [
            Row(1, 7, 40, plan: 1, lastRun: later, maxElapsed: 30_000), Row(4, 9, 6, created: Noon.AddSeconds(10), lastRun: later, cpuEach: 1_000_000),
            Row(5, 10, 1_000, created: Noon.AddHours(-2), lastRun: later)
        ]), 30_000, later, spills: true);
        var shown = rows.Rows(window);
        string? Of(string hash, string column) => shown.Where(row => Cell(rows, row, "queryHash") == hash).Select(row => Cell(rows, row, column)).SingleOrDefault();
        const string Seven = "0x0700000000000000", Nine = "0x0900000000000000", Ten = "0x0A00000000000000";
        check(second == Noon - ActivityQueryRows.Overlap && window.WindowMs == 30_000 && shown.Select(row => Cell(rows, row, "queryHash")).SequenceEqual([Nine, Seven, Ten]),
            "a later sample reads from the previous one's clock (less a small overlap) and shows only the groups that ran in the window, most CPU first: "
            + string.Join(",", shown.Select(row => Cell(rows, row, "queryHash"))));
        // Hash 7: 30 executions in 30 s, 300 ms of CPU: 60/min, 10 ms/s, 100 logical reads/s.
        check(Of(Seven, "executionsPerMinute") == "60.0" && Of(Seven, "cpuRate") == "10.0" && Of(Seven, "avgCpuMs") == "10.0" && Of(Seven, "logicalReadsRate") == "100.0"
            && Of(Seven, "physicalReadsRate") == "2.0" && Of(Seven, "logicalWritesRate") == "1.0" && Of(Seven, "averageDurationMs") == "20.0" && Of(Seven, "rowsPerExecution") == "5.0"
            && Of(Seven, "avgGrantKb") == "1024.0" && Of(Seven, "spills") == "90"
            && Of(Seven, "lastExecution") is { } last && last.StartsWith("2026-11-09 12:00:30", StringComparison.Ordinal),
            "a group's values are its statements' changes summed and divided by the window: executions per minute, CPU ms/s, reads and writes per second, per-execution averages, spilled pages: "
            + string.Join(" ", rows.Writer.Spec.Columns.Select(column => column.Id + "=" + Of(Seven, column.Id))));
        check(Of(Seven, "planCount") == "2" && Of(Seven, "maxDurationMs") == "50.0" && Of(Seven, "cachedSince") is { } cached && cached.StartsWith("2026-11-09 11:00:00", StringComparison.Ordinal),
            "Plan Count, Max Duration and Cached Since come from every kept statement of the query, not only those that ran in the window (the second plan, idle now, still counts): "
            + Of(Seven, "planCount") + " " + Of(Seven, "maxDurationMs"));
        check(Of(Nine, "executionsPerMinute") == "12.0" && Of(Nine, "cpuRate") == "200.0",
            "a plan cached since the previous sample counts whole: its 6 executions are the window's");
        check(Of(Ten, "executionsPerMinute") == "2.0" && Of(Ten, "avgCpuMs") == "10.0" && Of(Ten, "cpuRate") == "0.3",
            "a statement of an old plan with no kept totals counts its last execution, which ended in the window (an expensive report's one run shows), not its plan's whole totals: "
            + Of(Ten, "executionsPerMinute") + " " + Of(Ten, "cpuRate"));

        // A login that may not read the texts: rows without one are blank, not loading; the filter box never matches the
        // placeholder.
        var refused = rows.Rows(window, textsRefused: true);
        check(refused.All(row => Cell(rows, row, "query") is null), "when the login may not read statement texts a row's text is blank, never Loading text… for ever");
        var loading = rows.Rows(window);
        var filter = ActivityFilter.Compile(Catalog, new("recentQueries", Text: "load"));
        check(loading.All(row => Cell(rows, row, "query") == ActivityQueryRows.Loading) && !loading.Any(row => filter.Matches(rows.FilterCells()(row))),
            "the filter box does not match Loading text…, so typing \"load\" keeps no row whose text has not arrived");

        // Without total_spills the column stays blank.
        var plain = new ActivityQueryRows(Catalog);
        var plainStats = Statement("stats", Render with { TotalSpills = false });
        plain.Apply(Result(plainStats, [Row(1, 7, 1)]), 0, Noon, spills: false);
        var noSpills = plain.Rows(plain.Apply(Result(plainStats, [Row(1, 7, 2, lastRun: later)]), 30_000, later, spills: false));
        check(noSpills is [var only] && Cell(plain, only, "spills") is null && Cell(plain, only, "cpuRate") is not null, "without total_spills the Spills column is blank, never zero");

        // A reset (baseline, resume, restart) starts again as a first sample.
        rows.Reset();
        var again = rows.Apply(Result(stats, [Row(1, 7, 50, lastRun: later)]), 60_000, later, spills: true);
        check(again.WindowMs is null && rows.Since(later.AddSeconds(30)) == later - ActivityQueryRows.Overlap && rows.Baselines == 1, "after a reset the next sample is a first sample again, its baselines only what it read");
    }

    private static void Clock(Action<bool, string> check)
    {
        // The server's local time steps back an hour (daylight saving ends) between two samples: the times kept before the step
        // look later than any since, so the sample starts again as a first sample (no rates) rather than charge them to a window.
        var stats = Statement("stats");
        var rows = new ActivityQueryRows(Catalog);
        rows.Apply(Result(stats, [Row(1, 7, 10)]), 0, Noon, spills: true);
        var back = Noon.AddHours(-1).AddSeconds(30);
        var since = rows.Since(back);
        var restarted = rows.Apply(Result(stats, [Row(1, 7, 40, lastRun: back)]), 30_000, back, spills: true);
        check(since == back - ActivityQueryRows.FirstLookback && restarted.WindowMs is null && rows.Baselines == 1,
            "when the server's local time steps back past the previous sample's, the sample starts again as a first sample: " + since.ToString("O"));

        // 30 s later: statement 1 ran 10 more times; a plan cached at 11:40 old time, last run at 11:50 old time (both later than
        // now), is read but neither counted whole nor by its last execution: it did not run in the window.
        var later = back.AddSeconds(30);
        var sample = rows.Apply(Result(stats, [Row(1, 7, 50, lastRun: later), Row(6, 11, 100, created: Noon.AddMinutes(-20), lastRun: Noon.AddMinutes(-10))]), 60_000, later, spills: true);
        var shown = rows.Rows(sample);
        check(rows.Since(later.AddSeconds(30)) == later - ActivityQueryRows.Overlap && sample.WindowMs == 30_000 && shown is [var only] && Cell(rows, only, "queryHash") == "0x0700000000000000"
            && Cell(rows, only, "executionsPerMinute") == "20.0",
            "after the step the window is measured again, and a statement whose times are from before the step is not charged to it: " + string.Join(",", shown.Select(row => Cell(rows, row, "queryHash"))));

        // The filter predicate one sample built keeps that sample's loading rows, whatever later samples build.
        var cells = rows.FilterCells();
        var filter = ActivityFilter.Compile(Catalog, new("recentQueries", Text: "load"));
        rows.Rows(sample);
        check(!shown.Any(row => filter.Matches(cells(row))), "a sample's filter predicate keeps its own rows' loading state after the next sample's rows are built");

        // The row's statement's text is gone (its plan left the cache): another statement of the group is asked for, and shown.
        var text = Statement("text");
        var mine = rows.TextBatches(sample).SelectMany(batch => batch).Single(request => QueryStatement.HashText(request.Statement.Hash) == "0x0700000000000000");
        rows.AddTexts([mine], Result(text, []));
        var next = later.AddSeconds(30);
        var twoPlans = rows.Apply(Result(stats, [Row(1, 7, 60, lastRun: next), Row(3, 7, 5, plan: 2, lastRun: next.AddSeconds(-1))]), 90_000, next, spills: true);
        var loading = rows.Rows(twoPlans).Single();
        var asked = rows.TextBatches(twoPlans).SelectMany(batch => batch).ToList();
        check(asked is [{ Statement.Key: var other }] && !other.Equals(mine.Statement.Key) && Cell(rows, loading, "query") == ActivityQueryRows.Loading,
            "when SQL Server no longer has the row's statement's text, the row loads while another statement of the group is asked for");
        rows.AddTexts([.. asked], Result(text, [new() { ["slot"] = 0, ["statement_text"] = "SELECT other", ["database_name"] = "Sales" }]));
        var filled = rows.Rows(twoPlans).Single();
        check(Cell(rows, filled, "query") == "SELECT other" && Cell(rows, filled, "database") == "Sales" && rows.TextBatches(twoPlans).Count == 0,
            "the row then shows that statement's text and database, and asks for no more");
    }

    private static void Cuts(Action<bool, string> check)
    {
        // A sample whose stats rows were cut at queryStatsRows may have missed a statement's run; the next change of a statement it
        // did not read is not charged to one window.
        var stats = Statement("stats");
        var rows = new ActivityQueryRows(Catalog);
        var cap = (int)Catalog.Limit("queryStatsRows");
        rows.Apply(Result(stats, [Row(1, 7, 10), Row(2, 8, 10)]), 0, Noon, spills: true);
        var later = Noon.AddSeconds(30);
        // Statement 1 ran (read); statement 2 ran too, but the cut left it out. Filler rows make the cut.
        var filler = Enumerable.Range(1_000, cap).Select(id => Row(id, id, 1, created: Noon.AddMinutes(-30), lastRun: later));
        var cut = rows.Apply(Result(stats, [Row(1, 7, 20, lastRun: later), .. filler]), 30_000, later, spills: true);
        var after = Noon.AddSeconds(60);
        var next = rows.Rows(rows.Apply(Result(stats, [Row(1, 7, 30, lastRun: after), Row(2, 8, 100, lastRun: after)]), 60_000, after, spills: true));
        string? Rate(string hash) => next.Where(row => Cell(rows, row, "queryHash") == hash).Select(row => Cell(rows, row, "executionsPerMinute")).SingleOrDefault();
        check(cut.More >= 1 && Rate("0x0700000000000000") == "20.0" && Rate("0x0800000000000000") == "2.0",
            "after a cut sample, a statement read in it keeps its rate, while one it left out counts only its last execution rather than charging 90 executions to one window: "
            + Rate("0x0700000000000000") + " " + Rate("0x0800000000000000"));
    }

    private static void Batching(Action<bool, string> check)
    {
        var stats = Statement("stats");
        var text = Statement("text");
        var rows = new ActivityQueryRows(Catalog);
        var many = Enumerable.Range(1, 260).Select(id => Row(id, id, id)).ToList();
        var sample = rows.Apply(Result(stats, many), 0, Noon, spills: true);
        var batches = rows.TextBatches(sample);
        var shownCap = (int)Catalog.Limit("shownHashes");
        var perTick = (int)(Catalog.Limit("textBatch") * Catalog.Limit("textBatchesPerTick"));
        check(sample.Shown.Count == shownCap && sample.More == 260 - shownCap && batches.Count == Catalog.Limit("textBatchesPerTick") && batches.All(batch => batch.Length == Catalog.Limit("textBatch"))
            && batches.SelectMany(batch => batch).Select(request => request.Statement.Hash).SequenceEqual(sample.Shown.Take(perTick).Select(group => group.Hash)),
            "at most shownHashes rows (the rest counted as cut), and their missing texts asked for most expensive first, textBatch per text statement and textBatchesPerTick statements per sample");

        // Slot values: each slot's handles and offsets, the unused ones NULL.
        var partial = new[] { batches[0][0], batches[0][1] };
        var values = ActivityQueryRows.TextValues(partial);
        var filled = text.Parameters.ToDictionary(parameter => parameter.Name, values);
        check(filled["@h0"] is byte[] { Length: 44 } && filled["@p1"] is byte[] { Length: 64 } && filled["@s0"] is 0 && filled["@e1"] is -1 && filled["@h2"] == DBNull.Value && filled["@p49"] == DBNull.Value,
            "the text statement's slots carry each statement's sql_handle, plan_handle and offsets as parameters, and the unused slots pass NULL handles");

        // Two batches arrive; the next sample asks only for the rest. A row whose text arrived shows it, one-lined.
        foreach (var batch in batches.Take(2))
            rows.AddTexts(batch, Result(text, batch.Select(request => new Dictionary<string, object?> { ["slot"] = request.Slot, ["statement_text"] = "SELECT\n  " + QueryStatement.HashText(request.Statement.Hash), ["database_name"] = "Sales" })));
        var next = rows.Apply(Result(stats, many), 0, Noon, spills: true);
        var rest = rows.TextBatches(next);
        var built = rows.Rows(next);
        check(rest.Count == 2 && rows.Texts == 100 && built.Count(row => Cell(rows, row, "query") == ActivityQueryRows.Loading) == shownCap - 100
            && Cell(rows, built[0], "query") == "SELECT " + Cell(rows, built[0], "queryHash") && Cell(rows, built[0], "database") == "Sales",
            "texts that arrived are cached and not asked for again; their rows show the statement on one line and its database, and the rest still say Loading text…");
        var sales = ActivityFilter.Compile(Catalog, new("recentQueries", Text: "select"));
        check(built.Count(row => sales.Matches(rows.FilterCells()(row))) == 100, "the filter box matches the texts that arrived");
        // A slot the statement did not return (no handle) is kept empty, not asked for again.
        rows.AddTexts(rest[0], Result(text, []));
        check(rows.TextBatches(next).Count == 1 && rows.Rows(next).Count(row => Cell(rows, row, "query") is null) == 50,
            "a text SQL Server no longer has stays blank and is not asked for again");
    }

    private static void Reader(Action<bool, string> check)
    {
        var ran = new List<(string Id, IReadOnlyDictionary<string, object> Values)>();
        var local = Noon;
        long ticks = 10_000;
        var refuseTexts = false;
        var stats = new List<Dictionary<string, object?>>();
        Task<ActivityResult> Run(ActivityStatement statement, IReadOnlyDictionary<string, object> values)
        {
            ran.Add((statement.Id, values));
            if (statement.Id == "text" && refuseTexts) throw ConnectionFailureChecks.Sql(300);
            IEnumerable<Dictionary<string, object?>> rows = statement.Id switch
            {
                "capabilities" => [new() { ["spid"] = 99, ["server_state"] = 1, ["alter_any_connection"] = 0, ["view_any_definition"] = 0, ["spills"] = 1 }],
                "clock" => [new() { ["ms_ticks"] = ticks, ["sqlserver_start_time_ms_ticks"] = 1L, ["server_local_time"] = local }],
                "stats" => stats,
                "text" => Enumerable.Range(0, ActivitySql.TextSlots).Where(slot => values[$"@h{slot}"] is byte[])
                    .Select(slot => new Dictionary<string, object?> { ["slot"] = slot, ["statement_text"] = "SELECT 1", ["database_name"] = "master" }),
                _ => []
            };
            return Task.FromResult(Result(statement, rows));
        }
        var reader = new ActivityReader(new ActivitySourceChecks.NoHost(), "c") { TestRun = Run };
        var spec = LiveCatalog.Current.Probes[ActivityReader.QueriesProbe];
        var box = new ServerProfile(17, "17.0.1000.0", 3, "app_user", false, true, false);
        check(reader.Unavailable(spec, box) is null, "the query statistics probe runs on a box server (it is no longer pending)");
        using var connection = new SqlConnection();
        reader.SessionAsync(connection, "", "VIEW SERVER PERFORMANCE STATE", CancellationToken.None).GetAwaiter().GetResult();
        LiveReaderSample Read(string? gap = null)
        {
            var due = new LiveDue(new LiveProbeState(spec, 30_000), gap, null, null, null, new Dictionary<int, LiveTrackArgs>(), TakenAt: ticks);
            return reader.ReadAsync(connection, "", due, null, CancellationToken.None).GetAwaiter().GetResult();
        }
        string? Column(LiveRow row, string column) => row.Cells[spec.Tables[0].Columns.FindIndex(entry => entry.Id == column)].Text;
        stats.AddRange(Enumerable.Range(1, 120).Select(id => Row(id, id, 10)));
        ran.Clear();
        var first = Read("baseline");
        var statsRun = ran.Single(entry => entry.Id == "stats").Values;
        var table = first.Tables.SingleOrDefault();
        check(first is { Sampled: true, Raw: null, Errors: [] } && table is { Table: 0, More: 0 } && table.Rows.Count == 120
            && ran.Select(entry => entry.Id).SequenceEqual(["clock", "stats", "text", "text", "text"])
            && statsRun["@rowCap"] is int cap && cap == Catalog.Limit("queryStatsRows") + 1 && statsRun["@since"] is DateTime since && since == Noon - ActivityQueryRows.FirstLookback,
            "the reader runs the clock, then the stats from the last 10 minutes (capped at queryStatsRows plus one), then one text statement per batch of the shown rows' missing texts: "
            + string.Join(",", ran.Select(entry => entry.Id)));

        // 30 s later: one statement ran 20 more times; the texts are cached, so no text statement runs.
        ticks += 30_000;
        local = Noon.AddSeconds(30);
        stats.Clear();
        stats.Add(Row(5, 5, 30, lastRun: local));
        ran.Clear();
        var second = Read();
        var rows = second.Tables.Single().Rows;
        var cpu = rows.Count == 1 ? Column(rows[0], "cpuRate") : null;
        check(ran.Select(entry => entry.Id).SequenceEqual(["clock", "stats"]) && ran[1].Values["@since"] is DateTime then && then == Noon - ActivityQueryRows.Overlap && cpu == "6.7",
            "the next sample reads from the previous one's clock, rates over the server's 30 s window, and asks for no text it has: " + cpu + " " + string.Join(",", ran.Select(entry => entry.Id)));

        // The filter box narrows the rows in memory.
        reader.Apply(ActivityReader.Check(new(Filters: [new("recentQueries", Text: "no such text")]), Catalog));
        ticks += 30_000;
        local = local.AddSeconds(30);
        stats.Clear();
        stats.Add(Row(5, 5, 40, lastRun: local));
        var filtered = Read().Tables.Single();
        check(filtered.Rows.Count == 1 && filtered.View is { } view && !view(filtered.Rows[0]), "the filter box keeps rows by their text and database in memory, so the SQL never changes");

        // A login refused the text statement: the rows still arrive, their texts blank rather than loading, and the refusal is
        // reported each sample without running the statement again.
        reader.Apply(ActivityReader.Check(new(Filters: [new("recentQueries")]), Catalog));
        refuseTexts = true;
        ticks += 30_000;
        local = local.AddSeconds(30);
        stats.Clear();
        stats.Add(Row(5, 5, 50, lastRun: local));
        stats.Add(Row(900, 900, 5, lastRun: local, created: Noon.AddMinutes(-20)));
        stats.Add(Row(901, 901, 5, lastRun: local, created: local.AddSeconds(-5)));
        ran.Clear();
        var refused = Read();
        var refusedRows = refused.Tables.Single().Rows;
        var textRuns = ran.Count(entry => entry.Id == "text");
        ticks += 30_000;
        local = local.AddSeconds(30);
        stats.Clear();
        stats.Add(Row(902, 902, 5, lastRun: local, created: local.AddSeconds(-5)));
        ran.Clear();
        var again = Read();
        check(refused is { Sampled: true, Errors: [{ Code: "PERMISSION_DENIED" }] } && refusedRows.Any(row => Column(row, "queryHash") == "0x8503000000000000" && Column(row, "query") is null)
            && refusedRows.Any(row => Column(row, "query") == "SELECT 1") && textRuns == 1 && !ran.Any(entry => entry.Id == "text") && again.Errors is [{ Code: "PERMISSION_DENIED" }]
            && again.Tables.Single().Rows is [var lone] && Column(lone, "query") is null,
            "a refused text statement leaves rows without a text blank (never Loading text… for ever), keeps the texts it had, and is reported each sample without running again: "
            + string.Join(",", refusedRows.Select(row => Column(row, "queryHash") + "=" + Column(row, "query"))));
    }

    private static void Timeout(Action<bool, string> check)
    {
        // The budget runs out during a text statement, after the totals moved on: the sample ends (TIMEOUT), and the next sample
        // starts again without rates rather than measure a window that leaves the lost one's work out.
        var local = Noon;
        long ticks = 10_000;
        using var budget = new CancellationTokenSource();
        var cancelTexts = false;
        var stats = new List<Dictionary<string, object?>>();
        Task<ActivityResult> Run(ActivityStatement statement, IReadOnlyDictionary<string, object> values)
        {
            if (statement.Id == "text" && cancelTexts)
            {
                budget.Cancel();
                throw ConnectionFailureChecks.Sql(0, 0, 11, "server", "Operation cancelled by user.");
            }
            IEnumerable<Dictionary<string, object?>> rows = statement.Id switch
            {
                "capabilities" => [new() { ["spid"] = 99, ["server_state"] = 1, ["alter_any_connection"] = 0, ["view_any_definition"] = 0, ["spills"] = 1 }],
                "clock" => [new() { ["ms_ticks"] = ticks, ["sqlserver_start_time_ms_ticks"] = 1L, ["server_local_time"] = local }],
                "stats" => stats,
                _ => []
            };
            return Task.FromResult(Result(statement, rows));
        }
        var reader = new ActivityReader(new ActivitySourceChecks.NoHost(), "c") { TestRun = Run };
        var spec = LiveCatalog.Current.Probes[ActivityReader.QueriesProbe];
        reader.Unavailable(spec, new ServerProfile(17, "17.0.1000.0", 3, "app_user", false, true, false));
        using var connection = new SqlConnection();
        reader.SessionAsync(connection, "", "VIEW SERVER PERFORMANCE STATE", CancellationToken.None).GetAwaiter().GetResult();
        LiveReaderSample Read(CancellationToken token) =>
            reader.ReadAsync(connection, "", new LiveDue(new LiveProbeState(spec, 30_000), null, null, null, null, new Dictionary<int, LiveTrackArgs>(), TakenAt: ticks), null, token).GetAwaiter().GetResult();
        stats.Add(Row(1, 1, 10));
        Read(CancellationToken.None);
        ticks += 30_000;
        local = local.AddSeconds(30);
        stats.Clear();
        stats.Add(Row(2, 2, 10, lastRun: local, created: local.AddSeconds(-5)));
        cancelTexts = true;
        var thrown = false;
        try { Read(budget.Token); }
        catch (SqlException) { thrown = true; }
        cancelTexts = false;
        ticks += 30_000;
        local = local.AddSeconds(30);
        stats.Clear();
        stats.Add(Row(2, 2, 15, lastRun: local, created: local.AddSeconds(-35)));
        var after = Read(CancellationToken.None);
        check(thrown && after.Tables.Single().Rows is { Count: 1 } shown && shown.All(row => row.Cells[spec.Tables[0].Columns.FindIndex(column => column.Id == "cpuRate")].Text is null),
            "a sample that ends during its text statements (the budget ran out) leaves the next one without rates, never a window that hides the lost one's work");
    }

    /// <summary>Varia's own statements: every background read carries the marker the text statement looks for, their groups are left out
    /// before the rows are cut, the freed places' texts are read within the sample's bound, and the switch reads nothing.</summary>
    private static void VariasOwn(Action<bool, string> check)
    {
        (string Name, string Text)[] marked =
        [
            ("Activity Monitor", ActivitySql.Prologue), ("live", LiveSql.UncommittedPrologue), ("live committed", LiveSql.CommittedPrologue), ("Object Explorer", CatalogSql.Prologue),
            ("search index", Search.ObjectSearchSql.Prologue), ("deadlocks", DeadlockSql.Prologue), ("Query Store", QueryStore.QueryStoreSql.Prologue),
            ("SSIS profile", Ssis.SsisSql.ProfilePrologue), ("SSIS", Ssis.SsisSql.ReadPrologue(true)), ("SSIS dirty", Ssis.SsisSql.ReadPrologue(false)), ("columns", SqlService.ColumnsSql),
            ("databases", SqlService.DatabasesSql), ("server profile", ServerProfile.ProbeSql)
        ];
        using var called = new SqlCommand();
        Search.ObjectSearchService.InDatabase(called, "Sales", perDatabase: false, "SELECT 1;");
        var unmarked = marked.Where(entry => !entry.Text.StartsWith(OwnSql.Marker, StringComparison.Ordinal)).Select(entry => entry.Name).ToList();
        check(unmarked.Count == 0 && called.CommandText.StartsWith(OwnSql.Marker, StringComparison.Ordinal) && (string)called.Parameters["@stmt"].Value == OwnSql.Marker + "SELECT 1;"
            && !ActivitySql.KillPrologue.Contains(OwnSql.Marker, StringComparison.Ordinal) && !Actions.ActionSql.Prologue.Contains(OwnSql.Marker, StringComparison.Ordinal),
            "every background read starts with Varia's marker, and so does what it runs in another database; what the user asks to run does not: " + string.Join(", ", unmarked));
        var text = Statement("text");
        var values = text.Parameters.ToDictionary(parameter => parameter.Name, ActivityQueryRows.TextValues([]));
        // What a text looks like comes from sys.dm_exec_sql_text: at most 4000 characters are searched, so the declarations must fit.
        var declarations = string.Join(",", text.Parameters.Select(parameter => parameter.Name + " " + (parameter.Type == System.Data.SqlDbType.Int ? "int" : parameter.Type + "(" + parameter.Size + ")")));
        check((string)values["@own"] == "/* Varia SQL Manager */ %" && (string)values["@ownCall"] == "(@%)/* Varia SQL Manager */ %" && declarations.Length + OwnSql.Marker.Length + 2 < 4_000,
            "the text statement looks for the marker at a text's start or after its parameters, which its own text has within the length it searches: " + declarations.Length);

        var stats = Statement("stats");
        var cap = (int)Catalog.Limit("shownHashes");
        Dictionary<string, object?> Answer(QueryTextRequest request, int? varia) => new() { ["slot"] = request.Slot, ["statement_text"] = "SELECT 1", ["database_name"] = "master", ["own"] = varia };
        // The first ten hashes are Varia's own and use the most CPU; cap + 5 other queries wait below them.
        var ran = Enumerable.Range(1, cap + 15).Select(id => Row(id, id, 10, cpuEach: 1_000_000 - id)).ToList();
        static int Hash(QueryTextRequest request) => (int)System.Buffers.Binary.BinaryPrimitives.ReverseEndianness((uint)(request.Statement.Hash >> 32));
        var rows = new ActivityQueryRows(Catalog);
        var sample = rows.Apply(Result(stats, ran), 0, Noon, spills: true, showVaria: false);
        check(sample.Shown.Count == cap && sample.Shown[0].Hash == rows.TextBatches(sample)[0][0].Statement.Hash && sample.More == 15, "a query whose text is not read yet is nobody's own: it shows");
        foreach (var batch in rows.TextBatches(sample)) rows.AddTexts(batch, Result(text, batch.Select(request => Answer(request, Hash(request) <= 10 ? 1 : 0))));
        var hidden = rows.Rerank(sample, null, showVaria: false);
        var all = rows.Rerank(hidden, null, showVaria: true);
        check(hidden.Shown.Count == cap && hidden.More == 5 && !hidden.Shown.Any(group => sample.Shown.Take(10).Contains(group)) && all.Shown.Count == cap && all.More == 15 && all.Shown[0] == sample.Shown[0],
            $"Varia's own are left out before the rows are cut, so they take no other query's place, and come back with the switch: {hidden.Shown.Count} shown, {hidden.More} more");
        // One statement of somebody else's makes the group theirs; a text SQL Server no longer has says nothing.
        var mixed = new ActivityQueryRows(Catalog);
        var pair = mixed.Apply(Result(stats, [Row(1, 1, 5), Row(2, 1, 5, plan: 2, lastRun: Noon.AddSeconds(-5)), Row(3, 3, 5), Row(4, 4, 5)]), 0, Noon, spills: true);
        QueryTextRequest Request(int slot, int id) => new(slot, pair.All!.SelectMany(group => group.Statements).Single(statement => statement.Key.Sql[0] == id));
        var asked = new[] { Request(0, 1), Request(1, 3), Request(2, 4) };
        mixed.AddTexts(asked, Result(text, [Answer(asked[0], 1), Answer(asked[1], 1), Answer(asked[2], null)]));
        var before = mixed.Rerank(pair, null, showVaria: false).Shown.Count;
        var theirs = new[] { Request(0, 2) };
        mixed.AddTexts(theirs, Result(text, [Answer(theirs[0], 0)]));
        check(before == 1 && mixed.Rerank(pair, null, showVaria: false).Shown.Count == 2, "a query somebody else runs too is not Varia's own, and one whose text is gone still shows");

        // The switch on for so long that other texts fill the cache: whose a query is goes and stays with its text, so turning it off
        // leaves none of Varia's own that keep running.
        var busy = new ActivityQueryRows(Catalog);
        var varias = Enumerable.Range(1, 10);
        QuerySample Sampled(int tick, bool showVaria)
        {
            var at = Noon.AddSeconds(30 * tick);
            var built = busy.Apply(Result(stats, varias.Select(id => Row(id, id, 10 * (tick + 1), lastRun: at, cpuEach: 1_000_000 - id))
                .Concat(Enumerable.Range(0, 150).Select(index => 1_000 + tick * 150 + index).Select(id => Row(id, id, 5, lastRun: at)))), 30_000L * tick, at, spills: true, showVaria: showVaria);
            foreach (var batch in busy.TextBatches(built)) busy.AddTexts(batch, Result(text, batch.Select(request => Answer(request, Hash(request) <= 10 ? 1 : 0))));
            built = busy.Rerank(built, null, showVaria);
            busy.Rows(built);
            return built;
        }
        int Varias(QuerySample from) => from.Shown.Count(group => (group.Hash & 0xffffffff) == 0 && System.Buffers.Binary.BinaryPrimitives.ReverseEndianness((uint)(group.Hash >> 32)) <= 10);
        var ticksOn = (int)Catalog.Limit("textCache") / 150 + 3;
        var on = Enumerable.Range(0, ticksOn).Select(tick => Sampled(tick, showVaria: true)).ToList();
        var off = busy.Rerank(on[^1], null, showVaria: false);
        check(Varias(on[^1]) == 10 && busy.Texts == (int)Catalog.Limit("textCache") && Varias(off) == 0 && Varias(Sampled(ticksOn, showVaria: false)) == 0,
            $"Varia's own leave with the switch after more other texts were read than are kept: {Varias(on[^1])} with it, {Varias(off)} without it");

        // Through the reader: the places Varia's own leave are filled and their texts read in the same sample, and turning the switch
        // on shows the rows again with no SQL.
        var statements = new List<string>();
        var data = ran.Skip(10).Take(cap - 5);
        var (ticks, local) = (10_000L, Noon);
        var reader = new ActivityReader(new ActivitySourceChecks.NoHost(), "c")
        {
            TestRun = (statement, given) =>
            {
                statements.Add(statement.Id);
                IEnumerable<Dictionary<string, object?>> answer = statement.Id switch
                {
                    "capabilities" => [new() { ["spid"] = 99, ["server_state"] = 1, ["alter_any_connection"] = 0, ["view_any_definition"] = 0, ["spills"] = 1 }],
                    "clock" => [new() { ["ms_ticks"] = ticks, ["sqlserver_start_time_ms_ticks"] = 1L, ["server_local_time"] = local }],
                    "stats" => data,
                    "text" => Enumerable.Range(0, ActivitySql.TextSlots).Where(slot => given[$"@h{slot}"] is byte[])
                        .Select(slot => new Dictionary<string, object?> { ["slot"] = slot, ["statement_text"] = "SELECT 1", ["database_name"] = "master", ["own"] = BitConverter.ToInt32((byte[])given[$"@h{slot}"]) <= 10 ? 1 : 0 }),
                    _ => []
                };
                return Task.FromResult(Result(statement, answer));
            }
        };
        var spec = LiveCatalog.Current.Probes[ActivityReader.QueriesProbe];
        reader.Unavailable(spec, new ServerProfile(17, "17.0.1000.0", 3, "app_user", false, true, false));
        using var connection = new SqlConnection();
        reader.SessionAsync(connection, "", "VIEW SERVER PERFORMANCE STATE", CancellationToken.None).GetAwaiter().GetResult();
        LiveDue Due() => new(new LiveProbeState(spec, 30_000), null, null, null, null, new Dictionary<int, LiveTrackArgs>(), TakenAt: ticks);
        reader.ReadAsync(connection, "", Due(), null, CancellationToken.None).GetAwaiter().GetResult();
        (ticks, local) = (40_000, Noon.AddSeconds(30));
        data = Enumerable.Range(1, cap + 15).Select(id => Row(id, id, 20, lastRun: local, cpuEach: 1_000_000 - id));
        statements.Clear();
        // Queries new to this sample count one run, so they rank last: five places for Varia's ten, five at a time, then for others'.
        var read = reader.ReadAsync(connection, "", Due(), null, CancellationToken.None).GetAwaiter().GetResult().Tables.Single();
        var sent = string.Join(",", statements);
        statements.Clear();
        reader.Apply(ActivityReader.Check(new(Filters: [new("recentQueries", ShowVaria: true)]), Catalog));
        var shown = reader.Recompute(Due())!.Tables.Single();
        reader.Apply(ActivityReader.Check(new(Filters: [new("recentQueries")]), Catalog));
        var again = reader.Recompute(Due())!.Tables.Single();
        var textAt = spec.Tables[0].Columns.FindIndex(column => column.Id == "query");
        check(read is { More: 5 } && read.Rows.Count == cap && sent == "clock,stats,text,text,text" && read.Rows.All(row => row.Cells[textAt].Text == "SELECT 1")
            && shown is { More: 15 } && again is { More: 5 } && statements.Count == 0,
            $"the reader leaves Varia's own out unless the filter shows them, and the switch rebuilds the last sample with no SQL: {read.More}, {shown.More}, {again.More} more after {sent}");
    }

    /// <summary>M2 + H11: RecentQueries ranks by the selected sort metric before slicing to shownHashes (200),
    /// and ActivityReader re-ranks cached query groups in memory with zero SQL (including while paused).</summary>
    private static void RankAndRecompute(Action<bool, string> check)
    {
        var stats = Statement("stats");
        var rows = new ActivityQueryRows(Catalog);
        var cap = (int)Catalog.Limit("shownHashes");
        // Build cap + 20 distinct queries: hashes 1..cap+19 have high CPU (100 ms/exec) and short duration (20 ms),
        // while hash cap+20 has tiny CPU (1 ms/exec) but huge duration (500,000 us = 500 ms/exec) and huge logical reads.
        var targetHash = cap + 20;
        var baseline = new List<Dictionary<string, object?>>();
        var laterRows = new List<Dictionary<string, object?>>();
        var later = Noon.AddSeconds(30);
        for (var i = 1; i <= cap + 19; i++)
        {
            baseline.Add(Row(i, i, 10, cpuEach: 100_000));
            laterRows.Add(Row(i, i, 20, lastRun: later, cpuEach: 100_000));
        }
        var slowBaseline = Row(targetHash, targetHash, 10, cpuEach: 1_000);
        slowBaseline["total_elapsed_time"] = 10L * 500_000L;
        slowBaseline["total_logical_reads"] = 10L * 50_000L;
        baseline.Add(slowBaseline);
        var slowLater = Row(targetHash, targetHash, 20, lastRun: later, cpuEach: 1_000);
        slowLater["total_elapsed_time"] = 20L * 500_000L;
        slowLater["total_logical_reads"] = 20L * 50_000L;
        laterRows.Add(slowLater);

        rows.Apply(Result(stats, baseline), 0, Noon, spills: true);
        var cpuSample = rows.Apply(Result(stats, laterRows), 30_000, later, spills: true);
        var targetHex = "0x" + Convert.ToHexString(Bytes(targetHash));
        var cpuHashes = rows.Rows(cpuSample).Select(row => Cell(rows, row, "queryHash")).ToList();
        check(cpuHashes.Count == cap && !cpuHashes.Contains(targetHex),
            $"M2: default CPU rank keeps top {cap} by CPU and excludes low-CPU query {targetHex}");

        var durationSample = rows.Rerank(cpuSample, [new LiveSortArgs("averageDurationMs", Descending: true)]);
        var durationHashes = rows.Rows(durationSample).Select(row => Cell(rows, row, "queryHash")).ToList();
        var readsSample = rows.Rerank(cpuSample, [new LiveSortArgs("logicalReadsRate", Descending: true)]);
        var readsHashes = rows.Rows(readsSample).Select(row => Cell(rows, row, "queryHash")).ToList();
        check(durationHashes.Count == cap && durationHashes[0] == targetHex
            && readsHashes.Count == cap && readsHashes[0] == targetHex,
            $"M2: Rerank ranks all eligible groups by Duration or Logical Reads before slicing to {cap}: duration[0]={durationHashes[0]}, reads[0]={readsHashes[0]}");

        // ActivityReader recomputes sort changes on activity.queries in memory with zero SQL even after Idle().
        var ran = 0;
        var reader = new ActivityReader(new ActivitySourceChecks.NoHost(), "c")
        {
            TestRun = (statement, _) =>
            {
                ran++;
                IEnumerable<Dictionary<string, object?>> data = statement.Id switch
                {
                    "capabilities" => [new() { ["spid"] = 99, ["server_state"] = 1, ["alter_any_connection"] = 0, ["view_any_definition"] = 0, ["spills"] = 1 }],
                    "clock" => [new() { ["ms_ticks"] = ran <= 4 ? 10_000L : 40_000L, ["sqlserver_start_time_ms_ticks"] = 1L, ["server_local_time"] = ran <= 4 ? Noon : later }],
                    "stats" => ran <= 4 ? baseline : laterRows,
                    _ => []
                };
                return Task.FromResult(Result(statement, data));
            }
        };
        var spec = LiveCatalog.Current.Probes[ActivityReader.QueriesProbe];
        reader.Unavailable(spec, new ServerProfile(17, "17.0.1000.0", 3, "app_user", false, true, false));
        using var conn = new SqlConnection();
        reader.SessionAsync(conn, "", "VIEW SERVER PERFORMANCE STATE", CancellationToken.None).GetAwaiter().GetResult();
        LiveDue Due(LiveSortArgs[]? sort) => new(new LiveProbeState(spec, 30_000), null, null, null, sort, new Dictionary<int, LiveTrackArgs>(), TakenAt: 40_000);
        reader.ReadAsync(conn, "", Due(null), null, CancellationToken.None).GetAwaiter().GetResult();
        reader.ReadAsync(conn, "", Due(null), null, CancellationToken.None).GetAwaiter().GetResult();
        var callsBeforeRecompute = ran;
        ((ILiveSqlReader)reader).Idle();
        var recomputed = reader.Recompute(Due([new LiveSortArgs("averageDurationMs", Descending: true)]));
        var hashCol = spec.Tables[0].Columns.FindIndex(c => c.Id == "queryHash");
        check(reader.CanRecomputeSort(ActivityReader.QueriesProbe) && ran == callsBeforeRecompute
            && recomputed is { Tables: [{ Rows: var r }] } && r.Count == cap && r[0].Cells[hashCol].Text == targetHex,
            $"M2+H11: ActivityReader re-ranks cached RecentQueries in memory while paused with zero SQL (first={recomputed?.Tables[0].Rows[0].Cells[hashCol].Text})");

        // M2 alignment: maxDurationMs ranks by cumulative deltas.Facts (same source as Rows), and first-sample spills does not rank by Totals (Rows shows NULL).
        var alignRows = new ActivityQueryRows(ActivityCatalog.Current);
        var t1 = Noon;
        var t2 = Noon.AddSeconds(30);
        // Query 1 has an older plan (plan 10) with high max_elapsed_time seen at t1, and a newer plan (plan 11) with lower max_elapsed_time that runs at t2.
        // Query 2 has a single plan with medium max_elapsed_time that runs at t2.
        var q1Old = Row(10, 1, 5, plan: 10, lastRun: t1, cpuEach: 100);
        q1Old["max_elapsed_time"] = 9_000_000L;
        q1Old["total_spills"] = 500L;
        var q1NewBase = Row(11, 1, 5, plan: 11, lastRun: t1, cpuEach: 100);
        q1NewBase["max_elapsed_time"] = 1_000_000L;
        var q2Base = Row(20, 2, 5, plan: 20, lastRun: t1.AddSeconds(5), cpuEach: 100);
        q2Base["max_elapsed_time"] = 4_000_000L;
        q2Base["total_spills"] = 10L;
        // First sample (window is null): spills cells are NULL, so ranking by spills must NOT elevate Query 1 by group.Totals.
        // Query 2 has a later lastRun so tie-breaking puts Query 2 first when both spills metrics are 0.
        var firstSpillsSample = alignRows.Apply(Result(stats, [q1Old, q1NewBase, q2Base]), 0, t1, spills: true, [new LiveSortArgs("spills", Descending: true)]);
        var firstSpillsHashes = alignRows.Rows(firstSpillsSample).Select(row => Cell(alignRows, row, "queryHash")).ToList();
        var q1Hex = "0x" + Convert.ToHexString(Bytes(1));
        var q2Hex = "0x" + Convert.ToHexString(Bytes(2));
        check(firstSpillsHashes.Count == 2 && firstSpillsHashes[0] == q2Hex,
            $"M2: first-sample spills ranking does not rank by Totals when Rows renders NULL (first={firstSpillsHashes.FirstOrDefault()})");

        var q1NewLater = Row(11, 1, 10, plan: 11, lastRun: t2, cpuEach: 100);
        q1NewLater["max_elapsed_time"] = 1_000_000L;
        var q2Later = Row(20, 2, 10, plan: 20, lastRun: t2, cpuEach: 100);
        q2Later["max_elapsed_time"] = 4_000_000L;
        // At t2 only q1NewLater and q2Later ran; q1's cumulative MaxElapsedUs across kept plans is 9_000_000L (> q2's 4_000_000L).
        var maxDurSample = alignRows.Apply(Result(stats, [q1NewLater, q2Later]), 30_000, t2, spills: true, [new LiveSortArgs("maxDurationMs", Descending: true)]);
        var maxDurRows = alignRows.Rows(maxDurSample);
        var maxDurHashes = maxDurRows.Select(row => Cell(alignRows, row, "queryHash")).ToList();
        check(maxDurHashes.Count == 2 && maxDurHashes[0] == q1Hex,
            $"M2: maxDurationMs ranks by cumulative deltas.Facts matching rendered Max Duration cell (first={maxDurHashes.FirstOrDefault()}, rendered={Cell(alignRows, maxDurRows[0], "maxDurationMs")})");
    }
}
