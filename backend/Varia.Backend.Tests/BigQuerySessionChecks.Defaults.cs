using System.Text.Json.Nodes;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Tests;

/// <summary>
/// A session's default project and dataset (docs/bigquery.md, Session defaults): once a session sets
/// <c>@@dataset_project_id</c>, BigQuery refuses any job whose default dataset is in another project, so Varia reads the
/// session's values back after a query that names them and sends the tab's Dataset box only where BigQuery accepts it.
/// </summary>
internal static partial class BigQuerySessionChecks
{
    static string? DefaultProjectOf(JsonNode body) => body["configuration"]!["query"]!["defaultDataset"]?["projectId"]?.GetValue<string>();
    static string? DefaultDatasetOf(JsonNode body) => body["configuration"]!["query"]!["defaultDataset"]?["datasetId"]?.GetValue<string>();

    static void SessionDefaultsScan(Action<bool, string> check)
    {
        check(GoogleSqlScanner.SessionDefaults("SET @@dataset_project_id = 'other'") == (true, true)
            && GoogleSqlScanner.SessionDefaults("set @@DATASET_PROJECT_ID = 'other'; SELECT 1") == (true, true)
            && GoogleSqlScanner.SessionDefaults("BEGIN SET @@dataset_project_id = 'other'; END") == (true, true)
            && GoogleSqlScanner.SessionDefaults("SET (@@dataset_id, @@dataset_project_id) = ('d', 'p')") == (true, true),
            "a SET of @@dataset_project_id, in any case, in a block or a tuple, assigns the session's default project");
        check(GoogleSqlScanner.SessionDefaults("SET @@dataset_id = 'd'") == (true, false) && GoogleSqlScanner.SessionDefaults("SELECT @@dataset_project_id") == (true, false),
            "setting the dataset, or reading the project, names the defaults without assigning the project");
        check(GoogleSqlScanner.SessionDefaults("SET my_var = @@dataset_project_id") == (true, false)
            && GoogleSqlScanner.SessionDefaults("UPDATE t SET c = @@dataset_project_id WHERE true") == (true, false)
            && GoogleSqlScanner.SessionDefaults("SET (a, b) = (@@dataset_project_id, 1)") == (true, false)
            && GoogleSqlScanner.SessionDefaults("ALTER TABLE t SET OPTIONS (description = @@dataset_project_id)") == (true, false),
            "a SET that only reads @@dataset_project_id (a variable's value, an UPDATE's column) does not assign it");
        check(GoogleSqlScanner.SessionDefaults("EXECUTE IMMEDIATE \"SET @@dataset_project_id = 'x'\"; SELECT 1") == (true, true)
            && GoogleSqlScanner.SessionDefaults("execute immediate 'SET @@DATASET_ID = \"d\"'") == (true, false)
            && GoogleSqlScanner.SessionDefaults("EXECUTE IMMEDIATE 'SELECT 1'; SELECT * FROM t WHERE p = @@dataset_project_id") == (true, false)
            && GoogleSqlScanner.SessionDefaults("EXECUTE IMMEDIATE 'SELECT 1'; SELECT '@@dataset_project_id'") == (false, false)
            && GoogleSqlScanner.SessionDefaults("DECLARE q STRING DEFAULT \"SET @@dataset_project_id = 'other'\"; EXECUTE IMMEDIATE q;") == (true, true)
            && GoogleSqlScanner.SessionDefaults("DECLARE q STRING DEFAULT 'SET @@dataset_id = \"d\"'; EXECUTE IMMEDIATE 'SELECT 1; ' || q") == (true, false)
            && GoogleSqlScanner.SessionDefaults("EXECUTE IMMEDIATE \"SET @@dataset_project_id = 'x'\" USING 1 AS n; SELECT 2") == (true, true),
            "EXECUTE IMMEDIATE naming the defaults in its own string makes the run read them back, and naming the project leaves out the default dataset; other statements' strings and reads do not, unless it runs a variable or an expression: " + string.Join(" ", new[] { "EXECUTE IMMEDIATE \"SET @@dataset_project_id = 'x'\"; SELECT 1", "execute immediate 'SET @@DATASET_ID = \"d\"'", "EXECUTE IMMEDIATE 'SELECT 1'; SELECT * FROM t WHERE p = @@dataset_project_id", "EXECUTE IMMEDIATE 'SELECT 1'; SELECT '@@dataset_project_id'", "DECLARE q STRING DEFAULT \"SET @@dataset_project_id = 'other'\"; EXECUTE IMMEDIATE q;", "DECLARE q STRING DEFAULT 'SET @@dataset_id = \"d\"'; EXECUTE IMMEDIATE 'SELECT 1; ' || q", "EXECUTE IMMEDIATE \"SET @@dataset_project_id = 'x'\" USING 1 AS n; SELECT 2" }.Select(GoogleSqlScanner.SessionDefaults)));
        check(GoogleSqlScanner.SessionDefaults("SELECT 1 -- SET @@dataset_project_id = 'x'") == (false, false)
            && GoogleSqlScanner.SessionDefaults("SELECT 'SET @@dataset_project_id = x'") == (false, false)
            && GoogleSqlScanner.SessionDefaults("SELECT dataset_project_id FROM t") == (false, false)
            && GoogleSqlScanner.SessionDefaults("SELECT @dataset_project_id") == (false, false),
            "comments, strings, plain names and parameters never name the session's defaults");
        var noted = SqlService.DefaultsNotes((null, null, false), ("other-proj", "d", true), "varia-alpha").ToArray();
        check(noted.Length == 2 && noted[0].Contains("project other-proj", StringComparison.Ordinal) && noted[0].Contains("bill to varia-alpha", StringComparison.Ordinal)
            && noted[1].Contains("default dataset is now d", StringComparison.Ordinal)
            && !SqlService.DefaultsNotes(("p", "d", true), ("p", "d", true), "varia-alpha").Any()
            && SqlService.DefaultsNotes(("p", null, true), (null, null, false), "varia-alpha").Single().Contains("no longer sets a default project", StringComparison.Ordinal),
            "Messages says what changed in the session's defaults, and nothing when nothing changed");
    }

