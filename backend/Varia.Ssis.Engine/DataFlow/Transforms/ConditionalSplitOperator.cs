using System.Globalization;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Conditional Split transform: evaluates ordered predicate outputs (<c>EvaluationOrder</c>)
/// using compiled <see cref="SsisExpressionParseResult"/> ASTs (<c>#{LineageId}</c> and <c>[Col]</c>),
/// routing each row to the first matching branch, falling back to <c>IsDefaultOut</c>, and handling
/// evaluation errors via <c>errorRowDisposition</c>.
/// </summary>
public sealed class ConditionalSplitOperator : IPipelineOperator
{
    private sealed record BranchSpec(
        DtsxComponentOutput Output,
        PipelineChannel? Channel,
        int EvaluationOrder,
        bool IsDefault,
        SsisExpressionParseResult? ParsedCondition,
        PipelineErrorDisposition ErrorDisp);

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var errorOut = context.GetErrorOutput();
        var branches = CompileBranches(context);
        var defaultBranch = branches.FirstOrDefault(b => b.IsDefault);
        var condBranches = branches.Where(b => !b.IsDefault).OrderBy(b => b.EvaluationOrder).ToList();

        var exprScope = new RowExpressionScope(context);
        var batchCap = context.ComputeBatchCapacity(input.Schema);

        var outBatches = new Dictionary<DtsxComponentOutput, PipelineBatch>();
        foreach (var b in branches)
        {
            if (b.Channel is not null)
            {
                outBatches[b.Output] = new PipelineBatch(b.Channel.Schema, batchCap);
            }
        }

        var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
        var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;
        var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;
        long totalRows = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            for (var r = 0; r < inBatch.RowCount; r++)
            {
                exprScope.BindRow(inBatch, r);
                BranchSpec? matched = null;
                var redirected = false;
                var errCode = 0;

                foreach (var branch in condBranches)
                {
                    if (branch.ParsedCondition is null) continue;
                    var eval = exprScope.Evaluate(branch.ParsedCondition);
                    if (!eval.Valid || eval.Value is null)
                    {
                        var errMsg = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                            ?? "Conditional Split expression evaluation failed.";
                        var decision = ErrorDispositionEngine.Evaluate(
                            branch.ErrorDisp,
                            isTruncation: false,
                            ErrorDispositionEngine.ExpressionEvalErrorCode,
                            errorColumnLineageId: 0,
                            context.Component.Name,
                            errMsg,
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            break;
                        }
                        continue;
                    }

                    var val = eval.Value.Value;
                    if (!val.IsNull && !val.DataType.IsBoolean)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            branch.ErrorDisp,
                            isTruncation: false,
                            ErrorDispositionEngine.ExpressionEvalErrorCode,
                            errorColumnLineageId: 0,
                            context.Component.Name,
                            $"Conditional Split branch '{branch.Output.Name}' predicate evaluated to non-boolean type '{val.DataType}'.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            break;
                        }
                        continue;
                    }
                    if (!val.IsNull && val.DataType.IsBoolean && val.RawValue is true)
                    {
                        matched = branch;
                        break;
                    }
                }

                if (redirected && errorOut is not null && errBatch is not null && errMap is not null)
                {
                    ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, errCode, 0);
                    if (errBatch.IsFull)
                    {
                        await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                        errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                    }
                    continue;
                }

                var target = matched ?? defaultBranch;
                totalRows++;
                if (target?.Channel is not null && outBatches.TryGetValue(target.Output, out var dstBatch))
                {
                    dstBatch.AppendRowCopy(inBatch, r);
                    if (dstBatch.IsFull)
                    {
                        await target.Channel.WriteBatchAsync(dstBatch, cancellationToken).ConfigureAwait(false);
                        outBatches[target.Output] = new PipelineBatch(target.Channel.Schema, batchCap);
                    }
                }
            }
        }

        foreach (var b in branches)
        {
            if (b.Channel is null) continue;
            var pending = outBatches[b.Output];
            pending.EndOfRowset = true;
            await b.Channel.WriteBatchAsync(pending, cancellationToken).ConfigureAwait(false);
        }

        if (errorOut is not null && errBatch is not null && errBatch.RowCount > 0)
        {
            errBatch.EndOfRowset = true;
            await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }

    private static List<BranchSpec> CompileBranches(PipelineOperatorContext context)
    {
        var list = new List<BranchSpec>();
        var idx = 0;
        foreach (var output in context.Component.Outputs)
        {
            if (output.IsErrorOut) continue;

            var isDefaultRaw = PipelineOperatorContext.GetOutputProperty(output, "IsDefaultOut");
            var isDefault = TaskXmlHelper.ParseBool(isDefaultRaw, false);
            var orderRaw = PipelineOperatorContext.GetOutputProperty(output, "EvaluationOrder");
            var order = int.TryParse(orderRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var o) ? o : idx;
            var expr = PipelineOperatorContext.GetOutputProperty(output, "Expression")
                ?? PipelineOperatorContext.GetOutputProperty(output, "FriendlyExpression");

            var errDisp = PipelineTypeConverter.ParseDisposition(
                output.UnknownAttributes.FirstOrDefault(a => a.Key.LocalName.Equals("errorRowDisposition", StringComparison.OrdinalIgnoreCase)).Value);

            SsisExpressionParseResult? parsed = null;
            if (!isDefault && !string.IsNullOrWhiteSpace(expr))
            {
                parsed = SsisExpressionEngine.Parse(expr);
                if (parsed.HasErrors || parsed.Root is null)
                {
                    var err = parsed.Diagnostics.FirstOrDefault(dg => dg.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                        ?? "Invalid Conditional Split expression.";
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.ExpressionError,
                        $"Conditional Split '{context.Component.Name}' branch '{output.Name}' invalid expression: {err}");
                }
            }
            else if (string.IsNullOrWhiteSpace(expr))
            {
                isDefault = true;
            }

            list.Add(new BranchSpec(output, context.FindOutputChannel(output), order, isDefault, parsed, errDisp));
            idx++;
        }
        return list;
    }
}
