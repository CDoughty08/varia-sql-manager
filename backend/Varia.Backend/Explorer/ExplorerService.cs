using System.Collections.Concurrent;
using System.Data;
using System.Diagnostics;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Common;

namespace Varia.Backend.Explorer;

/// <summary>What the service needs from SqlService: a connection's profile and its Object Explorer pool.</summary>
internal interface IExplorerHost
{
    /// <summary>Throws NOT_CONNECTED for an unknown connection.</summary>
    ServerProfile Profile(string connectionId);
    /// <summary>An unopened connection from the connection's Object Explorer pool; with a database, a pool in that database
    /// (cloud editions, which cannot EXEC across databases).</summary>
    SqlConnection Connection(string connectionId, string? database);
    /// <summary>An unopened connection from the connection's SSIS read pool (" - Integration Services"), in the SSIS Catalog's
    /// database, for QueryScope.Ssis listings.</summary>
    SqlConnection SsisConnection(string connectionId);
    /// <summary>The SSIS Catalog's database: SSISDB, or the checks' fake catalog.</summary>
    string SsisCatalog { get; }
    /// <summary>Opens one of those connections; a Kerberos token failure throws AUTH_KERBEROS (or AUTH_UNSUPPORTED), and a
    /// Microsoft Entra token failure AUTH_ENTRA, which the node shows.</summary>
    Task OpenAsync(SqlConnection connection, CancellationToken token);
}

/// <summary>Limits and test seams (live checks set the internal ones through InternalsVisibleTo).</summary>
internal sealed class ExplorerOptions
{
    public int PerConnection { get; init; } = 4;
    public int Total { get; init; } = 8;
    /// <summary>Bounded fairness overflow ceiling: when <see cref="Total"/> is full, a connection with zero running
    /// executions is guaranteed 1 slot up to this total (defaults to <c>2 * Total</c>, i.e. 16).</summary>
    public int? MaxTotal { get; init; }
    /// <summary>Bounded connect timeout for <see cref="IExplorerHost.OpenAsync"/> (outside the global gate), matching
    /// <see cref="Varia.Backend.Live.SqlSampler"/>'s 15 s connect bound so an unreachable server never stalls other servers.</summary>
    public TimeSpan ConnectTimeout { get; set; } = TimeSpan.FromSeconds(15);
    /// <summary>Peek's own slots per connection, outside PerConnection and Total: a peek is one small read the user waits on, so
    /// it never queues behind the tree's paging.</summary>
    public int PeekPerConnection { get; init; } = 1;
    public int MaxRegistered { get; init; } = 1024;
    public TimeSpan Budget { get; set; } = TimeSpan.FromSeconds(40);
    /// <summary>Stop reading a page once its estimated size passes this many bytes.</summary>
    public long SizeCut { get; set; } = 900_000;
    /// <summary>Renders every statement for this band instead of the server's.</summary>
    public int? ForceBand { get; set; }
    /// <summary>Runs database statements on a pool per database, as on cloud editions.</summary>
    public bool ForcePerDatabaseScope { get; set; }
    /// <summary>Delays every catalog statement (cancellation checks).</summary>
    public TimeSpan? TestDelay { get; set; }
    /// <summary>Replaces Peek's budget from the catalogue (timeout checks).</summary>
    public TimeSpan? PeekBudget { get; set; }
    /// <summary>Called with each database User mapping reads, once its read has begun, and the source of the mapping's deadline:
    /// cancelling it is running out of time during that read, however fast the server answers (deadline checks).</summary>
    public Action<string, CancellationTokenSource>? TestPeekMapping { get; set; }
    /// <summary>Replaces agent.profile's budget from the Agent catalogue (timeout checks).</summary>
    public TimeSpan? AgentProfileBudget { get; set; }
    /// <summary>Replaces the reader the Error Logs listing runs xp_enumerrorlogs through (offline checks).</summary>
    public Varia.Backend.Agent.AgentReader? AgentReader { get; set; }
    /// <summary>Fails every catalog statement with the error this returns for its database (null at server scope) and text once
    /// its connection is open, in place of running it (offline checks of how a server's refusal maps); it may wait on the token.</summary>
    public Func<string?, string, CancellationToken, Task<SqlException>>? TestStatementFailure { get; set; }
}

/// <summary>explorer.children: static folders straight from the catalogue (no SQL, no slot), dynamic rows from constant
/// catalog SQL under per-connection and global gates, paged by keyset. Catalog failures are values; a cancelled
/// request (CANCEL frame, deadline, disconnect) throws.</summary>
internal sealed partial class ExplorerService : IDisposable
{
    private readonly IExplorerHost host;
    private readonly ExplorerCatalog catalog;
    private readonly IReadOnlyDictionary<string, ExplorerQuery> queries;
    private readonly RequestRegistry running;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> gates = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> peekGates = new(StringComparer.Ordinal);
    /// <summary>agent.profile's own slot per connection, so the role read never queues behind the tree's paging.</summary>
    private readonly ConcurrentDictionary<string, SemaphoreSlim> agentProfileGates = new(StringComparer.Ordinal);
    private readonly ExplorerFairGate globalGate;

    /// <param name="catalog">A catalogue other than the embedded one, with <paramref name="queries"/> for the ids it lists
    /// (checks of mechanisms no shipped kind uses yet).</param>
    public ExplorerService(IExplorerHost host, ExplorerOptions? options = null, ExplorerCatalog? catalog = null, IReadOnlyDictionary<string, ExplorerQuery>? queries = null)
    {
        this.host = host;
        Options = options ?? new ExplorerOptions();
        this.catalog = catalog ?? ExplorerCatalog.Current;
        this.queries = queries ?? ExplorerQueries.All;
        globalGate = new ExplorerFairGate(Options.Total, Options.MaxTotal ?? Options.Total * 2);
        running = new RequestRegistry(Options.MaxRegistered, "Object Explorer");
    }

