namespace Varia.Ssis.Engine.DataFlow;

public enum ErrorRowAction
{
    Proceed = 0,
    IgnoreAndNull = 1,
    IgnoreAndKeepTruncated = 2,
    RedirectToError = 3,
}

public readonly record struct ErrorRowDecision(
    ErrorRowAction Action,
    int ErrorCode = 0,
    int ErrorColumn = 0);

/// <summary>
/// Enforces SSIS component- and column-level <c>errorRowDisposition</c> and <c>truncationRowDisposition</c>
/// (<c>RD_FailComponent</c>, <c>RD_IgnoreFailure</c>, <c>RD_RedirectRow</c>), populating <c>ErrorCode</c>
/// and <c>ErrorColumn</c> lineage IDs on redirected rows.
/// </summary>
public static class ErrorDispositionEngine
{
    public const int ConversionErrorCode = -1071607685; // DTS_E_CONVERSIONFAILED
    public const int FlatFileParseErrorCode = -1071607684;
    public const int ExpressionEvalErrorCode = -1071607682;
    public const int TruncationErrorCode = -1071607681; // DTS_E_TRUNCATION
    public const int LookupNoMatchErrorCode = -1071607778;
    public const int DestinationInsertErrorCode = -1071607676;

    public static ErrorRowDecision Evaluate(
        PipelineErrorDisposition disposition,
        bool isTruncation,
        int errorCode,
        int errorColumnLineageId,
        string componentName,
        string detail,
        bool hasErrorOutput)
    {
        switch (disposition)
        {
            case PipelineErrorDisposition.IgnoreFailure:
                return new ErrorRowDecision(
                    isTruncation ? ErrorRowAction.IgnoreAndKeepTruncated : ErrorRowAction.IgnoreAndNull);

            case PipelineErrorDisposition.RedirectRow:
                if (!hasErrorOutput)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.DataFlowFailed,
                        $"Component '{componentName}' configured RD_RedirectRow on column lineage {errorColumnLineageId}, but no error output is available. Detail: {detail}");
                }
                return new ErrorRowDecision(ErrorRowAction.RedirectToError, errorCode, errorColumnLineageId);

            case PipelineErrorDisposition.FailComponent:
            case PipelineErrorDisposition.NotUsed:
            default:
                var kind = isTruncation ? "Truncation" : "Error";
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"{kind} in component '{componentName}' (ErrorCode={errorCode}, ErrorColumn={errorColumnLineageId}): {detail}");
        }
    }

    /// <summary>Appends a rejected row to an error output batch, populating <c>ErrorCode</c> and <c>ErrorColumn</c>.</summary>
    public static void AppendErrorRow(
        PipelineBatch errorBatch,
        PipelineBatch sourceBatch,
        int srcRow,
        int[] srcToErrorColMap,
        int errorCode,
        int errorColumnLineageId)
    {
        var dstRow = errorBatch.AppendRowCopy(sourceBatch, srcRow, srcToErrorColMap);
        if (errorBatch.Schema.TryGetOrdinalByName("ErrorCode", out var errCodeIdx))
        {
            errorBatch.Columns[errCodeIdx].SetInt32(dstRow, errorCode);
        }
        if (errorBatch.Schema.TryGetOrdinalByName("ErrorColumn", out var errColIdx))
        {
            errorBatch.Columns[errColIdx].SetInt32(dstRow, errorColumnLineageId);
        }
    }
}
