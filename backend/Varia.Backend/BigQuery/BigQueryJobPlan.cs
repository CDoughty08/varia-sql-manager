using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.Backend.BigQuery;

/// <summary>Bounds for bigquery.jobs.plan (mirrors bigQueryPlanLimits in src/shared/bigquery/plan.ts).</summary>
internal static class BigQueryJobPlanLimits
{
    public const int MaxStages = 1000;
    public const int MaxStepsPerStage = 64;
    public const int MaxSubstepsPerStep = 64;
    public const int MaxInputStages = 64;
    public const int MaxTimelineSamples = 2000;
    public const int MaxChildJobs = 200;
    public const int StageIdChars = 64;
    public const int StageNameChars = 256;
    public const int StatusChars = 64;
    public const int StepKindChars = 64;
    public const int SubstepChars = 1024;
    public const int ErrorReasonChars = 64;
    public const int ErrorMessageChars = 16_384;

    /// <summary>Dedicated non-duplicated partial response mask for bigquery.jobs.plan (jobs.get, free).</summary>
    public const string FieldsMask =
        "jobReference,status(state,errorResult),statistics(parentJobId,numChildJobs,query(statementType,queryPlan,timeline,totalSlotMs,totalBytesProcessed,totalBytesBilled,cacheHit))";
}

internal sealed record BigQueryJobPlanArgs(string ConnectionId, string JobId, string? Location = null, bool? AllUsers = null, string? Statement = null);

internal sealed record BigQueryPlanStep(
    string Kind,
    List<string> Substeps,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? SubstepsTruncated = null);

internal sealed record BigQueryPlanStage(
    string Id,
    string Name,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Status,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? SlotMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? StartMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? EndMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? WaitMsAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? WaitMsMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? WaitRatioAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? WaitRatioMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ReadMsAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ReadMsMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? ReadRatioAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? ReadRatioMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ComputeMsAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ComputeMsMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? ComputeRatioAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? ComputeRatioMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? WriteMsAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? WriteMsMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? WriteRatioAvg,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] double? WriteRatioMax,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? RecordsRead,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? RecordsWritten,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ShuffleOutputBytes,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ShuffleOutputBytesSpilled,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ParallelInputs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? CompletedParallelInputs,
    List<string> InputStages,
    List<BigQueryPlanStep> Steps,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? StepsTruncated = null);

internal sealed record BigQueryTimelineSample(
    long ElapsedMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TotalSlotMs = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ActiveUnits = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? PendingUnits = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? CompletedUnits = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? EstimatedRunnableUnits = null);

internal sealed record BigQueryPlanChildJob(
    string JobId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Location,
    string State,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Statement,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? SlotMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? BytesProcessed,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Sql);

internal sealed record BigQueryJobPlanError(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Reason,
    string Message);

internal sealed record BigQueryJobPlanResult(
    string JobId,
    string Project,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Location,
    string State,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? StatementType,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TotalSlotMs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TotalBytesProcessed,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? TotalBytesBilled,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? CacheHit,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? NumChildJobs,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] BigQueryJobPlanError? Error,
    List<BigQueryPlanStage> Stages,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? StagesTruncated,
    List<BigQueryTimelineSample> Timeline,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? TimelineTruncated,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<BigQueryPlanChildJob>? ChildJobs = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? ChildJobsTruncated = null);