    public ExplorerOptions Options { get; }
    /// <summary>Requests registered and not yet finished.</summary>
    public int RunningCount => running.Count;
    /// <summary>Shared catalog executions currently holding the global execution gate (offline checks).</summary>
    internal int GlobalBusy => globalGate.Busy;
    /// <summary>Shared catalog executions currently queued on the global execution gate (offline checks).</summary>
    internal int GlobalWaiters => globalGate.Waiters;

    public async Task<ExplorerChildrenResult> ChildrenAsync(ExplorerChildrenArgs args, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        var request = ExplorerRefs.Validate(args, catalog);
        CursorKey? key = null;
        if (request.Cursor is not null) key = ExplorerCursor.Parse(request.Cursor, request.List!, queries[request.List!].Keyset);
        var server = host.Profile(request.ConnectionId);
        var real = server.Explorer(catalog);
        var profile = Options.ForceBand is { } band ? real with { Band = band } : real;
        ExplorerRefs.CheckServed(request, catalog, profile);
        // The catalog node is the catalog's database; any other name is a stale or forged ref.
        if (request.Object.Kind == "ssisCatalog" && !string.Equals(request.Object.Name, host.SsisCatalog, StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Invalid Object Explorer request: the SSIS Catalog is " + host.SsisCatalog + ".");
        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(request.RequestId, request.ConnectionId, source);
        try
        {
            // A request cancelled before it ran (a CANCEL frame read right after its REQUEST) takes no slot.
            token.ThrowIfCancellationRequested();
            source.CancelAfter(Options.Budget);
            var page = await LoadAsync(request, profile, server.VectorDimensions, key, source.Token);
            return page with { ElapsedMs = watch.ElapsedMilliseconds };
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && source.IsCancellationRequested && !token.IsCancellationRequested)
        {
            if (entry.Forgotten) throw new RequestException("CANCELLED", "The operation was canceled.");
            return new([], watch.ElapsedMilliseconds, Error: ExplorerErrors.Create("TIMEOUT", Subject(request), request.Database));
        }
        finally { running.Unregister(request.RequestId, entry); }
    }

    /// <summary>explorer.peek: one constant batch (PeekSql) in the object's database or on the server, the kind's facts, lists and
    /// a module's text; a login's User mapping then reads each database it may enter on the same connection.</summary>
    public Task<PeekResult> PeekAsync(PeekArgs args, CancellationToken token)
    {
        var spec = ExplorerRefs.ValidatePeek(args, catalog);
        var profile = PeekProfile(args.ConnectionId);
        var limits = catalog.Peek;
        var batch = PeekSql.Render(spec, new SqlRender(profile.Band), limits.DefinitionPageChars, args.Target.Parent?.Kind, profile.Cloud);
        // One more list row than the card keeps tells it there were more.
        return RunPeekAsync(args.ConnectionId, args.RequestId, args.Target, profile, batch.Text, limits.ListRows + 1,
            async (command, values, reader, ct) =>
            {
                if (await PeekSql.ReadAsync(reader, spec, batch, profile.Band, limits, ct) is not var (result, databases)) return null;
                if (!batch.Mapping) return result;
                await reader.CloseAsync();
                var mapping = await MappingAsync(command.Connection, profile, values, databases, ct);
                return result with { Lists = new(result.Lists ?? [], StringComparer.Ordinal) { ["userMapping"] = mapping } };
            },
            error => new PeekResult([], 0, Error: error), (result, elapsed) => result with { ElapsedMs = elapsed }, "the properties", token);
    }

    /// <summary>A login's User mapping: its user in each database it may enter (at most the catalogue's databases, in name order),
    /// each read there through the scope wrapper on the peek's own connection, whose prologue still holds. A database that fails
    /// (dropped, offline or refused since the batch listed it) is counted as unread, as are those past the limit and those left
    /// when its half of the budget runs out or the connection breaks, so the facts are kept; a cloud database cannot reach
    /// others, so it reads none.</summary>
    private async Task<PeekList> MappingAsync(SqlConnection connection, ExplorerProfile profile, Values values, PeekSql.MappingList databases, CancellationToken token)
    {
        var limits = catalog.Peek;
        var rows = new List<object?[]>();
        var more = false;
        List<string> read = profile.Cloud ? [] : [.. databases.Databases.Take(limits.MappingDatabases)];
        var unread = databases.Total - read.Count;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromMilliseconds(limits.BudgetMs / 2.0));
        for (var index = 0; index < read.Count; index++)
        {
            var database = read[index];
            // Past the rows the card keeps, out of time, or on a connection a severe error closed: the rest are unread.
            if (more || deadline.IsCancellationRequested || connection.State != ConnectionState.Open) { unread += read.Count - index; break; }
            try
            {
                await using var command = connection.CreateCommand();
                command.CommandTimeout = 30;
                command.CommandText = CatalogSql.ModuleCall;
                Add(command, "@db", SqlDbType.NVarChar, 128, database);
                Add(command, "@stmt", SqlDbType.NVarChar, -1, OwnSql.Mark(PeekSql.MappingUsers));
                Add(command, "@decl", SqlDbType.NVarChar, -1, CatalogSql.Declarations);
                command.Parameters.AddRange(Bind(values));
                var found = new List<object?[]>();
                var reading = command.ExecuteReaderAsync(deadline.Token);
                Options.TestPeekMapping?.Invoke(database, deadline);
                await using (var reader = await reading)
                {
                    while (await reader.ReadAsync(deadline.Token))
                    {
                        if (rows.Count + found.Count == limits.ListRows) { more = true; break; }
                        found.Add([database, reader.GetString(0), reader.IsDBNull(1) ? null : reader.GetString(1)]);
                    }
                }
                rows.AddRange(found);
            }
            catch (Exception error) when (error is SqlException or InvalidOperationException or OperationCanceledException && !token.IsCancellationRequested) { unread++; }
        }
        return new(rows, more ? true : null, unread > 0 ? unread : null);
    }

    /// <summary>explorer.peekDependencies: the Dependencies tab's two listings (<see cref="PeekSql.Dependencies"/>), read only when
    /// the tab is chosen, so that a login that may not read sys.sql_expression_dependencies still gets the facts.</summary>
    public Task<PeekDependenciesResult> PeekDependenciesAsync(PeekArgs args, CancellationToken token)
    {
        var spec = ExplorerRefs.ValidatePeekDependencies(args, catalog);
        var profile = PeekProfile(args.ConnectionId);
        var max = catalog.Peek.Dependencies;
        // One more dependency than the card lists tells it there were more.
        return RunPeekAsync(args.ConnectionId, args.RequestId, args.Target, profile, PeekSql.Dependencies(spec.Kind, new SqlRender(profile.Band), args.Target.Parent?.Kind), max + 1,
            async (_, _, reader, ct) => await PeekSql.ReadDependenciesAsync(reader, max, ct),
            error => new PeekDependenciesResult([], [], 0, Error: error), (result, elapsed) => result with { ElapsedMs = elapsed }, "the dependencies", token, dependencies: true);
    }

    /// <summary>explorer.dependencies: one level of View Dependencies' tree, one of the Dependencies tab's listings
    /// (<see cref="PeekSql.Level"/>) on Peek's slot and budget; the renderer asks for a level when its node is expanded.</summary>
    public Task<DependenciesResult> DependenciesAsync(DependenciesArgs args, CancellationToken token)
    {
        var spec = ExplorerRefs.ValidateDependencies(args, catalog);
        var profile = PeekProfile(args.ConnectionId);
        var max = catalog.Peek.DependencyLevel;
        // One more object than a level lists tells the tree there were more.
        return RunPeekAsync(args.ConnectionId, args.RequestId, args.Target, profile, PeekSql.Level(spec.Kind, new SqlRender(profile.Band), args.Target.Parent?.Kind, args.Direction == "usedBy"), max + 1,
            async (_, _, reader, ct) => await PeekSql.ReadLevelAsync(reader, max, ct),
            error => new DependenciesResult([], 0, Error: error), (result, elapsed) => result with { ElapsedMs = elapsed }, "the dependencies", token, dependencies: true);
    }

    /// <summary>explorer.peekDefinition: a page of a module's text after explorer.peek's first (<see cref="PeekSql.DefinitionPage"/>),
    /// on the peek's slot and budget; the renderer asks for the next page only once it has this one.</summary>
    public Task<PeekDefinitionResult> PeekDefinitionAsync(PeekDefinitionArgs args, CancellationToken token)
    {
        var spec = ExplorerRefs.ValidatePeekDefinition(args, catalog);
        var profile = PeekProfile(args.ConnectionId);
        return RunPeekAsync(args.ConnectionId, args.RequestId, args.Target, profile, PeekSql.DefinitionPage(spec, args.Target.Parent?.Kind), catalog.Peek.DefinitionPageChars,
            async (_, _, reader, ct) => await PeekSql.ReadDefinitionPageAsync(reader, args.Offset, ct),
            error => new PeekDefinitionResult(null, 0, 0, 0, error), (result, elapsed) => result with { ElapsedMs = elapsed }, "the definition", token, args.Offset);
    }

    private ExplorerProfile PeekProfile(string connectionId)
    {
        var real = host.Profile(connectionId).Explorer(catalog);
        return Options.ForceBand is { } band ? real with { Band = band } : real;
    }

    /// <summary>One of Peek's reads: a batch that starts with a lookup (<see cref="PeekSql.Lookup"/>), in the object's database (or
    /// on the server, for a database, a login or a server trigger) on the same pools and with the same error values as
    /// explorer.children, under the connection's peek slot rather than the tree's gates, within the catalogue's budget from the
    /// moment it has its slot (a TIMEOUT value past it). The lookup's names: a child's parent in @object_schema and @object_name
    /// and its own name in @k1, any other object's name in @object_name. <paramref name="read"/> reads what follows the lookup's
    /// row; a null from it, like a missing object, is NOT_FOUND.</summary>
    private async Task<T> RunPeekAsync<T>(string connectionId, string requestId, ObjectRefDto target, ExplorerProfile profile, string statement, int take,
        Func<SqlCommand, Values, SqlDataReader, CancellationToken, Task<T?>> read, Func<ExplorerError, T> failed, Func<T, long, T> timed, string what, CancellationToken token,
        int? offset = null, bool dependencies = false)
        where T : class
    {
        var watch = Stopwatch.StartNew();
        var budget = Options.PeekBudget ?? TimeSpan.FromMilliseconds(catalog.Peek.BudgetMs);
        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(requestId, connectionId, source);
        try
        {
            token.ThrowIfCancellationRequested();
            var lane = peekGates.GetOrAdd(connectionId, _ => new SemaphoreSlim(Options.PeekPerConnection));
            var scope = catalog.KindOf(target.Kind).Scope;
            var values = target.Parent is { } parent
                ? new Values(parent.Schema, parent.Name, new CursorKey(target.Name, null, null), false, take, null, null, null, null, null, null, null, Offset: offset)
                : new Values(target.Schema, target.Name, null, false, take, null, null, null, null, null, null, null, Offset: offset);
            var server = scope is "database" or "serverObject";
            var subject = target.Parent is { } owner ? owner.Schema + "." + owner.Name + "." + target.Name : target.Schema is null ? target.Name ?? target.Kind : target.Schema + "." + target.Name;
            var result = await RunAsync(connectionId, server ? null : target.Database, subject, profile, server ? QueryScope.Server : QueryScope.Database, statement, values,
                async (command, reader) => (await ParentExistsAsync(reader, source.Token) ? await read(command, values, reader, source.Token) : null) ?? failed(NotFound(target)),
                dependencies ? error => failed(ExplorerErrors.DependencyRead(error, subject, statement)) : failed,
                source.Token, lane, () => source.CancelAfter(budget));
            return timed(result, watch.ElapsedMilliseconds);
        }
        catch (Exception error) when (error is OperationCanceledException or SqlException && source.IsCancellationRequested && !token.IsCancellationRequested)
        {
            if (entry.Forgotten) throw new RequestException("CANCELLED", "The operation was canceled.");
            return timed(failed(new("TIMEOUT", "Reading " + what + " took longer than "
                + Math.Ceiling(budget.TotalSeconds).ToString(CultureInfo.InvariantCulture) + " seconds. Retry.", true)), watch.ElapsedMilliseconds);
        }
        finally { running.Unregister(requestId, entry); }
    }

    /// <summary>Cancels a disconnected connection's requests and drops its gate.</summary>
    public void Forget(string connectionId)
    {
        running.Forget(connectionId);
        gates.TryRemove(connectionId, out _);
        peekGates.TryRemove(connectionId, out _);
        agentProfileGates.TryRemove(connectionId, out _);
    }

    public void Dispose()
    {
        running.ForgetAll();
        gates.Clear();
        peekGates.Clear();
        agentProfileGates.Clear();
    }

    private async Task<ExplorerChildrenResult> LoadAsync(ExplorerRequest request, ExplorerProfile profile, bool vector, CursorKey? key, CancellationToken token)
    {
        var target = request.Object;
        var nodes = new List<ExplorerNode>();
        // Static folders (and an object's checks before them) lead the first page only; filters never apply to them. The
        // node's rows follow: a folder's, or those an object kind lists directly below itself.
        if (key is null && request.Folder is null)
        {
            string? queryStoreSublabel = null;
            if (target.Kind == "database")
            {
                var (problem, qsSublabel) = await DatabaseCheckAsync(request, profile, token);
                if (problem is not null) return new(nodes, 0, Error: problem);
                queryStoreSublabel = qsSublabel;
            }
            else if (request.Subtype is { } subtype && catalog.KindOf(target.Kind).HistoryLookup.Contains(subtype))
            {
                var (history, error) = await HistoryAsync(request, profile, vector, token);
                if (error is not null) return new(nodes, 0, Error: error);
                if (history is not null) nodes.Add(history);
            }
            // The SQL Server Agent node reads Agent XPs and the login's Agent role first: they decide which children it has.
            var agentRole = AgentListings.Role.Sysadmin;
            if (target.Kind == "agent")
            {
                var (role, error) = await AgentAccessAsync(request, profile, token);
                if (error is not null) return new(nodes, 0, Error: error);
                agentRole = role;
            }
            // Group by Schema: a database keeps the folders of its database-scoped objects and lists its schemas after them, and
            // a schema row has the folders of the objects in it. Other kinds merge their folders and singletons by order.
            if (target.Kind == "database" && request.Grouped) nodes.AddRange(catalog.GroupedDatabaseFolders(profile).Select(id => FolderNode(target, id, id == "queryStore" ? queryStoreSublabel : null)));
            else if (target.Kind == "schema") nodes.AddRange(catalog.SchemaGroupFolders(profile).Select(id => FolderNode(target, id)));
            else nodes.AddRange(catalog.Children(target.Kind, request.Subtype, profile).Where(child => target.Kind != "agent" || AgentListings.Reads(agentRole, child))
                .Select(child => child.Folder is { } id ? FolderNode(target, id, id == "queryStore" ? queryStoreSublabel : null) : SingletonNode(child.Singleton!, profile)));
        }
        else if (key is null) nodes.AddRange(catalog.Subfolders(request.Folder!.Id, target.Kind, request.Grouped, profile).Where(id => !catalog.Folder(id)!.AfterRows).Select(id => FolderNode(target, id)));
        // Subfolders SSMS shows after the folder's rows (Unassigned Proxies), on its last page.
        List<ExplorerNode> after = request.Folder is { } parent
            ? [.. catalog.Subfolders(parent.Id, target.Kind, request.Grouped, profile).Where(id => catalog.Folder(id)!.AfterRows).Select(id => FolderNode(target, id))]
            : [];
        if (request.List is null) return new([.. nodes, .. after], 0, Total: nodes.Count + after.Count);
        if (AgentListings.ReaderLists.Contains(request.List)) return await AgentErrorLogsAsync(request, profile, nodes, token);
        if (QueryStoreListings.Lists.Contains(request.List)) return await QueryStoreViewsAsync(request, profile, nodes);
        var query = queries[request.List];
        if (query.LabelOrder) request = request with { PageSize = ExplorerRefs.MaxPageSize };
        var render = new SqlRender(profile.Band, vector, FilterShape.From(request.Filter), query.ChildFolder ? target.Kind : null);
        var first = key is null;
        var statics = nodes.Count + after.Count;
        return await RunAsync(request.ConnectionId, query.Database ?? request.Database, Subject(request), profile, query.Scope, query.Render(render),
            Parameters(request, key, first) with { SsisCatalog = host.SsisCatalog }, async (command, firstReader) =>
        {
            if ((query.ChildFolder || query.OwnerLookup is not null) && !await ParentExistsAsync(firstReader, token)) return new(nodes, 0, Error: NotFound(target));
            var context = new RowContext(catalog, profile, request.Database, target);
            if (query.ReadPrelude is not null) context = context with { Prelude = await query.ReadPrelude(firstReader, token) };
            int? total = null;
            if (first)
            {
                if (await firstReader.ReadAsync(token)) total = (int)Math.Min(int.MaxValue - statics - 1, firstReader.GetInt64(0)) + statics + (query.Tail is null ? 0 : 1);
                await firstReader.NextResultAsync(token);
            }
            var currentReader = firstReader;
            var ownsReader = false;
            try
            {
                var paged = await ReadPagedAsync(
                    request.PageSize,
                    Options.SizeCut,
                    query.Candidates is not null,
                    async (batchKey, batchTake, ct) =>
                    {
                        if (batchKey is not null)
                        {
                            await currentReader.DisposeAsync();
                            ownsReader = false;
                            UpdateCandidateParameters(command, batchKey.Value, batchTake);
                            currentReader = await command.ExecuteReaderAsync(ct);
                            ownsReader = true;
                        }
                        var row = new Row(currentReader, context, query.Keys.Length);
                        return new SqlBatchReader(currentReader, row, query, command);
                    },
                    Estimate,
                    token);
                nodes.AddRange(query.LabelOrder ? ExplorerQuery.ByLabel(paged.Nodes) : paged.Nodes);
                if (!paged.More && first && paged.Nodes.Count == 0 && query.WhenEmpty?.Invoke(context) is { } empty) return new(nodes, 0, Error: empty);
                if (!paged.More && query.Tail?.Invoke(context) is { } tail) nodes.Add(tail);
                if (!paged.More) nodes.AddRange(after);
                return new(nodes, 0, paged.More ? ExplorerCursor.Encode(query.Id, paged.Last) : null, total);
            }
            finally
            {
                if (ownsReader) await currentReader.DisposeAsync();
            }
        }, error => new ExplorerChildrenResult(nodes, 0, Error: error), token);
    }

    internal interface IPageBatchReader
    {
        Task<bool> ReadAsync(CancellationToken token);
        bool Listed { get; }
        CursorKey Key { get; }
        ExplorerNode Map();
        void Cancel();
    }

    private sealed class SqlBatchReader(SqlDataReader reader, Row row, ExplorerQuery query, SqlCommand command) : IPageBatchReader
    {
        public Task<bool> ReadAsync(CancellationToken token) => reader.ReadAsync(token);
        public bool Listed => query.Candidates is null || row.Listed;
        public CursorKey Key => query.KeyOf(row);
        public ExplorerNode Map() => query.Map(row);
        public void Cancel() => TryCancel(command);
    }

    internal readonly record struct PagedReadResult(List<ExplorerNode> Nodes, bool More, CursorKey Last);

    internal static async Task<PagedReadResult> ReadPagedAsync(int pageSize, long sizeCut, bool hasCandidates,
        Func<CursorKey?, int, CancellationToken, Task<IPageBatchReader>> openBatch, Func<ExplorerNode, long> estimateNode, CancellationToken token)
    {
        var emitted = new List<ExplorerNode>();
        long estimate = 0;
        var more = false;
        CursorKey last = default;
        CursorKey? nextKey = null;
        var batchTake = pageSize + 1;
        var maxCandidateTake = Math.Max(pageSize + 1, 2000);

        while (true)
        {
            var batch = await openBatch(nextKey, batchTake, token);
            var batchRaw = 0;
            var brokeEarly = false;
            CursorKey candidateLast = default;
            while (await batch.ReadAsync(token))
            {
                batchRaw++;
                if (hasCandidates && !batch.Listed)
                {
                    candidateLast = batch.Key;
                    last = candidateLast;
                    continue;
                }
                if (emitted.Count == pageSize || estimate > sizeCut)
                {
                    more = true;
                    // Only cancel when unread rows remain past this one (SizeCut or oversized candidate batch),
                    // never after reading the final (PageSize + 1)-th row of TOP (@take).
                    brokeEarly = batchRaw < batchTake;
                    break;
                }
                candidateLast = batch.Key;
                last = candidateLast;
                var node = batch.Map();
                emitted.Add(node);
                estimate += estimateNode(node);
            }
            if (brokeEarly) batch.Cancel();
            if (more || !hasCandidates || batchRaw < batchTake) break;
            nextKey = candidateLast;
            batchTake = Math.Min(batchTake * 2, maxCandidateTake);
        }

        return new PagedReadResult(emitted, more, last);
    }

    private static void UpdateCandidateParameters(SqlCommand command, CursorKey key, int take)
    {
        command.Parameters["@k1"].Value = (object?)key.K1 ?? DBNull.Value;
        command.Parameters["@k2"].Value = (object?)key.K2 ?? DBNull.Value;
        command.Parameters["@first"].Value = false;
        command.Parameters["@take"].Value = take;
    }

    private async Task<(ExplorerError? Error, string? QueryStoreSublabel)> DatabaseCheckAsync(ExplorerRequest request, ExplorerProfile profile, CancellationToken token)
    {
        var name = request.Object.Name!;
        string? queryStoreSublabel = null;
        var result = await RunAsync(request, profile, QueryScope.Server, ExplorerQueries.DatabaseState(new SqlRender(profile.Band)), Parameters(request, null, false, name), async (_, reader) =>
        {
            if (!await reader.ReadAsync(token)) return new ExplorerChildrenResult([], 0, Error: ExplorerErrors.Create("NOT_FOUND", "Database " + name, null));
            var state = Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
            if (state is not (0 or 5)) return new([], 0, Error: ExplorerErrors.Create("DATABASE_UNAVAILABLE", name, name, 0, ExplorerLabels.DatabaseState(state)));
            // A single-user database another session is in denies access until that session leaves (Msg 924).
            if (!reader.GetBoolean(2))
                return new([], 0, Error: Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture) == 1
                    ? ExplorerErrors.Create("DATABASE_UNAVAILABLE", name, name, 0, "Single User, in use by another session")
                    : ExplorerErrors.Create("NO_DB_ACCESS", name, name));
            // Read Query Store enabled/read-only state from sys.databases on the server pool (skip system databases <= 4; no DB-scoped open).
            if (profile.Band >= 13 && reader.FieldCount >= 6)
            {
                var databaseId = Convert.ToInt32(reader.GetValue(3), CultureInfo.InvariantCulture);
                if (databaseId > 4)
                {
                    var isQueryStoreOn = !reader.IsDBNull(4) && reader.GetBoolean(4);
                    var isReadOnly = !reader.IsDBNull(5) && reader.GetBoolean(5);
                    queryStoreSublabel = QueryStoreListings.DatabaseStateSublabel(isQueryStoreOn, isReadOnly);
                }
            }
            return new([], 0);
        }, token, []);
        return (result.Error, queryStoreSublabel);
    }

