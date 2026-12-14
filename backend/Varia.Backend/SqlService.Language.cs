using System.Runtime.CompilerServices;
using System.Text.Json;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Language.Formatting;
using Varia.Backend.Search;

namespace Varia.Backend;

internal sealed partial class SqlService
{
    private readonly SqlFormatService sqlFormatter = new();

    private sealed record CachedFormatCatalog(
        bool HasChildren,
        bool IsCaseSensitiveOrBinary,
        string DefaultSchema,
        SqlFormatCatalogMetadata Catalog);

    // Keyed weakly by immutable ObjectTable snapshot so evicted/reloaded indexes remain immediately GC-eligible.
    private readonly ConditionalWeakTable<ObjectTable, CachedFormatCatalog> formatCatalogCache = new();

    internal FormatSqlResult FormatSql(FormatSqlArgs args, CancellationToken token) =>
        FormatSqlAsync(args, token).GetAwaiter().GetResult();

    internal Task<FormatSqlResult> FormatSqlAsync(FormatSqlArgs args, CancellationToken token)
    {
        if (args.Sql is null || args.Sql.Length > SqlFormatService.MaxScriptCharacters)
            throw new RequestException("INVALID_PARAMS", "SQL script is null or exceeds the 1,000,000 character limit.");
        if (args.ProfileName is { Length: > SqlFormatService.MaxProfileNameLength })
            throw new RequestException("INVALID_PARAMS", "profileName exceeds the 64 character limit.");
        if (args.Database is not null)
        {
            if (args.Database.Length == 0 || args.Database.Length > 1_024)
                throw new RequestException("INVALID_PARAMS", "database must be between 1 and 1,024 characters.");
            foreach (var ch in args.Database)
            {
                if (char.IsControl(ch) || char.GetUnicodeCategory(ch) == System.Globalization.UnicodeCategory.Format)
                    throw new RequestException("INVALID_PARAMS", "database cannot contain control characters.");
            }
        }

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

        SqlFormatCatalogMetadata? catalog = null;
        if (!string.IsNullOrEmpty(args.ConnectionId) && NeedsFormatCatalog(args, dialect))
        {
            catalog = dialect == Providers.SqlServer
                ? TryBuildTsqlFormatCatalog(args.ConnectionId, args.Database, token)
                : TryBuildBigQueryFormatCatalog(args.ConnectionId, args.Database, token);
        }

        return sqlFormatter.FormatAsync(args with { Dialect = dialect }, token, catalog);
    }

    private const int MaxFormatCatalogTables = 8_192;
    private const int MaxFormatCatalogColumns = 131_072;

    private static bool NeedsFormatCatalog(FormatSqlArgs args, string dialect)
    {
        var classes = SqlFormatOptionsParser.ParseEnabledClasses(args.EnabledClasses);
        if (!classes.Rewrite) return false;
        var formatDialect = dialect == Providers.BigQuery ? SqlFormatDialect.BigQuery : SqlFormatDialect.Tsql;
        var options = SqlFormatOptionsParser.ParseOptions(formatDialect, args.Options, args.BaseVersion);
        return options.QualifyColumns != "preserve"
            || options.AutoGenAliases != "preserve"
            || options.QualifyDefaultSchema != "preserve"
            || options.IdentCase != "preserve";
    }

    /// <summary>Builds a bounded, strictly in-memory <see cref="SqlFormatCatalogMetadata"/> snapshot from the active
    /// database's hot Search Objects index tiers without issuing any SQL Server queries or blocking on cold disk loads.
    /// Cached per <c>(connectionId, database)</c> against the immutable <see cref="ObjectTable"/> snapshot reference.</summary>
    internal SqlFormatCatalogMetadata? TryBuildTsqlFormatCatalog(string connectionId, CancellationToken token) =>
        TryBuildTsqlFormatCatalog(connectionId, overrideDatabase: null, token);

