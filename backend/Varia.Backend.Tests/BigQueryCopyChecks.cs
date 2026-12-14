using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for bigquery.copyToTable (zero-requery Save Results to BigQuery Table) and bigquery.windowedProfile
/// (opt-in push-down column profiling on windowed BigQuery results).
/// </summary>
internal static class BigQueryCopyChecks
{
    const string Base = "http://localhost:9050/bigquery/v2/projects/varia-emulator";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await CopyGuardsAndWirePayloadAsync(check);
        WindowedProfileSqlChecks(check);
        await WindowedProfileRpcFlowAsync(check);
    }

    static async Task CopyGuardsAndWirePayloadAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        var insertBodies = new ConcurrentQueue<JsonNode>();
        var copyPolls = 0;

        // Source jobs: normal SELECT with anonymous temp table, SCRIPT with no destination, expired temp table job
        fake.On("GET", Base + "/jobs/job_ok", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_ok", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": { "query": { "statementType": "SELECT" } },
          "configuration": {
            "jobType": "QUERY",
            "query": {
              "destinationTable": { "projectId": "varia-emulator", "datasetId": "_anon123", "tableId": "anon_res_1" }
            }
          }
        }
        """));

        fake.On("GET", Base + "/jobs/job_script", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_script", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": { "numChildJobs": "2", "query": { "statementType": "SCRIPT" } },
          "configuration": { "jobType": "QUERY", "query": {} }
        }
        """));

        fake.On("GET", Base + "/jobs/job_expired", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_expired", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": { "query": { "statementType": "SELECT" } },
          "configuration": {
            "jobType": "QUERY",
            "query": {
              "destinationTable": { "projectId": "varia-emulator", "datasetId": "_anon123", "tableId": "expired_tbl" }
            }
          }
        }
        """));

        // Source table metadata: active vs expired (404)
        var futureExpiry = (DateTimeOffset.UtcNow.AddHours(12).ToUnixTimeMilliseconds()).ToString();
        fake.On("GET", Base + "/datasets/_anon123/tables/anon_res_1", _ => new(200,
            "{\"tableReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"_anon123\",\"tableId\":\"anon_res_1\"},\"location\":\"US\",\"numRows\":\"4200\",\"numBytes\":\"524288\",\"expirationTime\":\"" + futureExpiry + "\"}"));
        fake.On("GET", Base + "/datasets/_anon123/tables/expired_tbl", _ => BigQueryFake.Fixture("error-not-found", 404));

        // Destination datasets: US (matches), EU (mismatches), denied_ds (permission error at copy time)
        fake.On("GET", Base + "/datasets/analytics_us", _ => new(200, "{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"analytics_us\"},\"location\":\"US\"}"));
        fake.On("GET", Base + "/datasets/analytics_eu", _ => new(200, "{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"analytics_eu\"},\"location\":\"EU\"}"));
        fake.On("GET", Base + "/datasets/denied_ds", _ => new(200, "{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"denied_ds\"},\"location\":\"US\"}"));

        // Copy job insert + poll
        fake.On("POST", Base + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            insertBodies.Enqueue(body);
            var jobId = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "copy_1";
            var destDs = body["configuration"]?["copy"]?["destinationTable"]?["datasetId"]?.GetValue<string>();
            if (destDs == "denied_ds")
            {
                return new(200, new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = jobId, ["location"] = "US" },
                    ["status"] = new JsonObject
                    {
                        ["state"] = "DONE",
                        ["errorResult"] = new JsonObject
                        {
                            ["reason"] = "accessDenied",
                            ["message"] = "Access Denied: Dataset varia-emulator:denied_ds: Permission bigquery.tables.create denied"
                        }
                    }
                }.ToJsonString());
            }
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = jobId, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "RUNNING" }
            }.ToJsonString());
        });

        fake.On("GET", Base + "/jobs/varia_[^/]+", req =>
        {
            copyPolls++;
            var id = req.Url[(req.Url.LastIndexOf('/') + 1)..];
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" }
            }.ToJsonString());
        });

        using var service = new BigQueryService(new(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])))
        {
            CopyPollDelay = TimeSpan.FromMilliseconds(5)
        };
        var connInfo = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous")), CancellationToken.None);
        var conn = service.Find(connInfo.Id)!;

        // 1. Location mismatch guard (US source vs EU destination -> LOCATION_MISMATCH, zero copy jobs inserted)
        var mismatch = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_eu", "out_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "LOCATION_MISMATCH" && ex.Message.Contains("US") && ex.Message.Contains("EU")) { mismatch = true; }
        check(mismatch && insertBodies.IsEmpty, "bigquery.copyToTable blocks dataset location mismatch (US vs EU) before inserting any copy job");

        // 2. Expired temp table guard -> REMOTE_EXPIRED
        var expired = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_us", "out_tbl"), "WRITE_EMPTY", JobId: "job_expired", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "REMOTE_EXPIRED") { expired = true; }
        check(expired, "bigquery.copyToTable rejects expired anonymous destination tables with REMOTE_EXPIRED");

        // 3. SCRIPT job without single destination table -> INVALID_PARAMS
        var scriptRejected = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_us", "out_tbl"), "WRITE_EMPTY", JobId: "job_script", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && ex.Message.Contains("SCRIPT", StringComparison.OrdinalIgnoreCase)) { scriptRejected = true; }
        check(scriptRejected, "bigquery.copyToTable rejects SCRIPT jobs without a single destination table");

        // 4. Successful WRITE_TRUNCATE copy job wire payload & poll completion
        var copied = await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_us", "saved_orders"), "WRITE_TRUNCATE", JobId: "job_ok", Location: "US"), CancellationToken.None);
        var hasBody = insertBodies.TryDequeue(out var wireBody);
        var copyCfg = wireBody?["configuration"]?["copy"];
        check(hasBody
            && copyCfg?["sourceTable"]?["datasetId"]?.GetValue<string>() == "_anon123"
            && copyCfg?["sourceTable"]?["tableId"]?.GetValue<string>() == "anon_res_1"
            && copyCfg?["destinationTable"]?["datasetId"]?.GetValue<string>() == "analytics_us"
            && copyCfg?["destinationTable"]?["tableId"]?.GetValue<string>() == "saved_orders"
            && copyCfg?["writeDisposition"]?.GetValue<string>() == "WRITE_TRUNCATE"
            && copyCfg?["createDisposition"]?.GetValue<string>() == "CREATE_IF_NEEDED"
            && wireBody?["configuration"]?["labels"]?["varia_client"]?.GetValue<string>() == "varia",
            "bigquery.copyToTable sends exact configuration.copy WRITE_TRUNCATE wire payload with varia_client label");
        check(copied.RowsCopied == 4200 && copied.BytesCopied == 524288 && copied.WriteDisposition == "WRITE_TRUNCATE" && copyPolls >= 1,
            "bigquery.copyToTable polls until DONE and returns copied rows/bytes metadata");

        // 5. Permission error mapping (bigquery.tables.create / bigquery.tables.updateData)
        var denied = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "denied_ds", "blocked_tbl"), "WRITE_APPEND", JobId: "job_ok", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "PERMISSION_DENIED"
            && ex.Message.Contains("bigquery.tables.create", StringComparison.OrdinalIgnoreCase)
            && ex.Message.Contains("bigquery.tables.updateData", StringComparison.OrdinalIgnoreCase))
        {
            denied = true;
        }
        check(denied, "bigquery.copyToTable maps BigQuery accessDenied errors to clear PERMISSION_DENIED naming bigquery.tables.create and bigquery.tables.updateData");
    }

    static void WindowedProfileSqlChecks(Action<bool, string> check)
    {
        var table = new TableReference { ProjectId = "varia-emulator", DatasetId = "_anon123", TableId = "anon_res_1" };
        var fields = new List<BigQueryField>
        {
            new() { Name = "order_id", Kind = BigQueryKind.Int64 },
            new() { Name = "tags", Kind = BigQueryKind.String, Repeated = true }, // ARRAY
            new() { Name = "payload", Kind = BigQueryKind.Struct },             // STRUCT
            new() { Name = "meta_json", Kind = BigQueryKind.Json },             // JSON
            new() { Name = "region_geo", Kind = BigQueryKind.Geography },       // GEOGRAPHY
            new() { Name = "customer name", Kind = BigQueryKind.String }        // flexible name
        };

        var sql = BigQueryWindowedProfileSql.Build(table, fields, [0, 1, 2, 3, 4, 5], out var skipped);
        check(skipped.SequenceEqual(["tags", "payload", "meta_json", "region_geo"]),
            "windowedProfile identifies ARRAY, STRUCT, JSON, and GEOGRAPHY in skippedStatsColumns: " + string.Join(", ", skipped));
        check(sql.Contains("COUNTIF(`order_id` IS NULL) AS n_0", StringComparison.Ordinal)
            && sql.Contains("APPROX_COUNT_DISTINCT(`order_id`) AS d_0", StringComparison.Ordinal)
            && sql.Contains("CAST(MIN(`order_id`) AS STRING) AS lo_0", StringComparison.Ordinal)
            && sql.Contains("CAST(MAX(`order_id`) AS STRING) AS hi_0", StringComparison.Ordinal)
            && sql.Contains("COUNTIF(`customer name` IS NULL) AS n_5", StringComparison.Ordinal)
            && sql.Contains("FROM `varia-emulator`.`_anon123`.`anon_res_1`", StringComparison.Ordinal),
            "windowedProfile quotes all identifiers via BqNames and generates MIN/MAX/APPROX_COUNT_DISTINCT for orderable columns");
        check(sql.Contains("COUNTIF(`tags` IS NULL) AS n_1", StringComparison.Ordinal)
            && sql.Contains("COUNTIF(`payload` IS NULL) AS n_2", StringComparison.Ordinal)
            && sql.Contains("COUNTIF(`meta_json` IS NULL) AS n_3", StringComparison.Ordinal)
            && sql.Contains("COUNTIF(`region_geo` IS NULL) AS n_4", StringComparison.Ordinal)
            && !sql.Contains("MIN(`tags`)", StringComparison.Ordinal)
            && !sql.Contains("MIN(`payload`)", StringComparison.Ordinal)
            && !sql.Contains("MIN(`meta_json`)", StringComparison.Ordinal)
            && !sql.Contains("MIN(`region_geo`)", StringComparison.Ordinal)
            && !sql.Contains("APPROX_COUNT_DISTINCT(`tags`)", StringComparison.Ordinal)
            && !sql.Contains("APPROX_COUNT_DISTINCT(`payload`)", StringComparison.Ordinal)
            && !sql.Contains("APPROX_COUNT_DISTINCT(`meta_json`)", StringComparison.Ordinal)
            && !sql.Contains("APPROX_COUNT_DISTINCT(`region_geo`)", StringComparison.Ordinal),
            "windowedProfile emits COUNTIF(col IS NULL) ONLY on ARRAY/STRUCT/JSON/GEOGRAPHY columns (never MIN/MAX/APPROX_COUNT_DISTINCT)");

        // Enforce limits.profile.maxColumns (32) cap
        var fortyFields = Enumerable.Range(0, 40).Select(i => new BigQueryField { Name = $"c{i}", Kind = BigQueryKind.Int64 }).ToList();
        var capRefused = false;
        try { BigQueryWindowedProfileSql.Build(table, fortyFields, [.. Enumerable.Range(0, 33)], out _); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { capRefused = true; }
        check(capRefused, "windowedProfile refuses > 32 columns (limits.profile.maxColumns)");

        // Hostile identifier rejected by BqNames
        var hostileRefused = false;
        try { BigQueryWindowedProfileSql.Build(table, [new() { Name = "a`; DROP TABLE x;--", Kind = BigQueryKind.String }], [0], out _); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { hostileRefused = true; }
        check(hostileRefused, "windowedProfile rejects hostile column names via BqNames");
    }

    static async Task WindowedProfileRpcFlowAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        var executedJobs = 0;
        var futureExpiry = (DateTimeOffset.UtcNow.AddHours(6).ToUnixTimeMilliseconds()).ToString();
        fake.On("GET", Base + "/datasets/_anon123/tables/prof_tbl", _ => new(200,
            "{\"tableReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"_anon123\",\"tableId\":\"prof_tbl\"},\"location\":\"US\",\"expirationTime\":\"" + futureExpiry + "\"}"));

        fake.On("POST", Base + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            var isDryRun = body["configuration"]?["dryRun"]?.GetValue<bool>() == true;
            if (!isDryRun) executedJobs++;
            var id = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "prof_job_1";
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "2097152",
                    ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "2097152", ["totalBytesBilled"] = "10485760" }
                }
            }.ToJsonString());
        });

        fake.On("GET", Base + "/queries/[^/]+", _ => new(200, """
        {
          "jobComplete": true,
          "totalRows": "1",
          "rows": [
            { "f": [ { "v": "1000" }, { "v": "12" }, { "v": "850" }, { "v": "1" }, { "v": "9999" }, { "v": "5" } ] }
          ]
        }
        """));

        fake.On("GET", Base + "/jobs/[^/]+", req =>
        {
            var id = req.Url[(req.Url.LastIndexOf('/') + 1)..];
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "2097152",
                    ["query"] = new JsonObject { ["totalBytesProcessed"] = "2097152", ["totalBytesBilled"] = "10485760" }
                }
            }.ToJsonString());
        });

        using var service = new BigQueryService(new(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])));
        var connInfo = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous")), CancellationToken.None);
        var conn = service.Find(connInfo.Id)!;
        var table = new TableReference { ProjectId = "varia-emulator", DatasetId = "_anon123", TableId = "prof_tbl" };
        var fields = new List<BigQueryField>
        {
            new() { Name = "id", Kind = BigQueryKind.Int64 },
            new() { Name = "meta", Kind = BigQueryKind.Json }
        };

        // Step 1: dryRun = true (free estimate, 0 real query jobs executed)
        var est = await service.WindowedProfileAsync(conn, table, "US", fields, 1000, new(connInfo.Id, 1, 1, DryRun: true), CancellationToken.None);
        check(est.DryRun && est.ProfiledColumns == 2 && est.SkippedColumns == 0 && est.SkippedStatsColumns.SequenceEqual(["meta"]) && est.Columns is null && executedJobs == 0,
            "windowedProfile dryRun returns estimate, skippedStatsColumns, and runs zero real query jobs");

        // Step 2: dryRun = false (executes push-down aggregate query and parses 1-row stats)
        var res = await service.WindowedProfileAsync(conn, table, "US", fields, 1000, new(connInfo.Id, 1, 1, DryRun: false), CancellationToken.None);
        check(!res.DryRun && executedJobs == 1 && res.TotalRows == 1000 && res.BytesProcessed == 2_097_152 && res.BytesBilled == 10_485_760
            && res.Columns is { Count: 2 }
            && res.Columns[0] is { Name: "id", NullCount: 12, NonNullCount: 988, DistinctApprox: 850, Min: "1", Max: "9999", StatsSkippedReason: null }
            && res.Columns[1] is { Name: "meta", NullCount: 5, NonNullCount: 995, DistinctApprox: null, Min: null, Max: null }
            && res.Columns[1].StatsSkippedReason!.Contains("JSON"),
            "windowedProfile executes push-down query and returns scalar stats + complex-column null-only stats");
    }
}