    private async Task<(ExplorerNode? Row, ExplorerError? Error)> HistoryAsync(ExplorerRequest request, ExplorerProfile profile, bool vector, CancellationToken token)
    {
        var target = request.Object;
        ExplorerNode? history = null;
        var result = await RunAsync(request, profile, QueryScope.Database, ExplorerQueries.HistoryTable(new SqlRender(profile.Band, vector)),
            Parameters(request, null, false, target.Name, target.Schema), async (_, reader) =>
            {
                if (!await ParentExistsAsync(reader, token)) return new ExplorerChildrenResult([], 0, Error: ExplorerErrors.Create("NOT_FOUND", target.Schema + "." + target.Name, request.Database));
                if (await reader.ReadAsync(token))
                {
                    var context = new RowContext(catalog, profile, request.Database, target);
                    var subtype = Convert.ToInt32(reader.GetValue(3), CultureInfo.InvariantCulture) == 1 ? "ledgerHistory" : "history";
                    var (schema, name) = (reader.GetString(0), reader.GetString(1));
                    history = ExplorerQueries.Node(context, new ObjectRefDto("table", request.Database, schema, name), schema + "." + name, subtype, "(History)",
                        created: reader.IsDBNull(2) ? null : reader.GetDateTime(2));
                }
                return new([], 0);
            }, token, []);
        return (history, result.Error);
    }