    internal SqlFormatCatalogMetadata? TryBuildTsqlFormatCatalog(string connectionId, string? overrideDatabase, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (!connections.TryGetValue(connectionId, out var connText)) return null;
        var database = !string.IsNullOrEmpty(overrideDatabase) ? overrideDatabase : DatabaseOf(connectionId, connText);
        if (string.IsNullOrEmpty(database)) return null;

        var lookup = search.Lookup(connectionId);
        if (lookup is null) return null;

        using var leaseScope = lookup.LeaseScope();
        var db = lookup.Database(database);
        if (db.Held is null || db.NamesCold || db.State == LookupState.Absent) return null;

        var lease = lookup.LeaseDatabase(database, IndexLedgerTier.Names | IndexLedgerTier.Children);
        if (lease is null || (lease.Hot & IndexLedgerTier.Names) == 0) return null;

        var table = lease.Table;
        var hasChildren = !db.Held.ChildrenLeftOut && (!db.Held.Tiered || (lease.Hot & IndexLedgerTier.Children) != 0) && !table.ChildrenCold;
        var isCs = db.CaseSensitive != false || db.DottedI;

        // Read the session's real default schema probed via SCHEMA_NAME() at connect (never hard-code "dbo").
        // Only trust the connect-time default schema when formatting in the connection's home database.
        var defaultSchema = string.Empty;
        if (profiles.TryGetValue(connectionId, out var profile)
            && !string.IsNullOrEmpty(profile.DefaultSchema)
            && (!homes.TryGetValue(connectionId, out var homeDb)
                || string.Equals(homeDb, database, StringComparison.OrdinalIgnoreCase)))
        {
            defaultSchema = profile.DefaultSchema;
        }

        if (formatCatalogCache.TryGetValue(table, out var cached)
            && cached.HasChildren == hasChildren
            && cached.IsCaseSensitiveOrBinary == isCs
            && string.Equals(cached.DefaultSchema, defaultSchema, StringComparison.Ordinal))
        {
            return cached.Catalog;
        }

        var built = BuildTsqlFormatCatalog(table, hasChildren, defaultSchema, isCs, token, databaseName: database);
        formatCatalogCache.AddOrUpdate(table, new CachedFormatCatalog(hasChildren, isCs, defaultSchema, built));
        return built;
    }

    internal static SqlFormatCatalogMetadata BuildTsqlFormatCatalog(
        ObjectTable table,
        bool hasChildren,
        string defaultSchema,
        bool isCaseSensitiveOrBinary,
        CancellationToken token,
        string? databaseName = null)
    {
        var indexToTable = new Dictionary<int, (string Schema, string Name, string Kind, List<string> Columns)>();

        for (var at = 0; at < table.NamesCount && indexToTable.Count < MaxFormatCatalogTables; at++)
        {
            if ((at & 1023) == 0) token.ThrowIfCancellationRequested();
            if (table.Parent(at) >= 0) continue;
            var kind = table.Kind(at);
            if (kind is not ("table" or "view" or "synonym")) continue;
            var schema = table.Schema(at);
            var name = table.Name(at);
            if (string.IsNullOrEmpty(schema) || string.IsNullOrEmpty(name)) continue;
            indexToTable[at] = (schema, name, kind, []);
        }

        // Track column truncation PER TABLE so tables whose columns were fully collected before the
        // 131,072-column cap retain ColumnsComplete = true while only truncated tables become incomplete.
        HashSet<int>? truncatedParents = null;
        if (hasChildren && indexToTable.Count > 0)
        {
            var totalCols = 0;
            for (var at = 0; at < table.Count; at++)
            {
                if ((at & 1023) == 0) token.ThrowIfCancellationRequested();
                var parent = table.Parent(at);
                if (parent < 0 || !indexToTable.TryGetValue(parent, out var entry)) continue;
                if (table.Kind(at) != "column") continue;
                var colName = table.Name(at);
                if (string.IsNullOrEmpty(colName)) continue;
                if (totalCols < MaxFormatCatalogColumns)
                {
                    totalCols++;
                    entry.Columns.Add(colName);
                }
                else
                {
                    truncatedParents ??= [];
                    truncatedParents.Add(parent);
                }
            }
        }

        var catalogTables = new List<SqlFormatCatalogTable>(indexToTable.Count);
        foreach (var (parentIdx, (schema, name, kind, cols)) in indexToTable)
        {
            var isTruncatedTable = truncatedParents is not null && truncatedParents.Contains(parentIdx);
            var columnsComplete = hasChildren && !isTruncatedTable && kind is "table" or "view";
            catalogTables.Add(new SqlFormatCatalogTable(schema, name, cols, columnsComplete));
        }

        return new SqlFormatCatalogMetadata(
            DefaultSchema: defaultSchema,
            IsCaseSensitiveOrBinary: isCaseSensitiveOrBinary,
            Tables: catalogTables,
            DatabaseName: databaseName,
            IsPartialColumns: !hasChildren || truncatedParents is { Count: > 0 });
    }

