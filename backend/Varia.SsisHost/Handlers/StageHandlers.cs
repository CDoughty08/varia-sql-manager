using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Handlers;

internal sealed class StageBeginHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.stage.begin";
    private readonly StageStore store;

    public StageBeginHandler(StageStore store) => this.store = store;

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "kind", "totalBytes", "expectedChunks", "targetBand");
        context.Token.ThrowIfCancellationRequested();

        var kind = ParamValidation.RequireString(parameters, "kind", 1, 32);
        // Allow values > MaxTotalBytes to reach StageStore.Begin so callers receive TOO_LARGE rather than INVALID_PARAMS.
        var totalBytes = ParamValidation.RequireInt64(parameters, "totalBytes", 1, MsgPackReader.MaxSafeInteger);
        var expectedChunks = (int)ParamValidation.RequireInt64(parameters, "expectedChunks", 1, StageStore.MaxChunksPerStage);
        var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 1, 16);

        var stageId = store.Begin(kind, totalBytes, expectedChunks, targetBand);
        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["maxChunkBytes"] = StageStore.MaxChunkBytes,
            ["maxTotalBytes"] = StageStore.MaxTotalBytes
        };
        return Task.FromResult<object>(result);
    }
}

internal sealed class StageChunkHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.stage.chunk";
    private readonly StageStore store;

    public StageChunkHandler(StageStore store) => this.store = store;

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "stageId", "index", "dataBase64");
        context.Token.ThrowIfCancellationRequested();

        var stageId = ParamValidation.RequireString(parameters, "stageId", 1, 64);
        var index = (int)ParamValidation.RequireInt64(parameters, "index", 0, StageStore.MaxChunksPerStage - 1);
        // Let oversized base64 strings reach DecodeBoundedBase64 so callers receive TOO_LARGE rather than INVALID_PARAMS.
        var dataBase64 = ParamValidation.RequireString(parameters, "dataBase64", 1, ProtocolLimits.RequestBody);
        var bytes = ParamValidation.DecodeBoundedBase64(dataBase64, StageStore.MaxChunkBytes, "dataBase64", requireNonEmpty: true);

        var (receivedChunks, receivedBytes) = store.AddChunk(stageId, index, bytes);
        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["index"] = index,
            ["receivedChunks"] = receivedChunks,
            ["receivedBytes"] = receivedBytes
        };
        return Task.FromResult<object>(result);
    }
}

internal sealed class StageCommitHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.stage.commit";
    private readonly StageStore store;

    public StageCommitHandler(StageStore store) => this.store = store;

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "stageId", "sha256");
        context.Token.ThrowIfCancellationRequested();

        var stageId = ParamValidation.RequireString(parameters, "stageId", 1, 64);
        var sha256 = ParamValidation.OptionalString(parameters, "sha256", 64, 64);

        var (bytes, actualHex) = store.Commit(stageId, sha256);
        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["committed"] = true,
            ["bytes"] = bytes,
            ["sha256"] = actualHex
        };
        return Task.FromResult<object>(result);
    }
}

internal sealed class StageAbortHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.stage.abort";
    private readonly StageStore store;

    public StageAbortHandler(StageStore store) => this.store = store;

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "stageId");
        context.Token.ThrowIfCancellationRequested();

        var stageId = ParamValidation.RequireString(parameters, "stageId", 1, 64);
        var aborted = store.Abort(stageId);
        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["aborted"] = aborted
        };
        return Task.FromResult<object>(result);
    }
}