    private static async Task<bool> ParentExistsAsync(SqlDataReader reader, CancellationToken token)
    {
        var exists = await reader.ReadAsync(token) && reader.GetBoolean(0);
        if (exists) await reader.NextResultAsync(token);
        return exists;
    }

    private static ExplorerError NotFound(ObjectRefDto target) =>
        ExplorerErrors.Create("NOT_FOUND", target.Schema is null ? target.Name ?? target.Kind : target.Schema + "." + target.Name, target.Database);

    private string Subject(ExplorerRequest request) => request.Folder?.Label ?? (request.Object.Schema is null ? request.Object.Name ?? "Server" : request.Object.Schema + "." + request.Object.Name);

    private ExplorerNode FolderNode(ObjectRefDto owner, string folder, string? sublabel = null) =>
        new(new NodeRefDto("folder", Owner: owner, Folder: folder), catalog.Folder(folder)!.Label, "folder", true, Sublabel: sublabel);

    /// <summary>A node's share of the response: 96 bytes plus two per character of its text and ref.</summary>
    internal static long Estimate(ExplorerNode node)
    {
        var value = node.Ref.Object ?? node.Ref.Owner!;
        return 96 + 2L * (node.Label.Length + (node.Sublabel?.Length ?? 0) + (node.Detail?.Length ?? 0) + (value.Database?.Length ?? 0) + (value.Schema?.Length ?? 0)
            + (value.Name?.Length ?? 0) + (value.Parent is { } parent ? parent.Schema.Length + parent.Name.Length : 0) + (value.SsisFolder?.Length ?? 0)
            + (value.SsisProject?.Length ?? 0) + (node.JobCategory?.Length ?? 0)) + (node.Database is null ? 0 : DatabaseEstimate) + (node.ConnectDenied is null ? 0 : ConnectDeniedEstimate);
    }
    /// <summary>A database row's runtime state on the wire: its four keys and small values.</summary>
    internal const int DatabaseEstimate = 64;
    /// <summary>A login's connectDenied on the wire: its key and true.</summary>
    internal const int ConnectDeniedEstimate = 24;