internal static class BigQueryJobPlanParser
{
    /// <summary>Parses a bounded jobs.get JSON response (under BigQueryJobPlanLimits.FieldsMask) into a BigQueryJobPlanResult.</summary>
    public static BigQueryJobPlanResult Parse(JsonElement root, string project, string fallbackJobId, string? fallbackLocation)
    {
        if (root.ValueKind != JsonValueKind.Object)
            throw new RequestException("BACKEND_ERROR", "BigQuery answered without the job plan.");

        var reference = BigQueryJobHistory.Member(root, "jobReference");
        var jobId = BigQueryJobHistory.Text(reference, "jobId") is { } id && BigQueryJobLimits.IsJobId(id) ? id : fallbackJobId;
        var location = BigQueryJobHistory.Text(reference, "location") is { } loc && BigQueryJobLimits.IsLocation(loc) ? loc : fallbackLocation;

        var status = BigQueryJobHistory.Member(root, "status");
        var errorNode = BigQueryJobHistory.Member(status, "errorResult");
        var rawState = BigQueryJobHistory.Text(status, "state");
        var state = rawState == "PENDING" ? "pending"
            : rawState == "RUNNING" ? "running"
            : errorNode is null ? "done"
            : BigQueryJobHistory.Cancelled(BigQueryJobHistory.Text(errorNode, "reason"), BigQueryJobHistory.Text(errorNode, "message")) ? "cancelled" : "failed";

        BigQueryJobPlanError? error = null;
        if (errorNode is { } e)
        {
            var reasonRaw = BigQueryJobHistory.Text(e, "reason");
            var reason = reasonRaw is { Length: > 0 and <= BigQueryJobPlanLimits.ErrorReasonChars } && reasonRaw.All(char.IsAsciiLetterOrDigit) ? reasonRaw : null;
            var message = BigQueryJobHistory.Clip(BigQueryErrors.Sanitize(BigQueryJobHistory.Text(e, "message")), BigQueryJobPlanLimits.ErrorMessageChars) ?? "BigQuery reported an error.";
            error = new BigQueryJobPlanError(reason, message);
        }

        var statistics = BigQueryJobHistory.Member(root, "statistics");
        var query = statistics is { } s ? BigQueryJobHistory.Member(s, "query") : null;
        var numChildJobs = BigQueryJobHistory.Number(statistics, "numChildJobs");
        var statementTypeRaw = BigQueryJobHistory.Text(query, "statementType");
        var statementType = BigQueryJobHistory.IsStatement(statementTypeRaw) ? statementTypeRaw : null;
        var totalSlotMs = BigQueryJobHistory.Number(query, "totalSlotMs");
        var totalBytesProcessed = BigQueryJobHistory.Number(query, "totalBytesProcessed");
        var totalBytesBilled = BigQueryJobHistory.Number(query, "totalBytesBilled");
        var cacheHit = Bool(query, "cacheHit");

        var stages = new List<BigQueryPlanStage>();
        var seenStageIds = new HashSet<string>(StringComparer.Ordinal);
        var stagesTruncated = false;
        if (query is { } q && q.TryGetProperty("queryPlan", out var planEl) && planEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var stageEl in planEl.EnumerateArray())
            {
                if (stages.Count >= BigQueryJobPlanLimits.MaxStages) { stagesTruncated = true; break; }
                if (ParseStage(stageEl) is { } stage && seenStageIds.Add(stage.Id)) stages.Add(stage);
            }
        }

