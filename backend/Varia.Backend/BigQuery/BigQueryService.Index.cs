using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.BigQuery;

/// <summary>
/// The Search Objects index's REST reads for BigQuery handles (docs/object-search.md, BigQuery): datasets.list per project, then
/// tables.list, routines.list and models.list per dataset (pass 1, names), then tables.get and routines.get per object (pass 2,
/// details). Every call is free and goes through the principal's limiter (<see cref="MetadataAsync"/>), shared with Object
/// Explorer, Preview Rows and the pickers. Nothing here runs a job.
/// </summary>
internal sealed partial class BigQueryService : IBigQueryIndexSource
{
    /// <summary>One index read's own deadline, inside the build (a slower call is a TIMEOUT skip for its dataset).</summary>
    internal TimeSpan IndexCallBudget { get; set; } = TimeSpan.FromSeconds(30);
    /// <summary>The fields tables.get and routines.get return for the index (a partial response, <c>fields</c>): what search, details and the editor
    /// need, never the rows or the full resource. Not tables.get's <c>selectedFields</c>, which picks the table's columns by name.</summary>
    internal const string IndexRoutineFields = "routineReference,routineType,creationTime,lastModifiedTime,arguments,returnType,returnTableType,definitionBody";
    internal const string IndexTableFields = "type,creationTime,expirationTime,lastModifiedTime,numRows,numBytes,description,schema,tableConstraints,timePartitioning,rangePartitioning,requirePartitionFilter,clustering,view,materializedView,cloneDefinition,snapshotDefinition";

    string IBigQueryIndexSource.BillingProject(string connectionId) => Connection(connectionId).Options.Project;

    internal string? DefaultDataset(string connectionId) => Find(connectionId)?.Binding.Options.Dataset;

    string? IBigQueryIndexSource.Principal(string connectionId) => Find(connectionId)?.Principal.PrincipalId;

    bool IBigQueryIndexSource.Throttled(string connectionId) => Find(connectionId) is { } connection && Limiter.IsThrottled(connection.Principal.PrincipalId);