    internal sealed record Values(string? ObjectSchema, string? ObjectName, CursorKey? Key, bool First, int Take, string? Name, string? Schema, string? Owner, DateTime? D1, DateTime? D2,
        string? SsisFolder, string? SsisProject, string? SsisCatalog = null, int? Offset = null, string? Category = null);

    internal static Values Parameters(ExplorerRequest request, CursorKey? key, bool first, string? objectName = null, string? objectSchema = null)
    {
        var filter = request.Filter;
        string? Text(TextFilterDto? value) => value is null ? null : value.Op == "equals" ? value.Value : CatalogSql.EscapeLike(value.Value);
        // Listings name their owner by its own fields: child folders and the history row resolve their parent object by
        // (schema, name), and SSIS listings their folder and project.
        var owner = request.Object;
        return new(objectSchema ?? owner.Schema, objectName ?? owner.Name, key, first, request.PageSize + 1, Text(filter?.Name), Text(filter?.Schema), Text(filter?.Owner),
            ExplorerRefs.Date(filter?.Created?.Value), ExplorerRefs.Date(filter?.Created?.Value2), owner.SsisFolder, owner.SsisProject,
            Category: Text(filter?.Category));
    }

    private Task<ExplorerChildrenResult> RunAsync(ExplorerRequest request, ExplorerProfile profile, QueryScope scope, string statement, Values values,
        Func<SqlCommand, SqlDataReader, Task<ExplorerChildrenResult>> read, CancellationToken token, List<ExplorerNode> partial) =>
        RunAsync(request.ConnectionId, request.Database, Subject(request), profile, scope, statement, values, read, error => new ExplorerChildrenResult(partial, 0, Error: error), token);

