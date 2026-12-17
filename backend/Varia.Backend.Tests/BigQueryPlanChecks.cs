using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Web;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for bigquery.jobs.plan (docs/bigquery.md, Query Plan Stages & Slot Timeline): non-duplicated partial response fields mask,
/// SendRawAsync 8 MiB byte cap, stage/step/substep/timeline bounds & truncation, Skew/Spill/Wait timing fields,
/// multi-statement SCRIPT child-job listing & child plan selection, and error mapping.
/// </summary>
internal static class BigQueryPlanChecks
{
    const string Base = "http://localhost:9050/bigquery/v2/projects/varia-emulator";

    public static async Task RunAsync(Action<bool, string> check)
    {
        ParserBoundsAndMetrics(check);
        await LiveRpcFlowAsync(check);
        await EightMiBCapAsync(check);
    }

    static void ParserBoundsAndMetrics(Action<bool, string> check)
    {
        // Verify exact non-duplicated fields mask
        var expectedMask = "jobReference,status(state,errorResult),statistics(parentJobId,numChildJobs,query(statementType,queryPlan,timeline,totalSlotMs,totalBytesProcessed,totalBytesBilled,cacheHit))";
        check(BigQueryJobPlanLimits.FieldsMask == expectedMask,
            "bigquery.jobs.plan uses the exact non-duplicated partial response fields mask");

        // Verify stage/step/substep/timeline parsing & truncation caps
        var manySubsteps = new JsonArray(Enumerable.Range(0, BigQueryJobPlanLimits.MaxSubstepsPerStep + 5).Select(i => (JsonNode)$"substep_{i}").ToArray());
        var manySteps = new JsonArray(Enumerable.Range(0, BigQueryJobPlanLimits.MaxStepsPerStage + 4).Select(i => (JsonNode)new JsonObject
        {
            ["kind"] = i == 0 ? "READ" : "COMPUTE",
            ["substeps"] = i == 0 ? manySubsteps : new JsonArray("$1 := $2")
        }).ToArray());

        var stages = new JsonArray();
        for (var s = 0; s < BigQueryJobPlanLimits.MaxStages + 3; s++)
        {
            stages.Add(new JsonObject
            {
                ["id"] = s.ToString(),
                ["name"] = $"S{s:00}: Stage {s}",
                ["status"] = "COMPLETE",
                ["slotMs"] = (s == 0 ? 12500 : 100).ToString(),
                ["waitMsAvg"] = "200",
                ["waitMsMax"] = "950",
                ["waitRatioAvg"] = 0.42,
                ["waitRatioMax"] = 0.85,
                ["readMsAvg"] = "100",
                ["readMsMax"] = "150",
                ["readRatioAvg"] = 0.15,
                ["readRatioMax"] = 0.22,
                ["computeMsAvg"] = "100",
                ["computeMsMax"] = "650",
                ["computeRatioAvg"] = 0.30,
                ["computeRatioMax"] = 0.90,
                ["writeMsAvg"] = "50",
                ["writeMsMax"] = "70",
                ["writeRatioAvg"] = 0.13,
                ["writeRatioMax"] = 0.18,
                ["recordsRead"] = "1200000",
                ["recordsWritten"] = "45000",
                ["shuffleOutputBytes"] = "10485760",
                ["shuffleOutputBytesSpilled"] = s == 0 ? "2097152" : "0",
                ["parallelInputs"] = "64",
                ["completedParallelInputs"] = "64",
                ["inputStages"] = s > 0 ? new JsonArray((s - 1).ToString()) : new JsonArray(),
                ["steps"] = s == 0 ? manySteps : new JsonArray()
            });
        }

        var timeline = new JsonArray();
        for (var t = 0; t < BigQueryJobPlanLimits.MaxTimelineSamples + 10; t++)
        {
            timeline.Add(new JsonObject
            {
                ["elapsedMs"] = (t * 500).ToString(),
                ["totalSlotMs"] = (t * 2500).ToString(),
                ["activeUnits"] = "16",
                ["pendingUnits"] = "4",
                ["completedUnits"] = t.ToString()
            });
        }

        var payload = new JsonObject
        {
            ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = "plan_cap_1", ["location"] = "US" },
            ["status"] = new JsonObject { ["state"] = "DONE" },
            ["statistics"] = new JsonObject
            {
                ["query"] = new JsonObject
                {
                    ["statementType"] = "SELECT",
                    ["totalSlotMs"] = "48000",
                    ["totalBytesProcessed"] = "52428800",
                    ["totalBytesBilled"] = "52428800",
                    ["cacheHit"] = false,
                    ["queryPlan"] = stages,
                    ["timeline"] = timeline
                }
            }
        };

