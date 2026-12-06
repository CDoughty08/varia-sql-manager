namespace Varia.Ssis.Engine.DataFlow.Destinations;

/// <summary>
/// Cross-platform ODBC Destination operator using <see cref="System.Data.Odbc.OdbcConnection"/>
/// with positional <c>?</c> parameterized <c>INSERT</c>, graceful missing-<c>libodbc</c> diagnostics,
/// and row-level error redirect support.
/// </summary>
public sealed class OdbcDestinationOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var tableName = context.GetProperty("TableName")
            ?? context.GetProperty("OpenRowset")
            ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"ODBC Destination '{context.Component.Name}' is missing TableName.");
        var timeout = context.GetIntProperty("StatementTimeout", context.GetIntProperty("CommandTimeout", 0));

        var errorOut = context.GetErrorOutput();
        var primaryInputDef = context.Component.Inputs.FirstOrDefault();
        var errDisp = PipelineTypeConverter.ParseDisposition(primaryInputDef?.ErrorRowDisposition);
        var mappings = OleDbDestinationOperator.BuildExplicitColumnMappings(primaryInputDef, input.Schema);

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("ODBCConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            long total = 0;
            var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
            var errColMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;
            PipelineBatch? errorBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(context.ComputeBatchCapacity(errSchema), 2_048)) : null;

            await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (batch.RowCount == 0) continue;

                var (inserted, nextErrBatch) = await OleDbDestinationOperator.InsertBatchParameterizedAsync(
                    conn,
                    tableName.Trim(),
                    mappings,
                    batch,
                    errDisp,
                    errorOut,
                    errorBatch,
                    errColMap,
                    context.Component.Name,
                    usePositionalQuestionMark: true,
                    commandTimeout: timeout,
                    cancellationToken).ConfigureAwait(false);
                total += inserted;
                errorBatch = nextErrBatch;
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
