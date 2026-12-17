using System.Text.Json;
using System.Text.Json.Nodes;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Tests;

internal static partial class BigQueryChecks
{
    static async Task EstimateEvidenceAsync(Action<bool, string> check, JsonObject key)
    {
        using var harness = new Harness();
        var (_, info, _) = await harness.Call("connections.connect", KeyConnect(key));
        var id = Text(info, "id");
        var service = harness.Service.BigQuery;
        var connection = service.Find(id)!;
        var tab = Guid.NewGuid().ToString("D");
        var args = new JsonObject { ["connectionId"] = id, ["sql"] = "SELECT * FROM orders", ["sessionId"] = tab };
        var reply = JsonNode.Parse(DryRunAnswer(0))!;
        var statistics = reply["statistics"]!;
        var query = statistics["query"]!;
        query["schema"] = JsonNode.Parse("""
            {"fields":[{"name":"items","mode":"REPEATED","type":"RECORD","description":"secret",
            "fields":[{"name":"amount","type":"INTEGER","mode":"REQUIRED"},{"name":"done","type":"BOOLEAN"}]}]}
            """);
        Action? overlap = null;
        harness.Fake.On("POST", BigQueryFake.Jobs, _ =>
        {
            overlap?.Invoke();
            return new BigQueryFake.Reply(200, reply.ToJsonString());
        });
        async Task<JsonElement> Read()
        {
            var before = harness.Fake.To(BigQueryFake.Jobs).Count();
            var answer = await harness.Call("bigquery.dryRun", args);
            check(answer.Code == "ok" && harness.Fake.To(BigQueryFake.Jobs).Count() == before + 1,
                "hint evidence reuses the same single dry-run job");
            return answer.Result;
        }
        static bool Unattested(JsonElement result) =>
            !result.TryGetProperty("contextEpoch", out _) && !result.TryGetProperty("schema", out _) &&
            !result.TryGetProperty("schemaComplete", out _) && result.GetProperty("bytesProcessed").GetInt64() == 0;

        check(Unattested(await Read()), "the original request returns no editor-specific fields");
        args["hintEvidence"] = "estimate";
        var estimate = await Read();
        check(!estimate.TryGetProperty("schema", out _) && !estimate.TryGetProperty("schemaComplete", out _) &&
            estimate.GetProperty("bytesPresent").GetBoolean() && !estimate.GetProperty("inSession").GetBoolean() && !service.OwnsSession(tab),
            "an estimate-only request preserves a real zero and never creates a session");
        args["hintEvidence"] = "schema";
        var valid = await Read();
        var field = valid.GetProperty("schema")[0];
        check(valid.GetProperty("schemaComplete").GetBoolean() && Text(valid, "contextEpoch") == Text(estimate, "contextEpoch") &&
            Text(field, "name") == "items" && Text(field, "mode") == "REPEATED" && Text(field, "type") == "STRUCT" &&
            Text(field.GetProperty("fields")[0], "type") == "INT64" && Text(field.GetProperty("fields")[1], "type") == "BOOL" &&
            Text(field.GetProperty("fields")[1], "mode") == "NULLABLE" && !valid.GetRawText().Contains("secret", StringComparison.Ordinal),
            "complete nested dry-run fields have canonical types, modes, names and no provider descriptions");

        foreach (var (sql, mode, request) in new[]
        {
            ("SELECT @label", "NAMED", "schema"),
            ("SELECT ?", "POSITIONAL", "estimate"),
            ("SELECT ?", "POSITIONAL", "execute")
        })
        {
            var binding = new JsonObject { ["type"] = "STRING", ["value"] = "private-binding" };
            if (mode == "NAMED") binding["name"] = "label";
            args["sql"] = sql;
            args["parameters"] = new JsonArray(binding);
            args["hintEvidence"] = request;
            var observed = await Read();
            var submitted = JsonNode.Parse(harness.Fake.To(BigQueryFake.Jobs).Last().Body)!["configuration"]!;
            check(submitted["dryRun"]!.GetValue<bool>() && submitted["query"]!["parameterMode"]!.GetValue<string>() == mode &&
                submitted["query"]!["queryParameters"]![0]!["parameterValue"]!["value"]!.GetValue<string>() == "private-binding" &&
                Text(observed, "contextEpoch") == Text(valid, "contextEpoch") && observed.TryGetProperty("schema", out _) == (request == "schema") &&
                !observed.GetRawText().Contains("private-binding", StringComparison.Ordinal),
                "typed bindings go only to the original dry run, with independently requested parameter-free evidence");
        }
        var jobs = harness.Fake.To(BigQueryFake.Jobs).Count();
        args["parameters"]!.AsArray().Add(new JsonObject { ["name"] = "other", ["type"] = "INT64", ["value"] = "42" });
        check((await harness.Call("bigquery.dryRun", args)).Code == "INVALID_PARAMS" && harness.Fake.To(BigQueryFake.Jobs).Count() == jobs,
            "requesting editor evidence cannot bypass mixed parameter rejection");
        args.Remove("parameters");
        args["sql"] = "SELECT * FROM orders";
        args["hintEvidence"] = "schema";
        statistics.AsObject().Remove("totalBytesProcessed");
        query.AsObject().Remove("totalBytesProcessed");
        query["schema"]!["fields"]![0]!["fields"]![0]!["name"] = "bad\nname";
        var missing = await Read();
        check(!missing.GetProperty("bytesPresent").GetBoolean() && !missing.GetProperty("schemaComplete").GetBoolean() &&
            !missing.TryGetProperty("schema", out _) && missing.GetProperty("bytesProcessed").GetInt64() == 0,
            "one invalid child drops the projection but preserves the estimate and distinguishes absent bytes");
        query["totalBytesProcessed"] = "0";
        query["statementType"] = "SCRIPT";
        check(Unattested(await Read()), "script estimates cannot back a single-query hint");
        query["statementType"] = "SELECT";
        reply["status"]!["errorResult"] = new JsonObject { ["message"] = "refused" };
        check(Unattested(await Read()), "a failed job cannot contribute hints even if it reports SELECT statistics");
        reply["status"]!.AsObject().Remove("errorResult");
        args["sql"] = "SELECT 1; SELECT 2";
        check(Unattested(await Read()), "a script cannot become a single result even with a misleading statement type");
        args["sql"] = "SELECT 1".PadRight(250_001);
        check(Unattested(await Read()), "oversized text still estimates without optional evidence");
        args["sql"] = "SELECT 1";

        var session = service.Session(tab, connection);
        session.Id = "provider-secret";
        session.SetDefaults(null, null, false);
        var active = await Read();
        check(active.GetProperty("inSession").GetBoolean() && Text(active, "contextEpoch") != Text(valid, "contextEpoch") &&
            !active.GetRawText().Contains("provider-secret", StringComparison.Ordinal),
            "an existing session has its own opaque epoch without exposing the provider id");
        foreach (var change in new Action[]
        {
            () => { session.SetDefaults(null, "other", false); session.SetDefaults(null, null, false); },
            () => { session.TrackTempTable("t", "CREATE"); session.TrackTempTable("t", "DROP"); },
            () => { session.StopActive = () => { }; session.StopActive = null; },
            () => { session.Tail = new BigQueryTail("job", null, cancelled: false); session.Tail = null; },
            () => { if (session.Queue.Wait(0)) session.ReleaseMutation(); },
            () => connection.Rebind(connection.Options.Dataset, connection.Location)
        })
        {
            overlap = change;
            check(Unattested(await Read()), "a mutation entirely during an estimate invalidates it even with unchanged final defaults and session id");
        }
        overlap = null;
        await session.Queue.WaitAsync();
        try { check(Unattested(await Read()), "an estimate does not wait on or attest a queue owner's pending mutations"); }
        finally { session.Queue.Release(); }
        session.MarkDefaultsStale(true);
        check(Unattested(await Read()), "stale defaults suppress evidence");
        args.Remove("sessionId");
        var fresh = await Read();
        check(!fresh.GetProperty("inSession").GetBoolean() && Text(fresh, "contextEpoch").Length == 32,
            "Fresh each run uses its own context despite a stale tab session");
        args["sessionId"] = tab;
        session.Id = null;
        check(Unattested(await Read()), "clearing a lost session id cannot restore initial creation rights");
        service.Forget(session);
        overlap = () => service.Forget(service.Session(tab, connection));
        check(Unattested(await Read()), "even a transient session created and removed during a dry run changes the initial epoch");
        var remote = await harness.Call("bigquery.dryRun", new JsonObject
        {
            ["connectionId"] = id, ["hintEvidence"] = "schema", ["remote"] = new JsonObject { ["resultId"] = 1, ["generation"] = 1, ["kind"] = "view" }
        });
        check(remote.Code == "INVALID_PARAMS", "remote requests reject editor flags");

        static TableFieldSchema Leaf(string name = "value") => new() { Name = name, Type = "STRING" };
        static BigQueryEstimateField[]? Project(params TableFieldSchema[] fields) => BigQueryService.EstimateSchema(new TableSchema { Fields = fields });
        var nested = Leaf();
        for (var i = 1; i < BqNames.FieldDepth; i++) nested = new() { Name = "x", Type = "RECORD", Fields = [nested] };
        check(Project(nested) is not null && Project(new TableFieldSchema { Name = "x", Type = "RECORD", Fields = [nested] }) is null &&
            Project(Enumerable.Repeat(Leaf(), 1024).ToArray()) is not null && Project(Enumerable.Repeat(Leaf(), 1025).ToArray()) is null &&
            Project(Enumerable.Repeat(Leaf(new string('a', 300)), 150).ToArray()) is null, "depth, field count and escaped byte budgets are aggregate");
        check(Project(Leaf(), new TableFieldSchema { Name = "x", Type = "RECORD" }) is null &&
            Project(new TableFieldSchema { Name = "x", Type = "STRING", Fields = [Leaf()] }) is null &&
            Project(new TableFieldSchema { Name = "x", Type = "UNSUPPORTED" }) is null &&
            Project(new TableFieldSchema { Name = "x", Type = "STRING", Mode = "INVALID" }) is null,
            "invalid modes, type names and nested shapes suppress the entire projection");
        Clean(check, harness.Fake, "estimate evidence");
    }
}