        using var doc = JsonDocument.Parse(payload.ToJsonString());
        var parsed = BigQueryJobPlanParser.Parse(doc.RootElement, "varia-emulator", "plan_cap_1", "US");

        check(parsed.Stages.Count == BigQueryJobPlanLimits.MaxStages && parsed.StagesTruncated == true,
            $"plan parser enforces MaxStages ({BigQueryJobPlanLimits.MaxStages}) and sets StagesTruncated: count={parsed.Stages.Count}");
        check(parsed.Timeline.Count == BigQueryJobPlanLimits.MaxTimelineSamples && parsed.TimelineTruncated == true,
            $"plan parser enforces MaxTimelineSamples ({BigQueryJobPlanLimits.MaxTimelineSamples}) and sets TimelineTruncated: count={parsed.Timeline.Count}");

        var s0 = parsed.Stages[0];
        check(s0.Steps.Count == BigQueryJobPlanLimits.MaxStepsPerStage && s0.StepsTruncated == true,
            $"plan parser enforces MaxStepsPerStage ({BigQueryJobPlanLimits.MaxStepsPerStage}): count={s0.Steps.Count}");
        check(s0.Steps[0].Substeps.Count == BigQueryJobPlanLimits.MaxSubstepsPerStep && s0.Steps[0].SubstepsTruncated == true,
            $"plan parser enforces MaxSubstepsPerStep ({BigQueryJobPlanLimits.MaxSubstepsPerStep}): count={s0.Steps[0].Substeps.Count}");
        check(s0.SlotMs == 12500 && s0.RecordsRead == 1_200_000 && s0.RecordsWritten == 45_000
            && s0.ShuffleOutputBytes == 10_485_760 && s0.ShuffleOutputBytesSpilled == 2_097_152
            && s0.ComputeMsAvg == 100 && s0.ComputeMsMax == 650 && s0.WaitRatioAvg == 0.42 && s0.WaitRatioMax == 0.85,
            "stage metrics preserve skew (max/avg), shuffle spill, wait contention ratios, and row counts");

