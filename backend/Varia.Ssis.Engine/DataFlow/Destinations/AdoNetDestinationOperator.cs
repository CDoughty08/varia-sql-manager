using Microsoft.Data.SqlClient;
using Varia.Ssis.Engine.ControlFlow;

namespace Varia.Ssis.Engine.DataFlow.Destinations;

/// <summary>
/// Cross-platform ADO.NET Destination operator supporting <see cref="SqlBulkCopy"/>
/// when <c>UseBulkInsertWhenPossible</c> is enabled and row-level error redirect is off,
/// or batched parameterized <c>INSERT</c> otherwise.
/// </summary>
public sealed class AdoNetDestinationOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var tableName = context.GetProperty("TableOrViewName")
            ?? context.GetProperty("OpenRowset")
            ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"ADO.NET Destination '{context.Component.Name}' is missing TableOrViewName.");
        var quotedTable = SqlIdentifierQuoter.QuoteMultipartTable(tableName, useDoubleQuotes: false);
        var useBulk = context.GetBoolProperty("UseBulkInsertWhenPossible", true);
        // In SSIS ADO.NET Destination, BatchSize == 0 commits all rows as a single atomic transaction.
        var rawBatchSize = context.GetIntProperty("BatchSize", 0);
        var batchSize = rawBatchSize > 0 ? rawBatchSize : 0;
        var timeout = context.GetIntProperty("CommandTimeout", 30);

        var errorOut = context.GetErrorOutput();
        var primaryInputDef = context.Component.Inputs.FirstOrDefault();
        var errDisp = PipelineTypeConverter.ParseDisposition(primaryInputDef?.ErrorRowDisposition);
        var mappings = OleDbDestinationOperator.BuildExplicitColumnMappings(primaryInputDef, input.Schema);

        var useRowLevelErrorHandling = (errDisp == PipelineErrorDisposition.RedirectRow && errorOut is not null)
            || errDisp == PipelineErrorDisposition.IgnoreFailure;
        var resolvedConn = context.ResolveComponentConnection("IDbConnection");
        var bulkOverride = context.TaskContext.RuntimeState.Options.SqlBulkCopyOverride;

        if (useBulk && !useRowLevelErrorHandling && bulkOverride is not null)
        {
            long totalOverride = 0;
            var named = mappings.Select(m => (m.SourceColumn, m.DestinationColumn)).ToList();
            await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                if (batch.RowCount == 0) continue;
                var req = new SqlBulkCopyRequest(
                    resolvedConn,
                    quotedTable,
                    SqlBulkCopyOptions.Default,
                    batchSize,
                    timeout,
                    named,
                    batch);
                totalOverride += await bulkOverride(req, cancellationToken).ConfigureAwait(false);
            }
            return totalOverride;
        }

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("IDbConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            long total = 0;
            var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
            var errColMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;
            PipelineBatch? errorBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(context.ComputeBatchCapacity(errSchema), 2_048)) : null;

            if (useBulk && !useRowLevelErrorHandling && conn is SqlConnection sqlConn)
            {
                await using var streamingReader = new StreamingPipelineDataReader(input.Reader, input.Schema, mappings, cancellationToken);
                var bulkTimeout = timeout >= 0 ? timeout : 30;
                if (batchSize <= 0)
                {
                    await using var tx = (SqlTransaction)await sqlConn.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
                    using var bulkCopy = new SqlBulkCopy(sqlConn, SqlBulkCopyOptions.Default, tx)
                    {
                        DestinationTableName = quotedTable,
                        BatchSize = 0,
                        BulkCopyTimeout = bulkTimeout,
                        EnableStreaming = true,
                    };
                    for (var i = 0; i < mappings.Count; i++)
                    {
                        bulkCopy.ColumnMappings.Add(i, mappings[i].DestinationColumn);
                    }
                    await OleDbDestinationOperator.WriteBulkCopyAsync(bulkCopy, streamingReader, cancellationToken).ConfigureAwait(false);
                    await tx.CommitAsync(cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    using var bulkCopy = new SqlBulkCopy(sqlConn, SqlBulkCopyOptions.UseInternalTransaction, externalTransaction: null)
                    {
                        DestinationTableName = quotedTable,
                        BatchSize = batchSize,
                        BulkCopyTimeout = bulkTimeout,
                        EnableStreaming = true,
                    };
                    for (var i = 0; i < mappings.Count; i++)
                    {
                        bulkCopy.ColumnMappings.Add(i, mappings[i].DestinationColumn);
                    }
                    await OleDbDestinationOperator.WriteBulkCopyAsync(bulkCopy, streamingReader, cancellationToken).ConfigureAwait(false);
                }
                total = streamingReader.TotalRowsRead;
            }
            else
            {
                await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (batch.RowCount == 0) continue;

                    var (inserted, nextErrBatch) = await OleDbDestinationOperator.InsertBatchParameterizedAsync(
                        conn,
                        quotedTable,
                        mappings,
                        batch,
                        errDisp,
                        errorOut,
                        errorBatch,
                        errColMap,
                        context.Component.Name,
                        usePositionalQuestionMark: false,
                        commandTimeout: timeout,
                        cancellationToken).ConfigureAwait(false);
                    total += inserted;
                    errorBatch = nextErrBatch;
                }
            }

            if (errorOut is not null && errorBatch is not null && errorBatch.RowCount > 0)
            {
                errorBatch.EndOfRowset = true;
                await errorOut.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
            }
            return total;
        }
        finally
        {
            if (!isRetained)
            {
                await conn.DisposeAsync().ConfigureAwait(false);
            }
        }
    }
}
