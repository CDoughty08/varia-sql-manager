using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.BigQuery;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for bigquery.copyToTable (zero-requery Save Results to BigQuery Table) and bigquery.windowedProfile
/// (opt-in push-down column profiling on windowed BigQuery results), including SqlService.DispatchAsync integration.
/// </summary>
internal static class BigQueryCopyChecks
{
    const string Base = "http://localhost:9050/bigquery/v2/projects/varia-emulator";
    static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };

    public static async Task RunAsync(Action<bool, string> check)
    {
        await CopyGuardsAndWirePayloadAsync(check);
        WindowedProfileSqlChecks(check);
        await WindowedProfileRpcFlowAsync(check);
        await DispatchIntegrationChecksAsync(check);
        await ProtocolHostCopyTimeoutCheckAsync(check);
    }

    static string ExtractCancelJobId(string url)
    {
        var pathOnly = url.Split('?')[0];
        var withoutCancel = pathOnly.EndsWith("/cancel", StringComparison.Ordinal) ? pathOnly[..^"/cancel".Length] : pathOnly;
        return withoutCancel[(withoutCancel.LastIndexOf('/') + 1)..];
    }

    static async Task CopyGuardsAndWirePayloadAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        var insertBodies = new ConcurrentQueue<JsonNode>();
        var copyPolls = 0;
        var seenPollUrls = new ConcurrentQueue<string>();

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

        fake.On("GET", Base + "/jobs/job_running", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_running", "location": "US" },
          "status": { "state": "RUNNING" },
          "statistics": { "query": { "statementType": "SELECT" } },
          "configuration": { "jobType": "QUERY", "query": { "destinationTable": { "projectId": "varia-emulator", "datasetId": "_anon123", "tableId": "anon_res_1" } } }
        }
        """));

        fake.On("GET", Base + "/jobs/job_failed", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_failed", "location": "US" },
          "status": { "state": "DONE", "errorResult": { "reason": "invalidQuery", "message": "Syntax error" } },
          "statistics": { "query": { "statementType": "SELECT" } },
          "configuration": { "jobType": "QUERY", "query": { "destinationTable": { "projectId": "varia-emulator", "datasetId": "_anon123", "tableId": "anon_res_1" } } }
        }
        """));

        fake.On("GET", Base + "/jobs/job_children", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_children", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": { "numChildJobs": "3", "query": {} },
          "configuration": { "jobType": "QUERY", "query": { "destinationTable": { "projectId": "varia-emulator", "datasetId": "_anon123", "tableId": "anon_res_1" } } }
        }
        """));

        // Source table metadata: active vs expired (404)
        var futureExpiry = (DateTimeOffset.UtcNow.AddHours(12).ToUnixTimeMilliseconds()).ToString();
        fake.On("GET", Base + "/datasets/_anon123/tables/anon_res_1", _ => new(200,
            "{\"tableReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"_anon123\",\"tableId\":\"anon_res_1\"},\"location\":\"US\",\"numRows\":\"4200\",\"numBytes\":\"524288\",\"expirationTime\":\"" + futureExpiry + "\"}"));
        fake.On("GET", Base + "/datasets/_anon123/tables/expired_tbl", _ => BigQueryFake.Fixture("error-not-found", 404));

        // Destination datasets: US (matches), EU (mismatches), denied_ds, vpc_ds, cancel_ds, slow_ds, flaky_ds
        foreach (var (ds, loc) in new[] { ("analytics_us", "US"), ("analytics_eu", "EU"), ("denied_ds", "US"), ("vpc_ds", "US"), ("cancel_ds", "US"), ("slow_ds", "US"), ("flaky_ds", "US") })
            fake.On("GET", Base + $"/datasets/{ds}", _ => new(200, $"{{\"datasetReference\":{{\"projectId\":\"varia-emulator\",\"datasetId\":\"{ds}\"}},\"location\":\"{loc}\"}}"));

        var cancelUrls = new ConcurrentQueue<string>();
        var cancelSignals = new ConcurrentDictionary<string, TaskCompletionSource<string>>();
        TaskCompletionSource<string> CancelWaiter(string id) =>
            cancelSignals.GetOrAdd(id, _ => new(TaskCreationOptions.RunContinuationsAsynchronously));
        fake.On("POST", Base + "/jobs/[^/]+/cancel", req =>
        {
            cancelUrls.Enqueue(req.Url);
            CancelWaiter(ExtractCancelJobId(req.Url)).TrySetResult(req.Url);
            return new(200, "{\"kind\":\"bigquery#jobCancelResponse\"}");
        });

        string? lastFlakyJobId = null;
        string? lastSlowJobId = null;
        string? job11a = null;
        string? job11b = null;
        // Copy job insert + poll
        fake.On("POST", Base + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            insertBodies.Enqueue(body);
            var jobId = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "copy_1";
            var destDs = body["configuration"]?["copy"]?["destinationTable"]?["datasetId"]?.GetValue<string>();
            var destTbl = body["configuration"]?["copy"]?["destinationTable"]?["tableId"]?.GetValue<string>();
            if (destDs == "flaky_ds")
            {
                lastFlakyJobId = jobId;
                return new(500, "{\"error\":{\"code\":500,\"message\":\"Backend Error\",\"errors\":[{\"reason\":\"backendError\",\"message\":\"Backend Error\"}]}}");
            }
            if (destDs == "slow_ds") lastSlowJobId = jobId;
            if (destTbl == "deadline_tbl") job11a = jobId;
            if (destTbl == "cancelled_tbl") job11b = jobId;
            if (destTbl == "taken_tbl")
            {
                return new(200, new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = jobId, ["location"] = "US" },
                    ["status"] = new JsonObject
                    {
                        ["state"] = "DONE",
                        ["errorResult"] = new JsonObject { ["reason"] = "duplicate", ["message"] = "Already Exists: Table varia-emulator:analytics_us.taken_tbl" }
                    }
                }.ToJsonString());
            }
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
            if (destDs == "vpc_ds")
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
                            ["message"] = "VPC Service Controls: Request is prohibited by organization's policy. vpcServiceControlsUniqueIdentifier: vpc-copy-42"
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

        var holdRunning = false;
        var cancelPollStarted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        fake.On("GET", Base + "/jobs/varia_[^/]+", req =>
        {
            var pathOnly = req.Url.Split('?')[0];
            var id = pathOnly[(pathOnly.LastIndexOf('/') + 1)..];
            if (id == lastFlakyJobId)
                return new(403, "{\"error\":{\"code\":403,\"message\":\"Lookup denied\",\"errors\":[{\"reason\":\"accessDenied\",\"message\":\"Lookup denied\"}]}}");
            copyPolls++;
            seenPollUrls.Enqueue(req.Uri.Query);
            if (holdRunning) cancelPollStarted.TrySetResult(true);
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = holdRunning || id == lastSlowJobId ? "RUNNING" : "DONE" }
            }.ToJsonString());
        });

        using var service = new BigQueryService(new(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])))
        {
            CopyPollDelay = TimeSpan.FromMilliseconds(5),
            CopyPollMaxDelay = TimeSpan.FromMilliseconds(20),
            RetryDelay = TimeSpan.FromMilliseconds(1)
        };
        var connInfo = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous")), CancellationToken.None);
        var conn = service.Find(connInfo.Id)!;

        // 0. Parity with Zod: reject JobId paired with Generation (must specify either resultId+generation or jobId alone)
        var jobWithGenRejected = false;
        try
        {
            BigQueryService.CheckCopyArgs(new(connInfo.Id, new("varia-emulator", "analytics_us", "out_tbl"), "WRITE_EMPTY", Generation: 1, JobId: "job_ok"));
        }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { jobWithGenRejected = true; }
        check(jobWithGenRejected, "bigquery.copyToTable CheckCopyArgs rejects JobId paired with Generation");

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

        // 4. Successful WRITE_TRUNCATE copy job wire payload, poll fields mask, & completion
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
        check(copied.RowsCopied == 4200 && copied.BytesCopied == 524288 && copied.WriteDisposition == "WRITE_TRUNCATE"
            && copyPolls >= 1 && seenPollUrls.Any(u => u.Contains("fields=status%2CjobReference", StringComparison.OrdinalIgnoreCase) || u.Contains("fields=status,jobReference", StringComparison.OrdinalIgnoreCase)),
            "bigquery.copyToTable polls with fields=status,jobReference until DONE and returns copied rows/bytes metadata");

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

        // 5b. A table that is already there: the message names the dialog's choices, not the API's values
        var taken = "";
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_us", "taken_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) { taken = ex.Message; }
        check(taken.Contains("already exists", StringComparison.Ordinal) && taken.Contains("Append rows to table", StringComparison.Ordinal)
            && taken.Contains("Overwrite table", StringComparison.Ordinal) && !taken.Contains("WRITE_", StringComparison.Ordinal),
            $"bigquery.copyToTable names the dialog's own choices when the destination table already exists [got {taken}]");

        // 6. Read-Only tab enforcement uses args.ReadOnly (not connection.Options.ReadOnly so unlocked tabs can save!)
        var roInfo = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous"), ReadOnly: true), CancellationToken.None);
        var roConn = service.Find(roInfo.Id)!;
        var callsBeforeRo = fake.Seen.Count;
        var roBlocked = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_us", "blocked_ro"), "WRITE_EMPTY", JobId: "job_ok", Location: "US", ReadOnly: true), CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "READ_ONLY_VIOLATION") { roBlocked = true; }
        check(roBlocked && fake.Seen.Count == callsBeforeRo,
            "bigquery.copyToTable rejects ReadOnly=true tabs with READ_ONLY_VIOLATION before calling BigQuery");

        var unlockedSaved = await service.CopyToTableAsync(roConn, null, "US", new(roInfo.Id, new("varia-emulator", "analytics_us", "unlocked_ok"), "WRITE_EMPTY", JobId: "job_ok", Location: "US", ReadOnly: false), CancellationToken.None);
        check(unlockedSaved.Destination.Table == "unlocked_ok",
            "bigquery.copyToTable allows an explicitly unlocked tab (ReadOnly=false) on a default-Read-Only connection");

        // 7. Reject non-DONE, errored, and numChildJobs > 0 source jobs
        foreach (var (jid, label) in new[] { ("job_running", "RUNNING"), ("job_failed", "errored"), ("job_children", "numChildJobs > 0") })
        {
            var rejected = false;
            try
            {
                await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "analytics_us", "out_tbl"), "WRITE_EMPTY", JobId: jid, Location: "US"), CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejected = true; }
            check(rejected, $"bigquery.copyToTable rejects {label} source job ({jid}) with INVALID_PARAMS");
        }

        // 8. VPC Service Controls refusal must NOT add permission advice
        var vpcPreserved = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "vpc_ds", "blocked_vpc"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) when (BigQueryErrors.IsPerimeter(ex)
            && ex.Message.Contains("vpc-copy-42", StringComparison.Ordinal)
            && !ex.Message.Contains("bigquery.tables.create", StringComparison.OrdinalIgnoreCase))
        {
            vpcPreserved = true;
        }
        check(vpcPreserved, "bigquery.copyToTable preserves VPC Service Controls refusal without adding permission advice");

        // 9. Must Fix 3a: Slow copy still RUNNING when poll budget expires -> TIMEOUT naming copyJobId and ZERO jobs.cancel!
        service.CopyDeadlineMargin = TimeSpan.FromMilliseconds(500);
        var cancelsBeforeSlow = cancelUrls.Count;
        var slowTimedOutWithJobId = false;
        string? slowErrorDetail = null;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "slow_ds", "slow_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"),
                CancellationToken.None, remaining: TimeSpan.FromSeconds(2), isDeadlineCancel: () => false);
        }
        catch (RequestException ex)
        {
            slowErrorDetail = $"{ex.Code}: {ex.Message}";
            slowTimedOutWithJobId = ex.Code == "TIMEOUT"
                && lastSlowJobId is not null
                && ex.Message.Contains(lastSlowJobId, StringComparison.Ordinal)
                && ex.Message.Contains("Job History", StringComparison.OrdinalIgnoreCase);
        }
        check(slowTimedOutWithJobId && cancelUrls.Count == cancelsBeforeSlow,
            $"bigquery.copyToTable returns TIMEOUT naming copyJobId when poll budget runs out and sends ZERO jobs.cancel [{slowErrorDetail ?? "no exception"}]");

        // 9b. Nit 5: Budget floor check BEFORE InsertJobAsync -> TIMEOUT saying no copy job was created, ZERO POST /jobs!
        var insertsBeforeFloor = insertBodies.Count;
        var floorRejected = false;
        string? floorErrorDetail = null;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "slow_ds", "floor_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"),
                CancellationToken.None, remaining: TimeSpan.FromMilliseconds(5), isDeadlineCancel: () => false);
        }
        catch (RequestException ex)
        {
            floorErrorDetail = $"{ex.Code}: {ex.Message}";
            floorRejected = ex.Code == "TIMEOUT"
                && ex.Message.Contains("No copy job was created", StringComparison.OrdinalIgnoreCase);
        }
        check(floorRejected && insertBodies.Count == insertsBeforeFloor,
            $"bigquery.copyToTable enforces budget floor before InsertJobAsync (no copy job created; safe to retry) [{floorErrorDetail ?? "no exception"}]");

        // 10. Must Fix 3b: 5xx on insert (BigQueryJobMayExist) -> error message names copyJobId & warns to check Job History!
        var ambiguousHasJobId = false;
        try
        {
            await service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "flaky_ds", "flaky_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"), CancellationToken.None);
        }
        catch (RequestException ex) when (lastFlakyJobId is not null
            && ex.Message.Contains(lastFlakyJobId, StringComparison.Ordinal)
            && ex.Message.Contains("Job History", StringComparison.OrdinalIgnoreCase))
        {
            ambiguousHasJobId = true;
        }
        check(ambiguousHasJobId, "bigquery.copyToTable names copyJobId and warns to check Job History on ambiguous 5xx insert (BigQueryJobMayExist)");

        // 11a & 11b. SF5: Capture each job ID separately (job11a vs job11b); verify after 11b's cancel round-trip
        // settles that NO cancel URL names job11a (or lastSlowJobId) and 11b's signalled cancel URL names job11b.
        holdRunning = true;
        cancelPollStarted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var deadlineCts = new CancellationTokenSource();
        var deadlineTask = service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "cancel_ds", "deadline_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"),
            deadlineCts.Token, isDeadlineCancel: () => true);
        var deadlinePollStarted = await Task.WhenAny(cancelPollStarted.Task, Task.Delay(30_000)) == cancelPollStarted.Task;
        deadlineCts.Cancel();
        var deadlineTimedOut = false;
        try
        {
            await deadlineTask;
        }
        catch (RequestException ex) when (ex.Code == "TIMEOUT"
            && job11a is not null
            && ex.Message.Contains(job11a, StringComparison.Ordinal)
            && ex.Message.Contains("Job History", StringComparison.OrdinalIgnoreCase))
        {
            deadlineTimedOut = true;
        }

        // 11b: Explicit user cancellation (isDeadlineCancel: () => false) invokes jobs.cancel for job11b and throws OperationCanceledException
        cancelPollStarted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var copyCts = new CancellationTokenSource();
        var copyTask = service.CopyToTableAsync(conn, null, "US", new(connInfo.Id, new("varia-emulator", "cancel_ds", "cancelled_tbl"), "WRITE_EMPTY", JobId: "job_ok", Location: "US"),
            copyCts.Token, isDeadlineCancel: () => false);
        var pollStarted = await Task.WhenAny(cancelPollStarted.Task, Task.Delay(30_000)) == cancelPollStarted.Task;
        copyCts.Cancel();
        var copyCancelled = false;
        try
        {
            await copyTask;
        }
        catch (OperationCanceledException) { copyCancelled = true; }
        var cancelWaiter11b = job11b is not null ? CancelWaiter(job11b).Task : Task.FromResult("");
        var cancelHit = job11b is not null && await Task.WhenAny(cancelWaiter11b, Task.Delay(30_000)) == cancelWaiter11b;
        var cancelUrl11b = cancelHit ? await cancelWaiter11b : "";
        var allCancelUrls = cancelUrls.ToArray();
        var no11aCancel = job11a is not null && !allCancelUrls.Any(u => u.Contains(job11a, StringComparison.Ordinal));
        var noSlowCancel = lastSlowJobId is not null && !allCancelUrls.Any(u => u.Contains(lastSlowJobId, StringComparison.Ordinal));
        check(deadlinePollStarted && deadlineTimedOut && no11aCancel && noSlowCancel,
            "bigquery.copyToTable deadline cancellation (isDeadlineCancel=true) throws TIMEOUT naming job11a and never posts jobs.cancel for job11a or slow job");
        check(pollStarted && copyCancelled && cancelHit && job11b is not null && job11a != job11b && cancelUrl11b.Contains(job11b, StringComparison.Ordinal),
            "bigquery.copyToTable explicit user cancellation (isDeadlineCancel=false) cancels job11b via jobs.cancel and throws OperationCanceledException");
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
            new() { Name = "customer name", Kind = BigQueryKind.String },       // flexible name
            new() { Name = "raw_bytes", Kind = BigQueryKind.Bytes }             // BYTES -> TO_HEX
        };

        var sql = BigQueryWindowedProfileSql.Build(table, fields, [0, 1, 2, 3, 4, 5, 6], out var skipped);
        check(skipped.SequenceEqual(["tags", "payload", "meta_json", "region_geo"]),
            "windowedProfile identifies ARRAY, STRUCT, JSON, and GEOGRAPHY in skippedStatsColumns: " + string.Join(", ", skipped));
        check(sql.Contains("COUNTIF(`order_id` IS NULL) AS n_0", StringComparison.Ordinal)
            && sql.Contains("APPROX_COUNT_DISTINCT(`order_id`) AS d_0", StringComparison.Ordinal)
            && sql.Contains("SUBSTR(CAST(MIN(`order_id`) AS STRING), 1, 257) AS lo_0", StringComparison.Ordinal)
            && sql.Contains("SUBSTR(CAST(MAX(`order_id`) AS STRING), 1, 257) AS hi_0", StringComparison.Ordinal)
            && sql.Contains("COUNTIF(`customer name` IS NULL) AS n_5", StringComparison.Ordinal)
            && sql.Contains("SUBSTR(TO_HEX(MIN(`raw_bytes`)), 1, 514) AS lo_6", StringComparison.Ordinal)
            && sql.Contains("SUBSTR(TO_HEX(MAX(`raw_bytes`)), 1, 514) AS hi_6", StringComparison.Ordinal)
            && !sql.Contains("CAST(MIN(`raw_bytes`) AS STRING)", StringComparison.Ordinal)
            && sql.Contains("FROM `varia-emulator`.`_anon123`.`anon_res_1`", StringComparison.Ordinal),
            "windowedProfile quotes all identifiers via BqNames, clips MIN/MAX in SQL (257 chars / 514 hex), and generates stats for orderable columns");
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
        var tablesGetCalls = 0;
        long? seenMaxBytesBilled = null;
        var failWithCostCap = false;
        var holdProfilePoll = false;
        var failQueryResults503 = false;
        TaskCompletionSource<bool>? profilePollSeen = null;
        string? lastProfileJobId = null;
        var profileCancelSignals = new ConcurrentDictionary<string, TaskCompletionSource<string>>();
        TaskCompletionSource<string> ProfileCancelWaiter(string id) =>
            profileCancelSignals.GetOrAdd(id, _ => new(TaskCreationOptions.RunContinuationsAsynchronously));
        var futureExpiry = (DateTimeOffset.UtcNow.AddHours(6).ToUnixTimeMilliseconds()).ToString();
        fake.On("GET", Base + "/datasets/_anon123/tables/prof_tbl", _ =>
        {
            tablesGetCalls++;
            return new(200,
                "{\"tableReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"_anon123\",\"tableId\":\"prof_tbl\"},\"location\":\"US\",\"expirationTime\":\"" + futureExpiry + "\"}");
        });

        fake.On("POST", Base + "/jobs/[^/]+/cancel", req =>
        {
            var id = ExtractCancelJobId(req.Url);
            ProfileCancelWaiter(id).TrySetResult(req.Url);
            return new(200, new JsonObject
            {
                ["kind"] = "bigquery#jobCancelResponse",
                ["job"] = new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                    ["status"] = new JsonObject { ["state"] = "DONE" },
                    ["statistics"] = new JsonObject
                    {
                        ["totalBytesProcessed"] = "2097152",
                        ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "2097152", ["totalBytesBilled"] = "10485760", ["cacheHit"] = false }
                    }
                }
            }.ToJsonString());
        });

        fake.On("POST", Base + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            var isDryRun = body["configuration"]?["dryRun"]?.GetValue<bool>() == true;
            var id = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "prof_job_1";
            if (!isDryRun)
            {
                executedJobs++;
                lastProfileJobId = id;
                var capNode = body["configuration"]?["query"]?["maximumBytesBilled"];
                seenMaxBytesBilled = capNode is null ? null : long.Parse(capNode.ToString());
            }
            if (!isDryRun && failWithCostCap)
            {
                return new(200, new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                    ["status"] = new JsonObject
                    {
                        ["state"] = "DONE",
                        ["errorResult"] = new JsonObject
                        {
                            ["reason"] = "bytesBilledLimitExceeded",
                            ["message"] = "Query exceeded limit for bytes billed: 50000000."
                        }
                    }
                }.ToJsonString());
            }
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "2097152",
                    ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "2097152", ["totalBytesBilled"] = "10485760", ["cacheHit"] = false }
                }
            }.ToJsonString());
        });

        fake.Hold = (req, ct) =>
        {
            if (holdProfilePoll && req.Method == "GET" && req.Url.Contains("/queries/", StringComparison.Ordinal))
            {
                profilePollSeen?.TrySetResult(true);
                return Task.Delay(Timeout.Infinite, ct);
            }
            return Task.CompletedTask;
        };

        fake.On("GET", Base + "/queries/[^/]+", _ =>
        {
            if (failQueryResults503)
                return new(503, "{\"error\":{\"code\":503,\"message\":\"Service Unavailable\",\"errors\":[{\"reason\":\"backendError\",\"message\":\"Service Unavailable\"}]}}");
            return new(200, """
            {
              "jobComplete": true,
              "totalRows": "1",
              "rows": [
                { "f": [ { "v": "1000" }, { "v": "12" }, { "v": "850" }, { "v": "1" }, { "v": "9999" }, { "v": "5" } ] }
              ]
            }
            """);
        });

        fake.On("GET", Base + "/jobs/[^/]+", req =>
        {
            var id = req.Url.Split('?')[0];
            id = id[(id.LastIndexOf('/') + 1)..];
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "2097152",
                    ["query"] = new JsonObject { ["totalBytesProcessed"] = "2097152", ["totalBytesBilled"] = "10485760", ["cacheHit"] = false }
                }
            }.ToJsonString());
        });

        using var service = new BigQueryService(new(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])))
        {
            RetryDelay = TimeSpan.FromMilliseconds(1)
        };
        var settledByJob = new ConcurrentDictionary<string, TaskCompletionSource<BigQueryJobSummary>>();
        TaskCompletionSource<BigQueryJobSummary> SettledWaiter(string id) =>
            settledByJob.GetOrAdd(id, _ => new(TaskCreationOptions.RunContinuationsAsynchronously));
        service.JobSettled = summary => SettledWaiter(summary.JobId).TrySetResult(summary);
        var connInfo = await service.ConnectAsync(new("bigquery", "varia-emulator", "gcloud", Location: "US", Credential: new("anonymous")), CancellationToken.None);
        var conn = service.Find(connInfo.Id)!;
        var table = new TableReference { ProjectId = "varia-emulator", DatasetId = "_anon123", TableId = "prof_tbl" };
        var fields = new List<BigQueryField>
        {
            new() { Name = "id", Kind = BigQueryKind.Int64 },
            new() { Name = "meta", Kind = BigQueryKind.Json }
        };

        // Step 0: Nit 1 — missing or invalid RequestId is rejected with INVALID_PARAMS (parity with Zod z.uuid())
        var badReqIdRejected = false;
        try { await service.WindowedProfileAsync(conn, table, "US", fields, 1000, new(connInfo.Id, 1, 1, DryRun: true, RequestId: "not-a-guid"), CancellationToken.None); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badReqIdRejected = true; }
        var missingReqIdRejected = false;
        try { await service.WindowedProfileAsync(conn, table, "US", fields, 1000, new(connInfo.Id, 1, 1, DryRun: true), CancellationToken.None); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { missingReqIdRejected = true; }
        check(badReqIdRejected && missingReqIdRejected, "windowedProfile validates RequestId as a UUID in C# (INVALID_PARAMS on missing or malformed)");

        // Step 1: dryRun = true skips tables.get (Should Fix 7) and runs 0 real query jobs
        var est = await service.WindowedProfileAsync(conn, table, "US", fields, 1000, new(connInfo.Id, 1, 1, DryRun: true, RequestId: Guid.NewGuid().ToString()), CancellationToken.None);
        check(est.DryRun && est.ProfiledColumns == 2 && est.SkippedColumns == 0 && est.SkippedStatsColumns.SequenceEqual(["meta"])
            && est.Columns is null && executedJobs == 0 && tablesGetCalls == 0,
            "windowedProfile dryRun skips tables.get, returns estimate + skippedStatsColumns, and runs zero real query jobs");

        // Step 1b: dryRun = false without ApprovedMaxBytesBilled is rejected (Must Fix 4)
        var missingApprovalRejected = false;
        try { await service.WindowedProfileAsync(conn, table, "US", fields, 1000, new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString()), CancellationToken.None); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { missingApprovalRejected = true; }
        check(missingApprovalRejected, "windowedProfile refuses billed run without approvedMaxBytesBilled");

        // Step 2: dryRun = false pins MaximumBytesBilled to min(policyCap, approvedCap) and returns jobId + location + bytesBilled
        var res = await service.WindowedProfileAsync(conn, table, "US", fields, 1000,
            new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString(), ApprovedMaxBytesBilled: 20_000_000), CancellationToken.None, queryMaxBytesBilled: 50_000_000, prices: false);
        check(!res.DryRun && executedJobs == 1 && seenMaxBytesBilled == 20_000_000 && res.TotalRows == 1000 && res.BytesProcessed == 2_097_152 && res.BytesBilled == 10_485_760
            && !string.IsNullOrEmpty(res.JobId) && res.Location == "US"
            && res.Columns is { Count: 2 }
            && res.Columns[0] is { Name: "id", NullCount: 12, NonNullCount: 988, DistinctApprox: 850, Min: "1", Max: "9999", StatsSkippedReason: null }
            && res.Columns[1] is { Name: "meta", NullCount: 5, NonNullCount: 995, DistinctApprox: null, Min: null, Max: null }
            && res.Columns[1].StatsSkippedReason!.Contains("JSON"),
            "windowedProfile pins MaximumBytesBilled to approvedMaxBytesBilled (<= policyCap) and returns jobId, location, bytesBilled, and column stats");

        // Step 2b: approvedMaxBytesBilled larger than policyCap is still clamped to policyCap!
        var resClamped = await service.WindowedProfileAsync(conn, table, "US", fields, 1000,
            new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString(), ApprovedMaxBytesBilled: 90_000_000), CancellationToken.None, queryMaxBytesBilled: 50_000_000, prices: false);
        check(seenMaxBytesBilled == 50_000_000 && !string.IsNullOrEmpty(resClamped.JobId),
            "windowedProfile never exceeds connection/query MaximumBytesBilled even if approvedMaxBytesBilled is larger");

        // Step 3: BigQueryJobException maps via BigQueryErrors.Job to COST_CAP respecting prices flag
        failWithCostCap = true;
        var costCapMapped = false;
        try
        {
            await service.WindowedProfileAsync(conn, table, "US", fields, 1000,
                new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString(), ApprovedMaxBytesBilled: 50_000_000), CancellationToken.None, queryMaxBytesBilled: 50_000_000, prices: false);
        }
        catch (RequestException ex) when (ex.Code == "COST_CAP" && !ex.Message.Contains('$')) { costCapMapped = true; }
        check(costCapMapped, "windowedProfile maps BigQueryJobException via BigQueryErrors.Job to COST_CAP respecting prices=false");
        failWithCostCap = false;

        // Step 4: Cancelling the profile token after insert/poll begins triggers jobs.cancel deterministically
        holdProfilePoll = true;
        profilePollSeen = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var profCts = new CancellationTokenSource();
        var profTask = service.WindowedProfileAsync(conn, table, "US", fields, 1000,
            new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString(), ApprovedMaxBytesBilled: 50_000_000), profCts.Token);
        var pollSeen4 = await Task.WhenAny(profilePollSeen.Task, Task.Delay(30_000)) == profilePollSeen.Task;
        profCts.Cancel();
        var profCancelled = false;
        try
        {
            await profTask;
        }
        catch (OperationCanceledException) { profCancelled = true; }
        var cancelJobId4 = lastProfileJobId;
        var profCancelTask = cancelJobId4 is not null ? ProfileCancelWaiter(cancelJobId4).Task : Task.FromResult("");
        var profCancelHit = cancelJobId4 is not null && await Task.WhenAny(profCancelTask, Task.Delay(30_000)) == profCancelTask;
        check(pollSeen4 && profCancelled && profCancelHit, "windowedProfile cancels the inserted BigQuery job via jobs.cancel when its token is cancelled");
        holdProfilePoll = false;
        profilePollSeen = null;

        // Step 5 (SF4): Non-cancel 503 failure on getQueryResults after jobs.insert triggers CancelJob + JobSettled and includes jobId in error
        var prevReadAttempts = service.ReadAttempts;
        service.ReadAttempts = 1;
        failQueryResults503 = true;
        string? failed503Message = null;
        try
        {
            await service.WindowedProfileAsync(conn, table, "US", fields, 1000,
                new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString(), ApprovedMaxBytesBilled: 50_000_000), CancellationToken.None);
        }
        catch (RequestException ex) { failed503Message = ex.Message; }
        finally
        {
            failQueryResults503 = false;
            service.ReadAttempts = prevReadAttempts;
        }
        var job503 = lastProfileJobId;
        var cancelTask503 = job503 is not null ? ProfileCancelWaiter(job503).Task : Task.FromResult("");
        var cancel503Hit = job503 is not null && await Task.WhenAny(cancelTask503, Task.Delay(30_000)) == cancelTask503;
        var settledTask503 = job503 is not null ? SettledWaiter(job503).Task : Task.FromResult<BigQueryJobSummary>(null!);
        var settled503Hit = job503 is not null && await Task.WhenAny(settledTask503, Task.Delay(30_000)) == settledTask503;
        var settled503 = settled503Hit ? await settledTask503 : null;
        check(job503 is not null
            && failed503Message is not null && failed503Message.Contains(job503, StringComparison.Ordinal)
            && cancel503Hit
            && settled503 is not null && settled503.JobId == job503 && settled503.BytesBilled == 10_485_760,
            "windowedProfile cancels and reports JobSettled (with bytesBilled) and names jobId when getQueryResults fails with 503 after jobs.insert");

        // Step 6: RequestException thrown after jobs.insert (e.g., SendRawAsync RESPONSE_TOO_LARGE) also dispatches CancelJob + JobSettled and names jobId
        var prevMaxPageBytes = service.MaxPageBytes;
        service.MaxPageBytes = 16;
        string? tooLargeCode = null;
        string? tooLargeMessage = null;
        try
        {
            await service.WindowedProfileAsync(conn, table, "US", fields, 1000,
                new(connInfo.Id, 1, 1, DryRun: false, RequestId: Guid.NewGuid().ToString(), ApprovedMaxBytesBilled: 50_000_000), CancellationToken.None);
        }
        catch (RequestException ex)
        {
            tooLargeCode = ex.Code;
            tooLargeMessage = ex.Message;
        }
        finally
        {
            service.MaxPageBytes = prevMaxPageBytes;
        }
        var jobTooLarge = lastProfileJobId;
        var cancelTooLargeTask = jobTooLarge is not null ? ProfileCancelWaiter(jobTooLarge).Task : Task.FromResult("");
        var cancelTooLargeHit = jobTooLarge is not null && await Task.WhenAny(cancelTooLargeTask, Task.Delay(30_000)) == cancelTooLargeTask;
        var settledTooLargeTask = jobTooLarge is not null ? SettledWaiter(jobTooLarge).Task : Task.FromResult<BigQueryJobSummary>(null!);
        var settledTooLargeHit = jobTooLarge is not null && await Task.WhenAny(settledTooLargeTask, Task.Delay(30_000)) == settledTooLargeTask;
        var settledTooLarge = settledTooLargeHit ? await settledTooLargeTask : null;
        check(jobTooLarge is not null && jobTooLarge != job503
            && tooLargeCode == "BACKEND_ERROR"
            && tooLargeMessage is not null
            && tooLargeMessage.Contains("result page larger than", StringComparison.OrdinalIgnoreCase)
            && tooLargeMessage.Contains(jobTooLarge, StringComparison.Ordinal)
            && cancelTooLargeHit
            && settledTooLarge is not null && settledTooLarge.JobId == jobTooLarge && settledTooLarge.BytesBilled == 10_485_760,
            "windowedProfile cancels, reports JobSettled, and names jobId when a RequestException (TooLarge) is thrown after jobs.insert");
    }

    /// <summary>Should Fix 1: SqlService.DispatchAsync checks for BigQueryCopyToTableAsync and BigQueryWindowedProfileAsync
    /// covering store.Find, non-windowed refusal, other-connection refusal, window location precedence, MaxRows &lt; TotalRows,
    /// MaximumBytesBilled forwarding, and query lane routing.</summary>
    static async Task DispatchIntegrationChecksAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        long? seenProfileCap = null;
        string? seenCopySourceLocation = null;
        var holdDispatchCopy = false;
        var dispatchCopyPolled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var dispatchCancelUrls = new ConcurrentQueue<string>();
        var dispatchCancelSignals = new ConcurrentDictionary<string, TaskCompletionSource<string>>();
        TaskCompletionSource<string> DispatchCancelWaiter(string id) =>
            dispatchCancelSignals.GetOrAdd(id, _ => new(TaskCreationOptions.RunContinuationsAsynchronously));
        var dispatchCopyJobsByTable = new ConcurrentDictionary<string, string>();
        string? lastDispatchCopyJobId = null;
        var futureExpiry = (DateTimeOffset.UtcNow.AddHours(6).ToUnixTimeMilliseconds()).ToString();

        fake.On("GET", Base + "/datasets", _ => new(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"ds_eu\"}}]}"));
        fake.On("GET", Base + "/datasets/ds_eu", _ => new(200, "{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"ds_eu\"},\"location\":\"EU\"}"));
        fake.On("GET", Base + "/datasets/ds_us", _ => new(200, "{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"ds_us\"},\"location\":\"US\"}"));
        fake.On("GET", Base + "/datasets/_anon_eu/tables/win_tbl", _ => new(200,
            "{\"tableReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"_anon_eu\",\"tableId\":\"win_tbl\"},\"location\":\"EU\",\"numRows\":\"500\",\"numBytes\":\"4096\",\"expirationTime\":\"" + futureExpiry + "\"}"));

        fake.On("POST", Base + "/jobs/[^/]+/cancel", req =>
        {
            dispatchCancelUrls.Enqueue(req.Url);
            DispatchCancelWaiter(ExtractCancelJobId(req.Url)).TrySetResult(req.Url);
            return new(200, "{\"kind\":\"bigquery#jobCancelResponse\"}");
        });

        fake.On("POST", Base + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            var id = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "disp_job";
            if (body["configuration"]?["copy"] is not null)
            {
                seenCopySourceLocation = body["jobReference"]?["location"]?.GetValue<string>();
                lastDispatchCopyJobId = id;
                var tbl = body["configuration"]?["copy"]?["destinationTable"]?["tableId"]?.GetValue<string>();
                if (tbl is not null) dispatchCopyJobsByTable[tbl] = id;
                return new(200, new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = seenCopySourceLocation ?? "EU" },
                    ["status"] = new JsonObject { ["state"] = holdDispatchCopy ? "RUNNING" : "DONE" }
                }.ToJsonString());
            }
            if (body["configuration"]?["query"] is { } q && body["configuration"]?["dryRun"]?.GetValue<bool>() != true)
            {
                var sql = q["query"]?.GetValue<string>() ?? "";
                if (sql.Contains("COUNTIF(", StringComparison.Ordinal))
                {
                    var capNode = q["maximumBytesBilled"];
                    seenProfileCap = capNode is null ? null : long.Parse(capNode.ToString());
                }
            }
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "EU" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["configuration"] = new JsonObject
                {
                    ["jobType"] = "QUERY",
                    ["query"] = new JsonObject
                    {
                        ["destinationTable"] = new JsonObject { ["projectId"] = "varia-emulator", ["datasetId"] = "_anon_eu", ["tableId"] = "win_tbl" }
                    }
                },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "1024",
                    ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "1024", ["totalBytesBilled"] = "10485760" }
                }
            }.ToJsonString());
        });

        fake.On("GET", Base + "/queries/[^/]+", req =>
        {
            if (req.Uri.Query.Contains("maxResults=1&", StringComparison.Ordinal) || req.Uri.Query.EndsWith("maxResults=1", StringComparison.Ordinal))
            {
                // Push-down windowedProfile 1-row aggregate result
                return new(200, """
                {
                  "jobComplete": true,
                  "totalRows": "1",
                  "rows": [ { "f": [ { "v": "500" }, { "v": "2" }, { "v": "490" }, { "v": "1" }, { "v": "500" } ] } ]
                }
                """);
            }
            // Query execution: return pageToken so residence="windowed" keeps the result windowed!
            return new(200, """
            {
              "jobComplete": true,
              "totalRows": "500",
              "pageToken": "next_page",
              "schema": { "fields": [ { "name": "n", "type": "INT64", "mode": "NULLABLE" } ] },
              "rows": [ { "f": [ { "v": "1" } ] } ]
            }
            """);
        });

        fake.On("GET", Base + "/jobs/[^/]+", req =>
        {
            var id = req.Url.Split('?')[0];
            id = id[(id.LastIndexOf('/') + 1)..];
            if (holdDispatchCopy && id == lastDispatchCopyJobId)
            {
                dispatchCopyPolled.TrySetResult(true);
                return new(200, new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "EU" },
                    ["status"] = new JsonObject { ["state"] = "RUNNING" }
                }.ToJsonString());
            }
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "EU" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["configuration"] = new JsonObject
                {
                    ["jobType"] = "QUERY",
                    ["query"] = new JsonObject
                    {
                        ["destinationTable"] = new JsonObject { ["projectId"] = "varia-emulator", ["datasetId"] = "_anon_eu", ["tableId"] = "win_tbl" }
                    }
                },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "1024",
                    ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "1024", ["totalBytesBilled"] = "10485760" }
                }
            }.ToJsonString());
        });

        using var sql = new SqlService(CheckStores.Unprobed(), bigQuery: new BigQueryEnvironment(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])));
        sql.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
        sql.BigQuery.CopyPollDelay = TimeSpan.FromMilliseconds(5);
        sql.BigQuery.CopyPollMaxDelay = TimeSpan.FromMilliseconds(20);
        check(sql.LaneOf("bigquery.windowedProfile") == RequestLane.Query, "bigquery.windowedProfile routes onto RequestLane.Query");

        async Task<(string Code, object? Value, string Message)> Dispatch(string method, JsonNode args, RequestContext? ctx = null)
        {
            using var doc = JsonDocument.Parse(args.ToJsonString());
            try { return ("ok", await sql.DispatchAsync(method, doc.RootElement.Clone(), Wire, ctx), ""); }
            catch (RequestException ex) { return (ex.Code, null, ex.Message); }
            catch (OperationCanceledException) { return ("CANCELLED", null, "cancelled"); }
        }

        // Connect two distinct BigQuery handles
        var conn1 = (ConnectionInfo)(await Dispatch("connections.connect", new JsonObject
        {
            ["provider"] = "bigquery", ["project"] = "varia-emulator", ["authentication"] = "gcloud", ["location"] = "EU",
            ["credential"] = new JsonObject { ["source"] = "anonymous" }
        })).Value!;
        var conn2 = (ConnectionInfo)(await Dispatch("connections.connect", new JsonObject
        {
            ["provider"] = "bigquery", ["project"] = "varia-emulator", ["authentication"] = "gcloud", ["location"] = "EU",
            ["credential"] = new JsonObject { ["source"] = "anonymous" }
        })).Value!;

        // 1. Run a windowed query with MaxRows=50 < TotalRows=500 and MaximumBytesBilled=30_000_000
        var winRes = (QueryResult)(await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = conn1.Id,
            ["sessionId"] = Guid.NewGuid().ToString(),
            ["queryId"] = Guid.NewGuid().ToString(),
            ["database"] = "",
            ["sql"] = "SELECT n FROM ds_eu.t",
            ["maxRows"] = 50,
            ["timeoutSeconds"] = 30,
            ["residence"] = "windowed",
            ["maximumBytesBilled"] = 30_000_000
        })).Value!;
        var winSet = winRes.ResultSets[0];
        check(winSet.Residence == "remote", "DispatchIntegration fixture created a genuinely windowed BigQuery result");

        // 2. Run an in-memory query so we can verify non-windowed refusal by resultId
        var memRes = (QueryResult)(await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = conn1.Id,
            ["sessionId"] = Guid.NewGuid().ToString(),
            ["queryId"] = Guid.NewGuid().ToString(),
            ["database"] = "",
            ["sql"] = "SELECT 1 AS n",
            ["maxRows"] = 1,
            ["timeoutSeconds"] = 30,
            ["residence"] = "memory"
        })).Value!;
        var memSet = memRes.ResultSets[0];
        check(memSet.Residence != "remote", "DispatchIntegration fixture created a genuinely in-memory BigQuery result");

        // Non-windowed result refused for both copyToTable (by resultId) and windowedProfile
        var nonWinCopy = await Dispatch("bigquery.copyToTable", new JsonObject
        {
            ["connectionId"] = conn1.Id, ["resultId"] = memSet.ResultId, ["generation"] = 1,
            ["destination"] = new JsonObject { ["project"] = "varia-emulator", ["dataset"] = "ds_eu", ["table"] = "out1" },
            ["writeDisposition"] = "WRITE_EMPTY"
        });
        var nonWinProf = await Dispatch("bigquery.windowedProfile", new JsonObject
        {
            ["connectionId"] = conn1.Id, ["requestId"] = Guid.NewGuid().ToString(), ["resultId"] = memSet.ResultId, ["generation"] = 1, ["dryRun"] = true
        });
        check(nonWinCopy.Code == "INVALID_PARAMS" && nonWinProf.Code == "INVALID_PARAMS",
            "SqlService refuses non-windowed results for copyToTable(resultId) and windowedProfile");

        // Other-connection refusal for both methods
        var otherCopy = await Dispatch("bigquery.copyToTable", new JsonObject
        {
            ["connectionId"] = conn2.Id, ["resultId"] = winSet.ResultId, ["generation"] = 1,
            ["destination"] = new JsonObject { ["project"] = "varia-emulator", ["dataset"] = "ds_eu", ["table"] = "out2" },
            ["writeDisposition"] = "WRITE_EMPTY"
        });
        var otherProf = await Dispatch("bigquery.windowedProfile", new JsonObject
        {
            ["connectionId"] = conn2.Id, ["requestId"] = Guid.NewGuid().ToString(), ["resultId"] = winSet.ResultId, ["generation"] = 1, ["dryRun"] = true
        });
        check(otherCopy.Code == "INVALID_PARAMS" && otherProf.Code == "INVALID_PARAMS",
            "SqlService refuses another connection's windowed result for copyToTable and windowedProfile");

        // Window location precedence: even when args.location says US, window.Location ("EU") wins and rejects US dataset!
        var locPrecedence = await Dispatch("bigquery.copyToTable", new JsonObject
        {
            ["connectionId"] = conn1.Id, ["resultId"] = winSet.ResultId, ["generation"] = 1, ["location"] = "US",
            ["destination"] = new JsonObject { ["project"] = "varia-emulator", ["dataset"] = "ds_us", ["table"] = "out_us" },
            ["writeDisposition"] = "WRITE_EMPTY"
        });
        check(locPrecedence.Code == "LOCATION_MISMATCH",
            $"SqlService copyToTable prioritizes window.Location (EU) over caller args.location (US) [got {locPrecedence.Code}: {locPrecedence.Message}]");

        // Window copy succeeds to matching EU dataset (operating on full 500-row table even though MaxRows=50)
        var winCopy = await Dispatch("bigquery.copyToTable", new JsonObject
        {
            ["connectionId"] = conn1.Id, ["resultId"] = winSet.ResultId, ["generation"] = 1,
            ["destination"] = new JsonObject { ["project"] = "varia-emulator", ["dataset"] = "ds_eu", ["table"] = "out_eu" },
            ["writeDisposition"] = "WRITE_EMPTY"
        });
        check(winCopy.Code == "ok" && seenCopySourceLocation == "EU" && ((BigQueryCopyToTableResult)winCopy.Value!).RowsCopied == 500,
            "SqlService copyToTable copies windowed result using window.Location (EU) and full destination table (500 rows > MaxRows=50)");

        // Windowed profile executes via DispatchAsync and clamps approvedMaxBytesBilled (60M) down to window.Args.MaximumBytesBilled (30M)
        var winProf = await Dispatch("bigquery.windowedProfile", new JsonObject
        {
            ["connectionId"] = conn1.Id, ["requestId"] = Guid.NewGuid().ToString(), ["resultId"] = winSet.ResultId, ["generation"] = 1,
            ["dryRun"] = false, ["approvedMaxBytesBilled"] = 60_000_000, ["timeoutSeconds"] = 30
        });
        check(winProf.Code == "ok" && seenProfileCap == 30_000_000 && ((BigQueryWindowedProfileResult)winProf.Value!).TotalRows == 500,
            "SqlService windowedProfile forwards window.Args.MaximumBytesBilled (30M) cap and profiles full destination table (500 rows > MaxRows=50)");

        // Should Fix 2 & SF5: Exercise SqlService.BigQueryViews.cs RequestContext.Reason (Deadline, Expired -> TIMEOUT naming copyJobId,
        // 0 /cancel; User -> CANCELLED + jobs.cancel), verifying job-ID-keyed cancel URLs after User cancel settles.
        holdDispatchCopy = true;
        var deadlineOutcomes = new List<(CancelReason Reason, bool Polled, string Code, string Message, string? JobId)>();
        foreach (var reason in new[] { CancelReason.Deadline, CancelReason.Expired })
        {
            dispatchCopyPolled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var ctx = new RequestContext(10, "bigquery.copyToTable", RequestLane.Metadata, deadlineMs: 0);
            var copyTask = Dispatch("bigquery.copyToTable", new JsonObject
            {
                ["connectionId"] = conn1.Id, ["resultId"] = winSet.ResultId, ["generation"] = 1,
                ["destination"] = new JsonObject { ["project"] = "varia-emulator", ["dataset"] = "ds_eu", ["table"] = $"out_{reason}" },
                ["writeDisposition"] = "WRITE_EMPTY"
            }, ctx);
            var polled = await Task.WhenAny(dispatchCopyPolled.Task, Task.Delay(30_000)) == dispatchCopyPolled.Task;
            ctx.Cancel(reason);
            var outcome = await copyTask;
            dispatchCopyJobsByTable.TryGetValue($"out_{reason}", out var reasonJobId);
            deadlineOutcomes.Add((reason, polled, outcome.Code, outcome.Message, reasonJobId));
        }
        {
            dispatchCopyPolled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var ctx = new RequestContext(11, "bigquery.copyToTable", RequestLane.Metadata, deadlineMs: 0);
            var copyTask = Dispatch("bigquery.copyToTable", new JsonObject
            {
                ["connectionId"] = conn1.Id, ["resultId"] = winSet.ResultId, ["generation"] = 1,
                ["destination"] = new JsonObject { ["project"] = "varia-emulator", ["dataset"] = "ds_eu", ["table"] = "out_user_cancel" },
                ["writeDisposition"] = "WRITE_EMPTY"
            }, ctx);
            var polled = await Task.WhenAny(dispatchCopyPolled.Task, Task.Delay(30_000)) == dispatchCopyPolled.Task;
            ctx.Cancel(CancelReason.User);
            var outcome = await copyTask;
            dispatchCopyJobsByTable.TryGetValue("out_user_cancel", out var userCancelJobId);
            var userCancelTask = userCancelJobId is not null ? DispatchCancelWaiter(userCancelJobId).Task : Task.FromResult("");
            var cancelled = userCancelJobId is not null && await Task.WhenAny(userCancelTask, Task.Delay(30_000)) == userCancelTask;
            var userCancelUrl = cancelled ? await userCancelTask : "";
            var seenCancels = dispatchCancelUrls.ToArray();
            foreach (var item in deadlineOutcomes)
            {
                check(item.Polled && item.Code == "TIMEOUT"
                    && item.JobId is not null
                    && item.Message.Contains(item.JobId, StringComparison.Ordinal)
                    && !seenCancels.Any(u => u.Contains(item.JobId, StringComparison.Ordinal)),
                    $"SqlService.DispatchAsync copyToTable maps CancelReason.{item.Reason} to TIMEOUT naming copyJobId with ZERO jobs.cancel for its job");
            }
            check(polled && outcome.Code == "CANCELLED" && cancelled
                && userCancelJobId is not null && userCancelUrl.Contains(userCancelJobId, StringComparison.Ordinal),
                "SqlService.DispatchAsync copyToTable cancels BigQuery job via jobs.cancel on CancelReason.User naming userCancelJobId");
        }
    }

    /// <summary>SF3: Verifies through a real ProtocolHost (with RequestContext deadline timer and Cancelled callback wired)
    /// that a hanging copy status poll aborts at pollBudget (ahead of the host's deadline) and delivers the detailed TIMEOUT
    /// naming copyJobId + Job History to the caller rather than ProtocolHost.Cancelled's generic time-limit reply.</summary>
    static async Task ProtocolHostCopyTimeoutCheckAsync(Action<bool, string> check)
    {
        var fake = new BigQueryFake();
        var futureExpiry = (DateTimeOffset.UtcNow.AddHours(6).ToUnixTimeMilliseconds()).ToString();
        var cancelUrls = new ConcurrentQueue<string>();
        string? hungPollJobId = null;

        fake.On("GET", Base + "/datasets", _ => new(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"ds_us\"}}]}"));
        fake.On("GET", Base + "/datasets/ds_us", _ => new(200, "{\"datasetReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"ds_us\"},\"location\":\"US\"}"));
        fake.On("GET", Base + "/jobs/job_src", _ => new(200, """
        {
          "jobReference": { "projectId": "varia-emulator", "jobId": "job_src", "location": "US" },
          "status": { "state": "DONE" },
          "statistics": { "query": { "statementType": "SELECT" } },
          "configuration": {
            "jobType": "QUERY",
            "query": {
              "destinationTable": { "projectId": "varia-emulator", "datasetId": "_anon123", "tableId": "src_tbl" }
            }
          }
        }
        """));
        fake.On("GET", Base + "/datasets/_anon123/tables/src_tbl", _ => new(200,
            "{\"tableReference\":{\"projectId\":\"varia-emulator\",\"datasetId\":\"_anon123\",\"tableId\":\"src_tbl\"},\"location\":\"US\",\"numRows\":\"100\",\"numBytes\":\"2048\",\"expirationTime\":\"" + futureExpiry + "\"}"));
        fake.On("POST", Base + "/jobs/[^/]+/cancel", req =>
        {
            cancelUrls.Enqueue(req.Url);
            return new(200, "{\"kind\":\"bigquery#jobCancelResponse\"}");
        });
        fake.On("POST", Base + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            var id = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "host_copy_1";
            if (body["configuration"]?["copy"] is not null)
                hungPollJobId = id;
            return new(200, new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-emulator", ["jobId"] = id, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "RUNNING" }
            }.ToJsonString());
        });
        // Hang the copy job status poll indefinitely until its linked budgetCts cancels it.
        fake.Hang = req => req.Method == "GET" && req.Url.Contains("/jobs/varia_", StringComparison.Ordinal);

        using var harness = new HostHarness(dispatcher: () =>
        {
            var sql = new SqlService(CheckStores.Unprobed(), bigQuery: new BigQueryEnvironment(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])));
            sql.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
            sql.BigQuery.CopyPollDelay = TimeSpan.FromMilliseconds(5);
            sql.BigQuery.CopyPollMaxDelay = TimeSpan.FromMilliseconds(10);
            sql.BigQuery.CopyDeadlineMargin = TimeSpan.FromMilliseconds(2500);
            return sql;
        });

        harness.Hello();
        harness.Request(1, "connections.connect", new
        {
            provider = "bigquery",
            project = "varia-emulator",
            authentication = "gcloud",
            location = "US",
            credential = new { source = "anonymous" }
        });
        var connectFrame = harness.Next(FrameKind.Response, timeoutMs: 30_000);
        var connectJson = JsonBridge.ParseControl(connectFrame!.Value.Body);
        var connId = connectJson.GetProperty("result").GetProperty("id").GetString()!;

        // 6000 ms header deadline with 2500 ms CopyDeadlineMargin -> generous ~3500 ms for the pre-insert guards + insert,
        // and ~2500 ms of unwind headroom so CopyPollTimeout wins TrySettle ahead of ProtocolHost.Cancelled even under CPU starvation!
        harness.Request(2, "bigquery.copyToTable", new
        {
            connectionId = connId,
            jobId = "job_src",
            location = "US",
            destination = new { project = "varia-emulator", dataset = "ds_us", table = "host_hung_tbl" },
            writeDisposition = "WRITE_EMPTY"
        }, deadline: 6000);

        var copyFrame = harness.Next(FrameKind.Response, timeoutMs: 30_000);
        var copyReply = copyFrame is not null ? JsonBridge.ParseControl(copyFrame.Value.Body) : default;
        JsonElement errEl = default;
        var hasError = copyFrame is not null && copyReply.TryGetProperty("error", out errEl);
        var code = hasError ? errEl.GetProperty("code").GetString() : null;
        var message = hasError ? errEl.GetProperty("message").GetString() ?? "" : "";
        check(hungPollJobId is not null,
            $"ProtocolHost copy timeout check inserts the copy job before poll budget expires [got {code}: {message}]");
        check(code == "TIMEOUT"
            && hungPollJobId is not null
            && message.Contains(hungPollJobId, StringComparison.Ordinal)
            && message.Contains("Job History", StringComparison.OrdinalIgnoreCase)
            && !cancelUrls.Any(u => u.Contains(hungPollJobId, StringComparison.Ordinal)),
            $"ProtocolHost delivers CopyPollTimeout naming copyJobId ({hungPollJobId}) and Job History ahead of Expired deadline [got {code}: {message}]");
        await Task.CompletedTask;
    }
}