        // L-2: Deduplicate duplicate stage IDs and duplicate inputStages entries
        using var dupDoc = JsonDocument.Parse("""
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "plan_dup_1", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": {
            "query": {
              "statementType": "SELECT",
              "queryPlan": [
                { "id": "0", "name": "S00: First", "inputStages": [], "steps": [] },
                { "id": "0", "name": "S00: Duplicate", "inputStages": [], "steps": [] },
                { "id": "1", "name": "S01: Join", "inputStages": ["0", "0", "0"], "steps": [] }
              ],
              "timeline": []
            }
          }
        }
        """);
        var deduped = BigQueryJobPlanParser.Parse(dupDoc.RootElement, "varia-emulator", "plan_dup_1", "US");
        check(deduped.Stages.Count == 2
            && deduped.Stages[0].Name == "S00: First"
            && deduped.Stages[1].InputStages.SequenceEqual(["0"]),
            "plan parser deduplicates duplicate stage.id and stage.inputStages entries");
    }

    static async Task LiveRpcFlowAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        var seenFields = new List<string>();
        var childListings = 0;
        var strictJob = new JsonObject
        {
            ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = "q_exact", ["location"] = "US" },
            ["status"] = new JsonObject { ["state"] = "DONE" },
            ["statistics"] = new JsonObject { ["query"] = new JsonObject { ["statementType"] = "SELECT" } }
        };
        var strictResponse = strictJob;
        fake.On("GET", Base + "/jobs/q_exact", req =>
        {
            check(HttpUtility.ParseQueryString(req.Uri.Query)["location"] == "US", "statement plan requests the exact job location");
            return new(200, strictResponse.ToJsonString());
        });

        fake.On("GET", Base + "/jobs/q_single", req =>
        {
            var fields = HttpUtility.ParseQueryString(req.Uri.Query)["fields"] ?? "";
            seenFields.Add(fields);
            return new(200, """
            {
              "jobReference": { "projectId": "varia-emulator", "jobId": "q_single", "location": "US" },
              "status": { "state": "DONE" },
              "statistics": {
                "query": {
                  "statementType": "SELECT",
                  "totalSlotMs": "9400",
                  "totalBytesProcessed": "1048576",
                  "totalBytesBilled": "10485760",
                  "cacheHit": false,
                  "queryPlan": [
                    {
                      "id": "0", "name": "S00: Input", "status": "COMPLETE", "slotMs": "3200",
                      "waitRatioAvg": 0.1, "readRatioAvg": 0.5, "computeRatioAvg": 0.3, "writeRatioAvg": 0.1,
                      "recordsRead": "10000", "recordsWritten": "5000", "inputStages": [],
                      "steps": [{ "kind": "READ", "substeps": ["$1:id, $2:amount", "FROM sales.orders"] }]
                    },
                    {
                      "id": "1", "name": "S01: Aggregate", "status": "COMPLETE", "slotMs": "6200",
                      "waitRatioAvg": 0.4, "waitRatioMax": 0.75, "computeMsAvg": 100, "computeMsMax": 550,
                      "recordsRead": "5000", "recordsWritten": "120", "shuffleOutputBytes": "65536", "shuffleOutputBytesSpilled": "4096",
                      "inputStages": ["0"],
                      "steps": [{ "kind": "AGGREGATE", "substeps": ["GROUP BY $1", "$10 := SUM($2)"] }]
                    }
                  ],
                  "timeline": [
                    { "elapsedMs": "500", "totalSlotMs": "2000", "activeUnits": "8", "pendingUnits": "2", "completedUnits": "1" },
                    { "elapsedMs": "1200", "totalSlotMs": "9400", "activeUnits": "0", "pendingUnits": "0", "completedUnits": "12" }
                  ]
                }
              }
            }
            """);
        });

        // Multi-statement SCRIPT job with empty top-level queryPlan -> triggers child jobs listing
        fake.On("GET", Base + "/jobs/q_script", req =>
        {
            seenFields.Add(HttpUtility.ParseQueryString(req.Uri.Query)["fields"] ?? "");
            return new(200, """
            {
              "jobReference": { "projectId": "varia-emulator", "jobId": "q_script", "location": "US" },
              "status": { "state": "DONE" },
              "statistics": {
                "numChildJobs": "2",
                "query": { "statementType": "SCRIPT", "totalSlotMs": "15000", "totalBytesProcessed": "2097152" }
              }
            }
            """);
        });

        fake.On("GET", Base + "/jobs", req =>
        {
            childListings++;
            var parent = HttpUtility.ParseQueryString(req.Uri.Query)["parentJobId"];
            if (parent != "q_script") return new(200, "{\"kind\":\"bigquery#jobList\"}");
            return new(200, """
            {
              "kind": "bigquery#jobList",
              "jobs": [
                {
                  "jobReference": { "projectId": "varia-emulator", "jobId": "q_script_c1", "location": "US" },
                  "state": "DONE",
                  "statistics": { "creationTime": "1000", "parentJobId": "q_script", "query": { "statementType": "DECLARE" } },
                  "configuration": { "jobType": "QUERY", "query": { "query": "DECLARE cutoff DATE DEFAULT CURRENT_DATE();" } }
                },
                {
                  "jobReference": { "projectId": "varia-emulator", "jobId": "q_script_c2", "location": "US" },
                  "state": "DONE",
                  "statistics": { "creationTime": "2000", "parentJobId": "q_script", "totalSlotMs": "14800", "query": { "statementType": "SELECT", "totalBytesProcessed": "2097152" } },
                  "configuration": { "jobType": "QUERY", "query": { "query": "SELECT * FROM sales.orders WHERE dt >= cutoff" } }
                }
              ]
            }
            """);
        });

        fake.On("GET", Base + "/jobs/q_script_c2", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "q_script_c2", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": {
            "query": {
              "statementType": "SELECT",
              "totalSlotMs": "14800",
              "queryPlan": [
                { "id": "0", "name": "S00: Input", "status": "COMPLETE", "slotMs": "14800", "inputStages": [], "steps": [{ "kind": "READ", "substeps": ["FROM sales.orders"] }] }
              ],
              "timeline": [{ "elapsedMs": "800", "totalSlotMs": "14800", "activeUnits": "4", "completedUnits": "4" }]
            }
          }
        }
        """));

        fake.On("GET", Base + "/jobs/q_missing", _ => BigQueryFake.Fixture("error-not-found", 404));

        using var service = new BigQueryService(new(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])));
        var conn = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous")), CancellationToken.None);

        var single = await service.JobPlanAsync(new(conn.Id, "q_single", "US"), CancellationToken.None);
        check(single.Stages.Count == 2 && single.Stages[1].InputStages.SequenceEqual(["0"]) && single.Timeline.Count == 2 && single.TotalSlotMs == 9400,
            "bigquery.jobs.plan returns stage DAG, inputStages, steps, and timeline for single query job");
        check(seenFields.Count >= 1 && seenFields[0] == BigQueryJobPlanLimits.FieldsMask,
            "bigquery.jobs.plan sends the non-duplicated fields mask on the HTTP jobs.get query string");

        async Task<bool> Refused(BigQueryJobPlanArgs args, string code = "BACKEND_ERROR")
        {
            try { await service.JobPlanAsync(args, CancellationToken.None); }
            catch (RequestException e) when (e.Code == code) { return true; }
            return false;
        }
        var exact = new BigQueryJobPlanArgs(conn.Id, "q_exact", "US", false, "SELECT");
        check((await service.JobPlanAsync(exact with { JobId = "q_single" }, CancellationToken.None)).Stages.Count == 2,
            "own statement plan allows exact single jobs");
        check(await Refused(exact with { AllUsers = true }, "INVALID_PARAMS")
            && await Refused(exact with { Location = null }, "INVALID_PARAMS")
            && await Refused(exact with { Statement = "SCRIPT" }, "INVALID_PARAMS"), "statement plans require own scope, location and supported kind");
        check(await Refused(exact with { JobId = "q_script" }) && childListings == 0, "no child listing on a statement plan mismatch");
        foreach (var field in new[] { "projectId", "jobId", "location" })
        {
            strictResponse = strictJob.DeepClone().AsObject();
            strictResponse["jobReference"]!.AsObject().Remove(field);
            check(await Refused(exact), $"no fallback for missing {field} on a statement plan");
            strictResponse["jobReference"]![field] = "different";
            check(await Refused(exact), $"no substitution for mismatched {field} on a statement plan");
        }
        strictResponse = strictJob.DeepClone().AsObject();
        strictResponse["statistics"]!["parentJobId"] = "q_script";
        check(await Refused(exact), "statement plan refuses a child with an otherwise matching reference");
        strictResponse = strictJob.DeepClone().AsObject();
        strictResponse["statistics"]!["numChildJobs"] = "1";
        check(await Refused(exact) && childListings == 0, "statement plan refuses a parent with SELECT metadata");
        strictResponse = strictJob.DeepClone().AsObject();
        strictResponse["status"] = new JsonObject();
        check(await Refused(exact), "statement plan requires an explicit DONE state");
        strictResponse = strictJob;
        check(await Refused(exact with { Statement = "INSERT" }), "statement plan checks the exact statement type");
        check((await service.JobPlanAsync(exact, CancellationToken.None)).Stages.Count == 0, "an exact job may have no plan");

        var script = await service.JobPlanAsync(new(conn.Id, "q_script", "US"), CancellationToken.None);
        check(script.Stages.Count == 0 && script.StatementType == "SCRIPT" && script.ChildJobs is { Count: 2 } && script.ChildJobs[1].JobId == "q_script_c2",
            "bigquery.jobs.plan lists bounded child jobs via parentJobId for multi-statement SCRIPT jobs");

        var childPlan = await service.JobPlanAsync(new(conn.Id, "q_script_c2", "US"), CancellationToken.None);
        check(childPlan.Stages.Count == 1 && childPlan.Stages[0].Name == "S00: Input" && childPlan.Timeline.Count == 1,
            "bigquery.jobs.plan loads the selected child statement's query plan");

        var notFound = false;
        try { await service.JobPlanAsync(new(conn.Id, "q_missing", "US"), CancellationToken.None); }
        catch (RequestException ex) when (ex.Code == "NOT_FOUND") { notFound = true; }
        check(notFound, "bigquery.jobs.plan maps 404 to NOT_FOUND");
    }

    static async Task EightMiBCapAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        // Oversized response > 8 MiB (BigQueryJobHistory.JobBytes) must be rejected by SendRawAsync with RESULT_TOO_LARGE
        var oversizedPadding = new string('x', BigQueryJobHistory.JobBytes + 4096);
        var hugeBody = "{\"jobReference\":{\"jobId\":\"q_huge\"},\"status\":{\"state\":\"DONE\"},\"statistics\":{\"query\":{\"queryPlan\":[{\"id\":\"0\",\"name\":\"" + oversizedPadding + "\"}]}}}";
        fake.On("GET", Base + "/jobs/q_huge", _ => new(200, hugeBody));

        using var service = new BigQueryService(new(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])));
        var conn = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous")), CancellationToken.None);

        var tooLarge = false;
        try { await service.JobPlanAsync(new(conn.Id, "q_huge", "US"), CancellationToken.None); }
        catch (RequestException ex) when (ex.Code == "RESULT_TOO_LARGE") { tooLarge = true; }
        check(tooLarge, "bigquery.jobs.plan enforces the 8 MiB SendRawAsync byte cap (RESULT_TOO_LARGE)");
    }
}
