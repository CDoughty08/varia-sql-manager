using System.Text.Json;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Language.Formatting;

namespace Varia.Backend;

internal sealed partial class SqlService
{
    private readonly SqlFormatService sqlFormatter = new();

    private FormatSqlResult FormatSql(FormatSqlArgs args, CancellationToken token)
    {
        if (args.Sql is null || args.Sql.Length > SqlFormatService.MaxScriptCharacters)
            throw new RequestException("INVALID_PARAMS", "SQL script is null or exceeds the 1,000,000 character limit.");
        if (args.ProfileName is { Length: > SqlFormatService.MaxProfileNameLength })
            throw new RequestException("INVALID_PARAMS", "profileName exceeds the 64 character limit.");

        string dialect;
        if (!string.IsNullOrEmpty(args.ConnectionId))
        {
            var connProvider = LiveProvider(args.ConnectionId)
                ?? throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
            if (!string.IsNullOrEmpty(args.Dialect) && !string.Equals(args.Dialect, connProvider, StringComparison.Ordinal))
                throw new RequestException("INVALID_PARAMS", "Dialect does not match the connection provider.");
            dialect = connProvider;
        }
        else if (string.IsNullOrEmpty(args.Dialect))
        {
            dialect = Providers.SqlServer;
        }
        else if (args.Dialect is Providers.SqlServer or Providers.BigQuery)
        {
            dialect = args.Dialect;
        }
        else
        {
            throw new RequestException("INVALID_PARAMS", "Dialect must be sqlserver or bigquery.");
        }

        return sqlFormatter.Format(args with { Dialect = dialect }, token);
    }

    private LanguageStatus GetLanguageStatus(JsonElement parameters, JsonSerializerOptions json)
    {
        _ = Read<LanguageStatusArgs>(parameters, json);
        return language.Status();
    }

    private async Task<object> ExecuteActionWithLanguagePausedAsync(ActionArgs args, CancellationToken token, Action<object>? progress)
    {
        using var suspension = language.Suspend();
        try { return await CaptureBindingChangesAsync(() => actions.ExecuteAsync(args, token, progress)); }
        // An object action or Table Designer's save ran DDL (or may have, part way): the index checks the database at its next use;
        // one on the server's own objects (a login, a database, an Agent job) checks the server's.
        finally
        {
            // A database's own action (properties, rename, drop) changes the server's list of databases and the database itself.
            if (args.Target.Kind == "database")
            {
                search.MarkSqlStale(args.ConnectionId, null);
                if (args.Target.Name is { Length: > 0 } name) search.MarkSqlStale(args.ConnectionId, name);
            }
            else search.MarkSqlStale(args.ConnectionId, args.Target.Database);
        }
    }

    /// <summary>Resolves the active database for an in-process ScriptDom + IndexLookup request (completion, hover,
    /// diagnostics, refresh). Verifies the connection exists and supports SQL Login, Windows, and Microsoft Entra ID.</summary>
    internal string? LanguageActiveDatabase(LanguageContext context)
    {
        if (context.ConnectionId is null) return context.Database;
        if (!connections.TryGetValue(context.ConnectionId, out var text))
            throw new RequestException("NOT_CONNECTED", "Connect this query before requesting database IntelliSense.");
        return context.Database ?? DatabaseOf(context.ConnectionId, text);
    }

    /// <summary>Refreshes Search Objects index metadata for the query's connection and database on Ctrl+Shift+R.
    /// Works across all authentication modes including Microsoft Entra ID using Varia's own connection pool.</summary>
    internal async Task<bool> RefreshLanguageIndexAsync(LanguageContext context, CancellationToken token)
    {
        if (context.ConnectionId is not { } connectionId) return false;
        if (!connections.TryGetValue(connectionId, out var text))
            throw new RequestException("NOT_CONNECTED", "Connect this query before refreshing IntelliSense.");
        var database = context.Database ?? DatabaseOf(connectionId, text);
        try
        {
            await search.RefreshForLanguageAsync(connectionId, database, !string.IsNullOrEmpty(database) && ExplorerRefs.Ident(database), token);
            return true;
        }
        catch (RequestException ex) when (ex.Code == "CANCELLED")
        {
            // Propagate caller/active/timeout cancellations as OperationCanceledException so RefreshAsync classifies STALE/TIMEOUT cleanly.
            token.ThrowIfCancellationRequested();
            // Otherwise a concurrent index build or freshness check superseded this check; the index is already being refreshed.
            return true;
        }
    }
}