    static async Task SessionDefaultsAsync(Action<bool, string> check, JsonObject key)
    {
        var bq = new Bq();
        using var harness = new Harness(bq);
        await harness.ConnectAsync(key);
        var tab = Tab();

        var plain = await harness.Execute(tab, "SELECT 1");
        check(plain.Code == "ok" && plain.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha" && DefaultDatasetOf(bq.UserInserts.Last()) == "sales"
            && !bq.DefaultReads.Any(),
            $"a query that names no session default is sent with the tab's dataset and reads nothing back: {plain.Code} {Texts(plain.Result?.Messages ?? [])}");

        var set = await harness.Execute(tab, "SET @@dataset_project_id = 'other-proj'");
        check(set.Code == "ok" && set.Result?.Status == "completed" && bq.DefaultReads.Count() == 1 && SessionOf(bq.DefaultReads.Last()) == "sess-1"
            && Says(set.Result, "now resolves names in project other-proj") && Says(set.Result, "bill to varia-alpha"),
            $"a SET of the session's project is read back in the session, and Messages says so: {set.Code} {Texts(set.Result?.Messages ?? [])}");

        // Before the fix every later query was refused: the Dataset box went in the billing project.
        var after = await harness.Execute(tab, "SELECT 1");
        var sent = bq.UserInserts.Last();
        check(after.Code == "ok" && after.Result?.Status == "completed" && DefaultProjectOf(sent) is null && SessionOf(sent) == "sess-1"
            && Says(after.Result, "sent without the tab's default dataset (sales)") && Says(after.Result, "project other-proj"),
            $"the next query runs, sent without a default dataset BigQuery would refuse: {after.Code} {after.Result?.Status} {Texts(after.Result?.Messages ?? [])}");

        var dry = await harness.Call("bigquery.dryRun", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sql"] = "SELECT 1", ["sessionId"] = tab });
        check(dry.Code == "ok" && DefaultProjectOf(bq.DryRuns.Last()) is null && SessionOf(bq.DryRuns.Last()) == "sess-1",
            $"the estimate leaves out the default dataset too, so it is not refused where the query runs: {dry.Code} {dry.Message}");

        var dataset = await harness.Execute(tab, "SET @@dataset_id = 'events'");
        check(dataset.Code == "ok" && Says(dataset.Result, "default dataset is now events") && !Says(dataset.Result, "now resolves names"),
            $"a SET of the session's dataset is said apart: {Texts(dataset.Result?.Messages ?? [])}");

        var reset = await harness.Execute(tab, "SET @@dataset_project_id = NULL; SET @@dataset_id = NULL");
        var again = await harness.Execute(tab, "SELECT 1");
        check(reset.Code == "ok" && Says(reset.Result, "no longer sets a default project") && Says(reset.Result, "no longer sets a default dataset")
            && again.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha" && DefaultDatasetOf(bq.UserInserts.Last()) == "sales"
            && !Says(again.Result, "without the tab's default dataset"),
            $"once reset, the tab's dataset is sent again: {Texts(reset.Result?.Messages ?? [])} / {Texts(again.Result?.Messages ?? [])}");

        // A script that sets the project and goes on: its later statements would be refused under the tab's dataset.
        var other = Tab();
        var script = await harness.Execute(other, "SET @@dataset_project_id = 'other-proj'; SELECT 1");
        check(script.Code == "ok" && script.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) is null && Says(script.Result, "This script sets @@dataset_project_id"),
            $"a script that assigns the session's project is sent without the tab's dataset: {script.Code} {script.Result?.Status} {Texts(script.Result?.Messages ?? [])}");

        // The project set to the billing project itself: the tab's dataset is accepted, so it is still sent.
        var same = Tab();
        await harness.Execute(same, "SET @@dataset_project_id = 'varia-alpha'");
        var sameNext = await harness.Execute(same, "SELECT 1");
        check(sameNext.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha" && !Says(sameNext.Result, "Dataset box is not sent"),
            "a session project equal to the billing project keeps the tab's dataset");

        // A read that fails keeps the values read before and says the query bar may be out of date.
        var failing = Tab();
        await harness.Execute(failing, "SELECT 1");
        bq.DefaultsError = Failure("accessDenied", "Access Denied");
        var unread = await harness.Execute(failing, "SET @@dataset_id = 'events'");
        check(unread.Code == "ok" && unread.Result?.Status == "completed" && Says(unread.Result, "could not read this tab's BigQuery session defaults"),
            $"a failed read of the defaults leaves the query's own outcome alone and says so: {unread.Code} {Texts(unread.Result?.Messages ?? [])}");
        bq.DefaultsError = null;

        // Stop while the defaults are read back ends the read: the run stays registered until it is done.
        var stopping = Tab();
        await harness.Execute(stopping, "SELECT 1");
        var reading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Func<BigQueryFake.Request, bool> hangReads = request =>
        {
            if (request.Method != "POST" || !request.Url.EndsWith("/jobs", StringComparison.Ordinal)) return false;
            if (JsonNode.Parse(request.Body)?["configuration"]?["query"]?["query"]?.GetValue<string>() != BigQuerySql.SessionDefaults) return false;
            reading.TrySetResult();
            return true;
        };
        bq.AlsoHang = hangReads;
        var limit = SqlService.DefaultsReadLimit;
        SqlService.DefaultsReadLimit = TimeSpan.FromMinutes(10);
        try
        {
            var stopArgs = harness.Query(stopping, "SET @@dataset_id = 'events'");
            var stopRun = harness.Call("query.execute", stopArgs);
            var held = await Task.WhenAny(reading.Task, stopRun).WaitAsync(TimeSpan.FromSeconds(30)) == reading.Task;
            await harness.Call("query.cancel", new JsonObject { ["queryId"] = stopArgs["queryId"]!.GetValue<string>() });
            var ended = await Task.WhenAny(stopRun, Task.Delay(TimeSpan.FromSeconds(30))) == stopRun;
            var stopped = ended ? (await stopRun).Result as QueryResult : null;
            check(held && ended && stopped?.Status == "completed" && Says(stopped, "could not read this tab's BigQuery session defaults"),
                $"Stop during the read-back of the defaults ends it, keeping the query's own outcome: {held} {ended} {stopped?.Status} {Texts(stopped?.Messages ?? [])}");
            // The stopped read leaves the defaults stale: the next query reads them first (answered now) and runs.
            bq.AlsoHang = null;
            var staleReads = bq.DefaultReads.Count();
            var next = await harness.Execute(stopping, "SELECT 1");
            check(next.Code == "ok" && next.Result?.Status == "completed" && bq.DefaultReads.Count() == staleReads + 1,
                $"the tab runs again after a Stop during the read-back, reading the defaults first: {next.Code} {next.Message} {bq.DefaultReads.Count() - staleReads}");
            bq.AlsoHang = hangReads;

            // Disconnect during the read: whatever the read throws then, the run ends cleanly and frees the tab.
            var dropping = Tab();
            await harness.Execute(dropping, "SELECT 1");
            reading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var dropRun = harness.Call("query.execute", harness.Query(dropping, "SET @@dataset_id = 'events'"));
            var dropHeld = await Task.WhenAny(reading.Task, dropRun).WaitAsync(TimeSpan.FromSeconds(30)) == reading.Task;
            await harness.Call("connections.disconnect", new JsonObject { ["connectionId"] = harness.ConnectionId });
            var dropEnded = await Task.WhenAny(dropRun, Task.Delay(TimeSpan.FromSeconds(30))) == dropRun;
            var dropped = dropEnded ? await dropRun : default;
            bq.AlsoHang = null;
            await harness.ConnectAsync(key);
            var rerun = await harness.Execute(dropping, "SELECT 1");
            check(dropHeld && dropEnded && dropped.Code == "ok" && rerun.Code == "ok" && rerun.Result?.Status == "completed",
                $"a Disconnect during the read-back ends the run and the tab runs again on the next connection: {dropHeld} {dropEnded} {dropped.Code} {dropped.Message} / {rerun.Code} {rerun.Message}");
        }
        finally
        {
            bq.AlsoHang = null;
            SqlService.DefaultsReadLimit = limit;
        }

        // A run stopped after its SET of the project reached BigQuery: the next query reads the defaults first, so it is not
        // sent with a default dataset BigQuery would refuse.
        var halted = Tab();
        await harness.Execute(halted, "SELECT 1");
        bq.Polling = new(TaskCreationOptions.RunContinuationsAsynchronously);
        bq.HoldQueries = true;
        var haltArgs = harness.Query(halted, "SET @@dataset_project_id = 'other-proj'");
        var haltRun = harness.Call("query.execute", haltArgs);
        await Task.WhenAny(bq.Polling.Task, haltRun).WaitAsync(TimeSpan.FromSeconds(30));
        bq.HoldQueries = false;
        var haltedId = bq.UserInserts.Last()["jobReference"]!["jobId"]!.GetValue<string>();
        await harness.Call("query.cancel", new JsonObject { ["queryId"] = haltArgs["queryId"]!.GetValue<string>() });
        var haltResult = (await haltRun.WaitAsync(TimeSpan.FromSeconds(30))).Result as QueryResult;
        await Poll(() => bq.Cancels.Contains(haltedId));
        bq.Release(bq.Jobs[haltedId]);
        var reads = bq.DefaultReads.Count();
        var afterHalt = await harness.Execute(halted, "SELECT 1");
        check(haltResult?.Status == "cancelled" && haltResult.BigQuerySession is { DefaultProjectSet: true, DefaultProject: null }
            && afterHalt.Result?.Status == "completed" && bq.DefaultReads.Count() == reads + 1 && DefaultProjectOf(bq.UserInserts.Last()) is null
            && Says(afterHalt.Result, "now resolves names in project other-proj") && afterHalt.Result.BigQuerySession is { DefaultProject: "other-proj" },
            $"after a run stopped past its SET of the project, the next query reads the defaults first and runs: {haltResult?.Status} {afterHalt.Code} {afterHalt.Result?.Status} {Texts(afterHalt.Result?.Messages ?? [])}");

        // A SET BigQuery refuses at insert ran nothing: the defaults stay as read, with no extra read and the Dataset box sent.
        var refusedTab = Tab();
        await harness.Execute(refusedTab, "SELECT 1");
        const string typo = "SET @@dataset_project_id = 'x' oops";
        bq.Failures[typo] = Failure("invalidQuery", "Syntax error: Unexpected identifier \"oops\" at [1:32]");
        bq.FailAtInsert.Add(typo);
        var refusedRun = await harness.Execute(refusedTab, typo);
        bq.Failures.Remove(typo);
        bq.FailAtInsert.Remove(typo);
        var readsBefore = bq.DefaultReads.Count();
        var afterRefused = await harness.Execute(refusedTab, "SELECT 1");
        check(refusedRun.Result?.Status == "failed" && refusedRun.Result.BigQuerySession is { DefaultProjectSet: null }
            && afterRefused.Result?.Status == "completed" && bq.DefaultReads.Count() == readsBefore && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha"
            && !Says(afterRefused.Result, "no longer sets a default project"),
            $"a SET refused at insert leaves the session's defaults alone: {refusedRun.Result?.Status} {afterRefused.Result?.Status} {bq.DefaultReads.Count() - readsBefore} {Texts(afterRefused.Result?.Messages ?? [])}");

        // A script DONE with its error by the time the insert answers may have run its SET: the next query reads the defaults first.
        var scriptTab = Tab();
        await harness.Execute(scriptTab, "SELECT 1");
        const string failedScript = "SET @@dataset_project_id = 'other-proj'; SELECT * FROM missing";
        bq.Scripts[failedScript] = [("SET", null), ("SELECT", Failure("notFound", "Not found: Table missing"))];
        bq.FailAtInsert.Add(failedScript);
        var scriptRun = await harness.Execute(scriptTab, failedScript);
        bq.FailAtInsert.Remove(failedScript);
        var scriptReads = bq.DefaultReads.Count();
        var afterScript = await harness.Execute(scriptTab, "SELECT 1");
        check(scriptRun.Result?.Status == "failed" && afterScript.Result?.Status == "completed" && bq.DefaultReads.Count() == scriptReads + 1 && DefaultProjectOf(bq.UserInserts.Last()) is null,
            $"a script failed at insert that may have run its SET leaves the defaults to be read first: {scriptRun.Result?.Status} {afterScript.Code} {afterScript.Result?.Status} {Texts(afterScript.Result?.Messages ?? [])}");

        // Reset sets the project back even when its read-back fails: the Dataset box is no longer held back for the stale project.
        var resetTab = Tab();
        await harness.Execute(resetTab, "SELECT 1");
        bq.FailAtInsert.Add(failedScript);
        await harness.Execute(resetTab, failedScript);
        bq.FailAtInsert.Remove(failedScript);
        bq.DefaultsError = Failure("accessDenied", "Access Denied");
        var resetStale = await harness.Call("bigquery.resetSessionDefaults", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sessionId"] = resetTab });
        bq.DefaultsError = null;
        var resetDry = await harness.Call("bigquery.dryRun", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sql"] = "SELECT 1", ["sessionId"] = resetTab });
        check(resetStale.Code == "ok" && resetStale.Result is BigQuerySessionInfo { DefaultProjectSet: null } && resetDry.Code == "ok" && DefaultProjectOf(bq.DryRuns.Last()) == "varia-alpha",
            $"after Reset the stale project no longer holds back the Dataset box: {resetStale.Code} {resetStale.Message} {resetDry.Code}");
    }

    static async Task SessionInfoAsync(Action<bool, string> check, JsonObject key)
    {
        var bq = new Bq();
        bq.Scripts["CREATE TEMP TABLE t1; CREATE TEMP TABLE t2"] = [("CREATE_TABLE:t1", null), ("CREATE_TABLE_AS_SELECT:t2", null)];
        bq.Statements["DROP TABLE t1"] = "DROP_TABLE:t1";
        bq.Statements["CREATE TABLE sales.kept (n INT64)"] = "CREATE_TABLE";
        using var harness = new Harness(bq);
        await harness.ConnectAsync(key);
        var tab = Tab();

        var first = await harness.Execute(tab, "SELECT 1");
        var info = first.Result?.BigQuerySession;
        check(info is { DefaultProject: null, DefaultDataset: null, DefaultProjectSet: null, TempTableCount: 0, Transaction: "none" } && info.TempTables.Count == 0,
            $"a run in the tab's session reports the session as the query bar shows it: {System.Text.Json.JsonSerializer.Serialize(info)}");

        var created = await harness.Execute(tab, "CREATE TEMP TABLE t1; CREATE TEMP TABLE t2");
        check(created.Result?.BigQuerySession is { TempTableCount: 2 } made && made.TempTables.SequenceEqual(["t1", "t2"]),
            $"a script's temp tables are named from their DDL targets: {System.Text.Json.JsonSerializer.Serialize(created.Result?.BigQuerySession)}");
        var dropped = await harness.Execute(tab, "DROP TABLE t1");
        await harness.Execute(tab, "CREATE TABLE sales.kept (n INT64)");
        var kept = await harness.Execute(tab, "SET @@dataset_project_id = 'other-proj'");
        check(dropped.Result?.BigQuerySession is { TempTableCount: 1 } left && left.TempTables.SequenceEqual(["t2"])
            && kept.Result?.BigQuerySession is { DefaultProject: "other-proj", DefaultProjectSet: true, TempTableCount: 1 },
            $"a dropped temp table leaves the list, a permanent table never joins it, and the defaults ride along: {System.Text.Json.JsonSerializer.Serialize(kept.Result?.BigQuerySession)}");

        var busy = Tab();
        var closed = await harness.Call("bigquery.resetSessionDefaults", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sessionId"] = busy });
        check(closed.Code == "SESSION_CLOSED", $"Reset on a tab without a session answers SESSION_CLOSED: {closed.Code}");
        await harness.Execute(tab, "SET @@dataset_id = 'events'");
        var before = bq.Inserts.Count;
        var reset = await harness.Call("bigquery.resetSessionDefaults", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sessionId"] = tab });
        var sent = bq.Inserts.Skip(before).Select(body => body["configuration"]!["query"]!["query"]!.GetValue<string>()).ToArray();
        check(reset.Code == "ok" && reset.Result is BigQuerySessionInfo { DefaultProject: null, DefaultDataset: null, DefaultProjectSet: null, TempTableCount: 1 }
            && sent.SequenceEqual([BigQuerySql.ResetDefaultProject, BigQuerySql.ResetDefaultDataset, BigQuerySql.SessionDefaults])
            && bq.Inserts.Skip(before).All(body => SessionOf(body) == "sess-1"),
            $"Reset sets both defaults back in the session, one statement each, and reads them back: {reset.Code} {reset.Message} {string.Join(" | ", sent)}");
        var after = await harness.Execute(tab, "SELECT 1");
        check(after.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha", "after Reset the tab's dataset is sent again");
        before = bq.Inserts.Count;
        var nothing = await harness.Call("bigquery.resetSessionDefaults", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sessionId"] = tab });
        check(nothing.Code == "ok" && bq.Inserts.Skip(before).Select(body => body["configuration"]!["query"]!["query"]!.GetValue<string>()).SequenceEqual([BigQuerySql.ResetDefaultProject, BigQuerySql.ResetDefaultDataset, BigQuerySql.SessionDefaults]),
            "Reset with nothing read as set still sends both (a procedure may have set them unseen), then reads them back");

        // Reset failing at its second SET still records the project it did set back, so the Dataset box goes out again.
        await harness.Execute(tab, "SET @@dataset_project_id = 'other-proj'");
        bq.Failures[BigQuerySql.ResetDefaultDataset] = Failure("backendError", "BigQuery could not run the statement.");
        bq.FailAtInsert.Add(BigQuerySql.ResetDefaultDataset);
        var halfReset = await harness.Call("bigquery.resetSessionDefaults", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sessionId"] = tab });
        bq.Failures.Remove(BigQuerySql.ResetDefaultDataset);
        bq.FailAtInsert.Remove(BigQuerySql.ResetDefaultDataset);
        var afterHalf = await harness.Execute(tab, "SELECT 1");
        check(halfReset.Code != "ok" && afterHalf.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha",
            $"a Reset that fails after setting the project back sends the tab's dataset again: {halfReset.Code} {afterHalf.Result?.Status} {Texts(afterHalf.Result?.Messages ?? [])}");

        // Reset after a stopped run: the stopped job's tail holds nothing, so Reset settles it and goes on.
        bq.Polling = new(TaskCreationOptions.RunContinuationsAsynchronously);
        bq.HoldQueries = true;
        var slowArgs = harness.Query(tab, "SELECT slow");
        var slow = harness.Call("query.execute", slowArgs);
        await Task.WhenAny(bq.Polling.Task, slow).WaitAsync(TimeSpan.FromSeconds(30));
        bq.HoldQueries = false;
        var stoppedId = JobOf(bq.UserInserts.Last());
        await harness.Call("query.cancel", new JsonObject { ["queryId"] = slowArgs["queryId"]!.GetValue<string>() });
        var stoppedRun = (await slow.WaitAsync(TimeSpan.FromSeconds(30))).Result as QueryResult;
        await Poll(() => bq.Cancels.Contains(stoppedId));
        bq.Release(bq.Jobs[stoppedId]);
        var afterStop = await harness.Call("bigquery.resetSessionDefaults", new JsonObject { ["connectionId"] = harness.ConnectionId, ["sessionId"] = tab });
        check(stoppedRun?.Status == "cancelled" && afterStop.Code == "ok" && afterStop.Result is BigQuerySessionInfo { DefaultProjectSet: null },
            $"Reset after a stopped run settles the stopped job and resets: {stoppedRun?.Status} {afterStop.Code} {afterStop.Message}");

        // A session the tab let go of (closed with Leave it running) is not reported by the run that goes on in it.
        var leaving = Tab();
        await harness.Execute(leaving, "SELECT 1");
        bq.Polling = new(TaskCreationOptions.RunContinuationsAsynchronously);
        bq.HoldQueries = true;
        var leftRun = harness.Call("query.execute", harness.Query(leaving, "SELECT slow", item => item["jobKey"] = Guid.NewGuid().ToString()));
        await Task.WhenAny(bq.Polling.Task, leftRun).WaitAsync(TimeSpan.FromSeconds(30));
        bq.HoldQueries = false;
        var leftId = JobOf(bq.UserInserts.Last());
        var leftClose = await harness.Call("query.session.close", new JsonObject { ["sessionId"] = leaving, ["keepJob"] = true });
        var leftResult = (await leftRun.WaitAsync(TimeSpan.FromSeconds(30))).Result as QueryResult;
        check(leftClose.Code == "ok" && leftResult?.Status == "detached" && leftResult.BigQuerySession is null,
            $"a run left running in a closed tab's session reports no session for the tab: {leftClose.Code} {leftResult?.Status} {System.Text.Json.JsonSerializer.Serialize(leftResult?.BigQuerySession)}");
        bq.Release(bq.Jobs[leftId]);

        // Fresh each run: no session is created or used, and the result reports none.
        var fresh = Tab();
        var run = await harness.Execute(fresh, "SET @@dataset_project_id = 'other-proj'; SELECT 1", args => args["noSession"] = true);
        var body = bq.UserInserts.Last();
        check(run.Code == "ok" && run.Result?.Status == "completed" && SessionOf(body) is null && body["configuration"]!["query"]!["createSession"] is null
            && run.Result.BigQuerySession is null && !harness.BigQuery.OwnsSession(fresh) && DefaultProjectOf(body) is null,
            $"a fresh run creates no session, reports none, and still leaves out a dataset its own SET would refuse: {run.Code} {run.Result?.Status} {body.ToJsonString()}");
        var again = await harness.Execute(fresh, "SELECT 1", args => args["noSession"] = true);
        check(again.Result?.Status == "completed" && DefaultProjectOf(bq.UserInserts.Last()) == "varia-alpha" && SessionOf(bq.UserInserts.Last()) is null,
            "the next fresh run starts clean: its SET did not carry over");

        // Closing a Fresh tab whose job runs: Leave it running lets the job go on; Cancel the job cancels it.
        foreach (var cancel in new[] { false, true })
        {
            var closing = Tab();
            bq.Polling = new(TaskCreationOptions.RunContinuationsAsynchronously);
            bq.HoldQueries = true;
            var running = harness.Call("query.execute", harness.Query(closing, "SELECT slow", item => { item["jobKey"] = Guid.NewGuid().ToString(); item["noSession"] = true; }));
            await Task.WhenAny(bq.Polling.Task, running).WaitAsync(TimeSpan.FromSeconds(30));
            bq.HoldQueries = false;
            var jobId = JobOf(bq.UserInserts.Last());
            var closeFresh = await harness.Call("query.session.close", new JsonObject { ["sessionId"] = closing, [cancel ? "cancelJob" : "keepJob"] = true });
            var ended = (await running.WaitAsync(TimeSpan.FromSeconds(30))).Result as QueryResult;
            // jobs.cancel goes out in the background: wait for it, or (Leave it running) give it a moment not to.
            var cancelled = cancel ? await Poll(() => bq.Cancels.Contains(jobId)) : !await Poll(() => bq.Cancels.Contains(jobId), 1);
            check(closeFresh.Code == "ok" && cancelled && ended?.Status == (cancel ? "cancelled" : "detached"),
                $"closing a Fresh tab with {(cancel ? "Cancel the job cancels" : "Leave it running keeps")} its job: {closeFresh.Code} {closeFresh.Message} {ended?.Status} cancels {string.Join(",", bq.Cancels)}");
            if (!cancel) bq.Release(bq.Jobs[jobId]);
        }
    }
}