    /// <summary>Opens an Explorer pool connection outside the global execution gate within <see cref="ExplorerOptions.ConnectTimeout"/>,
    /// throwing <see cref="TimeoutException"/> if the connect bound expires before the caller's token.</summary>
    private async Task OpenBoundedAsync(SqlConnection connection, CancellationToken token)
    {
        using var bound = CancellationTokenSource.CreateLinkedTokenSource(token);
        bound.CancelAfter(Options.ConnectTimeout);
        try { await host.OpenAsync(connection, bound.Token); }
        catch (Exception error) when (bound.IsCancellationRequested && !token.IsCancellationRequested
            && error is SqlException or InvalidOperationException or OperationCanceledException)
        {
            throw new TimeoutException("The Object Explorer connect took longer than its bound.");
        }
    }

    /// <summary>Takes the connection's gate, opens the connection outside the global gate within <see cref="ExplorerOptions.ConnectTimeout"/>,
    /// then takes the fair global execution gate (or skips it for <paramref name="lane"/>, a slot of its own), runs one batch, and reads it;
    /// SQL and connect-timeout errors become values (<paramref name="failed"/>).</summary>
    /// <param name="requestDatabase">The database the request reads (absent for server-scope statements).</param>
    /// <param name="subject">The folder or object being read, as the tree labels it, for error messages.</param>
    /// <param name="started">Runs once the per-connection slot is taken, before the connection opens (Peek starts its budget there).</param>
    private async Task<T> RunAsync<T>(string connectionId, string? requestDatabase, string subject, ExplorerProfile profile, QueryScope scope, string statement, Values values,
        Func<SqlCommand, SqlDataReader, Task<T>> read, Func<ExplorerError, T> failed, CancellationToken token, SemaphoreSlim? lane = null, Action? started = null, Action? opened = null)
    {
        var perDatabase = scope == QueryScope.Database && (profile.Cloud || Options.ForcePerDatabaseScope);
        var database = scope == QueryScope.Ssis ? host.SsisCatalog : requestDatabase;
        // Inside EXEC [db].sys.sp_executesql, a missing procedure can only be the wrapper's: the database is gone.
        var phase = scope == QueryScope.Database && !perDatabase ? ErrorPhase.Scope : ErrorPhase.Statement;
        var shared = lane is null;
        var gate = lane ?? gates.GetOrAdd(connectionId, _ => new SemaphoreSlim(Options.PerConnection));
        await gate.WaitAsync(token);
        try
        {
            started?.Invoke();
            await using var connection = scope == QueryScope.Ssis ? host.SsisConnection(connectionId) : host.Connection(connectionId, perDatabase ? requestDatabase : null);
            try { await OpenBoundedAsync(connection, token); }
            catch (TimeoutException)
            {
                return failed(ExplorerErrors.Create("TIMEOUT", subject, database));
            }
            // 4060 says the login cannot open the catalog's database, whether it is gone, offline, restoring or closed to the
            // login: the Explorer pool tells which.
            catch (SqlException error) when (scope == QueryScope.Ssis && ExplorerErrors.Classify(error.Number, error.Class, ErrorPhase.Statement) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE"
                && !token.IsCancellationRequested)
            {
                return failed(await SsisOpenFailureAsync(connectionId, subject, database!, shared, token));
            }
            opened?.Invoke();
            using var globalLease = shared ? await globalGate.WaitAsync(connectionId, token) : null;
            if (Options.TestStatementFailure is { } failure) throw await failure(database, statement, token);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 30;
            var prologue = CatalogSql.Prologue + (Options.TestDelay is { } delay ? "WAITFOR DELAY '" + delay.ToString(@"hh\:mm\:ss", CultureInfo.InvariantCulture) + "';\n" : "");
            if (phase == ErrorPhase.Scope)
            {
                command.CommandText = prologue + CatalogSql.ModuleCall;
                Add(command, "@db", SqlDbType.NVarChar, 128, requestDatabase);
                Add(command, "@stmt", SqlDbType.NVarChar, -1, OwnSql.Mark(statement));
                Add(command, "@decl", SqlDbType.NVarChar, -1, CatalogSql.Declarations);
            }
            else command.CommandText = prologue + statement;
            command.Parameters.AddRange(Bind(values));
            await using var reader = await command.ExecuteReaderAsync(token);
            return await read(command, reader);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            return failed(ExplorerErrors.From(error, phase, subject, database));
        }
        // SqlClient's TdsParserStateObject.ExecuteFlush can throw InvalidOperationException ("Operation cancelled by user.")
        // instead of OperationCanceledException when cancellation races with flushing the RPC packet (seen on Windows LPC).
        catch (InvalidOperationException error) when (token.IsCancellationRequested)
        {
            throw new OperationCanceledException("The operation was canceled.", error, token);
        }
        catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
        {
            return failed(ExplorerErrors.SignIn(error));
        }
        finally { gate.Release(); }
    }

