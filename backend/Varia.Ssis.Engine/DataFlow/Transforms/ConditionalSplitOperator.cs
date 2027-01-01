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
        int Index,
        DtsxComponentOutput Output,
        PipelineChannel? Channel,
        int EvaluationOrder,
        bool IsDefault,
        SsisExpressionParseResult? ParsedCondition,
        CompiledBatchExpression? FastCondition,
        PipelineErrorDisposition ErrorDisp);

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var errorOut = context.GetErrorOutput();
        var branches = CompileBranches(context, input.Schema);
        var defaultBranch = branches.FirstOrDefault(b => b.IsDefault);
        var condBranches = branches.Where(b => !b.IsDefault).OrderBy(b => b.EvaluationOrder).ToArray();

        var exprScope = new RowExpressionScope(context);
        var batchCap = context.ComputeBatchCapacity(input.Schema);

        var outBatches = new PipelineBatch?[branches.Count];
        var branchRowBufs = new int[branches.Count][];
        var branchRowCounts = new int[branches.Count];
        for (var i = 0; i < branches.Count; i++)
        {
            var b = branches[i];
            if (b.Channel is not null)
            {
                outBatches[b.Index] = new PipelineBatch(b.Channel.Schema, batchCap);
                branchRowBufs[b.Index] = new int[batchCap];
            }
        }

        var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
        var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;
        var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;
        long totalRows = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var rowCount = inBatch.RowCount;
            if (rowCount == 0) continue;

            for (var i = 0; i < branches.Count; i++)
            {
                branchRowCounts[i] = 0;
                if (branchRowBufs[i] is not null && branchRowBufs[i].Length < rowCount)
                {
                    branchRowBufs[i] = new int[rowCount];
                }
            }

            var anyRedirected = false;
            for (var r = 0; r < rowCount; r++)
            {
                BranchSpec? matched = null;
                var redirected = false;
                var errCode = 0;

                for (var bi = 0; bi < condBranches.Length; bi++)
                {
                    var branch = condBranches[bi];
                    if (branch.FastCondition is not null)
                    {
                        var fv = branch.FastCondition.Evaluate(inBatch, r);
                        // A NULL predicate is an evaluation error. Use the same disposition path as the interpreter.
                        if (!fv.IsError && !fv.IsNull)
                        {
                            if (fv.Kind == SsisDataTypeKind.Bool)
                            {
                                if (fv.IntVal != 0)
                                {
                                    matched = branch;
                                    break;
                                }
                                continue;
                            }
                        }
                    }

                    if (branch.ParsedCondition is null) continue;
                    exprScope.BindRow(inBatch, r);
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
                    if (val.IsNull || !val.DataType.IsBoolean)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            branch.ErrorDisp,
                            isTruncation: false,
                            ErrorDispositionEngine.ExpressionEvalErrorCode,
                            errorColumnLineageId: 0,
                            context.Component.Name,
                            val.IsNull
                                ? $"Conditional Split branch '{branch.Output.Name}' evaluated to NULL. Handle NULL explicitly with ISNULL."
                                : $"Conditional Split branch '{branch.Output.Name}' predicate evaluated to non-boolean type '{val.DataType}'.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            break;
                        }
                        continue;
                    }
                    if (val.RawValue is true)
                    {
                        matched = branch;
                        break;
                    }
                }

                if (redirected && errorOut is not null && errBatch is not null && errMap is not null)
                {
                    anyRedirected = true;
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
                if (target?.Channel is not null)
                {
                    var idx = target.Index;
                    branchRowBufs[idx][branchRowCounts[idx]++] = r;
                }
            }

            // Column-major scatter (or zero-copy passthrough when 100% of batch routes to one branch)
            for (var i = 0; i < branches.Count; i++)
            {
                var count = branchRowCounts[i];
                if (count == 0) continue;
                var b = branches[i];
                var channel = b.Channel!;
                var dstBatch = outBatches[i]!;

                if (!anyRedirected && count == rowCount && dstBatch.RowCount == 0 && ReferenceEquals(channel.Schema, inBatch.Schema))
                {
                    await channel.WriteBatchAsync(inBatch.ShareView(endOfRowset: false), cancellationToken).ConfigureAwait(false);
                    continue;
                }

                var offset = 0;
                var rowsBuf = branchRowBufs[i];
                while (offset < count)
                {
                    var space = dstBatch.Capacity - dstBatch.RowCount;
                    var take = Math.Min(space, count - offset);
                    dstBatch.AppendRowsGather(inBatch, rowsBuf.AsSpan(offset, take));
                    offset += take;
                    if (dstBatch.IsFull)
                    {
                        dstBatch.RecomputeEstimatedBytes();
                        await channel.WriteBatchAsync(dstBatch, cancellationToken).ConfigureAwait(false);
                        dstBatch = new PipelineBatch(channel.Schema, batchCap);
                        outBatches[i] = dstBatch;
                    }
                }
            }
        }

        for (var i = 0; i < branches.Count; i++)
        {
            var b = branches[i];
            if (b.Channel is null) continue;
            var pending = outBatches[b.Index]!;
            if (pending.RowCount > 0) pending.RecomputeEstimatedBytes();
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

    private static List<BranchSpec> CompileBranches(PipelineOperatorContext context, PipelineSchema inputSchema)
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
            CompiledBatchExpression? fast = null;
            if (!isDefault && !string.IsNullOrWhiteSpace(expr))
            {
                parsed = RowExpressionScope.Parse(expr, inputSchema);
                if (parsed.HasErrors || parsed.Root is null)
                {
                    var err = parsed.Diagnostics.FirstOrDefault(dg => dg.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                        ?? "Invalid Conditional Split expression.";
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.ExpressionError,
                        $"Conditional Split '{context.Component.Name}' branch '{output.Name}' invalid expression: {err}");
                }
                fast = CompiledBatchExpression.TryCompile(parsed.Root, inputSchema);
            }
            else if (string.IsNullOrWhiteSpace(expr))
            {
                isDefault = true;
            }

            list.Add(new BranchSpec(list.Count, output, context.FindOutputChannel(output), order, isDefault, parsed, fast, errDisp));
            idx++;
        }
        return list;
    }
}
