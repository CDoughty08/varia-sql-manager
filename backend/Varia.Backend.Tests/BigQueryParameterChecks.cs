using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.BigQuery;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for QOL-23: BigQuery query parameters (scalar types, ARRAY&lt;T&gt;, NULL, NAMED vs POSITIONAL,
/// mixed-mode rejection, bounds, SQL Server rejection, REST wire payload for dryRun &amp; execute) AND
/// <c>requirePartitionFilter</c> index/codec persistence (<c>sizeof(BigQueryFactSlot) == 64</c>, <c>IndexUnitCodec</c>
/// both decode paths, legacy 61-byte backward compatibility, hostile extra-flag bit rejection, and <c>EditorLookup</c>).
/// </summary>
internal static class BigQueryParameterChecks
{
    private static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };
    private const string Base = "https://bigquery.googleapis.com/bigquery/v2/projects/varia-alpha";
    public static async Task RunAsync(Action<bool, string> check)
    {
        ParameterValidation(check);
        await WireAndSqlServerRejectionAsync(check);
        FactSlotSizeAndCodec(check);
    }

    private static void ExpectInvalid(Action<bool, string> check, Action action, string name, string expectedCode = "INVALID_PARAMS")
    {
        try
        {
            action();
            check(false, name + ": expected " + expectedCode + " but succeeded");
        }
        catch (RequestException ex)
        {
            check(ex.Code == expectedCode, $"{name}: expected {expectedCode}, got {ex.Code} ({ex.Message})");
        }
    }

    private static void ParameterValidation(Action<bool, string> check)
    {
        // Empty / null yields null mode & null list.
        var (emptyMode, emptyList) = BigQueryParameters.Build(null);
        check(emptyMode is null && emptyList is null, "null parameters yield null mode and list");
        var (zeroMode, zeroList) = BigQueryParameters.Build([]);
        check(zeroMode is null && zeroList is null, "empty parameters yield null mode and list");

        // All 12 supported scalar types in NAMED mode.
        var scalars = new BigQueryQueryParameterDto[]
        {
            new("p_str", "STRING", Value: "hello world"),
            new("p_int", "INT64", Value: "-42"),
            new("p_flt", "FLOAT64", Value: "3.14159"),
            new("p_num", "NUMERIC", Value: "12345.6789"),
            new("p_bignum", "BIGNUMERIC", Value: "99999999999999999999.12345"),
            new("p_bool", "BOOL", Value: "TRUE"),
            new("p_date", "DATE", Value: "2026-12-14"),
            new("p_dt", "DATETIME", Value: "2026-12-14 09:30:00.5"),
            new("p_time", "TIME", Value: "09:30:00.123456"),
            new("p_ts", "TIMESTAMP", Value: "2026-12-14T09:30:00Z"),
            new("p_bytes", "BYTES", Value: "SGVsbG8="),
            new("p_json", "JSON", Value: "{\"ok\":true}")
        };
        var (namedMode, namedParams) = BigQueryParameters.Build(scalars);
        check(namedMode == "NAMED" && namedParams is { Count: 12 }, "all 12 BigQuery scalar types build cleanly in NAMED mode");
        check(namedParams![5].ParameterValue.Value == "true", "BOOL value normalized to lowercase true");
        check(namedParams[0].ParameterType.Type == "STRING" && namedParams[11].ParameterType.Type == "JSON", "scalar ParameterType preserved");

        // ARRAY<T> and NULL scalar / NULL array.
        var arrayAndNull = new BigQueryQueryParameterDto[]
        {
            new("ids", "INT64", IsArray: true, ArrayValues: ["10", "20", "30"]),
            new("empty_arr", "STRING", IsArray: true, ArrayValues: []),
            new("opt_date", "DATE", IsNull: true),
            new("opt_arr", "STRING", IsArray: true, IsNull: true)
        };
        var (arrMode, arrParams) = BigQueryParameters.Build(arrayAndNull);
        check(arrMode == "NAMED" && arrParams is { Count: 4 }
            && arrParams[0].ParameterType.Type == "ARRAY" && arrParams[0].ParameterType.ArrayType.Type == "INT64"
            && arrParams[0].ParameterValue.ArrayValues.Count == 3 && arrParams[0].ParameterValue.ArrayValues[1].Value == "20"
            && arrParams[2].ParameterValue.Value is null && arrParams[2].ParameterValue.ArrayValues is null
            && arrParams[3].ParameterType.Type == "ARRAY" && arrParams[3].ParameterValue.ArrayValues is null,
            "ARRAY<T> and NULL scalar/array parameters build exact BigQuery QueryParameter shapes");

        // POSITIONAL mode.
        var positional = new BigQueryQueryParameterDto[]
        {
            new(null, "STRING", Value: "us-east1"),
            new(null, "INT64", IsArray: true, ArrayValues: ["1", "2"])
        };
        var (posMode, posParams) = BigQueryParameters.Build(positional);
        check(posMode == "POSITIONAL" && posParams is { Count: 2 } && posParams[0].Name is null && posParams[1].Name is null,
            "positional parameters build with ParameterMode = POSITIONAL and null names");

        // Mixed NAMED + POSITIONAL MUST be rejected.
        ExpectInvalid(check, () => BigQueryParameters.Build([
            new("region", "STRING", Value: "us"),
            new(null, "INT64", Value: "1")
        ]), "mixed NAMED and POSITIONAL rejected");

        // Case-insensitive duplicate name rejected.
        ExpectInvalid(check, () => BigQueryParameters.Build([
            new("Region", "STRING", Value: "us"),
            new("region", "STRING", Value: "eu")
        ]), "case-insensitive duplicate parameter name rejected");

        // Unsupported type, invalid name, bad values, consistency errors, and bounds rejected.
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "STRUCT", Value: "{}")]), "unsupported type STRUCT rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "int64", Value: "1")]), "lowercase type rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("1bad", "STRING", Value: "a")]), "digit-leading parameter name rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("@bad", "STRING", Value: "a")]), "@-prefixed parameter name rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new(new string('a', 129), "STRING", Value: "a")]), "overlong parameter name rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "INT64", Value: "not-an-int")]), "invalid INT64 value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "BOOL", Value: "yes")]), "invalid BOOL value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "DATE", Value: "2026-02-30")]), "invalid DATE calendar value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "JSON", Value: "{invalid")]), "invalid JSON value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "BYTES", Value: "not base64!!!")]), "invalid BYTES base64 rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "STRING", IsNull: true, Value: "abc")]), "NULL parameter with scalar Value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "STRING", IsArray: true, Value: "abc")]), "ARRAY parameter with scalar Value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("x", "STRING", Value: new string('z', BigQueryParameterLimits.MaxValueChars + 1))]), "overlong scalar value rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build(Enumerable.Range(0, BigQueryParameterLimits.MaxCount + 1).Select(i => new BigQueryQueryParameterDto($"p{i}", "INT64", Value: "1")).ToList()),
            "more than MaxCount parameters rejected");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("arr", "INT64", IsArray: true, ArrayValues: Enumerable.Range(0, BigQueryParameterLimits.MaxArrayItems + 1).Select(_ => "1").ToList())]),
            "more than MaxArrayItems array elements rejected");

        // Non-ASCII digits (e.g., Arabic-Indic) MUST be rejected by Decimal/Date/Timestamp patterns.
        ExpectInvalid(check, () => BigQueryParameters.Build([new("n", "NUMERIC", Value: "١٢٣.٤٥")]), "non-ASCII digits rejected for NUMERIC");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("d", "DATE", Value: "٢٠٢٦-٠١-٠١")]), "non-ASCII digits rejected for DATE");
        ExpectInvalid(check, () => BigQueryParameters.Build([new("t", "TIMESTAMP", Value: "٢٠٢٦-٠١-٠١T00:00:00Z")]), "non-ASCII digits rejected for TIMESTAMP");

        // BigQueryParameters.FromJobQuery round-trips NAMED, POSITIONAL, ARRAY, NULL, and rejects STRUCT / over-limit.
        var fromNamed = BigQueryParameters.FromJobQuery(new JobConfigurationQuery
        {
            ParameterMode = "NAMED",
            QueryParameters =
            [
                new QueryParameter { Name = "x", ParameterType = new QueryParameterType { Type = "INT64" }, ParameterValue = new QueryParameterValue { Value = "42" } },
                new QueryParameter { Name = "tags", ParameterType = new QueryParameterType { Type = "ARRAY", ArrayType = new QueryParameterType { Type = "STRING" } }, ParameterValue = new QueryParameterValue { ArrayValues = [new QueryParameterValue { Value = "a" }, new QueryParameterValue { Value = "b" }] } },
                new QueryParameter { Name = "opt", ParameterType = new QueryParameterType { Type = "DATE" }, ParameterValue = new QueryParameterValue() }
            ]
        });
        check(fromNamed is { ParameterMode: "NAMED", Dtos.Count: 3, QueryParameters.Count: 3 }
            && fromNamed.Value.Dtos[0] is { Name: "x", Type: "INT64", Value: "42" }
            && fromNamed.Value.Dtos[1] is { Name: "tags", Type: "STRING", IsArray: true, ArrayValues.Count: 2 }
            && fromNamed.Value.Dtos[2] is { Name: "opt", Type: "DATE", IsNull: true },
            "BigQueryParameters.FromJobQuery recovers NAMED scalar, ARRAY, and NULL parameters");

        var fromPos = BigQueryParameters.FromJobQuery(new JobConfigurationQuery
        {
            ParameterMode = "POSITIONAL",
            QueryParameters = [new QueryParameter { ParameterType = new QueryParameterType { Type = "STRING" }, ParameterValue = new QueryParameterValue { Value = "us" } }]
        });
        check(fromPos is { ParameterMode: "POSITIONAL", Dtos.Count: 1 } && fromPos.Value.Dtos[0].Name is null,
            "BigQueryParameters.FromJobQuery recovers POSITIONAL parameters");

        ExpectInvalid(check, () => BigQueryParameters.FromJobQuery(new JobConfigurationQuery
        {
            ParameterMode = "NAMED",
            QueryParameters = [new QueryParameter { Name = "s", ParameterType = new QueryParameterType { Type = "STRUCT" }, ParameterValue = new QueryParameterValue() }]
        }), "FromJobQuery rejects unsupported STRUCT parameter");
        ExpectInvalid(check, () => BigQueryParameters.FromJobQuery(new JobConfigurationQuery
        {
            ParameterMode = "NAMED",
            QueryParameters = Enumerable.Range(0, BigQueryParameterLimits.MaxCount + 1).Select(i => new QueryParameter
            {
                Name = $"p{i}", ParameterType = new QueryParameterType { Type = "INT64" }, ParameterValue = new QueryParameterValue { Value = "1" }
            }).ToList()
        }), "FromJobQuery enforces MaxCount parameter bound");

        // Console / jobs.get values (e.g. single-digit DATE or named time zone TIMESTAMP) are accepted on rerun while keeping size bounds.
        var fromConsole = BigQueryParameters.FromJobQuery(new JobConfigurationQuery
        {
            ParameterMode = "NAMED",
            QueryParameters =
            [
                new QueryParameter { Name = "d", ParameterType = new QueryParameterType { Type = "DATE" }, ParameterValue = new QueryParameterValue { Value = "2026-1-5" } },
                new QueryParameter { Name = "ts", ParameterType = new QueryParameterType { Type = "TIMESTAMP" }, ParameterValue = new QueryParameterValue { Value = "2026-01-05 10:00:00 America/New_York" } }
            ]
        });
        check(fromConsole is { ParameterMode: "NAMED", QueryParameters.Count: 2 }
            && fromConsole.Value.QueryParameters[0].ParameterValue.Value == "2026-1-5"
            && fromConsole.Value.QueryParameters[1].ParameterValue.Value == "2026-01-05 10:00:00 America/New_York",
            "FromJobQuery accepts Console DATE and named-timezone TIMESTAMP values without strict regex rejection");

        ExpectInvalid(check, () => BigQueryParameters.FromJobQuery(new JobConfigurationQuery
        {
            ParameterMode = "NAMED",
            QueryParameters = [new QueryParameter { Name = "big", ParameterType = new QueryParameterType { Type = "STRING" }, ParameterValue = new QueryParameterValue { Value = new string('x', BigQueryParameterLimits.MaxValueChars + 1) } }]
        }), "FromJobQuery still enforces MaxValueChars bound");

        // BigQueryJobSettledNotifier queues events when publish returns false without spinning and delivers them on Tick.
        var delivered = new List<BigQueryJobSettledEvent>();
        var publishAttempts = 0;
        var acceptPublish = false;
        var notifier = new BigQueryJobSettledNotifier(ev =>
        {
            publishAttempts++;
            if (!acceptPublish) return false;
            if (ev is BigQueryJobSettledEvent settled) delivered.Add(settled);
            return true;
        });
        notifier.Enqueue(new BigQueryJobSummary("varia-alpha", "queued_job_1", "US", BytesBilled: 20_971_520, EndedAt: 1700000010000));
        check(notifier.PendingCount == 1 && delivered.Count == 0 && publishAttempts == 1,
            $"BigQueryJobSettledNotifier backs off after 1 refused publish instead of spinning (attempts={publishAttempts}, pending={notifier.PendingCount})");
        notifier.Enqueue(new BigQueryJobSummary("varia-alpha", "queued_job_2", "US", BytesBilled: 10_485_760, EndedAt: 1700000011000));
        check(notifier.PendingCount == 2 && delivered.Count == 0 && publishAttempts == 2,
            $"BigQueryJobSettledNotifier backs off once per enqueue while lane is full (attempts={publishAttempts}, pending={notifier.PendingCount})");
        acceptPublish = true;
        notifier.Tick();
        check(notifier.PendingCount == 0 && delivered.Count == 2 && delivered[0].Job.JobId == "queued_job_1" && delivered[1].Job.JobId == "queued_job_2" && delivered[0].Job.BytesBilled == 20_971_520,
            "BigQueryJobSettledNotifier delivers all queued settled events in order on Tick");
    }

    private static async Task WireAndSqlServerRejectionAsync(Action<bool, string> check)
    {
        using var rsa = System.Security.Cryptography.RSA.Create(2048);
        var key = BigQueryCredentialChecks.Key(rsa.ExportPkcs8PrivateKeyPem());
        var seenBodies = new List<JsonNode>();
        var insertedQueryByJobId = new System.Collections.Concurrent.ConcurrentDictionary<string, JsonObject>(StringComparer.Ordinal);
        var scenarioByJobId = new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.Ordinal);
        var scenarioGetJobPolls = new System.Collections.Concurrent.ConcurrentDictionary<string, int>(StringComparer.Ordinal);
        var nextInsertScenario = (string?)null;
        var lastInsertedJobId = (string?)null;
        var fake = BigQueryFake.Google();
        fake.On("GET", Base + "/datasets/varia_fixture", new BigQueryFake.Reply(200, "{\"datasetReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"varia_fixture\"}}"));
        fake.On("POST", Base + "/jobs", request =>
        {
            var parsed = JsonNode.Parse(request.Body)!;
            seenBodies.Add(parsed);
            var isDryRun = parsed["configuration"]?["dryRun"]?.GetValue<bool>() == true;
            var jobId = parsed["jobReference"]?["jobId"]?.GetValue<string>() ?? "dry_job_1";
            if (!isDryRun)
            {
                Volatile.Write(ref lastInsertedJobId, jobId);
                if (Interlocked.Exchange(ref nextInsertScenario, null) is { } tag)
                    scenarioByJobId[jobId] = tag;
                if (parsed["configuration"]?["query"] is JsonObject qObj)
                {
                    var cloned = JsonNode.Parse(qObj.ToJsonString())!.AsObject();
                    cloned["destinationTable"] = new JsonObject { ["projectId"] = "varia-alpha", ["datasetId"] = "_anon_fake", ["tableId"] = "res_1" };
                    insertedQueryByJobId[jobId] = cloned;
                }
            }
            var reply = new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = jobId, ["location"] = "US" },
                ["user_email"] = key["client_email"]!.GetValue<string>(),
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject
                {
                    ["totalBytesProcessed"] = "1048576",
                    ["query"] = new JsonObject
                    {
                        ["statementType"] = "SELECT",
                        ["totalBytesProcessed"] = "1048576",
                        ["totalBytesBilled"] = isDryRun ? "0" : "10485760",
                        ["cacheHit"] = false
                    }
                }
            };
            return new BigQueryFake.Reply(200, reply.ToJsonString());
        });
        var windowedPageMode = false;
        var holdAttachJobId = (string?)null;
        var heldQueryEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var heldQueryRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var slowCancelPolls = 0;
        var slowCancelAllowDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var freshDetachedPolls = 0;
        var heldTailPolls = 0;
        var disconnectWatcherPolled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelSeenForOpenResults = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelSeenForAdoptedExternal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelSeenForCloseNonReport = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var closeNonReportPolls = 0;
        var scenarioHoldEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var scenarioHoldRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fake.Fault = request =>
        {
            if (request.Method == "GET" && request.Url.Contains("/queries/", StringComparison.Ordinal))
            {
                var qJobId = request.Url[(request.Url.LastIndexOf('/') + 1)..];
                if (scenarioByJobId.TryGetValue(qJobId, out var sc) && (sc == "exec_fresh_fault" || sc == "remote_poll_fault"))
                    return new HttpRequestException("simulated transport failure during query poll");
            }
            return null;
        };
        fake.Hold = async (request, token) =>
        {
            if (holdAttachJobId is not null && request.Url.Contains("/queries/" + holdAttachJobId, StringComparison.Ordinal))
            {
                heldQueryEntered.TrySetResult();
                await heldQueryRelease.Task.WaitAsync(token);
                return;
            }
            if (request.Method == "GET" && request.Url.Contains("/queries/", StringComparison.Ordinal))
            {
                var qJobId = request.Url[(request.Url.LastIndexOf('/') + 1)..];
                if (scenarioByJobId.TryGetValue(qJobId, out var sc) && sc == "exec_fresh_detach")
                {
                    scenarioHoldEntered.TrySetResult();
                    await scenarioHoldRelease.Task.WaitAsync(token);
                }
            }
            else if (request.Method == "GET" && request.Url.Contains("/jobs/", StringComparison.Ordinal))
            {
                var gJobId = request.Url[(request.Url.LastIndexOf('/') + 1)..];
                if (gJobId == "owned_ownjob_stop_job"
                    && scenarioGetJobPolls.AddOrUpdate(gJobId, 1, (_, c) => c + 1) == 1)
                {
                    scenarioHoldEntered.TrySetResult();
                    await scenarioHoldRelease.Task.WaitAsync(token);
                }
                else if (scenarioByJobId.TryGetValue(gJobId, out var sc)
                    && (sc == "exec_complete_cancel" || sc == "remote_complete_cancel")
                    && scenarioGetJobPolls.AddOrUpdate(gJobId, 1, (_, c) => c + 1) == 1)
                {
                    scenarioHoldEntered.TrySetResult();
                    await scenarioHoldRelease.Task.WaitAsync(token);
                }
            }
        };
        fake.On("GET", Base + "/queries/[^/]+", request =>
        {
            if (holdAttachJobId is not null && request.Url.Contains("/queries/" + holdAttachJobId, StringComparison.Ordinal))
            {
                return new BigQueryFake.Reply(200, new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = holdAttachJobId, ["location"] = "US" },
                    ["jobComplete"] = false
                }.ToJsonString());
            }
            var hasToken = request.Uri.Query.Contains("pageToken=", StringComparison.Ordinal);
            var reply = new JsonObject
            {
                ["jobComplete"] = true,
                ["totalRows"] = windowedPageMode ? "2" : "1",
                ["schema"] = new JsonObject { ["fields"] = new JsonArray { new JsonObject { ["name"] = "x", ["type"] = "INT64" } } },
                ["rows"] = new JsonArray { new JsonObject { ["f"] = new JsonArray { new JsonObject { ["v"] = hasToken ? "43" : "42" } } } }
            };
            if (windowedPageMode && !hasToken) reply["pageToken"] = "page-1";
            return new BigQueryFake.Reply(200, reply.ToJsonString());
        });
        fake.On("GET", Base + "/jobs$", _ =>
            new BigQueryFake.Reply(200, new JsonObject
            {
                ["kind"] = "bigquery#jobList",
                ["jobs"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "attached_param_job_1", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "DONE" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "non_adopting_detach_job", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "RUNNING" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "open_results_stop_job", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "RUNNING" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "adopted_external_cancel_job", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "RUNNING" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "adopted_external_detach_job", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "RUNNING" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "attached_console_job_1", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "DONE" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "owned_recovered_stop_job", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "RUNNING" }
                    },
                    new JsonObject
                    {
                        ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "owned_ownjob_stop_job", ["location"] = "US" },
                        ["user_email"] = key["client_email"]!.GetValue<string>(),
                        ["status"] = new JsonObject { ["state"] = "RUNNING" }
                    }
                }
            }.ToJsonString()));
        fake.On("GET", Base + "/jobs/[^/]+", request =>
        {
            var jobId = request.Url[(request.Url.LastIndexOf('/') + 1)..];
            var state = "DONE";
            long bytesBilled = 10485760L;
            if ((jobId == "non_adopting_detach_job" || jobId == "open_results_stop_job" || jobId == "adopted_external_cancel_job" || jobId == "adopted_external_detach_job" || jobId == "owned_recovered_stop_job") && holdAttachJobId == jobId)
            {
                state = "RUNNING";
            }
            else if (jobId == "slow_cancel_job_1")
            {
                var n = Interlocked.Increment(ref slowCancelPolls);
                if (!slowCancelAllowDone.Task.IsCompleted || n < 3) state = "RUNNING";
                bytesBilled = 73400320L;
            }
            else if (jobId == "fresh_detached_job_1")
            {
                if (Interlocked.Increment(ref freshDetachedPolls) <= 2) state = "RUNNING";
                bytesBilled = 31457280L;
            }
            else if (jobId == "held_tail_job_1")
            {
                if (Interlocked.Increment(ref heldTailPolls) <= 1) state = "RUNNING";
                bytesBilled = 41943040L;
            }
            else if (jobId == "settle_tail_job_1")
            {
                state = "DONE";
                bytesBilled = 52428800L;
            }
            else if (jobId == "disconnect_watch_job")
            {
                state = "RUNNING";
                disconnectWatcherPolled.TrySetResult();
            }
            else if (jobId == "owned_ownjob_stop_job")
            {
                // Poll 1: cancelled during OwnJobAsync. Poll 2: CancelOwnJobAsync's OwnJobAsync check sees RUNNING with sessionInfo.
                // Poll 3+: WatchDetachedJob sees DONE with final bytesBilled.
                if (scenarioGetJobPolls.AddOrUpdate("owned_ownjob_get", 1, (_, c) => c + 1) <= 1) state = "RUNNING";
                bytesBilled = 146800640L;
            }
            else if (jobId == "close_non_report_tail_job")
            {
                if (Interlocked.Increment(ref closeNonReportPolls) == 1) state = "RUNNING";
                bytesBilled = 62914560L;
            }
            else if (scenarioByJobId.TryGetValue(jobId, out var scenario))
            {
                if (scenario == "exec_complete_cancel")
                {
                    state = "DONE";
                    bytesBilled = 83886080L;
                }
                else if (scenario == "exec_fresh_fault")
                {
                    if (scenarioGetJobPolls.AddOrUpdate(jobId, 1, (_, c) => c + 1) == 1) state = "RUNNING";
                    bytesBilled = 94371840L;
                }
                else if (scenario == "exec_fresh_detach")
                {
                    if (scenarioGetJobPolls.AddOrUpdate(jobId, 1, (_, c) => c + 1) == 1) state = "RUNNING";
                    bytesBilled = 104857600L;
                }
                else if (scenario == "remote_complete_cancel")
                {
                    state = "DONE";
                    bytesBilled = 115343360L;
                }
                else if (scenario == "remote_poll_fault")
                {
                    if (scenarioGetJobPolls.AddOrUpdate(jobId, 1, (_, c) => c + 1) == 1) state = "RUNNING";
                    bytesBilled = 125829120L;
                }
            }
            JsonObject queryConfig;
            if (jobId == "attached_console_job_1")
            {
                queryConfig = new JsonObject
                {
                    ["query"] = "SELECT @d, @ts",
                    ["useLegacySql"] = false,
                    ["parameterMode"] = "NAMED",
                    ["queryParameters"] = new JsonArray
                    {
                        new JsonObject
                        {
                            ["name"] = "d",
                            ["parameterType"] = new JsonObject { ["type"] = "DATE" },
                            ["parameterValue"] = new JsonObject { ["value"] = "2026-1-5" }
                        },
                        new JsonObject
                        {
                            ["name"] = "ts",
                            ["parameterType"] = new JsonObject { ["type"] = "TIMESTAMP" },
                            ["parameterValue"] = new JsonObject { ["value"] = "2026-01-05 10:00:00 America/New_York" }
                        }
                    },
                    ["destinationTable"] = new JsonObject { ["projectId"] = "varia-alpha", ["datasetId"] = "_anon_fake", ["tableId"] = "res_1" }
                };
            }
            else if (insertedQueryByJobId.TryGetValue(jobId, out var recordedQuery))
            {
                queryConfig = JsonNode.Parse(recordedQuery.ToJsonString())!.AsObject();
            }
            else
            {
                queryConfig = new JsonObject
                {
                    ["query"] = "SELECT @x",
                    ["useLegacySql"] = false,
                    ["parameterMode"] = "NAMED",
                    ["queryParameters"] = new JsonArray
                    {
                        new JsonObject
                        {
                            ["name"] = "x",
                            ["parameterType"] = new JsonObject { ["type"] = "INT64" },
                            ["parameterValue"] = new JsonObject { ["value"] = "42" }
                        }
                    },
                    ["destinationTable"] = new JsonObject { ["projectId"] = "varia-alpha", ["datasetId"] = "_anon_fake", ["tableId"] = "res_1" }
                };
            }
            var stats = new JsonObject
            {
                ["creationTime"] = "1700000000000",
                ["startTime"] = "1700000000100",
                ["endTime"] = "1700000001000",
                ["totalBytesProcessed"] = bytesBilled.ToString(CultureInfo.InvariantCulture),
                ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = bytesBilled.ToString(CultureInfo.InvariantCulture), ["totalBytesBilled"] = bytesBilled.ToString(CultureInfo.InvariantCulture), ["cacheHit"] = false }
            };
            if (jobId == "owned_ownjob_stop_job")
                stats["sessionInfo"] = new JsonObject { ["sessionId"] = "sess_owned_ownjob_1" };
            var reply = new JsonObject
            {
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = jobId, ["location"] = "US" },
                ["user_email"] = key["client_email"]!.GetValue<string>(),
                ["status"] = new JsonObject { ["state"] = state },
                ["configuration"] = new JsonObject
                {
                    ["jobType"] = "QUERY",
                    ["query"] = queryConfig
                },
                ["statistics"] = stats
            };
            return new BigQueryFake.Reply(200, reply.ToJsonString());
        });
        fake.On("GET", Base + "/datasets/_anon_fake/tables/res_1", _ =>
            new BigQueryFake.Reply(200, "{\"kind\":\"bigquery#table\",\"tableReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"_anon_fake\",\"tableId\":\"res_1\"},\"numRows\":\"2\",\"numBytes\":\"32\"}"));
        fake.On("GET", Base + "/datasets/_anon_fake/tables/res_1/data", _ =>
            new BigQueryFake.Reply(200, "{\"kind\":\"bigquery#tableDataList\",\"totalRows\":\"2\",\"rows\":[{\"f\":[{\"v\":\"42\"}]},{\"f\":[{\"v\":\"43\"}]}]}"));
        fake.On("POST", Base + "/jobs/[^/]+/cancel", request =>
        {
            var segments = request.Uri.AbsolutePath.Split('/');
            var jobId = segments[^2];
            if (jobId == "open_results_stop_job") cancelSeenForOpenResults.TrySetResult();
            if (jobId == "adopted_external_cancel_job") cancelSeenForAdoptedExternal.TrySetResult();
            if (jobId == "close_non_report_tail_job") cancelSeenForCloseNonReport.TrySetResult();
            var isSlow = jobId == "slow_cancel_job_1";
            var cancelBilled = jobId == "owned_recovered_stop_job" ? "136314880" : "5368709120";
            var reply = new JsonObject
            {
                ["kind"] = "bigquery#jobCancelResponse",
                ["job"] = new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = jobId, ["location"] = "US" },
                    ["status"] = new JsonObject { ["state"] = isSlow ? "RUNNING" : "DONE" },
                    ["statistics"] = new JsonObject
                    {
                        ["endTime"] = "1700000005000",
                        ["totalBytesProcessed"] = cancelBilled,
                        ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = cancelBilled, ["totalBytesBilled"] = cancelBilled, ["cacheHit"] = false }
                    }
                }
            };
            return new BigQueryFake.Reply(200, reply.ToJsonString());
        });

        var published = new System.Collections.Concurrent.ConcurrentQueue<object>();
        var settledSignals = new System.Collections.Concurrent.ConcurrentDictionary<string, TaskCompletionSource<BigQueryJobSettledEvent>>(StringComparer.Ordinal);
        var settledCounts = new System.Collections.Concurrent.ConcurrentDictionary<string, int>(StringComparer.Ordinal);
        var cancelDoneSignals = new System.Collections.Concurrent.ConcurrentDictionary<string, TaskCompletionSource>(StringComparer.Ordinal);
        var watcherStartedSignals = new System.Collections.Concurrent.ConcurrentDictionary<string, TaskCompletionSource>(StringComparer.Ordinal);
        var watcherExitedSignals = new System.Collections.Concurrent.ConcurrentDictionary<string, TaskCompletionSource>(StringComparer.Ordinal);
        Task<BigQueryJobSettledEvent> WaitSettledAsync(string targetJobId) =>
            settledSignals.GetOrAdd(targetJobId, _ => new TaskCompletionSource<BigQueryJobSettledEvent>(TaskCreationOptions.RunContinuationsAsynchronously))
                .Task.WaitAsync(TimeSpan.FromSeconds(5));
        Task WaitCancelDoneAsync(string targetJobId) =>
            cancelDoneSignals.GetOrAdd(targetJobId, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))
                .Task.WaitAsync(TimeSpan.FromSeconds(5));
        Task WaitWatcherStartedAsync(string targetJobId) =>
            watcherStartedSignals.GetOrAdd(targetJobId, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))
                .Task.WaitAsync(TimeSpan.FromSeconds(5));
        Task WaitWatcherExitedAsync(string targetJobId) =>
            watcherExitedSignals.GetOrAdd(targetJobId, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))
                .Task.WaitAsync(TimeSpan.FromSeconds(5));
        var env = new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([]));
        using var service = new SqlService(store: CheckStores.Unprobed(), publish: ev =>
        {
            published.Enqueue(ev);
            if (ev is BigQueryJobSettledEvent s)
            {
                settledCounts.AddOrUpdate(s.Job.JobId, 1, (_, c) => c + 1);
                settledSignals.GetOrAdd(s.Job.JobId, _ => new TaskCompletionSource<BigQueryJobSettledEvent>(TaskCreationOptions.RunContinuationsAsynchronously))
                    .TrySetResult(s);
            }
            return true;
        }, bigQuery: env);
        service.BigQuery.CancelJobCompleted = id =>
            cancelDoneSignals.GetOrAdd(id, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();
        service.BigQuery.DetachedWatcherStarted = id =>
            watcherStartedSignals.GetOrAdd(id, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();
        service.BigQuery.DetachedWatcherExited = id =>
            watcherExitedSignals.GetOrAdd(id, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult();
        service.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
        service.BigQuery.DonePoll = TimeSpan.FromMilliseconds(10);
        service.BigQuery.HeldPoll = TimeSpan.FromMilliseconds(10);
        service.BigQuery.DetachedPollMax = TimeSpan.FromMilliseconds(20);
        service.BigQuery.CancelSettleLimit = TimeSpan.FromMilliseconds(35);

        async Task<(string Code, object? Result, string Message)> Dispatch(string method, JsonNode payload)
        {
            using var doc = JsonDocument.Parse(payload.ToJsonString());
            try { return ("ok", await service.DispatchAsync(method, doc.RootElement.Clone(), Wire), ""); }
            catch (RequestException ex) { return (ex.Code, null, ex.Message); }
        }

        var (connCode, connResult, connMsg) = await Dispatch("connections.connect", new JsonObject
        {
            ["provider"] = "bigquery",
            ["project"] = "varia-alpha",
            ["authentication"] = "serviceAccountKey",
            ["keyFile"] = Guid.NewGuid().ToString("D"),
            ["dataset"] = "varia_fixture",
            ["credential"] = new JsonObject { ["source"] = "file", ["json"] = key.ToJsonString() }
        });
        check(connCode == "ok" && connResult is ConnectionInfo, $"fake BigQuery connection established for parameter wire checks ({connCode}: {connMsg})");
        var connId = ((ConnectionInfo)connResult!).Id;

        // 1. bigquery.dryRun with NAMED + ARRAY<INT64> parameters
        var dryNamed = await service.BigQuery.DryRunQueryAsync(new BigQueryDryRunArgs(
            ConnectionId: connId,
            Sql: "SELECT @region, @ids",
            Parameters: [
                new("region", "STRING", Value: "us-east1"),
                new("ids", "INT64", IsArray: true, ArrayValues: ["7", "8"])
            ]), CancellationToken.None);
        check(dryNamed.BytesProcessed == 1048576, "bigquery.dryRun with NAMED + ARRAY parameters returns estimate");
        var dryBody = seenBodies[^1]["configuration"]?["query"];
        check(dryBody?["parameterMode"]?.GetValue<string>() == "NAMED"
            && dryBody?["queryParameters"]?.AsArray().Count == 2
            && dryBody?["queryParameters"]?[1]?["parameterType"]?["type"]?.GetValue<string>() == "ARRAY"
            && dryBody?["queryParameters"]?[1]?["parameterType"]?["arrayType"]?["type"]?.GetValue<string>() == "INT64",
            "bigquery.dryRun sends NAMED parameterMode and ARRAY<INT64> queryParameters over REST");

        // 2. bigquery.dryRun with POSITIONAL parameters
        var dryPos = await service.BigQuery.DryRunQueryAsync(new BigQueryDryRunArgs(
            ConnectionId: connId,
            Sql: "SELECT ?",
            Parameters: [new(null, "INT64", Value: "99")]), CancellationToken.None);
        check(dryPos.BytesProcessed == 1048576 && seenBodies[^1]["configuration"]?["query"]?["parameterMode"]?.GetValue<string>() == "POSITIONAL",
            "bigquery.dryRun sends POSITIONAL parameterMode over REST");

        // 3. query.execute on BigQuery with NAMED parameters
        var (execCode, execResObj, execMsg) = await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["sql"] = "SELECT @x",
            ["maxRows"] = 100,
            ["timeoutSeconds"] = 30,
            ["noSession"] = true,
            ["parameters"] = new JsonArray
            {
                new JsonObject { ["name"] = "x", ["type"] = "INT64", ["value"] = "42" }
            }
        });
        var execResult = execResObj as QueryResult;
        check(execCode == "ok" && execResult?.Status == "completed"
            && seenBodies[^1]["configuration"]?["query"]?["parameterMode"]?.GetValue<string>() == "NAMED"
            && seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?[0]?["name"]?.GetValue<string>() == "x"
            && seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "42",
            $"query.execute sends NAMED parameterMode and queryParameters into BigQuery jobs.insert ({execCode}: {execMsg})");

        // 4. query.execute on SQL Server MUST reject Parameters with UNSUPPORTED_PROVIDER
        var (sqlCode, _, _) = await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = Guid.NewGuid().ToString("D"),
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["database"] = "master",
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["sql"] = "SELECT 1",
            ["maxRows"] = 100,
            ["timeoutSeconds"] = 30,
            ["parameters"] = new JsonArray
            {
                new JsonObject { ["name"] = "p", ["type"] = "STRING", ["value"] = "x" }
            }
        });
        check(sqlCode == "UNSUPPORTED_PROVIDER", $"SQL Server ExecuteAsync rejects BigQuery Parameters with UNSUPPORTED_PROVIDER (got '{sqlCode}')");

        // 5. RemoteDryRunAsync rejects `remote` + `parameters` together, and windowed `rerun` dryRun & execute forward normalized window.Args.Parameters.
        var (badRemoteCode, _, _) = await Dispatch("bigquery.dryRun", new JsonObject
        {
            ["connectionId"] = connId,
            ["remote"] = new JsonObject { ["resultId"] = 1, ["kind"] = "rerun" },
            ["parameters"] = new JsonArray { new JsonObject { ["name"] = "x", ["type"] = "INT64", ["value"] = "42" } }
        });
        check(badRemoteCode == "INVALID_PARAMS", $"bigquery.dryRun rejects combining remote and parameters ({badRemoteCode})");

        windowedPageMode = true;
        var (winCode, winObj, winMsg) = await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["sql"] = "SELECT @x",
            ["maxRows"] = 0,
            ["timeoutSeconds"] = 30,
            ["noSession"] = true,
            ["residence"] = "windowed",
            ["parameters"] = new JsonArray
            {
                new JsonObject { ["name"] = "x", ["type"] = "INT64", ["value"] = "42" }
            }
        });
        var winResult = winObj as QueryResult;
        var winResultId = winResult?.ResultSets.FirstOrDefault()?.ResultId ?? 0;
        check(winCode == "ok" && winResultId > 0, $"windowed parameterized query executes cleanly ({winCode}: {winMsg})");

        if (winResultId > 0)
        {
            var (rerunDryCode, _, rerunDryMsg) = await Dispatch("bigquery.dryRun", new JsonObject
            {
                ["connectionId"] = connId,
                ["remote"] = new JsonObject { ["resultId"] = winResultId, ["kind"] = "rerun" }
            });
            var rerunDryQuery = seenBodies[^1]["configuration"]?["query"];
            check(rerunDryCode == "ok"
                && rerunDryQuery?["parameterMode"]?.GetValue<string>() == "NAMED"
                && rerunDryQuery?["queryParameters"]?[0]?["name"]?.GetValue<string>() == "x"
                && rerunDryQuery?["queryParameters"]?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "42",
                $"windowed rerun dryRun forwards window.Args.Parameters ({rerunDryCode}: {rerunDryMsg})");

            var (rerunExecCode, _, rerunExecMsg) = await Dispatch("results.remoteQuery", new JsonObject
            {
                ["resultId"] = winResultId,
                ["kind"] = "rerun",
                ["queryId"] = Guid.NewGuid().ToString("D")
            });
            var rerunExecQuery = seenBodies[^1]["configuration"]?["query"];
            check(rerunExecCode == "ok"
                && rerunExecQuery?["parameterMode"]?.GetValue<string>() == "NAMED"
                && rerunExecQuery?["queryParameters"]?[0]?["name"]?.GetValue<string>() == "x"
                && rerunExecQuery?["queryParameters"]?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "42",
                $"windowed rerun execute forwards window.Args.Parameters ({rerunExecCode}: {rerunExecMsg})");
        }

        // 5b. Windowed Re-run (and its dry run) normalizes raw renderer scalar DTOs (INT64 with spaces, BOOL uppercase, BYTES with newline) identically to initial jobs.insert.
        var (normWinCode, normWinObj, normWinMsg) = await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["sql"] = "SELECT @n, @flag, @bin",
            ["maxRows"] = 0,
            ["timeoutSeconds"] = 30,
            ["noSession"] = true,
            ["residence"] = "windowed",
            ["parameters"] = new JsonArray
            {
                new JsonObject { ["name"] = "n", ["type"] = "INT64", ["value"] = " 42 " },
                new JsonObject { ["name"] = "flag", ["type"] = "BOOL", ["value"] = " TRUE" },
                new JsonObject { ["name"] = "bin", ["type"] = "BYTES", ["value"] = "SGVs\nbG8=" }
            }
        });
        var firstInsertParamsJson = seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?.ToJsonString();
        var normWinResultId = (normWinObj as QueryResult)?.ResultSets.FirstOrDefault()?.ResultId ?? 0;
        check(normWinCode == "ok" && normWinResultId > 0
            && seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "42"
            && seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?[1]?["parameterValue"]?["value"]?.GetValue<string>() == "true"
            && seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?[2]?["parameterValue"]?["value"]?.GetValue<string>() == "SGVsbG8=",
            $"initial windowed execute normalizes INT64, BOOL, and multiline BYTES ({normWinCode}: {normWinMsg})");
        if (normWinResultId > 0)
        {
            var (normDryCode, _, normDryMsg) = await Dispatch("bigquery.dryRun", new JsonObject
            {
                ["connectionId"] = connId,
                ["remote"] = new JsonObject { ["resultId"] = normWinResultId, ["kind"] = "rerun" }
            });
            var rerunDryParamsJson = seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?.ToJsonString();
            var (normRerunCode, _, normRerunMsg) = await Dispatch("results.remoteQuery", new JsonObject
            {
                ["resultId"] = normWinResultId,
                ["kind"] = "rerun",
                ["queryId"] = Guid.NewGuid().ToString("D")
            });
            var rerunExecParamsJson = seenBodies[^1]["configuration"]?["query"]?["queryParameters"]?.ToJsonString();
            check(normDryCode == "ok" && normRerunCode == "ok"
                && rerunDryParamsJson == firstInsertParamsJson
                && rerunExecParamsJson == firstInsertParamsJson,
                $"rerun dryRun and execute send identical normalized queryParameters to initial jobs.insert (dry={normDryCode}: {normDryMsg}, exec={normRerunCode}: {normRerunMsg})");
        }

        // 6. Rerun of a re-attached parameterized windowed result recovers parameters from jobs.get.
        var (attachCode, attachObj, attachMsg) = await Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "attached_param_job_1",
            ["location"] = "US",
            ["adoptSession"] = false,
            ["maxRows"] = 0,
            ["residence"] = "windowed"
        });
        var attachResult = attachObj as QueryResult;
        var attachResultId = attachResult?.ResultSets.FirstOrDefault()?.ResultId ?? 0;
        check(attachCode == "ok" && attachResultId > 0, $"re-attached parameterized job opens windowed result ({attachCode}: {attachMsg} status={attachResult?.Status} err={attachResult?.Error?.Message})");
        if (attachResultId > 0)
        {
            var (attDryCode, _, attDryMsg) = await Dispatch("bigquery.dryRun", new JsonObject
            {
                ["connectionId"] = connId,
                ["remote"] = new JsonObject { ["resultId"] = attachResultId, ["kind"] = "rerun" }
            });
            var attDryQuery = seenBodies[^1]["configuration"]?["query"];
            check(attDryCode == "ok"
                && attDryQuery?["parameterMode"]?.GetValue<string>() == "NAMED"
                && attDryQuery?["queryParameters"]?[0]?["name"]?.GetValue<string>() == "x"
                && attDryQuery?["queryParameters"]?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "42",
                $"re-attached parameterized result rerun dryRun recovers parameters from jobs.get ({attDryCode}: {attDryMsg})");

            var (attRerunCode, _, attRerunMsg) = await Dispatch("results.remoteQuery", new JsonObject
            {
                ["resultId"] = attachResultId,
                ["kind"] = "rerun",
                ["queryId"] = Guid.NewGuid().ToString("D")
            });
            var attRerunQuery = seenBodies[^1]["configuration"]?["query"];
            check(attRerunCode == "ok"
                && attRerunQuery?["parameterMode"]?.GetValue<string>() == "NAMED"
                && attRerunQuery?["queryParameters"]?[0]?["name"]?.GetValue<string>() == "x"
                && attRerunQuery?["queryParameters"]?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "42",
                $"re-attached parameterized result rerun execute recovers parameters from jobs.get ({attRerunCode}: {attRerunMsg})");
        }

        // 7. CancelJob emits bigquery.jobSettled with final bytesBilled when BigQuery reports DONE.
        var bqConn = service.BigQuery.Find(connId)!;
        service.BigQuery.CancelJob(bqConn, "varia-alpha", "cancelled_scan_job_1", "US");
        var settledEvent = await WaitSettledAsync("cancelled_scan_job_1");
        check(settledEvent.Type == "bigquery.jobSettled" && settledEvent.Job.BytesBilled == 5368709120L && settledCounts.GetValueOrDefault("cancelled_scan_job_1") == 1,
            $"CancelJob emits bigquery.jobSettled with final bytesBilled ({settledEvent.Job.BytesBilled})");

        // 8. Detached non-adopting attach (AdoptSession: false) MUST NOT start WatchDetachedJob or emit bigquery.jobSettled (checked synchronously without sleep).
        holdAttachJobId = "non_adopting_detach_job";
        var detachQueryId = Guid.NewGuid().ToString("D");
        var attachTask = Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = detachQueryId,
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "non_adopting_detach_job",
            ["location"] = "US",
            ["adoptSession"] = false,
            ["maxRows"] = 0
        });
        await heldQueryEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = detachQueryId, ["detach"] = true });
        heldQueryRelease.TrySetResult();
        var (detCode, detObj, detMsg) = await attachTask;
        var detResult = detObj as QueryResult;
        holdAttachJobId = null;
        check(detCode == "ok" && detResult?.Status == "detached" && service.BigQuery.DetachedWatcherCount == 0 && settledCounts.GetValueOrDefault("non_adopting_detach_job") == 0,
            $"detached non-adopting attach does not start WatchDetachedJob or emit bigquery.jobSettled ({detCode}: {detMsg}, status={detResult?.Status}, watchers={service.BigQuery.DetachedWatcherCount})");

        // 9. Early Stop during an Open Results (AdoptSession: false) attach passes reportSettled: false to CancelJob and NEVER emits jobSettled.
        heldQueryEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        heldQueryRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        holdAttachJobId = "open_results_stop_job";
        var stopOpenQueryId = Guid.NewGuid().ToString("D");
        var stopOpenTask = Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = stopOpenQueryId,
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "open_results_stop_job",
            ["location"] = "US",
            ["adoptSession"] = false,
            ["maxRows"] = 0
        });
        await heldQueryEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = stopOpenQueryId });
        heldQueryRelease.TrySetResult();
        await stopOpenTask;
        await cancelSeenForOpenResults.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await WaitCancelDoneAsync("open_results_stop_job");
        holdAttachJobId = null;
        check(service.BigQuery.DetachedWatcherCount == 0 && settledCounts.GetValueOrDefault("open_results_stop_job") == 0,
            $"Open Results attach early Stop never emits jobSettled (watchers={service.BigQuery.DetachedWatcherCount}, count={settledCounts.GetValueOrDefault("open_results_stop_job")})");

        // 10. Slow-to-cancel job stays RUNNING past CancelSettleLimit, hands off to WatchDetachedJob, then turns DONE and emits jobSettled with final bytesBilled.
        service.BigQuery.CancelJob(bqConn, "varia-alpha", "slow_cancel_job_1", "US");
        await WaitWatcherStartedAsync("slow_cancel_job_1");
        var handedOff = service.BigQuery.DetachedWatcherCount > 0;
        slowCancelAllowDone.TrySetResult();
        var slowSettled = await WaitSettledAsync("slow_cancel_job_1");
        await WaitWatcherExitedAsync("slow_cancel_job_1");
        check(handedOff && slowSettled.Job.BytesBilled == 73400320L && settledCounts.GetValueOrDefault("slow_cancel_job_1") == 1 && service.BigQuery.DetachedWatcherCount == 0,
            $"slow-to-cancel job hands off to WatchDetachedJob after settle limit and emits exact bytesBilled once DONE (handedOff={handedOff}, bytes={slowSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault("slow_cancel_job_1")})");

        // 11. Positive WatchDetachedJob check (Fresh detach): emits exactly one jobSettled with final bytesBilled once DONE.
        service.BigQuery.WatchDetachedJob(bqConn, "varia-alpha", "fresh_detached_job_1", "US");
        var freshSettled = await WaitSettledAsync("fresh_detached_job_1");
        await WaitWatcherExitedAsync("fresh_detached_job_1");
        check(freshSettled.Job.BytesBilled == 31457280L && settledCounts.GetValueOrDefault("fresh_detached_job_1") == 1 && service.BigQuery.DetachedWatcherCount == 0,
            $"WatchDetachedJob emits exact bytesBilled once DONE and clears watcher (bytes={freshSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault("fresh_detached_job_1")})");

        // 12. Positive WatchHeld check (session tail turning DONE): emits jobSettled with final bytesBilled.
        var heldSession = new BigQueryTabSession(Guid.NewGuid().ToString("D"), bqConn);
        var heldTail = new BigQueryTail("held_tail_job_1", "US", cancelled: false, created: true);
        heldSession.Tail = heldTail;
        service.BigQuery.WatchHeld(heldSession, heldTail);
        var heldSettled = await WaitSettledAsync("held_tail_job_1");
        check(heldSettled.Job.BytesBilled == 41943040L && heldTail.Finished,
            $"WatchHeld emits jobSettled with final bytesBilled when session tail turns DONE (bytes={heldSettled.Job.BytesBilled})");

        // 13. Positive SettleAsync check: emits jobSettled with final bytesBilled.
        var settleSession = new BigQueryTabSession(Guid.NewGuid().ToString("D"), bqConn);
        settleSession.Tail = new BigQueryTail("settle_tail_job_1", "US", cancelled: false, created: true);
        await service.BigQuery.SettleAsync(settleSession, CancellationToken.None);
        var settleEv = await WaitSettledAsync("settle_tail_job_1");
        check(settleEv.Job.BytesBilled == 52428800L && settledCounts.GetValueOrDefault("settle_tail_job_1") == 1,
            $"SettleAsync emits jobSettled with final bytesBilled (bytes={settleEv.Job.BytesBilled})");

        // 14. WatchDetachedJob exits cleanly on Disconnect so credentials are not polled after connection closes.
        var (conn2Code, conn2Obj, _) = await Dispatch("connections.connect", new JsonObject
        {
            ["provider"] = "bigquery",
            ["project"] = "varia-alpha",
            ["authentication"] = "serviceAccountKey",
            ["keyFile"] = Guid.NewGuid().ToString("D"),
            ["dataset"] = "varia_fixture",
            ["credential"] = new JsonObject { ["source"] = "file", ["json"] = key.ToJsonString() }
        });
        var connId2 = ((ConnectionInfo)conn2Obj!).Id;
        var bqConn2 = service.BigQuery.Find(connId2)!;
        service.BigQuery.WatchDetachedJob(bqConn2, "varia-alpha", "disconnect_watch_job", "US");
        await disconnectWatcherPolled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("connections.disconnect", new JsonObject { ["connectionId"] = connId2 });
        await WaitWatcherExitedAsync("disconnect_watch_job");
        check(conn2Code == "ok" && service.BigQuery.DetachedWatcherCount == 0,
            $"WatchDetachedJob exits cleanly when connection disconnects (watchers={service.BigQuery.DetachedWatcherCount})");

        // 15. Adopting query.attach (Job History Re-attach / Hot Exit restore) for a job NOT inserted by this backend MUST NOT emit bigquery.jobSettled on cancel or detach!
        heldQueryEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        heldQueryRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        holdAttachJobId = "adopted_external_cancel_job";
        var adoptedCancelQid = Guid.NewGuid().ToString("D");
        var adoptedCancelTask = Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = adoptedCancelQid,
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "adopted_external_cancel_job",
            ["location"] = "US",
            ["adoptSession"] = true,
            ["maxRows"] = 0
        });
        await heldQueryEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = adoptedCancelQid });
        heldQueryRelease.TrySetResult();
        await adoptedCancelTask;
        await cancelSeenForAdoptedExternal.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await WaitCancelDoneAsync("adopted_external_cancel_job");
        holdAttachJobId = null;
        check(service.BigQuery.DetachedWatcherCount == 0 && settledCounts.GetValueOrDefault("adopted_external_cancel_job") == 0,
            $"cancelling an adopting attach of an external/restored job never emits jobSettled (watchers={service.BigQuery.DetachedWatcherCount}, count={settledCounts.GetValueOrDefault("adopted_external_cancel_job")})");

        heldQueryEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        heldQueryRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        holdAttachJobId = "adopted_external_detach_job";
        var adoptedDetachQid = Guid.NewGuid().ToString("D");
        var adoptedDetachTask = Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = adoptedDetachQid,
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "adopted_external_detach_job",
            ["location"] = "US",
            ["adoptSession"] = true,
            ["maxRows"] = 0
        });
        await heldQueryEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = adoptedDetachQid, ["detach"] = true });
        heldQueryRelease.TrySetResult();
        var (adDetCode, adDetObj, _) = await adoptedDetachTask;
        holdAttachJobId = null;
        check(adDetCode == "ok" && (adDetObj as QueryResult)?.Status == "detached" && service.BigQuery.DetachedWatcherCount == 0 && settledCounts.GetValueOrDefault("adopted_external_detach_job") == 0,
            $"detaching an adopting attach of an external/restored job never starts WatchDetachedJob or emits jobSettled (watchers={service.BigQuery.DetachedWatcherCount}, count={settledCounts.GetValueOrDefault("adopted_external_detach_job")})");

        // Non-reporting BigQueryTail (reportSettled: false) settled via SettleAsync never emits jobSettled.
        var nonReportSession = new BigQueryTabSession(Guid.NewGuid().ToString("D"), bqConn);
        nonReportSession.Tail = new BigQueryTail("non_report_tail_job", "US", cancelled: false, created: true, reportSettled: false);
        await service.BigQuery.SettleAsync(nonReportSession, CancellationToken.None);
        check(settledCounts.GetValueOrDefault("non_report_tail_job") == 0,
            $"SettleAsync does not emit jobSettled for a non-reporting tail (count={settledCounts.GetValueOrDefault("non_report_tail_job")})");

        // Closing a session with cancelJob: true while holding a non-reporting BigQueryTail cancels it without emitting jobSettled or spawning WatchDetachedJob.
        var closeSessionId = Guid.NewGuid().ToString("D");
        var closeSession = service.BigQuery.Session(closeSessionId, bqConn);
        closeSession.Tail = new BigQueryTail("close_non_report_tail_job", "US", cancelled: false, created: true, reportSettled: false);
        await service.BigQuery.CloseAsync(closeSessionId, transaction: null, abortOnRefusedCommit: false, token: CancellationToken.None, cancelJob: true);
        await cancelSeenForCloseNonReport.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await WaitCancelDoneAsync("close_non_report_tail_job");
        check(service.BigQuery.DetachedWatcherCount == 0 && settledCounts.GetValueOrDefault("close_non_report_tail_job") == 0,
            $"CloseAsync(cancelJob: true) on a non-reporting tail cancels without emitting jobSettled or spawning WatchDetachedJob (watchers={service.BigQuery.DetachedWatcherCount}, count={settledCounts.GetValueOrDefault("close_non_report_tail_job")})");

        // 16. Two consecutive reruns of a re-attached Console parameterized job (DATE '2026-1-5' and named-timezone TIMESTAMP) both succeed!
        var (conAttCode, conAttObj, conAttMsg) = await Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "attached_console_job_1",
            ["location"] = "US",
            ["adoptSession"] = false,
            ["maxRows"] = 0,
            ["residence"] = "windowed"
        });
        var conAttResultId = (conAttObj as QueryResult)?.ResultSets.FirstOrDefault()?.ResultId ?? 0;
        check(conAttCode == "ok" && conAttResultId > 0, $"re-attached Console parameterized job opens windowed result ({conAttCode}: {conAttMsg})");
        if (conAttResultId > 0)
        {
            var (rr1Code, rr1Obj, rr1Msg) = await Dispatch("results.remoteQuery", new JsonObject
            {
                ["resultId"] = conAttResultId,
                ["kind"] = "rerun",
                ["queryId"] = Guid.NewGuid().ToString("D")
            });
            var rr1ResultId = (rr1Obj as QueryResult)?.ResultSets.FirstOrDefault()?.ResultId ?? 0;
            var rr1Params = seenBodies[^1]["configuration"]?["query"]?["queryParameters"];
            check(rr1Code == "ok" && rr1ResultId > 0
                && rr1Params?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "2026-1-5"
                && rr1Params?[1]?["parameterValue"]?["value"]?.GetValue<string>() == "2026-01-05 10:00:00 America/New_York",
                $"first rerun of re-attached Console job succeeds with Console DATE & named-timezone TIMESTAMP ({rr1Code}: {rr1Msg})");

            if (rr1ResultId > 0)
            {
                var (rr2DryCode, _, rr2DryMsg) = await Dispatch("bigquery.dryRun", new JsonObject
                {
                    ["connectionId"] = connId,
                    ["remote"] = new JsonObject { ["resultId"] = rr1ResultId, ["kind"] = "rerun" }
                });
                var (rr2Code, rr2Obj, rr2Msg) = await Dispatch("results.remoteQuery", new JsonObject
                {
                    ["resultId"] = rr1ResultId,
                    ["kind"] = "rerun",
                    ["queryId"] = Guid.NewGuid().ToString("D")
                });
                var rr2Params = seenBodies[^1]["configuration"]?["query"]?["queryParameters"];
                check(rr2DryCode == "ok" && rr2Code == "ok" && (rr2Obj as QueryResult)?.Status == "completed"
                    && rr2Params?[0]?["parameterValue"]?["value"]?.GetValue<string>() == "2026-1-5"
                    && rr2Params?[1]?["parameterValue"]?["value"]?.GetValue<string>() == "2026-01-05 10:00:00 America/New_York",
                    $"second rerun dryRun and execute of re-attached Console job succeed without strict regex rejection (dry={rr2DryCode}: {rr2DryMsg}, exec={rr2Code}: {rr2Msg})");
            }
        }

        // 17. Fake-backed query.execute hand-offs to WatchDetachedJob:
        // (a) final jobs.get blocks until cancel (complete without summary) -> exactly one jobSettled with fake's bytesBilled.
        scenarioHoldEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        scenarioHoldRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        nextInsertScenario = "exec_complete_cancel";
        var execCompleteQid = Guid.NewGuid().ToString("D");
        var execCompleteTask = Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = execCompleteQid,
            ["sql"] = "SELECT 1",
            ["maxRows"] = 100,
            ["timeoutSeconds"] = 30,
            ["noSession"] = true
        });
        await scenarioHoldEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var execCompleteJobId = Volatile.Read(ref lastInsertedJobId)!;
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = execCompleteQid });
        scenarioHoldRelease.TrySetResult();
        var (ecCode, ecObj, _) = await execCompleteTask;
        var ecSettled = await WaitSettledAsync(execCompleteJobId);
        await WaitWatcherExitedAsync(execCompleteJobId);
        check(ecCode == "ok" && (ecObj as QueryResult)?.Status == "cancelled"
            && ecSettled.Job.BytesBilled == 83886080L
            && settledCounts.GetValueOrDefault(execCompleteJobId) == 1
            && service.BigQuery.DetachedWatcherCount == 0,
            $"query.execute cancelled during final jobs.get hands off to WatchDetachedJob and emits exact bytesBilled once (bytes={ecSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault(execCompleteJobId)})");

        // (b) noSession execute where poll throws transport error after insert and job later turns DONE -> WatchDetachedJob emits exact bytesBilled.
        nextInsertScenario = "exec_fresh_fault";
        var (efCode, efObj, _) = await Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = Guid.NewGuid().ToString("D"),
            ["sql"] = "SELECT 2",
            ["maxRows"] = 100,
            ["timeoutSeconds"] = 30,
            ["noSession"] = true
        });
        var execFaultJobId = Volatile.Read(ref lastInsertedJobId)!;
        var efSettled = await WaitSettledAsync(execFaultJobId);
        await WaitWatcherExitedAsync(execFaultJobId);
        check(efCode == "ok" && (efObj as QueryResult)?.Status == "failed"
            && efSettled.Job.BytesBilled == 94371840L
            && settledCounts.GetValueOrDefault(execFaultJobId) == 1
            && service.BigQuery.DetachedWatcherCount == 0,
            $"noSession query.execute poll transport failure hands off to WatchDetachedJob and emits exact bytesBilled once (bytes={efSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault(execFaultJobId)})");

        // (c) noSession execute detached while RUNNING -> WatchDetachedJob emits exact bytesBilled once DONE.
        scenarioHoldEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        scenarioHoldRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        nextInsertScenario = "exec_fresh_detach";
        var execDetachQid = Guid.NewGuid().ToString("D");
        var execDetachTask = Dispatch("query.execute", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = execDetachQid,
            ["sql"] = "SELECT 3",
            ["maxRows"] = 100,
            ["timeoutSeconds"] = 30,
            ["noSession"] = true
        });
        await scenarioHoldEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var execDetachJobId = Volatile.Read(ref lastInsertedJobId)!;
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = execDetachQid, ["detach"] = true });
        scenarioHoldRelease.TrySetResult();
        var (edCode, edObj, _) = await execDetachTask;
        var edSettled = await WaitSettledAsync(execDetachJobId);
        await WaitWatcherExitedAsync(execDetachJobId);
        check(edCode == "ok" && (edObj as QueryResult)?.Status == "detached"
            && edSettled.Job.BytesBilled == 104857600L
            && settledCounts.GetValueOrDefault(execDetachJobId) == 1
            && service.BigQuery.DetachedWatcherCount == 0,
            $"noSession query.execute detach while RUNNING hands off to WatchDetachedJob and emits exact bytesBilled once (bytes={edSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault(execDetachJobId)})");

        // 18. Fake-backed results.remoteQuery hand-offs to WatchDetachedJob:
        // (a) final jobs.get blocks until cancel (complete without summary) -> exactly one jobSettled with fake's bytesBilled.
        if (winResultId > 0)
        {
            scenarioHoldEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            scenarioHoldRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            nextInsertScenario = "remote_complete_cancel";
            var remCompleteQid = Guid.NewGuid().ToString("D");
            var remCompleteTask = Dispatch("results.remoteQuery", new JsonObject
            {
                ["resultId"] = winResultId,
                ["kind"] = "rerun",
                ["queryId"] = remCompleteQid
            });
            await scenarioHoldEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var remCompleteJobId = Volatile.Read(ref lastInsertedJobId)!;
            await Dispatch("query.cancel", new JsonObject { ["queryId"] = remCompleteQid });
            scenarioHoldRelease.TrySetResult();
            var (rcCode, rcObj, _) = await remCompleteTask;
            var rcSettled = await WaitSettledAsync(remCompleteJobId);
            await WaitWatcherExitedAsync(remCompleteJobId);
            check(rcCode == "ok" && (rcObj as QueryResult)?.Status == "cancelled"
                && rcSettled.Job.BytesBilled == 115343360L
                && settledCounts.GetValueOrDefault(remCompleteJobId) == 1
                && service.BigQuery.DetachedWatcherCount == 0,
                $"results.remoteQuery cancelled during final jobs.get hands off to WatchDetachedJob and emits exact bytesBilled once (bytes={rcSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault(remCompleteJobId)})");

            // (b) results.remoteQuery poll transport error after insert -> WatchDetachedJob emits exact bytesBilled once DONE.
            nextInsertScenario = "remote_poll_fault";
            var (rfCode, rfObj, _) = await Dispatch("results.remoteQuery", new JsonObject
            {
                ["resultId"] = winResultId,
                ["kind"] = "rerun",
                ["queryId"] = Guid.NewGuid().ToString("D")
            });
            var remFaultJobId = Volatile.Read(ref lastInsertedJobId)!;
            var rfSettled = await WaitSettledAsync(remFaultJobId);
            await WaitWatcherExitedAsync(remFaultJobId);
            check(rfCode == "ok" && (rfObj as QueryResult)?.Status == "failed"
                && rfSettled.Job.BytesBilled == 125829120L
                && settledCounts.GetValueOrDefault(remFaultJobId) == 1
                && service.BigQuery.DetachedWatcherCount == 0,
                $"results.remoteQuery poll transport failure hands off to WatchDetachedJob and emits exact bytesBilled once (bytes={rfSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault(remFaultJobId)})");
        }

        // 19. In-session recovered query.attach with owned: true stopped while RUNNING emits exactly one bigquery.jobSettled with the fake's bytesBilled.
        heldQueryEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        heldQueryRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        holdAttachJobId = "owned_recovered_stop_job";
        var ownedStopQid = Guid.NewGuid().ToString("D");
        var ownedStopTask = Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = ownedStopQid,
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "owned_recovered_stop_job",
            ["location"] = "US",
            ["adoptSession"] = true,
            ["owned"] = true,
            ["maxRows"] = 0
        });
        await heldQueryEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = ownedStopQid });
        heldQueryRelease.TrySetResult();
        var (osCode, osObj, osMsg) = await ownedStopTask;
        var ownedSettled = await WaitSettledAsync("owned_recovered_stop_job");
        await WaitCancelDoneAsync("owned_recovered_stop_job");
        holdAttachJobId = null;
        check(osCode == "ok" && (osObj as QueryResult)?.Status == "cancelled"
            && ownedSettled.Job.BytesBilled == 136314880L
            && settledCounts.GetValueOrDefault("owned_recovered_stop_job") == 1
            && service.BigQuery.DetachedWatcherCount == 0,
            $"owned recovered query.attach stopped while RUNNING emits exactly one jobSettled with fake bytesBilled ({osCode}: {osMsg}, bytes={ownedSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault("owned_recovered_stop_job")})");

        // 20. Stop during OwnJobAsync on an owned: true recovered query.attach RUNNING in a BigQuery session hands off to WatchDetachedJob and emits exact bytesBilled once.
        scenarioHoldEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        scenarioHoldRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var ownJobStopQid = Guid.NewGuid().ToString("D");
        var ownJobStopTask = Dispatch("query.attach", new JsonObject
        {
            ["connectionId"] = connId,
            ["sessionId"] = Guid.NewGuid().ToString("D"),
            ["queryId"] = ownJobStopQid,
            ["jobKey"] = Guid.NewGuid().ToString("D"),
            ["project"] = "varia-alpha",
            ["jobId"] = "owned_ownjob_stop_job",
            ["location"] = "US",
            ["adoptSession"] = true,
            ["owned"] = true,
            ["maxRows"] = 0
        });
        await scenarioHoldEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Dispatch("query.cancel", new JsonObject { ["queryId"] = ownJobStopQid });
        scenarioHoldRelease.TrySetResult();
        var (ojsCode, ojsObj, ojsMsg) = await ownJobStopTask;
        var ownJobSettled = await WaitSettledAsync("owned_ownjob_stop_job");
        await WaitWatcherExitedAsync("owned_ownjob_stop_job");
        check(ojsCode == "ok" && (ojsObj as QueryResult)?.Status == "cancelled"
            && ownJobSettled.Job.BytesBilled == 146800640L
            && settledCounts.GetValueOrDefault("owned_ownjob_stop_job") == 1
            && service.BigQuery.DetachedWatcherCount == 0,
            $"owned recovered query.attach stopped during OwnJobAsync while RUNNING in session emits exactly one jobSettled ({ojsCode}: {ojsMsg}, bytes={ownJobSettled.Job.BytesBilled}, count={settledCounts.GetValueOrDefault("owned_ownjob_stop_job")})");
    }

    private static void FactSlotSizeAndCodec(Action<bool, string> check)
    {
        // 1. Struct size invariant: Unsafe.SizeOf<BigQueryFactSlot>() == 64!
        check(Unsafe.SizeOf<BigQueryFactSlot>() == 64 && BigQueryFacts.SlotBytes == 64,
            $"BigQueryFactSlot remains exactly 64 bytes with widened ushort Flags (actual: {Unsafe.SizeOf<BigQueryFactSlot>()})");

        // 2. FactFits rejects unknown flag bits and rejects RequirePartitionFilter when !Present.
        var unknownBit = BigQueryFactSlot.Of(new BigQueryObjectFacts(100, true), -1, -1, -1);
        unknownBit.Flags |= (BigQueryFactFlags)512;
        check(!IndexFileUnit.FactFits(unknownBit, definitionsLeftOut: false), "FactFits rejects unknown BigQueryFactFlags bits");

        var notPresentWithReq = BigQueryFactSlot.Empty;
        notPresentWithReq.Flags = BigQueryFactFlags.RequirePartitionFilter;
        check(!IndexFileUnit.FactFits(notPresentWithReq, definitionsLeftOut: false), "FactFits rejects RequirePartitionFilter when !Present");

        // 3. Build a BigQuery dataset index containing one table with RequirePartitionFilter = true and one with false.
        var tableWithFilter = new Table
        {
            Type = "TABLE",
            CreationTime = 1_700_000_000_000,
            LastModifiedTime = 1_700_000_010_000,
            NumRows = 500_000,
            NumBytes = 250L * 1024 * 1024,
            RequirePartitionFilter = true,
            TimePartitioning = new TimePartitioning { Type = "DAY", Field = "event_date" },
            Clustering = new Clustering { Fields = ["tenant_id", "region"] },
            Schema = new TableSchema
            {
                Fields =
                [
                    new TableFieldSchema { Name = "event_date", Type = "DATE", Mode = "REQUIRED" },
                    new TableFieldSchema { Name = "tenant_id", Type = "STRING", Mode = "NULLABLE" },
                    new TableFieldSchema { Name = "region", Type = "STRING", Mode = "NULLABLE" }
                ]
            }
        };
        var detailReq = BigQueryEntries.FromTable(tableWithFilter);
        check(detailReq.RequirePartitionFilter, "BigQueryEntries.FromTable captures RequirePartitionFilter = true");

        var tablePlain = new Table
        {
            Type = "TABLE",
            CreationTime = 1_700_000_000_000,
            NumBytes = 1024,
            Schema = new TableSchema { Fields = [new TableFieldSchema { Name = "id", Type = "INT64" }] }
        };
        var detailPlain = BigQueryEntries.FromTable(tablePlain);
        check(!detailPlain.RequirePartitionFilter, "BigQueryEntries.FromTable defaults RequirePartitionFilter to false");

        var limits = new ObjectIndexLimits();
        var budget = new IndexBudget(64 * 1024 * 1024);
        var pool = new StringPool(budget);
        var reader = new BigQueryReader(limits, pool, null);
        var entries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, "events_guarded", 1_700_000_000_000, 1_700_000_010_000, Detail: detailReq),
            new("bqTable", "bqTables", null, "tiny_lookup", 1_700_000_000_000, 1_700_000_010_000, Detail: detailPlain)
        };
        var read = reader.Read("proj-1", "analytics", entries, children: true, definitions: true)!;
        check(read is not null && read.Facts is not null, "BigQueryReader built dataset index with RequirePartitionFilter table");

        // Verify EditorLookup exposes RequirePartitionFilter on both LanguageLookupObject and LanguageLookupItem.
        var bqLookup = new BigQueryLookup("proj-1", [], [read!], null, [], building: false, built: true, budget);
        var ans = EditorLookup.Answer(bqLookup, new LanguageLookupArgs(Guid.NewGuid().ToString("D"), [
            new(["proj-1", "analytics", "events_guarded"]),
            new(["proj-1", "analytics", "tiny_lookup"]),
            new(["proj-1", "analytics"])
        ]));
        check(ans.Answers[0].Object?.RequirePartitionFilter == true
            && ans.Answers[1].Object?.RequirePartitionFilter is null
            && ans.Answers[2].Items.First(i => i.Name == "events_guarded").RequirePartitionFilter == true
            && ans.Answers[2].Items.First(i => i.Name == "tiny_lookup").RequirePartitionFilter is null,
            "EditorLookup surfaces RequirePartitionFilter on LanguageLookupObject and LanguageLookupItem");

        // 4. IndexUnitCodec round-trip through BOTH Decode AND DecodeNames!
        var (summary, blocks) = IndexUnitCodecChecks.Encode(read!, IndexUnitKind.Dataset);
        check((summary.Flags & IndexUnitSummary.Flag.FactExtraFlags) != 0,
            "IndexUnitCodec sets Flag.FactExtraFlags when a dataset has RequirePartitionFilter = true");

        // Decode path 1: Full Decode
        var fullHeld = new IndexFileUnit.Segments<object?>();
        var fullAcct = new IndexFileUnit.PooledAccount(limits, pool, null, bigQuery: true, 0, 0);
        var fullLoaded = IndexUnitCodec.Decode(summary, blocks, fullAcct, children: true, fullHeld, CancellationToken.None);
        var fullReqIdx = Enumerable.Range(0, fullLoaded.Table.NamesCount).First(i => fullLoaded.Table.Name(i) == "events_guarded");
        var fullPlainIdx = Enumerable.Range(0, fullLoaded.Table.NamesCount).First(i => fullLoaded.Table.Name(i) == "tiny_lookup");
        check(fullLoaded.Facts?.Of(fullReqIdx)?.RequirePartitionFilter == true
            && fullLoaded.Facts?.Of(fullPlainIdx)?.RequirePartitionFilter == false,
            "IndexUnitCodec.Decode preserves RequirePartitionFilter across round-trip");

        // Decode path 2: DecodeNames (Names-only startup reload path)
        var namesHeld = new IndexFileUnit.Segments<object?>();
        var namesAcct = new IndexFileUnit.PooledAccount(limits, pool, null, bigQuery: true, 0, 0);
        var namesLoaded = IndexUnitCodec.DecodeNames(summary, blocks, namesAcct, namesHeld, CancellationToken.None);
        check(namesLoaded.Facts?.Of(fullReqIdx)?.RequirePartitionFilter == true
            && namesLoaded.Facts?.Of(fullPlainIdx)?.RequirePartitionFilter == false,
            "IndexUnitCodec.DecodeNames preserves RequirePartitionFilter across round-trip");

        // 4b. All three cold stub readers (InSlotStubNames.Parse, StubNamesStreamer, StubNamesScanFilter)
        // must cleanly parse encoded BigQuery dataset units with Flag.FactExtraFlags set.
        var rawNamesForCold = blocks.Raw(IndexSection.Names, 0);
        var inSlot = InSlotStubNames.Parse(rawNamesForCold, 0, rawNamesForCold.Length, summary);
        check(inSlot is not null
            && inSlot.GetName(fullReqIdx) == "events_guarded"
            && inSlot.GetName(fullPlainIdx) == "tiny_lookup",
            "InSlotStubNames.Parse cleanly reads dataset unit with Flag.FactExtraFlags set");

        var streamer = new StubNamesStreamer(summary, [fullReqIdx, fullPlainIdx]);
        var streamerOk = streamer.FeedBlock(rawNamesForCold, isLastBlock: true) && streamer.Finished;
        var resolvedStub = streamerOk ? streamer.BuildResult() : null;
        check(streamerOk && resolvedStub is not null
            && resolvedStub.GetName(fullReqIdx) == "events_guarded"
            && resolvedStub.GetName(fullPlainIdx) == "tiny_lookup",
            "StubNamesStreamer cleanly streams dataset unit with Flag.FactExtraFlags set");

        var coldQuery = new SearchQuery("events_guarded", false, false, false, true, false, null, null, 100);
        var coldPreFilter = ColdSearchPreFilter.Create(coldQuery).Names;
        var scanFilter = new StubNamesScanFilter(summary, coldPreFilter, dbNameMatchesPreFilter: false, coldQuery, hotScannedEntries: 0);
        var pass0Ok = scanFilter.FeedBlock(rawNamesForCold, isLastBlock: true);
        var pass1Ok = pass0Ok && (scanFilter.Finished || scanFilter.FeedBlock(rawNamesForCold, isLastBlock: true));
        check(pass0Ok && pass1Ok && scanFilter.Finished && scanFilter.CandidateCount >= 1,
            $"StubNamesScanFilter cleanly scans dataset unit with Flag.FactExtraFlags set (candidates={scanFilter.CandidateCount})");

        // 5. Legacy 61-byte unit (no RequirePartitionFilter -> Flag.FactExtraFlags NOT set) decodes cleanly with RequirePartitionFilter = false.
        var legacyReader = new BigQueryReader(limits, pool, null);
        var legacyRead = legacyReader.Read("proj-1", "legacy_ds", [new("bqTable", "bqTables", null, "tiny_lookup", 1_700_000_000_000, 1_700_000_010_000, Detail: detailPlain)], true, true)!;
        var (legacySummary, legacyBlocks) = IndexUnitCodecChecks.Encode(legacyRead, IndexUnitKind.Dataset);
        check((legacySummary.Flags & IndexUnitSummary.Flag.FactExtraFlags) == 0,
            "dataset without RequirePartitionFilter omits Flag.FactExtraFlags (legacy 61-byte layout)");
        var legacyHeld = new IndexFileUnit.Segments<object?>();
        var legacyLoaded = IndexUnitCodec.DecodeNames(legacySummary, legacyBlocks, new IndexFileUnit.PooledAccount(limits, pool, null, bigQuery: true, 0, 0), legacyHeld, CancellationToken.None);
        var legacyTblIdx = Enumerable.Range(0, legacyLoaded.Table.NamesCount).First(i => legacyLoaded.Table.Name(i) == "tiny_lookup");
        check(legacyLoaded.Facts?.Of(legacyTblIdx)?.RequirePartitionFilter == false,
            "legacy 61-byte unit decodes cleanly with RequirePartitionFilter = false");

        // 6. Hostile extra-flags tests: tamper extra-flags bytes to set unknown bit (0x02) AND set RequirePartitionFilter on entry 0 (!Present dataset slot).
        // Locate the extra-flags bytes right after the 61-byte fact slots in the single Names block.
        var rawNames = blocks.Raw(IndexSection.Names, 0);
        // Find our 3-byte extra flags array [0, 1, 0] right before shardCount (i32 = 0) and first name text.
        // We know namesCount == 3 (dataset entry 0 has Present=false, events_guarded has RequirePartitionFilter=true, tiny_lookup has false).
        // Confirm exact offset by encoding an identical unit with extra flags cleared? Even cleaner: scan backwards from end for [0, 1, 0, 0, 0, 0, 0] or compute exact offset by diffing against a copy with Flag cleared?
        // Actually, compute exact offset from rawNames by finding the single position where setting byte to 0x02 breaks Decode AND DecodeNames with Corrupt!
        var extraOffset = FindExtraFlagsOffset(rawNames, summary, blocks, limits, pool);
        check(extraOffset >= 0, "located extra-flags array offset in encoded Names block");
        if (extraOffset >= 0)
        {
            // Tamper A: unknown extra-flag bit (0x02) on entry 1 (events_guarded)
            var badBitBlocks = blocks.Copy();
            var badBitRaw = (byte[])rawNames.Clone();
            badBitRaw[extraOffset + 1] = 0x02;
            badBitBlocks.Store(IndexSection.Names, 0, badBitRaw);
            check(DecodeFailsCorrupt(summary, badBitBlocks, limits, pool, namesOnly: false)
                && DecodeFailsCorrupt(summary, badBitBlocks, limits, pool, namesOnly: true),
                "both Decode and DecodeNames reject unknown extra-flag bits as Corrupt");

            // Tamper B: RequirePartitionFilter (0x01) on entry 0 (!Present dataset entry)
            var badPresentBlocks = blocks.Copy();
            var badPresentRaw = (byte[])rawNames.Clone();
            badPresentRaw[extraOffset] = 0x01;
            badPresentBlocks.Store(IndexSection.Names, 0, badPresentRaw);
            check(DecodeFailsCorrupt(summary, badPresentBlocks, limits, pool, namesOnly: false)
                && DecodeFailsCorrupt(summary, badPresentBlocks, limits, pool, namesOnly: true),
                "both Decode and DecodeNames reject RequirePartitionFilter on !Present slot as Corrupt");
        }

        // 7. IndexUnitSummary.From rejects Flag.FactExtraFlags on non-Dataset units and rejects unknown bit 16384.
        var sqlSummaryBytes = summary with { Kind = IndexUnitKind.Database, Provider = IndexProvider.SqlServer };
        check(IndexUnitSummary.From(sqlSummaryBytes.ToBytes()) is null,
            "IndexUnitSummary.From rejects Flag.FactExtraFlags on non-Dataset units");
        var unknownSummaryBytes = summary.ToBytes();
        var flagVal = System.Buffers.Binary.BinaryPrimitives.ReadUInt16LittleEndian(unknownSummaryBytes.AsSpan(4));
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(unknownSummaryBytes.AsSpan(4), (ushort)(flagVal | 16384));
        check(IndexUnitSummary.From(unknownSummaryBytes) is null,
            "IndexUnitSummary.From rejects unknown summary flag bit 16384");
    }

    private static int FindExtraFlagsOffset(byte[] rawNames, IndexUnitSummary summary, IndexUnitCodecChecks.Blocks blocks, ObjectIndexLimits limits, StringPool pool)
    {
        // Pattern: 3 extra-flag bytes [0, 1, 0] followed immediately by shardCount (int32 0 = four 0 bytes).
        for (var i = 0; i <= rawNames.Length - 7; i++)
        {
            if (rawNames[i] == 0 && rawNames[i + 1] == 1 && rawNames[i + 2] == 0
                && rawNames[i + 3] == 0 && rawNames[i + 4] == 0 && rawNames[i + 5] == 0 && rawNames[i + 6] == 0)
            {
                // Verify mutating i+1 from 1 to 0 flips RequirePartitionFilter to false on DecodeNames cleanly!
                var probe = blocks.Copy();
                var copy = (byte[])rawNames.Clone();
                copy[i + 1] = 0;
                probe.Store(IndexSection.Names, 0, copy);
                try
                {
                    var held = new IndexFileUnit.Segments<object?>();
                    var loaded = IndexUnitCodec.DecodeNames(summary, probe, new IndexFileUnit.PooledAccount(limits, pool, null, bigQuery: true, 0, 0), held, CancellationToken.None);
                    if (loaded.Facts?.Of(1)?.RequirePartitionFilter == false) return i;
                }
                catch { }
            }
        }
        return -1;
    }

    private static bool DecodeFailsCorrupt(IndexUnitSummary summary, IndexUnitCodecChecks.Blocks blocks, ObjectIndexLimits limits, StringPool pool, bool namesOnly)
    {
        var held = new IndexFileUnit.Segments<object?>();
        var acct = new IndexFileUnit.PooledAccount(limits, pool, null, bigQuery: true, 0, 0);
        try
        {
            if (namesOnly) IndexUnitCodec.DecodeNames(summary, blocks, acct, held, CancellationToken.None);
            else IndexUnitCodec.Decode(summary, blocks, acct, children: true, held, CancellationToken.None);
            return false;
        }
        catch (IndexFileRefused ex)
        {
            return ex.Problem == IndexFileProblem.Corrupt;
        }
        finally
        {
            pool.Release(held.ToArray());
        }
    }
}