    /// <summary>The SSIS Catalog's database state, read on the Explorer pool after its own failed to open: it was dropped (the
    /// node is gone), it is unavailable to everyone (offline, restoring, single-user in use), or the login may not open it.</summary>
    private async Task<ExplorerError> SsisOpenFailureAsync(string connectionId, string subject, string name, bool shared, CancellationToken token)
    {
        try
        {
            await using var connection = host.Connection(connectionId, null);
            await OpenBoundedAsync(connection, token);
            using var globalLease = shared ? await globalGate.WaitAsync(connectionId, token) : null;
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 30;
            command.CommandText = CatalogSql.Prologue + ExplorerQueries.SsisCatalogState;
            command.Parameters.Add(Parameter("@ssis_catalog", SqlDbType.NVarChar, 128, name));
            await using var reader = await command.ExecuteReaderAsync(token);
            if (!await reader.ReadAsync(token)) return ExplorerErrors.Create("NOT_FOUND", "The SSIS Catalog " + name, null);
            return ExplorerLabels.Unavailable(Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture), Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture)) is { } reason
                ? ExplorerErrors.Create("DATABASE_UNAVAILABLE", name, name, 0, reason)
                : ExplorerErrors.Create("NO_DB_ACCESS", name, name);
        }
        catch (TimeoutException) { return ExplorerErrors.Create("TIMEOUT", subject, name); }
        catch (SqlException error) when (!token.IsCancellationRequested) { return ExplorerErrors.From(error, ErrorPhase.Statement, subject, name); }
    }

    /// <summary>The parameters <see cref="CatalogSql.Declarations"/> declares, in its order.</summary>
    internal static SqlParameter[] Bind(Values values) =>
    [
        Parameter("@object_schema", SqlDbType.NVarChar, 128, values.ObjectSchema),
        Parameter("@object_name", SqlDbType.NVarChar, 128, values.ObjectName),
        Parameter("@k1", SqlDbType.NVarChar, ExplorerRefs.MaxSqlServerName, values.Key?.K1),
        Parameter("@k2", SqlDbType.NVarChar, 128, values.Key?.K2),
        Parameter("@kn", SqlDbType.Int, 0, values.Key?.Kn),
        Parameter("@take", SqlDbType.Int, 0, values.Take),
        Parameter("@first", SqlDbType.Bit, 0, values.First),
        Parameter("@fname", SqlDbType.NVarChar, 400, values.Name),
        Parameter("@fschema", SqlDbType.NVarChar, 400, values.Schema),
        Parameter("@fowner", SqlDbType.NVarChar, 400, values.Owner),
        Parameter("@d1", SqlDbType.Date, 0, values.D1),
        Parameter("@d2", SqlDbType.Date, 0, values.D2),
        Parameter("@ssis_folder", SqlDbType.NVarChar, 128, values.SsisFolder),
        Parameter("@ssis_project", SqlDbType.NVarChar, 128, values.SsisProject),
        Parameter("@kb", SqlDbType.BigInt, 0, values.Key?.Kb),
        Parameter("@ssis_catalog", SqlDbType.NVarChar, 128, values.SsisCatalog),
        Parameter("@offset", SqlDbType.Int, 0, values.Offset),
        Parameter("@fcategory", SqlDbType.NVarChar, 400, values.Category)
    ];

    private static void Add(SqlCommand command, string name, SqlDbType type, int size, object? value) => command.Parameters.Add(Parameter(name, type, size, value));

    private static SqlParameter Parameter(string name, SqlDbType type, int size, object? value)
    {
        // SqlClient cuts longer text to the size without an error, and a cut name resolves another object.
        if (value is string text && size > 0 && text.Length > size) throw new InvalidOperationException("An Object Explorer parameter is longer than its declaration: " + name + ".");
        var parameter = size == 0 ? new SqlParameter(name, type) : new SqlParameter(name, type, size);
        parameter.Value = value ?? DBNull.Value;
        return parameter;
    }

    private static void TryCancel(SqlCommand command)
    {
        try { command.Cancel(); } catch (Exception error) when (error is InvalidOperationException or SqlException) { /* Best effort. */ }
    }
}

