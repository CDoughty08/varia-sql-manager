using Microsoft.Data.SqlClient;
using Varia.Backend.Protocol;

namespace Varia.Backend;

internal sealed partial class SqlService
{
    // Own gate: syntax parse runs on an isolated unpooled connection without starving metadata or live slots. Never queue.
    private readonly SemaphoreSlim queryParses = new(4, 4);
    internal TimeSpan ParseBudget { get; set; } = ParseCapture.Budget;

    private async Task<QueryParseResult> ParseAsync(QueryParseArgs args, RequestContext? context)
    {
        if (string.IsNullOrWhiteSpace(args.Sql) || args.Sql.Length > 1_000_000 || args.StartLine is < 1 or > 1_000_000
            || !Guid.TryParse(args.RequestId, out _) || !Guid.TryParse(args.SessionId, out _) || !Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Parse text, connection ID, request ID, session ID or start line is invalid.");
        Name(args.Database);
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(Token(context));
        cancellation.CancelAfter(ParseBudget);
        var running = new RunningQuery(args.ConnectionId, args.SessionId, cancellation);
        if (!Register(args.RequestId, running)) throw new RequestException("DUPLICATE_QUERY", "This request is already running.");
        var entered = false;
        try
        {
            if (queries.Values.Count(query => query.SessionId == args.SessionId) > 1)
                throw new RequestException("SESSION_BUSY", "A query, parse or estimated plan is already running in this tab.");
            var batches = ParseScript.Parse(args.Sql, args.StartLine);
            cancellation.Token.ThrowIfCancellationRequested();
            entered = queryParses.Wait(0);
            if (!entered) throw new RequestException("BUSY", "Too many parse requests are already running. Try again shortly.");
            var connection = Owned(CreateConnection(args.ConnectionId, args.Database, stateful: true), args.ConnectionId);
            try
            {
                await Open(connection, cancellation.Token);
                return await ParseCapture.ReadAsync(connection, batches, args.StartLine, args.Database, cancellation.Token);
            }
            catch (SqlException error) when (!cancellation.IsCancellationRequested)
            {
                var message = error.Message.Length > 16_384 ? error.Message[..16_384] : error.Message;
                throw new RequestException("SQL_ERROR", message);
            }
            finally
            {
                if (!ConnectionFailures.HasPendingAbandonedOpen(connection)) await connection.DisposeAsync();
            }
        }
        catch (Exception error) when (cancellation.IsCancellationRequested && error is OperationCanceledException or SqlException or InvalidOperationException)
        {
            var cancelled = running.UserCancelled || context?.Reason is CancelReason.User or CancelReason.ConsumerGone or CancelReason.Shutdown;
            throw new RequestException(cancelled ? "CANCELLED" : "TIMEOUT",
                cancelled ? "Parse was cancelled. No submitted SQL was executed." : "Parse exceeded its 30-second limit. No submitted SQL was executed.");
        }
        finally
        {
            queries.TryRemove(new(args.RequestId, running));
            if (entered) queryParses.Release();
        }
    }
}