        var timeline = new List<BigQueryTimelineSample>();
        var timelineTruncated = false;
        if (query is { } qt && qt.TryGetProperty("timeline", out var timelineEl) && timelineEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var sampleEl in timelineEl.EnumerateArray())
            {
                if (timeline.Count >= BigQueryJobPlanLimits.MaxTimelineSamples) { timelineTruncated = true; break; }
                if (ParseTimeline(sampleEl) is { } sample) timeline.Add(sample);
            }
        }

        return new BigQueryJobPlanResult(
            jobId,
            project,
            location,
            state,
            statementType,
            totalSlotMs,
            totalBytesProcessed,
            totalBytesBilled,
            cacheHit,
            numChildJobs is > 0 ? numChildJobs : null,
            error,
            stages,
            stagesTruncated ? true : null,
            timeline,
            timelineTruncated ? true : null);
    }

    static BigQueryPlanStage? ParseStage(JsonElement stageEl)
    {
        if (stageEl.ValueKind != JsonValueKind.Object) return null;
        var id = ClipId(BigQueryJobHistory.Text(stageEl, "id") ?? NumberAsString(stageEl, "id"), BigQueryJobPlanLimits.StageIdChars);
        if (string.IsNullOrEmpty(id)) return null;
        var name = BigQueryJobHistory.Clip(BigQueryJobHistory.Text(stageEl, "name"), BigQueryJobPlanLimits.StageNameChars) ?? $"Stage {id}";
        var status = BigQueryJobHistory.Clip(BigQueryJobHistory.Text(stageEl, "status"), BigQueryJobPlanLimits.StatusChars);

        var inputStages = new List<string>();
        var seenInputs = new HashSet<string>(StringComparer.Ordinal);
        if (stageEl.TryGetProperty("inputStages", out var inputsEl) && inputsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var inputEl in inputsEl.EnumerateArray())
            {
                if (inputStages.Count >= BigQueryJobPlanLimits.MaxInputStages) break;
                var inputId = inputEl.ValueKind == JsonValueKind.String ? inputEl.GetString()
                    : inputEl.ValueKind == JsonValueKind.Number && inputEl.TryGetInt64(out var n) ? n.ToString(CultureInfo.InvariantCulture) : null;
                var bounded = ClipId(inputId, BigQueryJobPlanLimits.StageIdChars);
                if (!string.IsNullOrEmpty(bounded) && seenInputs.Add(bounded)) inputStages.Add(bounded);
            }
        }

        var steps = new List<BigQueryPlanStep>();
        var stepsTruncated = false;
        if (stageEl.TryGetProperty("steps", out var stepsEl) && stepsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var stepEl in stepsEl.EnumerateArray())
            {
                if (steps.Count >= BigQueryJobPlanLimits.MaxStepsPerStage) { stepsTruncated = true; break; }
                if (stepEl.ValueKind != JsonValueKind.Object) continue;
                var kind = BigQueryJobHistory.Clip(BigQueryJobHistory.Text(stepEl, "kind"), BigQueryJobPlanLimits.StepKindChars) ?? "STEP";
                var substeps = new List<string>();
                var substepsTruncated = false;
                if (stepEl.TryGetProperty("substeps", out var subEl) && subEl.ValueKind == JsonValueKind.Array)
                {
                    foreach (var sEl in subEl.EnumerateArray())
                    {
                        if (substeps.Count >= BigQueryJobPlanLimits.MaxSubstepsPerStep) { substepsTruncated = true; break; }
                        if (sEl.ValueKind == JsonValueKind.String && sEl.GetString() is { } subText)
                            substeps.Add(BigQueryJobHistory.Clip(subText, BigQueryJobPlanLimits.SubstepChars)!);
                    }
                }
                steps.Add(new BigQueryPlanStep(kind, substeps, substepsTruncated ? true : null));
            }
        }

        return new BigQueryPlanStage(
            id,
            name,
            status,
            BigQueryJobHistory.Number(stageEl, "slotMs"),
            BigQueryJobHistory.Number(stageEl, "startMs"),
            BigQueryJobHistory.Number(stageEl, "endMs"),
            BigQueryJobHistory.Number(stageEl, "waitMsAvg"),
            BigQueryJobHistory.Number(stageEl, "waitMsMax"),
            Ratio(stageEl, "waitRatioAvg"),
            Ratio(stageEl, "waitRatioMax"),
            BigQueryJobHistory.Number(stageEl, "readMsAvg"),
            BigQueryJobHistory.Number(stageEl, "readMsMax"),
            Ratio(stageEl, "readRatioAvg"),
            Ratio(stageEl, "readRatioMax"),
            BigQueryJobHistory.Number(stageEl, "computeMsAvg"),
            BigQueryJobHistory.Number(stageEl, "computeMsMax"),
            Ratio(stageEl, "computeRatioAvg"),
            Ratio(stageEl, "computeRatioMax"),
            BigQueryJobHistory.Number(stageEl, "writeMsAvg"),
            BigQueryJobHistory.Number(stageEl, "writeMsMax"),
            Ratio(stageEl, "writeRatioAvg"),
            Ratio(stageEl, "writeRatioMax"),
            BigQueryJobHistory.Number(stageEl, "recordsRead"),
            BigQueryJobHistory.Number(stageEl, "recordsWritten"),
            BigQueryJobHistory.Number(stageEl, "shuffleOutputBytes"),
            BigQueryJobHistory.Number(stageEl, "shuffleOutputBytesSpilled"),
            BigQueryJobHistory.Number(stageEl, "parallelInputs"),
            BigQueryJobHistory.Number(stageEl, "completedParallelInputs"),
            inputStages,
            steps,
            stepsTruncated ? true : null);
    }

    static BigQueryTimelineSample? ParseTimeline(JsonElement sampleEl)
    {
        if (sampleEl.ValueKind != JsonValueKind.Object) return null;
        var elapsedMs = BigQueryJobHistory.Number(sampleEl, "elapsedMs");
        if (elapsedMs is null) return null;
        return new BigQueryTimelineSample(
            elapsedMs.Value,
            BigQueryJobHistory.Number(sampleEl, "totalSlotMs"),
            BigQueryJobHistory.Number(sampleEl, "activeUnits"),
            BigQueryJobHistory.Number(sampleEl, "pendingUnits"),
            BigQueryJobHistory.Number(sampleEl, "completedUnits"),
            BigQueryJobHistory.Number(sampleEl, "estimatedRunnableUnits"));
    }

    static string? ClipId(string? value, int max) => value is { Length: > 0 } ? (value.Length <= max ? value : value[..max]) : null;

    static string? NumberAsString(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var n)
            ? n.ToString(CultureInfo.InvariantCulture) : null;

    static double? Ratio(JsonElement element, string name)
    {
        if (!element.TryGetProperty(name, out var value)) return null;
        double parsed;
        if (value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out parsed)) { }
        else if (value.ValueKind == JsonValueKind.String && double.TryParse(value.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out parsed)) { }
        else return null;
        return double.IsFinite(parsed) && parsed >= 0 && parsed <= 1_000_000 ? parsed : null;
    }

    static bool? Bool(JsonElement? element, string name) =>
        element is { ValueKind: JsonValueKind.Object } e && e.TryGetProperty(name, out var value)
            ? value.ValueKind switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => null } : null;
}

