using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>One local, synchronous binder per dialect. No query execution, network client, hydration or cold-tier
/// loading API is available to a binder. A lookup and everything it leases belong to this invocation alone.</summary>
internal delegate void QueryHintBinder<TLookup>(QueryHintRequest request, string? target, TLookup? lookup,
    QueryHintBuilder facts, CancellationToken token) where TLookup : class;

internal sealed class QueryHintService(Func<LanguageContext, string?> target, IndexChangedNotifier changes,
    Func<string, IndexLookup?> sqlLookup, Func<string, string, BigQueryLookup> bigQueryLookup,
    QueryHintBinder<IndexLookup>? sql = null, QueryHintBinder<BigQueryLookup>? bigQuery = null)
{
    private readonly SemaphoreSlim slots = new(2, 2);

    internal Reservation Admit(QueryHintRequest request)
    {
        request.Validate();
        var databaseOrProject = target(request.Context);
        if (!slots.Wait(0)) throw new RequestException("BUSY", "Query analysis is busy.");
        return new(this, request, databaseOrProject);
    }

    internal sealed class Reservation(QueryHintService owner, QueryHintRequest request, string? databaseOrProject) : IDisposable
    {
        private Task<QueryHintResult>? worker;

        internal Task<QueryHintResult> RunAsync(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            // The shared parser normally completes a cancelled waiter before dequeuing its closure. Keep a separate
            // task for actual completion so even an uninterruptible parse or a blocked queue retains its reservation.
            QueryHintResult Run() => owner.Analyze(request, databaseOrProject, token);
            worker = request.Context.ProviderId == Providers.SqlServer
                ? TsqlScopeReader.RunOnBackgroundParseThreadAsync(Run, CancellationToken.None)
                : Task.Run(Run, CancellationToken.None);
            return worker.WaitAsync(token);
        }

        public void Dispose()
        {
            if (worker is null || worker.IsCompleted)
            {
                _ = worker?.Exception;
                owner.slots.Release();
            }
            else _ = worker.ContinueWith(static (done, state) =>
            {
                _ = done.Exception;
                ((SemaphoreSlim)state!).Release();
            }, owner.slots, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
    }

    private QueryHintResult Analyze(QueryHintRequest request, string? databaseOrProject, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (target(request.Context) != databaseOrProject) throw Stale();
        var id = request.Context.ConnectionId;
        var generation = id is null ? 0 : changes.InvalidationGeneration(id);
        // Capture before the snapshot. An attach racing this read always has a larger sequence.
        var facts = new QueryHintBuilder(request, id is null ? null : changes.Sequence(id));
        if (request.Context.ProviderId == Providers.SqlServer)
        {
            if (sql is null) facts.Incomplete("unsupported");
            else
            {
                var lookup = id is null ? null : sqlLookup(id);
                using var leases = lookup?.LeaseScope();
                sql(request, databaseOrProject, lookup, facts, token);
            }
        }
        else if (bigQuery is null) facts.Incomplete("unsupported");
        else
        {
            var lookup = id is null ? null : bigQueryLookup(id, databaseOrProject!);
            using var leases = lookup?.LeaseScope();
            bigQuery(request, databaseOrProject, lookup, facts, token);
        }
        token.ThrowIfCancellationRequested();
        if (id is not null && (changes.InvalidationGeneration(id) != generation || target(request.Context) != databaseOrProject))
            throw Stale();
        return facts.Build();

        static RequestException Stale() => new("STALE", "The query analysis context changed.");
    }
}
