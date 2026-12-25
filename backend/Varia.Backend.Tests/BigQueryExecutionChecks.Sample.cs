using System.Text.Json.Nodes;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.BigQuery;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>
/// Load sample and Re-run of a windowed result offline (docs/bigquery.md, Load a sample, Expiry): the random sample's SQL,
/// results.remoteQuery's sample and rerun kinds and their estimates through the scripted fake, their refusals, and Stop or the
/// source's release cancelling them. No request leaves the process.
/// </summary>
internal static partial class BigQueryExecutionChecks
{
    static async Task SamplesAsync(Action<bool, string> check)
    {
        SampleSqlShapes(check);
        await FirstRowsSampleAsync(check);
        await RandomSampleAsync(check);
        await RerunAsync(check);
        await AttachedRerunAsync(check);
        await ScriptChildRerunAsync(check);
        await ScriptParentRerunAsync(check);
        await SampleRefusalsAsync(check);
        await SampleStopsAsync(check);
    }

    static JsonObject Sample(uint resultId, int rows, string method, string? queryId = null) => new()
    {
        ["queryId"] = queryId ?? Guid.NewGuid().ToString(), ["resultId"] = resultId, ["generation"] = 1, ["kind"] = "sample", ["rows"] = rows, ["method"] = method
    };

    static JsonObject Rerun(uint resultId, string? queryId = null) => new() { ["queryId"] = queryId ?? Guid.NewGuid().ToString(), ["resultId"] = resultId, ["generation"] = 1, ["kind"] = "rerun" };

    static JsonObject RemoteDryRun(Harness harness, JsonObject remote)
    {
        var copy = (JsonObject)remote.DeepClone();
        copy.Remove("queryId");
        return new JsonObject { ["connectionId"] = harness.ConnectionId, ["remote"] = copy };
    }

    static void SampleSqlShapes(Action<bool, string> check)
    {
        check(BigQueryViewSql.SamplePercent(1000, 3000) == 36.666667 && BigQueryViewSql.SamplePercent(3000, 3000) == 100 && BigQueryViewSql.SamplePercent(5000, 3000) == 100
            && BigQueryViewSql.SamplePercent(1, 1_000_000_000_000) == 0.000001 && BigQueryViewSql.SamplePercent(10, 0) == 100 && BigQueryViewSql.SamplePercent(95, 100) == 100,
            "a random sample asks for the rows' share with 10% to spare, rounded up to a millionth, from a millionth to 100: " + BigQueryViewSql.SamplePercent(1000, 3000));
        var parameters = new List<QueryParameter>();
        var sql = BigQueryViewSql.Sample(ViewTable, 1000, 3000, parameters);
        check(sql == "SELECT * FROM `varia-emulator`.`_anon0123`.`anon_result_1` TABLESAMPLE SYSTEM (@percent PERCENT) LIMIT @rows"
            && parameters.Count == 2 && parameters[0] is { Name: "percent", ParameterType.Type: "FLOAT64", ParameterValue.Value: "36.666667" }
            && parameters[1] is { Name: "rows", ParameterType.Type: "INT64", ParameterValue.Value: "1000" },
            "a random sample reads the result table with TABLESAMPLE SYSTEM, its percent and rows as parameters: " + sql + " " + string.Join(", ", parameters.Select(p => p.Name + "=" + p.ParameterValue.Value)));
        check(new[] { BigQuerySql.SampleOpen, BigQuerySql.SamplePercentParameter, BigQuerySql.SampleLimit, BigQuerySql.SampleRowsParameter }.All(BigQuerySql.ViewFragments.Contains),
            "the sample's fragments are in the linted view fragments");
        var tiny = new List<QueryParameter>();
        BigQueryViewSql.Sample(ViewTable, 1000, 1_100_000_000, tiny);
        var floor = new List<QueryParameter>();
        BigQueryViewSql.Sample(ViewTable, 1, 1_000_000_000_000, floor);
        check(tiny[0].ParameterValue.Value == "0.000101" && floor[0].ParameterValue.Value == "0.000001",
            $"a small percent is written in plain decimals, never in exponent form: {tiny[0].ParameterValue.Value} {floor[0].ParameterValue.Value}");
        check(SqlService.ShortSample(1000, 1000, 3000) == "" && SqlService.ShortSample(20, 1000, 20) == "" && SqlService.ShortSample(200, 1000, 3000).Contains("fewer rows than asked", StringComparison.Ordinal)
            && SqlService.ShortSample(0, 1000, 3000).Contains("held no rows", StringComparison.Ordinal),
            "a random sample that holds fewer rows than asked, or than the table has, says why");
    }

