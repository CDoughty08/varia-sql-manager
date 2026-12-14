namespace Varia.Backend.Explorer;

/// <summary>Object Explorer listings for the database-level Query Store folder (SQL Server 2016+ / Azure SQL / MI):
/// returns the five standard Query Store dashboard views without heavy DMV scans. The folder's database-level status badge
/// (`Enabled` / `Read-only database` / `Off`) is derived from `sys.databases.is_query_store_on` and `is_read_only` during the
/// server-pool database check (skipping system databases, never opening a database-scoped connection on expand); opening the
/// dashboard reads the live Query Store operation mode (`Read Write`, `Read Only`, `Off`, `Error`) from
/// `sys.database_query_store_options`.</summary>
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

    public static string DatabaseStateSublabel(bool isQueryStoreOn, bool isReadOnly) =>
        !isQueryStoreOn ? "Off" : isReadOnly ? "Read-only database" : "Enabled";

    public static ExplorerNode ViewNode(RowContext context, ViewItem item) =>
        ExplorerQueries.Node(context, new ObjectRefDto("queryStoreView", context.Database, Name: item.Id),
            item.Label, detail: item.Detail, icon: item.Icon, hasChildren: false);
}

internal sealed partial class ExplorerService
{
    private Task<ExplorerChildrenResult> QueryStoreViewsAsync(ExplorerRequest request, ExplorerProfile profile, List<ExplorerNode> nodes)
    {
        var context = new RowContext(catalog, profile, request.Database, request.Object);
        foreach (var view in QueryStoreListings.Views)
            nodes.Add(QueryStoreListings.ViewNode(context, view));
        return Task.FromResult(new ExplorerChildrenResult(nodes, 0, Total: nodes.Count));
    }
}