internal sealed partial class BigQueryService
{
    /// <summary>bigquery.jobs.plan: dedicated on-demand query plan stages and slot timeline read through SendRawAsync under
    /// BigQueryJobHistory.JobBytes (8 MiB) with a non-duplicated fields mask. For multi-statement SCRIPT jobs whose top-level
    /// queryPlan is empty, lists bounded child jobs via parentJobId so the UI can pick any child statement's query plan.</summary>
    public async Task<BigQueryJobPlanResult> JobPlanAsync(BigQueryJobPlanArgs args, CancellationToken token)
    {
        BigQueryJobHistory.Check(new BigQueryJobArgs(args.ConnectionId, args.JobId, args.Location, args.AllUsers));
        if (args.Statement is not null && (args.AllUsers == true || string.IsNullOrEmpty(args.Location)
            || args.Statement is not ("SELECT" or "INSERT" or "UPDATE" or "DELETE" or "MERGE")))
            throw new RequestException("INVALID_PARAMS", "The statement plan reference is invalid.");
        var connection = Find(args.ConnectionId) ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
        using var lease = connection.Lease() ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
        var project = connection.Options.Project;
        BigQueryJobPlanResult plan;
        long spent;
        try
        {
            var read = await MetadataAsync(connection, BqMethod.JobsGet, async t =>
            {
                var service = connection.Client.Service;
                var request = service.Jobs.Get(project, args.JobId);
                request.Location = args.Location;
                request.Fields = BigQueryJobPlanLimits.FieldsMask;
                using var page = await SendRawAsync(service, request, t, BigQueryJobHistory.JobBytes);
                // Statement links must never inherit parser defaults or expand a SCRIPT into a child listing.
                if (args.Statement is { } statement && (!QueryRunEvidence.MatchesPage(page.Root, project, args.JobId, args.Location)
                    || BigQueryJobHistory.Member(page.Root, "status") is not { } status
                    || BigQueryJobHistory.Text(status, "state") != "DONE" || status.TryGetProperty("errorResult", out _)
                    || BigQueryJobHistory.Member(page.Root, "statistics") is not { } stats || stats.TryGetProperty("parentJobId", out _)
                    || (stats.TryGetProperty("numChildJobs", out _) && BigQueryJobHistory.Number(stats, "numChildJobs") != 0)
                    || BigQueryJobHistory.Text(BigQueryJobHistory.Member(stats, "query"), "statementType") != statement))
                    throw new RequestException("BACKEND_ERROR", "This statement's query plan is unavailable.");
                return (Plan: BigQueryJobPlanParser.Parse(page.Root, project, args.JobId, args.Location), page.Bytes);
            }, token);
            plan = read.Plan;
            spent = read.Bytes;
        }
        catch (BigQueryOverLimit)
        {
            throw new RequestException("RESULT_TOO_LARGE", "BigQuery's query plan for this job exceeds Varia's 8 MiB read limit.");
        }
        catch (Exception error) when (error is not RequestException { Code: "INVALID_PARAMS" or "NOT_CONNECTED" or "BACKEND_ERROR" or "RESULT_TOO_LARGE" })
        {
            throw BigQueryErrors.Map(error, project, "bigquery.jobs.get", token: token);
        }

        var isScript = (plan.NumChildJobs ?? 0) > 0 || string.Equals(plan.StatementType, "SCRIPT", StringComparison.Ordinal);
        if (!isScript || plan.Stages.Count > 0) return plan;

        var budget = (int)Math.Max(0, BigQueryJobHistory.ResponseBytes - spent);
        if (budget <= 0) return plan;
        try
        {
            var (children, more, _) = await ChildJobsAsync(connection, plan.JobId, args.AllUsers == true, budget, token);
            var bounded = children.Take(BigQueryJobPlanLimits.MaxChildJobs)
                .Select(c => new BigQueryPlanChildJob(c.Id, c.Location, c.State, c.Statement, c.SlotMs, c.Processed, c.Sql))
                .ToList();
            var truncated = more || children.Count > BigQueryJobPlanLimits.MaxChildJobs;
            return plan with { ChildJobs = bounded, ChildJobsTruncated = truncated ? true : null };
        }
        catch (Exception) when (!token.IsCancellationRequested)
        {
            // Return the top-level script plan envelope even if listing child jobs failed or was refused.
            return plan;
        }
    }
}
