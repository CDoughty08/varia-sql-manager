using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Derived Column transform: parses and caches each column's <see cref="SsisExpressionParseResult"/> AST
/// once (supporting <c>#{LineageId}</c>, <c>#123</c>, <c>[ColumnName]</c>, and <c>@[User::Var]</c>),
/// evaluates per row for both added output columns and in-place replaced input columns, and enforces
/// exact per-column <c>errorRowDisposition</c> and <c>truncationRowDisposition</c>.
/// </summary>
public sealed class DerivedColumnOperator : IPipelineOperator
{
    private sealed record CompiledRule(
        int TargetOutputOrdinal,
        int TargetColumnLineageId,
        SsisDataType TargetType,
        PipelineErrorDisposition ErrorDisp,
        PipelineErrorDisposition TruncDisp,
        SsisExpressionParseResult Parsed);

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        var primaryOut = context.GetPrimaryOutput();
        if (input is null) return 0;
        if (primaryOut is null)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var errorOut = context.GetErrorOutput();
        var outSchema = primaryOut.Schema;
        var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
        var baseMap = PipelineBatch.BuildColumnMap(input.Schema, outSchema);
        var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;

        var rules = CompileRules(context, input.Schema, outSchema);
        var exprScope = new RowExpressionScope(context);

        var batchCap = context.ComputeBatchCapacity(outSchema);
        var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;
        long totalRows = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

            var outBatch = new PipelineBatch(outSchema, Math.Max(1, inBatch.RowCount));
            for (var r = 0; r < inBatch.RowCount; r++)
            {
                exprScope.BindRow(inBatch, r);

                var redirected = false;
                var errCode = 0;
                var errCol = 0;
                var computed = new object?[rules.Count];

                for (var i = 0; i < rules.Count; i++)
                {
                    var rule = rules[i];
                    var eval = exprScope.Evaluate(rule.Parsed);
                    if (!eval.Valid || eval.Value is null)
                    {
                        var errMsg = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                            ?? "Expression evaluation failed.";
                        var decision = ErrorDispositionEngine.Evaluate(
                            rule.ErrorDisp,
                            isTruncation: false,
                            ErrorDispositionEngine.ExpressionEvalErrorCode,
                            rule.TargetColumnLineageId,
                            context.Component.Name,
                            errMsg,
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        computed[i] = null;
                        continue;
                    }

                    var conv = PipelineTypeConverter.ConvertValue(eval.Value.Value, rule.TargetType);
                    if (!conv.Succeeded)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            rule.ErrorDisp,
                            isTruncation: false,
                            conv.ErrorCode,
                            rule.TargetColumnLineageId,
                            context.Component.Name,
                            conv.ErrorMessage ?? "Derived column conversion failed.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        computed[i] = null;
                    }
                    else if (conv.Truncated)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            rule.TruncDisp,
                            isTruncation: true,
                            ErrorDispositionEngine.TruncationErrorCode,
                            rule.TargetColumnLineageId,
                            context.Component.Name,
                            $"Derived column truncated to {rule.TargetType.ToSsisString()}.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        computed[i] = conv.Value;
                    }
                    else
                    {
                        computed[i] = conv.Value;
                    }
                }

                if (redirected && errorOut is not null && errBatch is not null && errMap is not null)
                {
                    ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, errCode, errCol);
                    if (errBatch.IsFull)
                    {
                        await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                        errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                    }
                    continue;
                }

                var dstRow = outBatch.AppendRowCopy(inBatch, r, baseMap);
                for (var i = 0; i < rules.Count; i++)
                {
                    outBatch.SetCellValueAndUpdateEstimate(rules[i].TargetOutputOrdinal, dstRow, computed[i]);
                }
                totalRows++;
            }

            outBatch.EndOfRowset = inBatch.EndOfRowset;
            if (outBatch.RowCount > 0 || outBatch.EndOfRowset)
            {
                await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
            }
        }

        if (errorOut is not null && errBatch is not null && errBatch.RowCount > 0)
        {
            errBatch.EndOfRowset = true;
            await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }

    private static List<CompiledRule> CompileRules(PipelineOperatorContext context, PipelineSchema inputSchema, PipelineSchema outSchema)
    {
        var rules = new List<CompiledRule>();

        // 1. In-place replacement expressions declared on input columns (<inputColumn usageType="readWrite">)
        var primaryInput = context.Component.Inputs.FirstOrDefault();
        if (primaryInput is not null)
        {
            foreach (var ic in primaryInput.InputColumns)
            {
                var expr = PipelineOperatorContext.GetColumnProperty(ic, "Expression")
                    ?? PipelineOperatorContext.GetColumnProperty(ic, "FriendlyExpression");
                if (string.IsNullOrWhiteSpace(expr)) continue;

                if (!outSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var targetOrd))
                {
                    continue;
                }
                var targetCol = outSchema[targetOrd];
                var errDisp = PipelineTypeConverter.ParseDisposition(PipelineSchema.GetUnknownAttr(ic, "errorRowDisposition"), targetCol.ErrorRowDisposition);
                var truncDisp = PipelineTypeConverter.ParseDisposition(PipelineSchema.GetUnknownAttr(ic, "truncationRowDisposition"), targetCol.TruncationRowDisposition);
                var parsed = ParseOrThrow(expr, context.Component.Name, targetCol.Name);
                rules.Add(new CompiledRule(targetOrd, targetCol.NumericLineageId, targetCol.DataType, errDisp, truncDisp, parsed));
            }
        }

        // 2. Added output columns declared on primary output
        var primaryOutput = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutput is not null)
        {
            foreach (var oc in primaryOutput.OutputColumns)
            {
                var expr = PipelineOperatorContext.GetColumnProperty(oc, "Expression")
                    ?? PipelineOperatorContext.GetColumnProperty(oc, "FriendlyExpression");
                if (string.IsNullOrWhiteSpace(expr)) continue;

                if (!outSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var targetOrd))
                {
                    continue;
                }
                var targetCol = outSchema[targetOrd];
                var parsed = ParseOrThrow(expr, context.Component.Name, targetCol.Name);
                rules.Add(new CompiledRule(targetOrd, targetCol.NumericLineageId, targetCol.DataType, targetCol.ErrorRowDisposition, targetCol.TruncationRowDisposition, parsed));
            }
        }

        return rules;
    }

    private static SsisExpressionParseResult ParseOrThrow(string expression, string componentName, string colName)
    {
        var parsed = SsisExpressionEngine.Parse(expression);
        if (parsed.HasErrors || parsed.Root is null)
        {
            var err = parsed.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                ?? "Syntax error in expression.";
            throw new SsisEngineException(
                SsisEngineErrorCodes.ExpressionError,
                $"Derived Column '{componentName}' column '{colName}' invalid expression: {err}");
        }
        return parsed;
    }
}