/// <summary>Global execution gate for Object Explorer reads: admits up to <c>totalLimit</c> concurrent executions normally,
/// and guarantees any connection with zero active executions at least 1 slot up to <c>maxTotalLimit</c> (bounded fairness
/// overflow) so stalled pooled executions on unreachable servers cannot starve healthy servers.</summary>
internal sealed class ExplorerFairGate
{
    private readonly Lock gate = new();
    private readonly int totalLimit;
    private readonly int maxTotalLimit;
    private readonly Dictionary<string, int> runningByConnection = new(StringComparer.Ordinal);
    private readonly LinkedList<Waiter> waiters = new();
    private int runningTotal;

    private sealed class Waiter(string connectionId, TaskCompletionSource<bool> tcs)
    {
        public string ConnectionId { get; } = connectionId;
        public TaskCompletionSource<bool> Tcs { get; } = tcs;
        public LinkedListNode<Waiter>? Node;
        public CancellationTokenRegistration Registration;
        public bool Completed;
    }

    public ExplorerFairGate(int totalLimit, int maxTotalLimit)
    {
        this.totalLimit = totalLimit;
        this.maxTotalLimit = Math.Max(totalLimit, maxTotalLimit);
    }

    internal int Busy { get { lock (gate) return runningTotal; } }
    internal int Waiters { get { lock (gate) return waiters.Count; } }

    public async Task<IDisposable> WaitAsync(string connectionId, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        Waiter waiter;
        lock (gate)
        {
            if (CanAdmitLocked(connectionId))
            {
                AdmitLocked(connectionId);
                return new Lease(this, connectionId);
            }
            var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            waiter = new Waiter(connectionId, tcs);
            waiter.Node = waiters.AddLast(waiter);
        }
        waiter.Registration = token.Register(static state =>
        {
            var (self, item, ct) = ((ExplorerFairGate, Waiter, CancellationToken))state!;
            self.CancelWaiter(item, ct);
        }, (this, waiter, token));
        try
        {
            await waiter.Tcs.Task.ConfigureAwait(false);
            return new Lease(this, connectionId);
        }
        finally
        {
            waiter.Registration.Dispose();
        }
    }

    private bool CanAdmitLocked(string connectionId) =>
        runningTotal < totalLimit || runningTotal < maxTotalLimit && runningByConnection.GetValueOrDefault(connectionId) == 0;

    private void AdmitLocked(string connectionId)
    {
        runningTotal++;
        runningByConnection[connectionId] = runningByConnection.GetValueOrDefault(connectionId) + 1;
    }

    private void CancelWaiter(Waiter waiter, CancellationToken token)
    {
        var cancelled = false;
        lock (gate)
        {
            if (!waiter.Completed)
            {
                waiter.Completed = true;
                if (waiter.Node is { List: not null } node) waiters.Remove(node);
                cancelled = true;
            }
        }
        if (cancelled) waiter.Tcs.TrySetCanceled(token);
    }

    private void Release(string connectionId)
    {
        List<Waiter>? granted = null;
        lock (gate)
        {
            runningTotal--;
            if (runningByConnection.TryGetValue(connectionId, out var count))
            {
                if (count <= 1) runningByConnection.Remove(connectionId);
                else runningByConnection[connectionId] = count - 1;
            }
            // Pass 1: prioritize starving connections (running == 0) up to maxTotalLimit.
            var node = waiters.First;
            while (node is not null && runningTotal < maxTotalLimit)
            {
                var next = node.Next;
                var candidate = node.Value;
                if (!candidate.Completed && runningByConnection.GetValueOrDefault(candidate.ConnectionId) == 0)
                {
                    candidate.Completed = true;
                    waiters.Remove(node);
                    AdmitLocked(candidate.ConnectionId);
                    (granted ??= []).Add(candidate);
                }
                node = next;
            }
            // Pass 2: fill any remaining normal slots below totalLimit in FIFO order.
            node = waiters.First;
            while (node is not null && runningTotal < totalLimit)
            {
                var next = node.Next;
                var candidate = node.Value;
                if (!candidate.Completed)
                {
                    candidate.Completed = true;
                    waiters.Remove(node);
                    AdmitLocked(candidate.ConnectionId);
                    (granted ??= []).Add(candidate);
                }
                node = next;
            }
        }
        if (granted is not null)
            foreach (var item in granted) item.Tcs.TrySetResult(true);
    }

    private sealed class Lease(ExplorerFairGate owner, string connectionId) : IDisposable
    {
        private int released;
        public void Dispose()
        {
            if (Interlocked.Exchange(ref released, 1) == 0) owner.Release(connectionId);
        }
    }
}
