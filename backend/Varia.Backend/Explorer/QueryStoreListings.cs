using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.QueryStore;

namespace Varia.Backend.Explorer;

/// <summary>Object Explorer listings for the database-level Query Store folder (SQL Server 2016+ / Azure SQL / MI):
/// returns the five standard Query Store dashboard views without heavy DMV scans, and probes actual_state on a DB-scoped
/// connection so the Query Store folder row displays its Read Write / Read Only / Off badge.</summary>
internal static class QueryStoreListings
{
    public static readonly IReadOnlyList<string> Lists = ["queryStoreViews"];

    internal sealed record ViewItem(string Id, string Label, string Icon, string Detail);

    public static readonly ViewItem[] Views =
    [
        new("regressed", "Regressed Queries", "graph", "Queries whose performance regressed over the time window"),
        new("topResource", "Top Resource Consuming Queries", "layers", "Queries with the highest resource consumption"),
        new("tracked", "Tracked Queries", "milestone", "Inspect specific queries by query_id or SQL text"),
        new("forcedPlans", "Queries With Forced Plans", "pass", "Queries with forced execution plans in Query Store"),
        new("overview", "Query Store Overview", "history", "Configuration, storage usage, and summary metrics")
    ];

    public static string? StateSublabel(int? actualState) => actualState switch
    {
        0 => "Off",
        1 => "Read Only",
        2 => "Read Write",
        3 => "Error",
        _ => null
    };

    public static ExplorerNode ViewNode(RowContext context, ViewItem item) =>
        ExplorerQueries.Node(context, new ObjectRefDto("queryStoreView", context.Database, Name: item.Id),
            item.Label, detail: item.Detail, icon: item.Icon, hasChildren: false);
}

internal sealed partial class ExplorerService
{
    /// <summary>Probes sys.database_query_store_options.actual_state on a DB-scoped connection (never cross-DB USE).
    /// Failures are swallowed cleanly so expanding a database is never blocked by Query Store permissions.</summary>
    private async Task<string?> QueryStoreStateAsync(ExplorerRequest request, ExplorerProfile profile, CancellationToken token)
    {
        if (profile.Band < 13 || string.IsNullOrEmpty(request.Object.Name)) return null;
        try
        {
            await using var connection = host.Connection(request.ConnectionId, request.Object.Name);
            await host.OpenAsync(connection, token);
            await using var cmd = connection.CreateCommand();
            cmd.CommandTimeout = 5;
            cmd.CommandText = QueryStoreSql.StateProbeSql;
            var scalar = await cmd.ExecuteScalarAsync(token);
            if (scalar is null or DBNull) return null;
            return QueryStoreListings.StateSublabel(Convert.ToInt32(scalar, CultureInfo.InvariantCulture));
        }
        catch (SqlException)
        {
            return null;
        }
        catch (InvalidOperationException)
        {
            return null;
        }
        catch (RequestException)
        {
            return null;
        }
    }

    private Task<ExplorerChildrenResult> QueryStoreViewsAsync(ExplorerRequest request, ExplorerProfile profile, List<ExplorerNode> nodes)
    {
        var context = new RowContext(catalog, profile, request.Database, request.Object);
        foreach (var view in QueryStoreListings.Views)
            nodes.Add(QueryStoreListings.ViewNode(context, view));
        return Task.FromResult(new ExplorerChildrenResult(nodes, 0, Total: nodes.Count));
    }
}
