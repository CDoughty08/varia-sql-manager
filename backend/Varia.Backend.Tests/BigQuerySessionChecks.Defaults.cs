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
    }
}
