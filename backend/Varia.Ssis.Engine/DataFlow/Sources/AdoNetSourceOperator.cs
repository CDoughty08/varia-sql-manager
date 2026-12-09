using System.Data;

namespace Varia.Ssis.Engine.DataFlow.Sources;

/// <summary>
/// Cross-platform ADO.NET Source operator streaming rows from SQL Server (<c>Microsoft.Data.SqlClient</c>)
/// or an injected test <see cref="System.Data.Common.DbConnection"/> into columnar <see cref="PipelineBatch"/>es.
/// </summary>
public sealed class AdoNetSourceOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var accessMode = context.GetIntProperty("AccessMode", 2);
        var commandTimeout = context.GetIntProperty("CommandTimeout", 0);

        string sql;
        if (accessMode == 0)
        {
            var table = context.GetProperty("TableOrViewName") ?? context.GetProperty("OpenRowset");
            if (string.IsNullOrWhiteSpace(table))
            {
                sql = context.GetProperty("SqlCommand")
                    ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"ADO.NET Source '{context.Component.Name}' is missing TableOrViewName/SqlCommand.");
            }
            else
            {
                sql = $"SELECT * FROM {DbSourceStreamer.QuoteTableIdentifier(table)}";
            }
        }
        else
        {
            sql = context.GetProperty("SqlCommand")
                ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"ADO.NET Source '{context.Component.Name}' is missing SqlCommand.");
        }

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("IDbConnection", cancellationToken).ConfigureAwait(false);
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
