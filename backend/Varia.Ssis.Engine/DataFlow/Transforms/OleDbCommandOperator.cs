using System.Data.Common;
using System.Data.SqlTypes;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS OLE DB Command transform: rewrites positional <c>?</c> markers via <see cref="TsqlParameterRewriter"/>
/// (<c>TSql160Parser</c>) and executes the parameterized SQL command once per input row on the resolved
/// <c>Microsoft.Data.SqlClient</c> connection, forwarding rows downstream and supporting row-level error redirect.
/// </summary>
public sealed class OleDbCommandOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var primaryOut = context.GetPrimaryOutput();
        var errorOut = context.GetErrorOutput();

        var sql = context.GetProperty("SqlCommand");
        if (string.IsNullOrWhiteSpace(sql))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"OLE DB Command '{context.Component.Name}' is missing SqlCommand.");
        }

        var timeout = context.GetIntProperty("CommandTimeout", 0);
        var rewritten = TsqlParameterRewriter.RewritePositionalParameters(sql);

        var primaryInDef = context.Component.Inputs.FirstOrDefault();
        var errDisp = PipelineTypeConverter.ParseDisposition(primaryInDef?.ErrorRowDisposition);

        // Map parameter ordinals (Param_0, Param_1, ... or declaration order of InputColumns) to input batch ordinals.
        var paramInputOrdinals = ResolveParameterInputOrdinals(primaryInDef, input.Schema, rewritten.ParameterCount);

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("OleDbConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            await using var cmd = conn.CreateCommand();
            if (timeout > 0) cmd.CommandTimeout = timeout;
            cmd.CommandText = rewritten.RewrittenSql;

            var parameters = new DbParameter[rewritten.ParameterNames.Count];
            for (var i = 0; i < rewritten.ParameterNames.Count; i++)
            {
                var p = cmd.CreateParameter();
                p.ParameterName = rewritten.ParameterNames[i];
                var ord = i < paramInputOrdinals.Count ? paramInputOrdinals[i] : -1;
                if (ord >= 0 && ord < input.Schema.Count)
                {
                    p.DbType = PipelineTypeConverter.ToDbType(input.Schema[ord].DataType);
                }
                cmd.Parameters.Add(p);
                parameters[i] = p;
            }

            var outSchema = primaryOut?.Schema ?? input.Schema;
            var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
            var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;
            var batchCap = context.ComputeBatchCapacity(outSchema);
            var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;

            long totalRows = 0;

            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

                var outBatch = primaryOut is not null ? new PipelineBatch(outSchema, Math.Max(1, inBatch.RowCount)) : null;

                for (var r = 0; r < inBatch.RowCount; r++)
                {
                    for (var pIdx = 0; pIdx < parameters.Length; pIdx++)
                    {
                        var ord = pIdx < paramInputOrdinals.Count ? paramInputOrdinals[pIdx] : -1;
                        if (ord < 0 || ord >= inBatch.Columns.Length || inBatch.Columns[ord].IsNull(r))
                        {
                            parameters[pIdx].Value = DBNull.Value;
                        }
                        else
                        {
                            var val = inBatch.Columns[ord].GetValueAsObject(r);
                            if (val is SqlDecimal sd)
                            {
                                try { val = (decimal)sd; } catch (OverflowException) { val = sd; }
                            }
                            parameters[pIdx].Value = val ?? DBNull.Value;
                        }
                    }

                    try
                    {
                        await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
                        totalRows++;
                        outBatch?.AppendRowCopy(inBatch, r);
                    }
                    catch (Exception ex) when (ex is not OperationCanceledException)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            errDisp,
                            isTruncation: false,
                            ErrorDispositionEngine.DestinationInsertErrorCode,
                            errorColumnLineageId: 0,
                            context.Component.Name,
                            ex.Message,
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError && errorOut is not null && errBatch is not null && errMap is not null)
                        {
                            ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, decision.ErrorCode, decision.ErrorColumn);
                            if (errBatch.IsFull)
                            {
                                await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                                errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                            }
                        }
                        else if (decision.Action == ErrorRowAction.IgnoreAndNull)
                        {
                            outBatch?.AppendRowCopy(inBatch, r);
                        }
                    }
                }

                if (primaryOut is not null && outBatch is not null)
                {
                    outBatch.EndOfRowset = inBatch.EndOfRowset;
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
        finally
        {
            if (!isRetained)
            {
                await conn.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private static List<int> ResolveParameterInputOrdinals(
        Core.DtsxComponentInput? inputDef,
        PipelineSchema inputSchema,
        int expectedCount)
    {
        var result = new List<int>();
        if (inputDef is null || inputDef.InputColumns.Count == 0)
        {
            for (var i = 0; i < expectedCount && i < inputSchema.Count; i++) result.Add(i);
            return result;
        }

        // Map ExternalMetadataColumn (Param_0, Param_1, ...) order if present.
        var extOrder = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < inputDef.ExternalMetadataColumns.Count; i++)
        {
            var ext = inputDef.ExternalMetadataColumns[i];
            if (!string.IsNullOrWhiteSpace(ext.Id)) extOrder.TryAdd(ext.Id, i);
            if (!string.IsNullOrWhiteSpace(ext.RefId)) extOrder.TryAdd(ext.RefId, i);
        }

        var ordered = inputDef.InputColumns
            .Select((ic, idx) => (
                Order: !string.IsNullOrWhiteSpace(ic.ExternalMetadataColumnId) && extOrder.TryGetValue(ic.ExternalMetadataColumnId!, out var eo) ? eo : idx,
                Column: ic))
            .OrderBy(x => x.Order);

        foreach (var item in ordered)
        {
            if (inputSchema.TryResolveOrdinal(item.Column.LineageId, item.Column.CachedName ?? item.Column.Name, out var ord))
            {
                result.Add(ord);
            }
        }

        return result;
    }
}