    /// <summary>Builds a bounded, strictly in-memory <see cref="SqlFormatCatalogMetadata"/> snapshot from the BigQuery
    /// connection's hot Search Objects index tiers without issuing any BigQuery API calls or blocking on cold disk loads.</summary>
    internal SqlFormatCatalogMetadata? TryBuildBigQueryFormatCatalog(string connectionId, string? overrideDataset, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (!bigQuery.Owns(connectionId)) return null;
        var billing = ((IBigQueryIndexSource)bigQuery).BillingProject(connectionId);
        if (string.IsNullOrEmpty(billing)) return null;
        var defaultDataset = !string.IsNullOrEmpty(overrideDataset)
            ? overrideDataset
            : bigQuery.DefaultDataset(connectionId) ?? string.Empty;
        var lookup = search.LookupBigQuery(connectionId, billing);
        return BuildBigQueryFormatCatalog(lookup, billing, defaultDataset, token);
    }

    internal static SqlFormatCatalogMetadata? BuildBigQueryFormatCatalog(
        BigQueryLookup lookup,
        string billingProject,
        string defaultDataset,
        CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        if (string.Equals(lookup.Index, "none", StringComparison.Ordinal)) return null;

        using var leaseScope = lookup.LeaseScope();
        var catalogTables = new List<SqlFormatCatalogTable>();
        var tableCount = 0;
        var totalCols = 0;
        var anyPartial = false;

        foreach (var project in lookup.Projects)
        {
            if (tableCount >= MaxFormatCatalogTables)
            {
                anyPartial = true;
                break;
            }
            var isBilling = string.Equals(project, billingProject, StringComparison.Ordinal);
            foreach (var datasetName in lookup.Datasets(project))
            {
                token.ThrowIfCancellationRequested();
                if (tableCount >= MaxFormatCatalogTables)
                {
                    anyPartial = true;
                    break;
                }

                var ds = lookup.Dataset(project, datasetName);
                if (ds.Held is null || ds.State == LookupState.Absent) continue;
                if (lookup.LeasedColdTiers(ds.Held, IndexLedgerTier.Names) != IndexLedgerTier.None)
                {
                    anyPartial = true;
                    continue;
                }

                ds = lookup.LeaseDataset(ds, IndexLedgerTier.Names | IndexLedgerTier.Children);
                if (ds.Held is null || lookup.LeasedColdTiers(ds.Held, IndexLedgerTier.Names) != IndexLedgerTier.None)
                {
                    anyPartial = true;
                    continue;
                }

                var hasChildren = !ds.Held.ChildrenLeftOut
                    && !lookup.NamesOnly(project)
                    && lookup.LeasedColdTiers(ds.Held, IndexLedgerTier.Children) == IndexLedgerTier.None;
                if (!hasChildren) anyPartial = true;

                var qualifiedSchema = string.Concat(project, ".", datasetName);
                foreach (var obj in lookup.Objects(ds))
                {
                    if ((tableCount & 255) == 0) token.ThrowIfCancellationRequested();
                    if (obj.Kind is not ("bqTable" or "bqView" or "bqMaterializedView" or "bqExternalTable")) continue;
                    if (tableCount >= MaxFormatCatalogTables)
                    {
                        anyPartial = true;
                        break;
                    }
                    if (string.IsNullOrEmpty(obj.Name)) continue;

                    var facts = lookup.FactsOf(obj);
                    var objDetailed = hasChildren && facts?.Detailed != false && facts?.ColumnsCut != true;
                    var cols = new List<string>();
                    var isTruncatedTable = false;

                    if (objDetailed)
                    {
                        foreach (var col in lookup.Columns(obj))
                        {
                            if (string.IsNullOrEmpty(col.Name) || col.Name.Contains('.', StringComparison.Ordinal)) continue;
                            if (totalCols < MaxFormatCatalogColumns)
                            {
                                totalCols++;
                                cols.Add(col.Name);
                            }
                            else
                            {
                                isTruncatedTable = true;
                                anyPartial = true;
                            }
                        }
                    }
                    else
                    {
                        anyPartial = true;
                    }

                    var columnsComplete = objDetailed && !isTruncatedTable && cols.Count > 0;
                    catalogTables.Add(new SqlFormatCatalogTable(qualifiedSchema, obj.Name, cols, columnsComplete));
                    if (isBilling)
                        catalogTables.Add(new SqlFormatCatalogTable(datasetName, obj.Name, cols, columnsComplete));
                    tableCount++;
                }
            }
        }

        return new SqlFormatCatalogMetadata(
            DefaultSchema: defaultDataset,
            IsCaseSensitiveOrBinary: false,
            Tables: catalogTables,
            DatabaseName: billingProject,
            IsPartialColumns: anyPartial);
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
