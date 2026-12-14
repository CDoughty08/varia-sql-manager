namespace Varia.Backend.Results;

/// <summary>Metadata of a pinned baseline stored under <see cref="BaselineBudget"/>.</summary>
internal sealed record BaselineInfo(uint ResultId, string Label, long CreatedAt, long Rows, uint SourceResultId);

/// <summary>Pinned baselines: immutable snapshots of complete in-memory query results kept independently of any tab's
/// session lifetime, capped at <see cref="MaxBaselines"/> (8) entries and <see cref="BaselineShare"/> (25%) of
/// <see cref="GlobalBytes"/>. Cloning runs inside <see cref="ResultSetBuffer.CloneForBaseline"/> while pinning the source
/// so baseline and source own separate <see cref="StoredPage"/> instances and never share mutable page state.</summary>
internal sealed partial class ResultStore
{
    private sealed class BaselineMeta
    {
        public required uint ResultId { get; init; }
        public required string Label { get; set; }
        public required long CreatedAt { get; init; }
        public required long Rows { get; init; }
        public uint SourceResultId { get; init; }

        public BaselineInfo Snapshot() => new(ResultId, Label, CreatedAt, Rows, SourceResultId);
    }

    private readonly Dictionary<uint, BaselineMeta> baselines = [];
    private int baselineReserving;

    public int BaselineCount { get { lock (gate) return baselines.Count; } }

    public bool IsBaseline(uint resultId)
    {
        lock (gate) return baselines.ContainsKey(resultId);
    }

    /// <summary>Validates and trims a user-supplied baseline label (1 to 128 chars, no control/line-sep/bidi chars),
    /// or falls back to the source name / default label when omitted.</summary>
    internal static string NormalizeBaselineLabel(string? label, string? fallback, uint fallbackId)
    {
        if (label is not null)
        {
            var trimmed = label.Trim();
            if (trimmed.Length == 0 || trimmed.Length > ResultNames.MaxChars || trimmed.Any(ResultNames.IsRefused))
                throw new RequestException("INVALID_PARAMS", $"Baseline label must be 1 to {ResultNames.MaxChars} printable characters.");
            return trimmed;
        }
        if (!string.IsNullOrWhiteSpace(fallback))
        {
            var trimmed = fallback.Trim();
            if (trimmed.Length <= ResultNames.MaxChars && !trimmed.Any(ResultNames.IsRefused)) return trimmed;
        }
        return $"Baseline {fallbackId}";
    }

    /// <summary>Pins a complete in-memory result set as an immutable baseline under <see cref="BaselineBudget"/>.
    /// Enforces <see cref="MaxBaselines"/> and <see cref="BaselineShare"/> (returning <c>TOO_LARGE</c> when exceeded),
    /// and rejects open, executing, non-table, or windowed remote results.</summary>
    public ResultSetBuffer PinBaseline(ResultSetBuffer source, out BaselineInfo info, string? label = null)
    {
        if (source.Kind != "rows" || source.Budget.Live is not null || source.Budget.Baseline is not null)
            throw new RequestException("INVALID_PARAMS", "Only a query's own table result can be pinned as a baseline.");
        if (source.IsRemote) throw SqlService.RemoteRefused();
        if (!source.IsComplete) throw new RequestException("RESULT_OPEN", "Pin a result as a baseline after it finishes loading.");
        if (source.Budget.Executing) throw new RequestException("BUSY", "Pin a result as a baseline after the query finishes executing.");
        if (source.IsReleased) throw new RequestException("RESULT_RELEASED", "These results were closed. Execute the query again to see them.");

        var resolved = NormalizeBaselineLabel(label, source.ResultName, source.ResultId);
        uint baselineId;
        lock (gate)
        {
            if (baselines.Count + baselineReserving >= MaxBaselines)
                throw new RequestException("TOO_LARGE", $"You can pin at most {MaxBaselines} baselines. Unpin one to pin another.");
            if (nextId == 0)
                throw new RequestException("BACKEND_ERROR", "Result identifiers are exhausted. Restart the SQL backend.");
            baselineId = nextId++;
            baselineReserving++;
        }

        var registered = false;
        ResultSetBuffer? clone = null;
        try
        {
            var queryBudget = new QueryBudget($"baseline:{baselineId}", baseline: baselineBudget);
            clone = source.CloneForBaseline(queryBudget, baselineId, resolved);
            var createdAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var meta = new BaselineMeta
            {
                ResultId = clone.ResultId,
                Label = resolved,
                CreatedAt = createdAt,
                Rows = clone.RowsAvailable,
                SourceResultId = source.ResultId
            };
            lock (gate)
            {
                baselineReserving--;
                registered = true;
                sets[clone.ResultId] = clone;
                baselines[clone.ResultId] = meta;
            }
            if (clone.BytesStored >= ResultPacker.FloorBytes && clone.NeedsPacking) Settle();
            info = meta.Snapshot();
            return clone;
        }
        catch
        {
            if (!registered)
            {
                lock (gate) baselineReserving--;
                if (clone is not null)
                {
                    var freed = clone.Release();
                    Freed(freed);
                }
            }
            throw;
        }
    }

    /// <summary>Unpins and releases a pinned baseline by id. Returns false when the id is not an active baseline.</summary>
    public bool UnpinBaseline(uint resultId)
    {
        ResultSetBuffer? removed = null;
        List<ResultView> dropped;
        lock (gate)
        {
            if (!baselines.Remove(resultId)) return false;
            if (!sets.Remove(resultId, out removed)) return true;
            dropped = DropViewsLocked([removed]);
        }
        Free([removed], dropped);
        return true;
    }

    /// <summary>Renames an existing pinned baseline.</summary>
    public BaselineInfo RenameBaseline(uint resultId, string label)
    {
        var resolved = NormalizeBaselineLabel(label, null, resultId);
        lock (gate)
        {
            if (!baselines.TryGetValue(resultId, out var meta))
                throw new RequestException("RESULT_RELEASED", "That pinned baseline is no longer available.");
            meta.Label = resolved;
            return meta.Snapshot();
        }
    }

    /// <summary>Snapshots active baselines with their buffers under the store lock so <see cref="MemoryDetail"/> can read
    /// each buffer's memory figures outside the store lock.</summary>
    private (BaselineInfo Info, ResultSetBuffer Set)[] BaselineEntries()
    {
        lock (gate)
        {
            if (baselines.Count == 0) return [];
            var list = new List<(BaselineInfo, ResultSetBuffer)>(baselines.Count);
            foreach (var meta in baselines.Values)
            {
                if (sets.TryGetValue(meta.ResultId, out var set)) list.Add((meta.Snapshot(), set));
            }
            list.Sort((a, b) => a.Item1.CreatedAt.CompareTo(b.Item1.CreatedAt));
            return [.. list];
        }
    }
}
