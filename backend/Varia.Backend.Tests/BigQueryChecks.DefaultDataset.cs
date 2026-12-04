using System.Text.Json.Nodes;

namespace Varia.Backend.Tests;

/// <summary>
/// bigquery.setDefaultDataset offline (docs/bigquery.md, Connect and disconnect): a connect main reused for a live handle named another
/// default dataset. The handle takes the dataset and, on an Automatic connection, its location; a dataset BigQuery cannot
/// find leaves the handle as it was; none clears both; a name BigQuery refuses is refused before any request.
/// </summary>
internal static partial class BigQueryChecks
{
    static async Task DefaultDatasetAsync(Action<bool, string> check, JsonObject key)
    {
        using var harness = new Harness();
        var fake = harness.Fake;
        var (code, info, message) = await harness.Call("connections.connect", KeyConnect(key, options => options["dataset"] = "sales"));
        var id = Text(info, "id");
        var connection = harness.Service.BigQuery.Find(id);
        check(code == "ok" && connection?.Options.Dataset == "sales" && connection.Location == "EU", $"set dataset: the handle starts on sales in EU: {code} {message}");
        static string Dataset(string name, string location) => new JsonObject { ["kind"] = "bigquery#dataset", ["datasetReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["datasetId"] = name }, ["location"] = location }.ToJsonString();
        fake.On("GET", BigQueryFake.Datasets, new BigQueryFake.Reply(200, Dataset("staging", "US")));
        var set = await harness.Call("bigquery.setDefaultDataset", new JsonObject { ["connectionId"] = id, ["dataset"] = "staging" });
        check(set.Code == "ok" && Text(set.Result, "dataset") == "staging" && connection?.Options.Dataset == "staging" && connection.Location == "US"
            && connection.Options.Project == "varia-alpha" && connection.Binding.Location == "US",
            $"set dataset: the handle takes the dataset and, being Automatic, its location: {set.Code} {set.Message}");
        // A dry run on the connection's default dataset goes to that dataset's location, read with it in one snapshot.
        fake.On("POST", BigQueryFake.Jobs, _ => new BigQueryFake.Reply(200, DryRunAnswer(10)));
        var gets0 = fake.To(BigQueryFake.Datasets).Count();
        var dry = await harness.Call("bigquery.dryRun", new JsonObject { ["connectionId"] = id, ["sql"] = "SELECT 1" });
        var dryBody = JsonNode.Parse(fake.To(BigQueryFake.Jobs).Last().Body)!;
        check(dry.Code == "ok" && dryBody["jobReference"]?["location"]?.GetValue<string>() == "US"
            && dryBody["configuration"]?["query"]?["defaultDataset"]?["datasetId"]?.GetValue<string>() == "staging" && fake.To(BigQueryFake.Datasets).Count() == gets0,
            $"set dataset: a dry run follows the new default dataset and its location without a lookup: {dry.Code} {dryBody["jobReference"]?["location"]}");
        var refusal = new JsonObject { ["error"] = new JsonObject { ["code"] = 404, ["message"] = "Not found: Dataset varia-alpha:gone", ["status"] = "NOT_FOUND",
            ["errors"] = new JsonArray(new JsonObject { ["message"] = "Not found: Dataset varia-alpha:gone", ["domain"] = "global", ["reason"] = "notFound" }) } }.ToJsonString();
        fake.On("GET", BigQueryFake.Datasets, new BigQueryFake.Reply(404, refusal));
        var gone = await harness.Call("bigquery.setDefaultDataset", new JsonObject { ["connectionId"] = id, ["dataset"] = "gone" });
        check(gone.Code == "NOT_FOUND" && connection?.Options.Dataset == "staging" && connection.Location == "US",
            $"set dataset: a dataset BigQuery cannot find is refused and the handle keeps its own: {gone.Code} {gone.Message}");
        var gets = fake.To(BigQueryFake.Datasets).Count();
        var cleared = await harness.Call("bigquery.setDefaultDataset", new JsonObject { ["connectionId"] = id });
        check(cleared.Code == "ok" && Text(cleared.Result, "dataset") == "" && connection is { Options.Dataset: null, Location: null } && fake.To(BigQueryFake.Datasets).Count() == gets,
            $"set dataset: none clears the dataset and its location without asking BigQuery: {cleared.Code} {cleared.Message}");
        var bad = await harness.Call("bigquery.setDefaultDataset", new JsonObject { ["connectionId"] = id, ["dataset"] = "not a dataset" });
        var closed = await harness.Call("bigquery.setDefaultDataset", new JsonObject { ["connectionId"] = Guid.NewGuid().ToString(), ["dataset"] = "sales" });
        check(bad.Code == "INVALID_PARAMS" && closed.Code == "UNSUPPORTED_PROVIDER" && fake.To(BigQueryFake.Datasets).Count() == gets,
            $"set dataset: a name BigQuery refuses, or a handle that is not open (refused by dispatch as no BigQuery handle), is refused before any request: {bad.Code} {closed.Code}");
        var located = await harness.Call("connections.connect", KeyConnect(key, options => { options["dataset"] = "sales"; options["location"] = "us-east1"; }));
        var pinned = harness.Service.BigQuery.Find(Text(located.Result, "id"));
        var moved = await harness.Call("bigquery.setDefaultDataset", new JsonObject { ["connectionId"] = Text(located.Result, "id"), ["dataset"] = "staging" });
        check(moved.Code == "ok" && pinned?.Options.Dataset == "staging" && pinned.Location == "us-east1" && fake.To(BigQueryFake.Datasets).Count() == gets,
            $"set dataset: a location in the options stays, with no dataset lookup: {moved.Code} {moved.Message}");
        check(harness.Service.LaneOf("bigquery.setDefaultDataset") == Protocol.RequestLane.Metadata && !harness.Service.Sensitive("bigquery.setDefaultDataset"),
            "set dataset: runs on the metadata lane (its datasets.get) and carries no secret");
        Clean(check, fake, "set dataset");
    }
}