    async Task<BigQueryProjectDiscovery> IBigQueryIndexSource.AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token)
    {
        var cap = Math.Clamp(maxProjects, 1, BigQueryIndexLimits.MaxProjectsCap);
        var connection = Connection(connectionId);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var cut = false;
        string? pageToken = null;
        for (var page = 0; page < BigQueryIndexLimits.ListPages; page++)
        {
            var list = await IndexCallAsync(connection, BqMethod.ProjectsList, t =>
            {
                var call = connection.Client.Service.Projects.List();
                call.MaxResults = ExplorerPageMax;
                call.PageToken = pageToken;
                return call.ExecuteAsync(t);
            }, token);
            foreach (var project in list.Projects ?? [])
            {
                // The emulator names a project only by its id; Google fills projectReference too.
                var id = project.ProjectReference?.ProjectId ?? project.Id;
                if (!BqNames.IsProject(id) || seen.Contains(id!)) continue;
                if (seen.Count >= cap) { cut = true; break; }
                seen.Add(id!);
            }
            pageToken = list.NextPageToken is { Length: > 0 and <= BigQueryLimits.PageToken } next ? next : null;
            if (cut) break;
            if (pageToken is null) return new([.. seen.Order(StringComparer.Ordinal)], false);
            if (seen.Count >= cap) { cut = true; break; }
        }
        if (pageToken is not null) cut = true;
        return new([.. seen.Order(StringComparer.Ordinal)], cut);
    }

    BigQueryConnection Connection(string connectionId) => Find(connectionId) ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");

    /// <summary>Runs <paramref name="call"/> through the limiter under its own deadline, throwing TimeoutException when only the deadline ran out.</summary>
    async Task<T> IndexCallAsync<T>(BigQueryConnection connection, string method, Func<CancellationToken, Task<T>> call, CancellationToken token)
    {
        using var budget = CancellationTokenSource.CreateLinkedTokenSource(token);
        budget.CancelAfter(IndexCallBudget);
        try { return await MetadataAsync(connection, method, call, budget.Token); }
        catch (OperationCanceledException) when (budget.IsCancellationRequested && !token.IsCancellationRequested) { throw new TimeoutException(); }
    }

    async Task<BigQueryDatasetList> IBigQueryIndexSource.DatasetsAsync(string connectionId, string project, CancellationToken token)
    {
        var connection = Connection(connectionId);
        var names = new List<string>();
        var locations = new Dictionary<string, string>(StringComparer.Ordinal);
        string? pageToken = null;
        for (var page = 0; page < BigQueryIndexLimits.ListPages; page++)
        {
            var list = await IndexCallAsync(connection, BqMethod.DatasetsList, t =>
            {
                var call = connection.Client.Service.Datasets.List(project);
                call.MaxResults = ExplorerPageMax;
                call.PageToken = pageToken;
                return call.ExecuteAsync(t);
            }, token);
            foreach (var dataset in list.Datasets ?? [])
                if (dataset.DatasetReference?.DatasetId is { } name && BqNames.IsDataset(name))
                {
                    names.Add(name);
                    if (BqNames.IsLocation(dataset.Location)) locations[name] = dataset.Location;
                }
            pageToken = list.NextPageToken is { Length: > 0 and <= BigQueryLimits.PageToken } next ? next : null;
            if (pageToken is null) return new(names, false, locations);
        }
        return new(names, true, locations);
    }

    /// <summary>Listings past their first page, across every build: a listing holds what it read outside the index's budget until
    /// it is held, so many small datasets list at once but only a few large ones.</summary>
    internal SemaphoreSlim LargeListings { get; } = new(BigQueryIndexLimits.LargeListings, BigQueryIndexLimits.LargeListings);

    async Task<BigQueryListing> IBigQueryIndexSource.ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
    {
        var connection = Connection(connectionId);
        using var acquireGate = new SemaphoreSlim(1, 1);
        var large = false;
        async Task EnsureLargeAsync(CancellationToken ct)
        {
            if (Volatile.Read(ref large)) return;
            await acquireGate.WaitAsync(ct);
            try
            {
                if (Volatile.Read(ref large)) return;
                await LargeListings.WaitAsync(ct);
                Volatile.Write(ref large, true);
            }
            finally { acquireGate.Release(); }
        }
        try { return await ObjectsAsync(connection, project, dataset, token, EnsureLargeAsync); }
        finally { if (Volatile.Read(ref large)) LargeListings.Release(); }
    }

    async Task<BigQueryListing> ObjectsAsync(BigQueryConnection connection, string project, string dataset, CancellationToken token, Func<CancellationToken, Task> morePages)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token);
        var ct = linked.Token;

        async Task<(List<TableList.TablesData> Items, bool Cut)> ListTablesAsync()
        {
            try
            {
                var tables = new List<TableList.TablesData>();
                string? pageToken = null;
                for (var page = 0; ; page++)
                {
                    if (page == BigQueryIndexLimits.ListPages) return (tables, true);
                    if (page > 0) await morePages(ct);
                    var list = await IndexCallAsync(connection, BqMethod.TablesList, t =>
                    {
                        var call = connection.Client.Service.Tables.List(project, dataset);
                        call.MaxResults = ExplorerPageMax;
                        call.PageToken = pageToken;
                        return call.ExecuteAsync(t);
                    }, ct);
                    tables.AddRange(list.Tables ?? []);
                    pageToken = list.NextPageToken is { Length: > 0 and <= BigQueryLimits.PageToken } next ? next : null;
                    if (pageToken is null) return (tables, false);
                }
            }
            catch
            {
                linked.Cancel();
                throw;
            }
        }

        async Task<(List<Routine> Items, bool Cut)> ListRoutinesAsync()
        {
            try
            {
                var routines = new List<Routine>();
                string? pageToken = null;
                for (var page = 0; ; page++)
                {
                    if (page == BigQueryIndexLimits.ListPages) return (routines, true);
                    if (page > 0) await morePages(ct);
                    ListRoutinesResponse list;
                    try
                    {
                        list = await IndexCallAsync(connection, BqMethod.RoutinesList, t =>
                        {
                            var call = connection.Client.Service.Routines.List(project, dataset);
                            call.MaxResults = ExplorerPageMax;
                            call.PageToken = pageToken;
                            return call.ExecuteAsync(t);
                        }, ct);
                    }
                    // The emulator (unpackaged test builds only) has no routines.list: it answers 500 "unsupported", and its datasets have no
                    // routines, so its index lists none rather than skipping every dataset.
                    catch (Google.GoogleApiException error) when (environment.Emulator && page == 0 && error.Message.Contains("unsupported bigquery.routines.list", StringComparison.Ordinal)) { return (routines, false); }
                    routines.AddRange(list.Routines ?? []);
                    pageToken = list.NextPageToken is { Length: > 0 and <= BigQueryLimits.PageToken } next ? next : null;
                    if (pageToken is null) return (routines, false);
                }
            }
            catch
            {
                linked.Cancel();
                throw;
            }
        }

        async Task<(List<Model> Items, bool Cut)> ListModelsAsync()
        {
            try
            {
                var models = new List<Model>();
                string? pageToken = null;
                for (var page = 0; ; page++)
                {
                    if (page == BigQueryIndexLimits.ListPages) return (models, true);
                    if (page > 0) await morePages(ct);
                    var list = await IndexCallAsync(connection, BqMethod.ModelsList, t =>
                    {
                        var call = connection.Client.Service.Models.List(project, dataset);
                        call.MaxResults = ExplorerPageMax;
                        call.PageToken = pageToken;
                        return call.ExecuteAsync(t);
                    }, ct);
                    models.AddRange(list.Models ?? []);
                    pageToken = list.NextPageToken is { Length: > 0 and <= BigQueryLimits.PageToken } next ? next : null;
                    if (pageToken is null) return (models, false);
                }
            }
            catch
            {
                linked.Cancel();
                throw;
            }
        }

        var tablesTask = ListTablesAsync();
        var routinesTask = ListRoutinesAsync();
        var modelsTask = ListModelsAsync();
        await Task.WhenAll(tablesTask, routinesTask, modelsTask);
        var (tables, tablesCut) = tablesTask.Result;
        var (routines, routinesCut) = routinesTask.Result;
        var (models, modelsCut) = modelsTask.Result;
        return new(tables, routines, models, tablesCut || routinesCut || modelsCut);
    }

    Task<Table> IBigQueryIndexSource.TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token)
    {
        var connection = Connection(connectionId);
        return IndexCallAsync(connection, BqMethod.TablesGet, t =>
        {
            var call = connection.Client.Service.Tables.Get(project, dataset, table);
            call.Fields = IndexTableFields;
            return call.ExecuteAsync(t);
        }, token);
    }

    Task<Routine> IBigQueryIndexSource.RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token)
    {
        var connection = Connection(connectionId);
        return IndexCallAsync(connection, BqMethod.RoutinesGet, t =>
        {
            var call = connection.Client.Service.Routines.Get(project, dataset, routine);
            call.Fields = IndexRoutineFields;
            return call.ExecuteAsync(t);
        }, token);
    }

    Exception IBigQueryIndexSource.Map(Exception error, string project, string? permission, CancellationToken token) =>
        error is TimeoutException ? new RequestException("TIMEOUT", "BigQuery did not answer in time.")
        : BigQueryErrors.Map(error, string.IsNullOrEmpty(project) ? null : project, permission, token: token, quote: false);
}