    static async Task FirstRowsSampleAsync(Action<bool, string> check)
    {
        var (harness, id) = await WindowedAsync();
        using var _ = harness;
        var inserts = harness.Jobs.InsertedIds.Count;
        // Its estimate is free and asks nothing of BigQuery.
        var reads = harness.Jobs.TableReads.Count;
        var (dry, estimate, dryMessage) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Sample(id, 100, "first")));
        check(dry == "ok" && estimate is BigQueryDryRunResult { BytesProcessed: 0, Faked: false } && harness.Jobs.TableReads.Count == reads && harness.Jobs.InsertedIds.Count == inserts,
            $"a first-rows sample's estimate is 0 bytes, asked of no one: {dry} {dryMessage} {estimate} {harness.Jobs.TableReads.Count - reads}");
        var (code, result, events, message) = await Run(harness, "results.remoteQuery", Sample(id, 100, "first"));
        var set = result?.ResultSets.SingleOrDefault();
        var stored = set is null ? null : harness.Service.Results.Find(set.ResultId);
        var rows = set is null ? [] : harness.Rows(set);
        var tableReads = harness.Jobs.TableReads.Skip(reads).ToList();
        check(code == "ok" && result?.Status == "completed" && set is { Residence: "memory", RowsStored: 100 } && stored is { Derived: true } && set.ResultId != id
            && harness.Service.Results.Find(id)?.IsRemote == true && harness.Jobs.InsertedIds.Count == inserts
            && rows.Select(row => row[0].Text).SequenceEqual(Enumerable.Range(0, 100).Select(i => i.ToString(Inv)))
            && tableReads.Count > 0 && tableReads[0].StartIndex == 0 && tableReads.All(read => read.MaxResults <= 100)
            && Types(events).Contains("resultSet.opened") && Types(events).Contains("resultSet.closed"),
            $"a first-rows sample reads the table's first rows into a new result in memory, with no job: {code} {message} {result?.Status} {set?.Residence} {set?.RowsStored} {stored?.Derived} inserts={harness.Jobs.InsertedIds.Count - inserts} reads={string.Join(";", tableReads)}");
        check(Says(result, "The sample holds 100 of 3,000 rows.") && Says(result, "read free of charge, without a job") && result?.Job is null,
            "a first-rows sample says what it holds and that it ran no job: " + Texts(result?.Messages ?? []));
        // One that does not fit stops only itself: its source's budget keeps running.
        var (big, bigResult, _, bigMessage) = await Run(harness, "results.remoteQuery", Sample(id, 3000, "first"));
        var bigSet = bigResult?.ResultSets.SingleOrDefault();
        check(big == "ok" && bigSet is { Residence: "memory" } && bigSet.RowsStored < 3000 && bigSet.Truncated is not null
            && harness.Service.Results.Find(id)!.Budget.Stopped == TruncationReason.None,
            $"a first-rows sample past the budget keeps the rows read and never stops its source: {big} {bigMessage} {bigResult?.Status} {bigSet?.RowsStored} {bigSet?.Truncated} {harness.Service.Results.Find(id)!.Budget.Stopped}");
        // Rate limits (HTTP 429 / rateLimitExceeded) on tabledata.list back off and retry, then fail QUOTA if exhausted.
        harness.Service.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
        harness.Jobs.TableDataStatus = 0;
        lock (harness.Jobs.TableDataReplies)
        {
            harness.Jobs.TableDataReplies.Enqueue(429);
            harness.Jobs.TableDataReplies.Enqueue(429);
        }
        var readsBeforeRetry = harness.Jobs.TableReads.Count;
        var (retried, retriedResult, _, retriedMessage) = await Run(harness, "results.remoteQuery", Sample(id, 50, "first"));
        var retriedSet = retriedResult?.ResultSets.SingleOrDefault();
        check(retried == "ok" && retriedResult?.Status == "completed" && retriedSet is { Residence: "memory", RowsStored: 50 }
            && harness.Jobs.TableReads.Count - readsBeforeRetry >= 3,
            $"a first-rows sample retries HTTP 429 rateLimitExceeded with backoff: {retried} {retriedMessage} {retriedResult?.Status} rows={retriedSet?.RowsStored} reads={harness.Jobs.TableReads.Count - readsBeforeRetry}");
        harness.Service.RateLimitAttempts = 2;
        harness.Jobs.TableDataStatus = 429;
        var (exhausted, exhaustedResult, _, exhaustedMessage) = await Run(harness, "results.remoteQuery", Sample(id, 50, "first"));
        harness.Jobs.TableDataStatus = 0;
        check(exhausted == "ok" && exhaustedResult is { Status: "failed", Error.Code: "QUOTA" },
            $"a first-rows sample fails QUOTA after exhausting rate-limit retries: {exhausted} {exhaustedMessage} {exhaustedResult?.Status} {exhaustedResult?.Error?.Code}");
        // An expired table answers REMOTE_EXPIRED.
        harness.Jobs.TableDataStatus = 404;
        var (gone, goneResult, _, goneMessage) = await Run(harness, "results.remoteQuery", Sample(id, 100, "first"));
        check(gone == "ok" && goneResult is { Status: "failed", Error.Code: "REMOTE_EXPIRED" } && goneResult.ResultSets.Count == 0,
            $"a first-rows sample of an expired table answers REMOTE_EXPIRED: {gone} {goneMessage} {goneResult?.Status} {goneResult?.Error?.Code} {goneResult?.Error?.Message}");
    }

    static async Task RandomSampleAsync(Action<bool, string> check)
    {
        var (harness, id) = await WindowedAsync();
        using var _ = harness;
        var (dry, estimate, dryMessage) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Sample(id, 1000, "random")));
        check(dry == "ok" && estimate is BigQueryDryRunResult { Faked: true }, $"a random sample is estimated (faked in emulator mode): {dry} {dryMessage} {estimate}");
        // The fake answers the sample's rows: BigQuery's pick of about a third of the table, cut at LIMIT.
        harness.Jobs.Rows = [.. harness.Jobs.Rows.Take(200)];
        var (code, result, _, message) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        var set = result?.ResultSets.SingleOrDefault();
        var body = harness.Jobs.InsertBodies.Last();
        var query = body["configuration"]!["query"]!;
        var parameters = query["queryParameters"]!.AsArray().Select(p => p!["name"]!.GetValue<string>() + ":" + p["parameterType"]!["type"]!.GetValue<string>() + "=" + p["parameterValue"]!["value"]!.GetValue<string>()).ToArray();
        check(code == "ok" && result?.Status == "completed" && set is { Residence: "memory", RowsStored: 200 } && harness.Service.Results.Find(set.ResultId) is { Derived: true }
            && InsertedSql(harness) == "SELECT * FROM `varia-emulator`.`_anon0123`.`anon_result_1` TABLESAMPLE SYSTEM (@percent PERCENT) LIMIT @rows"
            && parameters.SequenceEqual(["percent:FLOAT64=36.666667", "rows:INT64=1000"]) && query["createSession"] is null && query["connectionProperties"] is null
            && body["configuration"]!["labels"]?["varia_client"]?.GetValue<string>() == "varia",
            $"a random sample runs TABLESAMPLE over the result table outside any session, into memory: {code} {message} {result?.Status} {set?.Residence} {set?.RowsStored} {InsertedSql(harness)} {string.Join(",", parameters)}");
        check(Says(result, "The sample holds 200 of 3,000 rows. BigQuery's pick held fewer rows than asked") && Says(result, "BigQuery job ") && result?.Job is not null,
            "a random sample names its job and what it holds in Messages: " + Texts(result?.Messages ?? []));
        check(!Says(result, "under about 1 GB"), "a random sample of a table of unknown size says nothing of blocks: " + Texts(result?.Messages ?? []));
        // TABLESAMPLE's limitations: a table under about 1 GB is one block, read whole, so its sample is no random pick.
        harness.Jobs.TableBytes = 64L << 20;
        var (_, small, _, _) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        harness.Jobs.TableBytes = 4L << 30;
        var (_, large, _, _) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        harness.Jobs.TableBytes = null;
        check(small?.Status == "completed" && Says(small, "under about 1 GB, which BigQuery usually keeps as one block") && large?.Status == "completed" && !Says(large, "under about 1 GB"),
            $"a random sample of a table under about 1 GB says it read the table whole: {small?.Status} {Texts(small?.Messages ?? [])} | {large?.Status}");
        // Nor does it sample a view or a materialized view: refused at the estimate and the run, before any job.
        var before = harness.Jobs.InsertedIds.Count;
        harness.Jobs.TableType = "VIEW";
        var (viewDry, _, viewDryMessage) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Sample(id, 1000, "random")));
        var (_, view, _, _) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        harness.Jobs.TableType = "MATERIALIZED_VIEW";
        var (_, materialized, _, _) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        harness.Jobs.TableType = "TABLE";
        var (_, table, _, _) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        harness.Jobs.TableType = null;
        check(viewDry == "INVALID_PARAMS" && viewDryMessage.Contains("samples only tables", StringComparison.Ordinal) && view is { Status: "failed", Error.Code: "INVALID_PARAMS" }
            && materialized is { Status: "failed", Error.Code: "INVALID_PARAMS" } && materialized.Error.Message.Contains("materialized view", StringComparison.Ordinal)
            && harness.Jobs.InsertedIds.Count == before + 1 && table?.Status == "completed",
            $"a random sample reads only a table, never a view, before any job: {viewDry} {viewDryMessage} {view?.Error?.Code} {materialized?.Error?.Message} {harness.Jobs.InsertedIds.Count - before} {table?.Status}");
        // Once the table has expired the estimate says so, and the run answers REMOTE_EXPIRED: TABLESAMPLE has no fallback.
        harness.Jobs.TableDataStatus = 404;
        var (goneDry, _, goneDryMessage) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Sample(id, 1000, "random")));
        harness.Jobs.Failure = new JsonObject { ["reason"] = "notFound", ["message"] = "Not found: Table varia-emulator:_anon0123.anon_result_1 was not found in location US" };
        var (gone, goneResult, _, _) = await Run(harness, "results.remoteQuery", Sample(id, 1000, "random"));
        var fallback = Sample(id, 1000, "random");
        fallback["fallback"] = true;
        var (refusedFallback, _, _, _) = await Run(harness, "results.remoteQuery", fallback);
        check(goneDry == "REMOTE_EXPIRED" && gone == "ok" && goneResult is { Status: "failed", Error.Code: "REMOTE_EXPIRED" } && refusedFallback == "INVALID_PARAMS",
            $"a random sample of an expired table answers REMOTE_EXPIRED, with no fallback: {goneDry} {goneDryMessage} {gone} {goneResult?.Error?.Code} {refusedFallback}");
    }

    static async Task RerunAsync(Action<bool, string> check)
    {
        var (harness, id) = await WindowedAsync();
        using var _ = harness;
        var (dry, estimate, dryMessage) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Rerun(id)));
        check(dry == "ok" && estimate is BigQueryDryRunResult { Faked: true }, $"a rerun is estimated: {dry} {dryMessage} {estimate}");
        // Its table gone, the rerun still runs: it reads the query's own tables, not the result's.
        harness.Jobs.TableDataStatus = 404;
        var (code, result, _, message) = await Run(harness, "results.remoteQuery", Rerun(id));
        harness.Jobs.TableDataStatus = 0;
        var set = result?.ResultSets.SingleOrDefault();
        var query = harness.Jobs.InsertBodies.Last()["configuration"]!["query"]!;
        var stored = set is null ? null : harness.Service.Results.Find(set.ResultId);
        check(code == "ok" && result?.Status == "completed" && set is { Residence: "remote", RowsAvailable: 3000 } && set.ResultId != id && stored is { Derived: true, Reran: true }
            && InsertedSql(harness) == "SELECT n, s FROM t" && query["defaultDataset"]?["datasetId"]?.GetValue<string>() == "varia_fixture" && query["createSession"] is null
            && query["connectionProperties"] is null && result.Job is not null,
            $"a rerun runs the result's own statement in its dataset, outside the session, into a result of its own: {code} {message} {result?.Status} {set?.Residence} {set?.RowsAvailable} {stored?.Reran} {InsertedSql(harness)} {query.ToJsonString()}");
        check(!Says(result, "outside the tab's session"), "a rerun of a job that ran in no session says nothing of one: " + Texts(result?.Messages ?? []));
        // A rerun's result runs again in its turn; one whose job ran in a session says what does not carry over.
        if (set is null) return;
        harness.Jobs.Statistics = new JsonObject { ["sessionInfo"] = new JsonObject { ["sessionId"] = "session-1" } };
        var (again, againResult, _, againMessage) = await Run(harness, "results.remoteQuery", Rerun(set.ResultId));
        harness.Jobs.Statistics = null;
        check(again == "ok" && againResult?.Status == "completed" && InsertedSql(harness) == "SELECT n, s FROM t" && Says(againResult, SqlService.RerunOutsideSession),
            $"a rerun's result runs again, saying a session's settings did not carry over: {again} {againMessage} {againResult?.Status} {InsertedSql(harness)} {Texts(againResult?.Messages ?? [])}");
        // The release of the result it replaces leaves it standing.
        await harness.Call("results.close", new JsonObject { ["resultIds"] = new JsonArray(id) });
        check(harness.Service.Results.Find(set.ResultId) is { IsRemote: true }, "a rerun's result outlives the source it replaces, which the renderer closes once it shows the new one");
    }

    static async Task AttachedRerunAsync(Action<bool, string> check)
    {
        // A re-attached result keeps no statement text: its rerun reads the job's, and the dataset it ran with.
        var (harness, _) = await WindowedAsync();
        using var _ = harness;
        var jobId = harness.Jobs.InsertedIds.Last();
        var attach = new JsonObject
        {
            ["connectionId"] = harness.ConnectionId, ["sessionId"] = Guid.NewGuid().ToString(), ["queryId"] = Guid.NewGuid().ToString(), ["jobKey"] = Guid.NewGuid().ToString(),
            ["jobId"] = jobId, ["project"] = "varia-emulator", ["maxRows"] = 0, ["maxResultSets"] = 10, ["adoptSession"] = false
        };
        var (attached, result, attachMessage) = await harness.Call("query.attach", attach);
        var set = (result as QueryResult)?.ResultSets.SingleOrDefault();
        var inserts = harness.Jobs.InsertedIds.Count;
        var (code, rerun, _, message) = await Run(harness, "results.remoteQuery", Rerun(set?.ResultId ?? 0));
        var query = harness.Jobs.InsertBodies.Last()["configuration"]!["query"]!;
        check(attached == "ok" && set is { Residence: "remote" } && code == "ok" && rerun?.Status == "completed" && harness.Jobs.InsertedIds.Count == inserts + 1
            && InsertedSql(harness) == "SELECT n, s FROM t" && query["defaultDataset"]?["datasetId"]?.GetValue<string>() == "varia_fixture",
            $"a re-attached result's rerun runs the job's own statement in its dataset: {attached} {attachMessage} {set?.Residence} {code} {message} {rerun?.Status} {rerun?.Error?.Message} {InsertedSql(harness)}");
        // Its result keeps the statement and dataset that ran, so it runs again in its turn.
        var again = rerun?.ResultSets.SingleOrDefault()?.ResultId ?? 0;
        var (twice, twiceResult, _, twiceMessage) = await Run(harness, "results.remoteQuery", Rerun(again));
        var second = harness.Jobs.InsertBodies.Last()["configuration"]!["query"]!;
        check(twice == "ok" && twiceResult?.Status == "completed" && harness.Jobs.InsertedIds.Count == inserts + 2 && InsertedSql(harness) == "SELECT n, s FROM t"
            && second["defaultDataset"]?["datasetId"]?.GetValue<string>() == "varia_fixture"
            && harness.Service.Results.Find(again)?.Remote?.Source is SqlService.BigQueryWindow { Args: { Sql: "SELECT n, s FROM t", Dataset: "varia_fixture" } },
            $"a re-attached result's rerun runs again with the same statement and dataset: {twice} {twiceMessage} {twiceResult?.Status} {twiceResult?.Error?.Message} {second.ToJsonString()}");
    }

    static async Task ScriptChildRerunAsync(Action<bool, string> check)
    {
        var jobs = Lines(3000);
        jobs.StatementType = "SCRIPT";
        jobs.ScriptChild = true;
        jobs.ChildQuery = "SELECT n, s FROM t ORDER BY n";
        using var harness = new Harness(jobs, new ResultStore(4L << 20, 32 * 1024));
        await harness.ConnectAsync();
        var (_, executed, executeMessage) = await harness.Execute("DECLARE x INT64 DEFAULT 1; SELECT n, s FROM t ORDER BY n", Windowed);
        var id = executed?.ResultSets.SingleOrDefault()?.ResultId ?? 0;
        // The rerun is one SELECT: BigQuery answers it as such.
        jobs.StatementType = "SELECT";
        jobs.ScriptChild = false;
        var (code, result, _, message) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(id != 0 && code == "ok" && result?.Status == "completed" && InsertedSql(harness) == "SELECT n, s FROM t ORDER BY n"
            && Says(result, SqlService.RerunWithoutDeclareVariables),
            $"a script statement's rerun runs that statement alone, read from its job, and emits the DECLARE notice: {executeMessage} {id} {code} {message} {result?.Status} {result?.Error?.Message} {Texts(result?.Messages ?? [])} {(harness.Jobs.InsertBodies.IsEmpty ? "" : InsertedSql(harness))}");
        // When rerunning a DECLARE-script child fails with Unrecognized name, RemoteFailureAsync appends the DECLARE-variable hint.
        jobs.ChildQuery = "SELECT n, s FROM t WHERE n = x";
        jobs.Failure = new JsonObject { ["reason"] = "invalidQuery", ["message"] = "Unrecognized name: x at [1:30]" };
        var (_, unrecognized, _, _) = await Run(harness, "results.remoteQuery", Rerun(id));
        jobs.Failure = null;
        jobs.ChildQuery = "SELECT n, s FROM t ORDER BY n";
        check(unrecognized is { Status: "failed", Error.Code: "SQL_ERROR" }
            && unrecognized.Error.Message.Contains("Unrecognized name: x", StringComparison.Ordinal)
            && unrecognized.Error.Message.Contains(SqlService.RerunDeclareVariableHint, StringComparison.Ordinal),
            $"rerunning a DECLARE-script child that fails with Unrecognized name appends the DECLARE-variable hint: {unrecognized?.Status} {unrecognized?.Error?.Code} {unrecognized?.Error?.Message}");
        // A non-DECLARE script child rerun emits neither the DECLARE notice nor the DECLARE-variable hint.
        var plainJobs = Lines(3000);
        plainJobs.StatementType = "SCRIPT";
        plainJobs.ScriptChild = true;
        plainJobs.ChildQuery = "SELECT n, s FROM t WHERE n = missing_col";
        using var plainHarness = new Harness(plainJobs, new ResultStore(4L << 20, 32 * 1024));
        await plainHarness.ConnectAsync();
        var (_, plainExec, _) = await plainHarness.Execute("SELECT 1; SELECT n, s FROM t WHERE n = missing_col", Windowed);
        var plainId = plainExec?.ResultSets.SingleOrDefault()?.ResultId ?? 0;
        plainJobs.StatementType = "SELECT";
        plainJobs.ScriptChild = false;
        var (_, plainRerun, _, _) = await Run(plainHarness, "results.remoteQuery", Rerun(plainId));
        plainJobs.Failure = new JsonObject { ["reason"] = "invalidQuery", ["message"] = "Unrecognized name: missing_col at [1:40]" };
        var (_, plainFail, _, _) = await Run(plainHarness, "results.remoteQuery", Rerun(plainId));
        check(plainRerun?.Status == "completed" && !Says(plainRerun, SqlService.RerunWithoutDeclareVariables)
            && plainFail is { Status: "failed", Error.Code: "SQL_ERROR" }
            && !plainFail.Error.Message.Contains(SqlService.RerunDeclareVariableHint, StringComparison.Ordinal),
            $"a non-DECLARE script child rerun does not emit the DECLARE notice or hint: {plainRerun?.Status} {plainFail?.Error?.Message}");
        // RemoteDryRunAsync on a non-emulator Google connection also appends the DECLARE-variable hint on Unrecognized name.
        await DeclareScriptChildDryRunHintAsync(check);
        // A job that does not say its statement cannot run again in place.
        jobs.ChildQuery = " ";
        var (_, blank, _, _) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(blank is { Status: "failed", Error.Code: "BACKEND_ERROR" } && blank.Error.Message.Contains("Run the query again", StringComparison.Ordinal),
            $"a statement BigQuery does not name is refused: {blank?.Status} {blank?.Error?.Code} {blank?.Error?.Message}");
        // A job made as legacy SQL is never run again as GoogleSQL.
        jobs.ChildQuery = "#legacySQL " + "SELECT n FROM [d.t]";
        var inserts = harness.Jobs.InsertedIds.Count;
        var (_, legacy, _, _) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(legacy is { Status: "failed", Error.Code: "LEGACY_SQL" } && harness.Jobs.InsertedIds.Count == inserts,
            $"a legacy SQL job is not run again: {legacy?.Status} {legacy?.Error?.Code} {harness.Jobs.InsertedIds.Count - inserts}");
        // The emulator names no statement type: one query's text runs again.
        jobs.ChildQuery = "SELECT n, s FROM t ORDER BY n";
        jobs.StatementType = null!;
        var (_, untyped, _, untypedMessage) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(untyped?.Status == "completed" && harness.Jobs.InsertedIds.Count == inserts + 1 && InsertedSql(harness) == "SELECT n, s FROM t ORDER BY n",
            $"in emulator mode a job of one query with no statement type runs again: {untyped?.Status} {untyped?.Error?.Message} {untypedMessage}");
    }

    static async Task DeclareScriptChildDryRunHintAsync(Action<bool, string> check)
    {
        using var rsa = System.Security.Cryptography.RSA.Create(2048);
        var key = BigQueryCredentialChecks.Key(rsa.ExportPkcs8PrivateKeyPem());
        var fake = BigQueryFake.Google();
        const string googleBase = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha";
        var destTable = new JsonObject { ["projectId"] = "varia-alpha", ["datasetId"] = "_anon", ["tableId"] = "anon_declare_child" };
        var childRows = new JsonArray([.. Enumerable.Range(0, 500).Select(i => (JsonNode)new JsonObject
        {
            ["f"] = new JsonArray(
                new JsonObject { ["v"] = i.ToString(Inv) },
                new JsonObject { ["v"] = new string('D', 200) })
        })]);

        fake.On("POST", googleBase + "/jobs", request =>
        {
            var body = JsonNode.Parse(request.Body!)!.AsObject();
            var isDryRun = body["configuration"]?["dryRun"]?.GetValue<bool>() == true;
            var sql = body["configuration"]?["query"]?["query"]?.GetValue<string>() ?? "";
            if (isDryRun)
            {
                if (sql.Contains("target_store", StringComparison.Ordinal))
                {
                    return new(400, BigQuerySessionChecks.Bq.Error(400, "Unrecognized name: target_store at [1:41]", "invalidQuery"));
                }
                return new(200, new JsonObject
                {
                    ["kind"] = "bigquery#job",
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["location"] = "US" },
                    ["configuration"] = new JsonObject { ["dryRun"] = true, ["jobType"] = "QUERY" },
                    ["statistics"] = new JsonObject { ["totalBytesProcessed"] = "0", ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "0" } },
                    ["status"] = new JsonObject { ["state"] = "DONE" }
                }.ToJsonString());
            }
            var jobId = body["jobReference"]?["jobId"]?.GetValue<string>() ?? "script-parent";
            return new(200, new JsonObject
            {
                ["kind"] = "bigquery#job",
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = jobId, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject { ["query"] = new JsonObject { ["statementType"] = "SCRIPT" }, ["numChildJobs"] = "1" }
            }.ToJsonString());
        });
        fake.On("GET", googleBase + "/queries/[^/]+", request =>
        {
            var jobId = request.Uri.Segments[^1].TrimEnd('/');
            if (jobId == "child_decl_1")
            {
                return new(200, new JsonObject
                {
                    ["kind"] = "bigquery#getQueryResultsResponse",
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "child_decl_1", ["location"] = "US" },
                    ["jobComplete"] = true,
                    ["totalRows"] = "3000",
                    ["schema"] = new JsonObject
                    {
                        ["fields"] = new JsonArray(
                            new JsonObject { ["name"] = "n", ["type"] = "INT64" },
                            new JsonObject { ["name"] = "s", ["type"] = "STRING" })
                    },
                    ["rows"] = childRows.DeepClone(),
                    ["pageToken"] = "page-500"
                }.ToJsonString());
            }
            return new(200, "{\"kind\":\"bigquery#getQueryResultsResponse\",\"jobComplete\":true,\"totalRows\":\"0\"}");
        });
        fake.On("GET", googleBase + "/jobs/[^/]+", request =>
        {
            var jobId = request.Uri.Segments[^1].TrimEnd('/');
            if (jobId == "child_decl_1")
            {
                return new(200, new JsonObject
                {
                    ["kind"] = "bigquery#job",
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "child_decl_1", ["location"] = "US" },
                    ["status"] = new JsonObject { ["state"] = "DONE" },
                    ["statistics"] = new JsonObject { ["query"] = new JsonObject { ["statementType"] = "SELECT", ["totalBytesProcessed"] = "1024" } },
                    ["configuration"] = new JsonObject
                    {
                        ["jobType"] = "QUERY",
                        ["query"] = new JsonObject
                        {
                            ["query"] = "SELECT n, s FROM t WHERE store_nbr = target_store",
                            ["useLegacySql"] = false,
                            ["destinationTable"] = destTable.DeepClone()
                        }
                    }
                }.ToJsonString());
            }
            return new(200, new JsonObject
            {
                ["kind"] = "bigquery#job",
                ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = jobId, ["location"] = "US" },
                ["status"] = new JsonObject { ["state"] = "DONE" },
                ["statistics"] = new JsonObject { ["query"] = new JsonObject { ["statementType"] = "SCRIPT" }, ["numChildJobs"] = "1" }
            }.ToJsonString());
        });
        fake.On("GET", googleBase + "/jobs", request =>
        {
            var parentId = System.Web.HttpUtility.ParseQueryString(request.Uri.Query)["parentJobId"] ?? "script-parent";
            return new(200, new JsonObject
            {
                ["kind"] = "bigquery#jobList",
                ["jobs"] = new JsonArray(new JsonObject
                {
                    ["jobReference"] = new JsonObject { ["projectId"] = "varia-alpha", ["jobId"] = "child_decl_1", ["location"] = "US" },
                    ["state"] = "DONE",
                    ["status"] = new JsonObject { ["state"] = "DONE" },
                    ["statistics"] = new JsonObject { ["parentJobId"] = parentId, ["query"] = new JsonObject { ["statementType"] = "SELECT" } }
                })
            }.ToJsonString());
        });

        using var service = new SqlService(CheckStores.Unprobed(), bigQuery: new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([])));
        using var connectDoc = System.Text.Json.JsonDocument.Parse(new JsonObject
        {
            ["provider"] = "bigquery", ["project"] = "varia-alpha", ["authentication"] = "serviceAccountKey",
            ["credential"] = new JsonObject { ["source"] = "file", ["json"] = key.ToJsonString() },
            ["keyFile"] = Guid.NewGuid().ToString(), ["location"] = "US"
        }.ToJsonString());
        var conn = (ConnectionInfo)await service.DispatchAsync("connections.connect", connectDoc.RootElement.Clone(), Wire);
        using var execDoc = System.Text.Json.JsonDocument.Parse(new JsonObject
        {
            ["connectionId"] = conn.Id, ["sessionId"] = Guid.NewGuid().ToString(), ["queryId"] = Guid.NewGuid().ToString(),
            ["sql"] = "DECLARE target_store INT64 DEFAULT 10; SELECT n, s FROM t WHERE store_nbr = target_store",
            ["maxRows"] = 0, ["maxResultSets"] = 10, ["residence"] = "windowed"
        }.ToJsonString());
        var executed = (QueryResult)await service.DispatchAsync("query.execute", execDoc.RootElement.Clone(), Wire);
        var resultId = executed.ResultSets.SingleOrDefault()?.ResultId ?? 0;

        string dryCode = "ok", dryMsg = "";
        using var dryDoc = System.Text.Json.JsonDocument.Parse(new JsonObject
        {
            ["connectionId"] = conn.Id,
            ["remote"] = new JsonObject { ["resultId"] = resultId, ["generation"] = 1, ["kind"] = "rerun" }
        }.ToJsonString());
        try { await service.DispatchAsync("bigquery.dryRun", dryDoc.RootElement.Clone(), Wire); }
        catch (RequestException ex) { dryCode = ex.Code; dryMsg = ex.Message; }
        check(resultId != 0 && dryCode == "SQL_ERROR"
            && dryMsg.Contains("Unrecognized name: target_store", StringComparison.Ordinal)
            && dryMsg.Contains(SqlService.RerunDeclareVariableHint, StringComparison.Ordinal),
            $"RemoteDryRunAsync appends the DECLARE-variable hint on Unrecognized name for a DECLARE script child: id={resultId} {dryCode} {dryMsg}");
    }

    static async Task ScriptParentRerunAsync(Action<bool, string> check)
    {
        // A script whose child jobs were not listed leaves the whole script as its result's text: BigQuery's word that the job
        // was a script refuses the rerun, so the script never runs again, and nothing is inserted or billed.
        var jobs = Lines(3000);
        jobs.StatementType = "SCRIPT";
        using var harness = new Harness(jobs, new ResultStore(4L << 20, 32 * 1024));
        await harness.ConnectAsync();
        var (_, executed, executeMessage) = await harness.Execute("DECLARE x INT64 DEFAULT 1; SELECT n, s FROM t", Windowed);
        var id = executed?.ResultSets.SingleOrDefault()?.ResultId ?? 0;
        var inserts = harness.Jobs.InsertedIds.Count;
        var (dry, _, dryMessage) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Rerun(id)));
        var (code, result, _, message) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(id != 0 && dry == "INVALID_PARAMS" && dryMessage.Contains("came from a script", StringComparison.Ordinal) && code == "ok"
            && result is { Status: "failed", Error.Code: "INVALID_PARAMS" } && harness.Jobs.InsertedIds.Count == inserts,
            $"a script's result is not run again in place: {executeMessage} {id} {dry} {dryMessage} {code} {message} {result?.Status} {result?.Error?.Code} {result?.Error?.Message} {harness.Jobs.InsertedIds.Count - inserts}");
        // Nor is a statement that is not a SELECT.
        jobs.StatementType = "CREATE_TABLE_AS_SELECT";
        var (_, other, _, _) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(other is { Status: "failed", Error.Code: "INVALID_PARAMS" } && harness.Jobs.InsertedIds.Count == inserts,
            $"a statement other than a SELECT is not run again in place: {other?.Status} {other?.Error?.Code}");
        // In emulator mode, which names no statement type, the script's own text refuses it.
        jobs.StatementType = null!;
        var (_, untyped, _, _) = await Run(harness, "results.remoteQuery", Rerun(id));
        check(untyped is { Status: "failed", Error.Code: "INVALID_PARAMS" } && harness.Jobs.InsertedIds.Count == inserts,
            $"in emulator mode a script's text with no statement type is not run again whole: {untyped?.Status} {untyped?.Error?.Code}");
    }

    static async Task SampleRefusalsAsync(Action<bool, string> check)
    {
        var (harness, id) = await WindowedAsync();
        using var _ = harness;
        var (_, viewResult, _, _) = await Run(harness, "results.remoteQuery", View(id, sort: [Key(0)]));
        var viewId = viewResult?.ResultSets.SingleOrDefault()?.ResultId ?? 0;
        var inserts = harness.Jobs.InsertedIds.Count;
        async Task<string> Refused(JsonObject request) => (await Run(harness, "results.remoteQuery", request)).Code;
        var none = await Refused(new JsonObject { ["queryId"] = Guid.NewGuid().ToString(), ["resultId"] = id, ["generation"] = 1, ["kind"] = "sample", ["rows"] = 10 });
        var zero = await Refused(Sample(id, 0, "first"));
        var tooMany = await Refused(Sample(id, 10_000_001, "random"));
        var method = await Refused(Sample(id, 10, "last"));
        var sorted = Sample(id, 10, "random");
        sorted["sort"] = new JsonArray(Key(0));
        var withSort = await Refused(sorted);
        var rerunRows = Rerun(id);
        rerunRows["rows"] = 10;
        var rerunWithRows = await Refused(rerunRows);
        var rerunView = await Refused(Rerun(viewId));
        var sampleView = viewId == 0 ? "" : await Refused(Sample(viewId, 10, "first"));
        check(none == "INVALID_PARAMS" && zero == "INVALID_PARAMS" && tooMany == "INVALID_PARAMS" && method == "INVALID_PARAMS" && withSort == "INVALID_PARAMS"
            && rerunWithRows == "INVALID_PARAMS" && rerunView == "INVALID_PARAMS" && sampleView == "ok" && harness.Jobs.InsertedIds.Count == inserts,
            $"a malformed sample or rerun, or a rerun of a view, is refused before any job (a view's first rows sample): {none} {zero} {tooMany} {method} {withSort} {rerunWithRows} {rerunView} {sampleView}");
        // Never into a budget another result of the query is loading into.
        var source = harness.Service.Results.Find(id)!;
        var began = source.Budget.TryBeginLoad();
        var (busySample, _, _, busyMessage) = await Run(harness, "results.remoteQuery", Sample(id, 10, "first"));
        var (busyRerun, _, _, _) = await Run(harness, "results.remoteQuery", Rerun(id));
        source.Budget.EndLoad();
        check(began && busySample == "BUSY" && busyRerun == "BUSY" && busyMessage.Contains("loading into memory", StringComparison.Ordinal) && harness.Jobs.InsertedIds.Count == inserts,
            $"a sample or rerun while another result of the query loads is refused: {began} {busySample} {busyRerun} {busyMessage}");
        var (dryView, _, _) = await harness.Call("bigquery.dryRun", RemoteDryRun(harness, Rerun(viewId)));
        check(dryView == "INVALID_PARAMS" && harness.Jobs.InsertedIds.Count == inserts, "a rerun of a view is refused at its estimate too: " + dryView);
        using var memory = new Harness(Lines(20));
        await memory.ConnectAsync();
        var (_, executed, _) = await memory.Execute("SELECT n, s FROM t");
        var memoryId = executed!.ResultSets.Single().ResultId;
        var (sampleMemory, _, _, _) = await Run(memory, "results.remoteQuery", Sample(memoryId, 10, "first"));
        var (rerunMemory, _, _, _) = await Run(memory, "results.remoteQuery", Rerun(memoryId));
        check(sampleMemory == "INVALID_PARAMS" && rerunMemory == "INVALID_PARAMS", $"a result in memory neither samples nor runs again in place: {sampleMemory} {rerunMemory}");
    }

    static async Task SampleStopsAsync(Action<bool, string> check)
    {
        // Stop, and the source's release, cancel a random sample's or a rerun's job and keep no result.
        foreach (var kind in new[] { "random", "rerun" })
            foreach (var release in new[] { false, true })
            {
                var (harness, id) = await WindowedAsync();
                using var _ = harness;
                harness.Jobs.Polling = new(TaskCreationOptions.RunContinuationsAsynchronously);
                harness.Jobs.Hang = true;
                var queryId = Guid.NewGuid().ToString();
                var running = Run(harness, "results.remoteQuery", kind == "rerun" ? Rerun(id, queryId) : Sample(id, 100, "random", queryId));
                var held = await Task.WhenAny(harness.Jobs.Polling.Task, Task.Delay(15_000)) == harness.Jobs.Polling.Task;
                if (release) await harness.Call("results.close", new JsonObject { ["resultIds"] = new JsonArray(id) });
                else await harness.Call("query.cancel", new JsonObject { ["queryId"] = queryId });
                var (code, result, _, message) = await running;
                var job = harness.Jobs.InsertedIds.Last();
                var cancelled = await BigQuerySessionChecks.Poll(() => harness.Jobs.Cancels.Contains(job));
                check(held && code == "ok" && result?.Status == (release ? "failed" : "cancelled") && (!release || result?.Error?.Code == "RESULT_RELEASED") && result?.ResultSets.Count == 0
                    && cancelled && harness.Service.Results.Find(id + 1) is null,
                    $"{(release ? "closing the source" : "Stop")} cancels a {kind}'s job and keeps no result: {held} {code} {message} {result?.Status} {result?.Error?.Code} {string.Join(",", harness.Jobs.Cancels)}");
            }
        // A first-rows sample has no job: Stop and the release end its tabledata.list read.
        foreach (var release in new[] { false, true })
        {
            var (harness, id) = await WindowedAsync();
            using var _ = harness;
            harness.Jobs.Polling = new(TaskCreationOptions.RunContinuationsAsynchronously);
            harness.Jobs.HangTable = true;
            var queryId = Guid.NewGuid().ToString();
            var running = Run(harness, "results.remoteQuery", Sample(id, 100, "first", queryId));
            var held = await Task.WhenAny(harness.Jobs.Polling.Task, Task.Delay(15_000)) == harness.Jobs.Polling.Task;
            if (release) await harness.Call("results.close", new JsonObject { ["resultIds"] = new JsonArray(id) });
            else await harness.Call("query.cancel", new JsonObject { ["queryId"] = queryId });
            var (code, result, _, message) = await running;
            harness.Jobs.HangTable = false;
            check(held && code == "ok" && result?.Status == (release ? "failed" : "cancelled") && (!release || result?.Error?.Code == "RESULT_RELEASED") && result?.ResultSets.Count == 0
                && harness.Service.Results.Find(id + 1) is null,
                $"{(release ? "closing the source" : "Stop")} ends a first-rows sample's read and keeps no result: {held} {code} {message} {result?.Status} {result?.Error?.Code}");
        }
    }
}
