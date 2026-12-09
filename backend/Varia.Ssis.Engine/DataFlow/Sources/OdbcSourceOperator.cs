using System.Data;

namespace Varia.Ssis.Engine.DataFlow.Sources;

/// <summary>
/// Cross-platform ODBC Source operator powered by <see cref="System.Data.Odbc.OdbcConnection"/>
/// with graceful missing-<c>libodbc</c>/driver diagnostics on Linux/macOS/Windows.
/// </summary>
public sealed class OdbcSourceOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var accessMode = context.GetIntProperty("AccessMode", 1);
        var commandTimeout = context.GetIntProperty("StatementTimeout", context.GetIntProperty("CommandTimeout", 0));

        string sql;
        if (accessMode == 0)
        {
            var table = context.GetProperty("TableName") ?? context.GetProperty("OpenRowset");
            if (string.IsNullOrWhiteSpace(table))
            {
                sql = context.GetProperty("SqlCommand")
                    ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"ODBC Source '{context.Component.Name}' is missing TableName/SqlCommand.");
            }
            else
            {
                sql = $"SELECT * FROM {SqlIdentifierQuoter.QuoteMultipartTable(table, useDoubleQuotes: true)}";
            }
        }
        else
        {
            sql = context.GetProperty("SqlCommand")
                ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"ODBC Source '{context.Component.Name}' is missing SqlCommand.");
        }

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("ODBCConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            await using var cmd = conn.CreateCommand();
            if (commandTimeout >= 0) cmd.CommandTimeout = commandTimeout;
            cmd.CommandText = sql;

            using var cancelReg = cancellationToken.Register(() => { try { cmd.Cancel(); } catch { } });
            try
            {
                await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.Default, cancellationToken).ConfigureAwait(false);
                return await DbSourceStreamer.StreamReaderAsync(reader, context, cancellationToken).ConfigureAwait(false);
            }
            catch when (cancellationToken.IsCancellationRequested)
            {
                throw new OperationCanceledException(cancellationToken);
            }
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
