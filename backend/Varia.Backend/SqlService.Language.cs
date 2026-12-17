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

    internal sealed record CachedBqDatasetTables(
        bool HasChildren,
        bool IsBilling,
        IReadOnlyList<SqlFormatCatalogTable> QualifiedTables,
        IReadOnlyList<SqlFormatCatalogTable> BillingTables,
        int TotalColumns,
        bool AnyPartial);

    internal sealed class BqFormatCatalogCache
    {
        private readonly object gate = new();
        internal ConditionalWeakTable<ObjectTable, CachedBqDatasetTables> DatasetTables { get; } = new();
        // Keyed weakly by the anchor hot ObjectTable so evicted/reloaded/disconnected indexes release every assembled catalog to GC.
        private readonly ConditionalWeakTable<ObjectTable, Dictionary<string, CachedAssembledBqCatalog>> assembledByAnchor = new();
        private const int MaxAssembledEntries = 32;

        internal sealed record SnapshotEntry(WeakReference<ObjectTable>? TableRef, bool NamesHot, bool HasChildren, bool IsBilling);

        internal sealed record CachedAssembledBqCatalog(
            string BillingProject,
            string DefaultDataset,
            int MaxTables,
            int MaxColumns,
            SnapshotEntry[] Snapshots,
            SqlFormatCatalogMetadata? Catalog);

        private static ObjectTable? FindAnchor(
            List<(string Project, string Dataset, ObjectTable Table, BigQueryFacts? Facts, bool NamesHot, bool HasChildren, bool IsBilling)> current)
        {
            for (var i = 0; i < current.Count; i++)
            {
                if (current[i].NamesHot) return current[i].Table;
            }
            return null;
        }

        private static bool HasDeadSnapshot(SnapshotEntry[] snapshots)
        {
            for (var i = 0; i < snapshots.Length; i++)
            {
                var snap = snapshots[i];
                if (snap.NamesHot && (snap.TableRef is null || !snap.TableRef.TryGetTarget(out _)))
                    return true;
            }
            return false;
        }

        private static void PruneDeadEntries(Dictionary<string, CachedAssembledBqCatalog> map)
        {
            List<string>? dead = null;
            foreach (var (k, v) in map)
            {
                if (HasDeadSnapshot(v.Snapshots))
                {
                    dead ??= [];
                    dead.Add(k);
                }
            }
            if (dead is not null)
            {
                foreach (var k in dead) map.Remove(k);
            }
        }

        internal bool TryGetAssembled(
            string key,
            string billingProject,
            string defaultDataset,
            int maxTables,
            int maxColumns,
            List<(string Project, string Dataset, ObjectTable Table, BigQueryFacts? Facts, bool NamesHot, bool HasChildren, bool IsBilling)> current,
            out SqlFormatCatalogMetadata? catalog)
        {
            var anchor = FindAnchor(current);
            if (anchor is null)
            {
                catalog = null;
                return false;
            }
            lock (gate)
            {
                if (assembledByAnchor.TryGetValue(anchor, out var assembled))
                {
                    if (assembled.TryGetValue(key, out var entry))
                    {
                        if (HasDeadSnapshot(entry.Snapshots))
                        {
                            assembled.Remove(key);
                        }
                        else if (string.Equals(entry.BillingProject, billingProject, StringComparison.Ordinal)
                            && string.Equals(entry.DefaultDataset, defaultDataset, StringComparison.Ordinal)
                            && entry.MaxTables == maxTables
                            && entry.MaxColumns == maxColumns
                            && entry.Snapshots.Length == current.Count)
                        {
                            var match = true;
                            for (var i = 0; i < current.Count; i++)
                            {
                                var snap = entry.Snapshots[i];
                                var cur = current[i];
                                if (snap.NamesHot != cur.NamesHot || snap.HasChildren != cur.HasChildren || snap.IsBilling != cur.IsBilling)
                                {
                                    match = false;
                                    break;
                                }
                                if (cur.NamesHot)
                                {
                                    if (snap.TableRef is null || !snap.TableRef.TryGetTarget(out var cachedTable) || !ReferenceEquals(cachedTable, cur.Table))
                                    {
                                        match = false;
                                        break;
                                    }
                                }
                            }
                            if (match)
                            {
                                catalog = entry.Catalog;
                                return true;
                            }
                        }
                    }
                    PruneDeadEntries(assembled);
                }
            }
            catalog = null;
            return false;
        }

        internal void SetAssembled(
            string key,
            string billingProject,
            string defaultDataset,
            int maxTables,
            int maxColumns,
            List<(string Project, string Dataset, ObjectTable Table, BigQueryFacts? Facts, bool NamesHot, bool HasChildren, bool IsBilling)> current,
            SqlFormatCatalogMetadata? catalog)
        {
            var anchor = FindAnchor(current);
            if (anchor is null) return;
            var snaps = new SnapshotEntry[current.Count];
            for (var i = 0; i < current.Count; i++)
            {
                var cur = current[i];
                snaps[i] = new SnapshotEntry(
                    cur.NamesHot ? new WeakReference<ObjectTable>(cur.Table) : null,
                    cur.NamesHot,
                    cur.HasChildren,
                    cur.IsBilling);
            }
            lock (gate)
            {
                var assembled = assembledByAnchor.GetValue(anchor, static _ => new Dictionary<string, CachedAssembledBqCatalog>(StringComparer.Ordinal));
                PruneDeadEntries(assembled);
                if (assembled.Count >= MaxAssembledEntries && !assembled.ContainsKey(key))
                    assembled.Clear();
                assembled[key] = new CachedAssembledBqCatalog(billingProject, defaultDataset, maxTables, maxColumns, snaps, catalog);
            }
        }

        internal void ForgetConnection(string connectionId)
        {
            if (string.IsNullOrEmpty(connectionId)) return;
            var prefix = string.Concat(connectionId, "\0");
            lock (gate)
            {
                foreach (var (_, map) in assembledByAnchor)
                {
                    List<string>? toRemove = null;
                    foreach (var k in map.Keys)
                    {
                        if (k.StartsWith(prefix, StringComparison.Ordinal))
                        {
                            toRemove ??= [];
                            toRemove.Add(k);
                        }
                    }
                    if (toRemove is not null)
                    {
                        foreach (var k in toRemove) map.Remove(k);
                    }
                    PruneDeadEntries(map);
                }
            }
        }
    }

    private readonly BqFormatCatalogCache bqFormatCatalogCache = new();

    internal FormatSqlResult FormatSql(FormatSqlArgs args, CancellationToken token) =>
        FormatSqlAsync(args, token).GetAwaiter().GetResult();

    internal Task<FormatSqlResult> FormatSqlAsync(FormatSqlArgs args, CancellationToken token)
    {
        if (args.Sql is null || args.Sql.Length > SqlFormatService.MaxScriptCharacters)
            throw new RequestException("INVALID_PARAMS", "SQL script is null or exceeds the 1,000,000 character limit.");
        if (args.ProfileName is { Length: > SqlFormatService.MaxProfileNameLength })
            throw new RequestException("INVALID_PARAMS", "profileName exceeds the 64 character limit.");
        if (args.RequestId is not null && (args.RequestId.Length != 36 || !Guid.TryParseExact(args.RequestId, "D", out _)))
            throw new RequestException("INVALID_PARAMS", "requestId must be a valid UUID.");
        if (args.Database is not null)
        {
            if (args.Database.Length == 0 || args.Database.Length > 1_024 || string.IsNullOrWhiteSpace(args.Database))
                throw new RequestException("INVALID_PARAMS", "database must be a non-blank string of at most 1,024 characters.");
            var span = args.Database.AsSpan();
            while (!span.IsEmpty)
            {
                if (System.Text.Rune.DecodeFromUtf16(span, out var rune, out var consumed) != System.Buffers.OperationStatus.Done)
                    throw new RequestException("INVALID_PARAMS", "database contains an invalid Unicode surrogate.");
                if (System.Text.Rune.IsControl(rune)
                    || System.Text.Rune.GetUnicodeCategory(rune) == System.Globalization.UnicodeCategory.Format)
                    throw new RequestException("INVALID_PARAMS", "database cannot contain control or format characters.");
                span = span[consumed..];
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
    /// connection's hot Search Objects index tiers without issuing any BigQuery API calls, blocking on cold disk loads,
    /// or polluting LRU recency. Caches per-dataset table lists weakly against each dataset's immutable <see cref="ObjectTable"/>.</summary>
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
        return BuildBigQueryFormatCatalog(lookup, billing, defaultDataset, token, bqFormatCatalogCache, cacheKey: connectionId);
    }

    internal static SqlFormatCatalogMetadata? BuildBigQueryFormatCatalog(
        BigQueryLookup lookup,
        string billingProject,
        string defaultDataset,
        CancellationToken token,
        BqFormatCatalogCache? cache = null,
        string? cacheKey = null,
        int maxTables = MaxFormatCatalogTables,
        int maxColumns = MaxFormatCatalogColumns)
    {
        token.ThrowIfCancellationRequested();
        if (string.Equals(lookup.Index, "none", StringComparison.Ordinal)) return null;

        using var leaseScope = lookup.LeaseScope();
        var datasets = new List<(string Project, string Dataset, ObjectTable Table, BigQueryFacts? Facts, bool NamesHot, bool HasChildren, bool IsBilling)>();
        foreach (var (project, datasetName, read) in lookup.EnumerateFormatCatalogDatasets(billingProject, defaultDataset))
        {
            token.ThrowIfCancellationRequested();
            var (table, facts, namesHot, childrenHot) = lookup.LeaseDatasetForFormatCatalog(read);
            var hasChildren = namesHot && childrenHot && !lookup.NamesOnly(project);
            var isBilling = string.Equals(project, billingProject, StringComparison.Ordinal);
            datasets.Add((project, datasetName, table, facts, namesHot, hasChildren, isBilling));
        }

        var effectiveKey = cacheKey is not null
            ? string.Concat(cacheKey, "\0", billingProject, "\0", defaultDataset)
            : string.Concat(billingProject, "\0", defaultDataset);
        if (cache is not null && cache.TryGetAssembled(effectiveKey, billingProject, defaultDataset, maxTables, maxColumns, datasets, out var cachedAssembled))
            return cachedAssembled;

        var catalogTables = new List<SqlFormatCatalogTable>();
        var tableCount = 0;
        var totalCols = 0;
        var anyPartial = false;

        foreach (var (project, datasetName, table, facts, namesHot, hasChildren, isBilling) in datasets)
        {
            token.ThrowIfCancellationRequested();
            if (tableCount >= maxTables)
            {
                anyPartial = true;
                break;
            }
            if (!namesHot)
            {
                anyPartial = true;
                continue;
            }

            var perTableMultiplier = isBilling ? 2 : 1;
            if (cache is not null
                && cache.DatasetTables.TryGetValue(table, out var cached)
                && cached.HasChildren == hasChildren
                && (!isBilling || cached.IsBilling))
            {
                var cachedEntries = cached.QualifiedTables.Count + (isBilling ? cached.BillingTables.Count : 0);
                if (tableCount + cachedEntries <= maxTables && totalCols + cached.TotalColumns <= maxColumns)
                {
                    catalogTables.AddRange(cached.QualifiedTables);
                    if (isBilling && cached.BillingTables.Count > 0)
                        catalogTables.AddRange(cached.BillingTables);
                    tableCount += cachedEntries;
                    totalCols += cached.TotalColumns;
                    anyPartial |= cached.AnyPartial;
                    continue;
                }
            }

            var remainingEntries = maxTables - tableCount;
            var remainingUniqueTables = remainingEntries / perTableMultiplier;
            if (remainingUniqueTables <= 0)
            {
                // If only 1 slot remains for a billing dataset, emit at most 1 qualified entry without exceeding maxTables.
                remainingUniqueTables = remainingEntries;
            }
            var remainingCols = maxColumns - totalCols;
            var datasetBuilt = BuildBigQueryDatasetTables(
                table,
                facts,
                project,
                datasetName,
                isBilling,
                hasChildren,
                maxTables: remainingUniqueTables,
                maxEntries: remainingEntries,
                maxColumns: remainingCols,
                token,
                out var clipped);

            if (cache is not null && !clipped)
                cache.DatasetTables.AddOrUpdate(table, datasetBuilt);

            catalogTables.AddRange(datasetBuilt.QualifiedTables);
            if (isBilling && datasetBuilt.BillingTables.Count > 0)
                catalogTables.AddRange(datasetBuilt.BillingTables);
            tableCount += datasetBuilt.QualifiedTables.Count + (isBilling ? datasetBuilt.BillingTables.Count : 0);
            totalCols += datasetBuilt.TotalColumns;
            anyPartial |= datasetBuilt.AnyPartial;
        }

        SqlFormatCatalogMetadata? result = catalogTables.Count == 0
            ? null
            : new SqlFormatCatalogMetadata(
                DefaultSchema: defaultDataset,
                IsCaseSensitiveOrBinary: false,
                Tables: catalogTables,
                DatabaseName: billingProject,
                IsPartialColumns: anyPartial);

        cache?.SetAssembled(effectiveKey, billingProject, defaultDataset, maxTables, maxColumns, datasets, result);
        return result;
    }

    private static CachedBqDatasetTables BuildBigQueryDatasetTables(
        ObjectTable table,
        BigQueryFacts? facts,
        string project,
        string datasetName,
        bool isBilling,
        bool hasChildren,
        int maxTables,
        int maxEntries,
        int maxColumns,
        CancellationToken token,
        out bool clipped)
    {
        clipped = false;
        var indexToTable = new Dictionary<int, (string Name, bool Detailed, List<string> Columns)>();
        var anyPartial = !hasChildren;

        for (var at = 0; at < table.NamesCount; at++)
        {
            if ((at & 1023) == 0) token.ThrowIfCancellationRequested();
            if (table.Parent(at) >= 0) continue;
            var kind = table.Kind(at);
            if (kind is not ("bqTable" or "bqView" or "bqMaterializedView" or "bqExternalTable")) continue;
            var name = table.Name(at);
            if (string.IsNullOrEmpty(name)) continue;
            if (indexToTable.Count >= maxTables)
            {
                anyPartial = true;
                clipped = true;
                break;
            }
            var objFacts = facts?.Of(at);
            var objDetailed = hasChildren && objFacts?.Detailed != false && objFacts?.ColumnsCut != true;
            if (!objDetailed) anyPartial = true;
            indexToTable[at] = (name, objDetailed, []);
        }

        HashSet<int>? truncatedParents = null;
        var dsCols = 0;
        if (hasChildren && indexToTable.Count > 0)
        {
            for (var at = 0; at < table.Count; at++)
            {
                if ((at & 1023) == 0) token.ThrowIfCancellationRequested();
                var parent = table.Parent(at);
                if (parent < 0 || !indexToTable.TryGetValue(parent, out var entry) || !entry.Detailed) continue;
                if (table.Kind(at) != "bqColumn") continue;
                var colName = table.Name(at);
                if (string.IsNullOrEmpty(colName) || colName.Contains('.', StringComparison.Ordinal)) continue;
                if (dsCols < maxColumns)
                {
                    dsCols++;
                    entry.Columns.Add(colName);
                }
                else
                {
                    truncatedParents ??= [];
                    truncatedParents.Add(parent);
                    anyPartial = true;
                    clipped = true;
                }
            }
        }

        var qualifiedSchema = string.Concat(project, ".", datasetName);
        var qualifiedTables = new List<SqlFormatCatalogTable>(indexToTable.Count);
        var billingTables = isBilling ? new List<SqlFormatCatalogTable>(indexToTable.Count) : [];
        var emittedEntries = 0;
        foreach (var (parentIdx, (name, objDetailed, cols)) in indexToTable)
        {
            var isTruncated = truncatedParents is not null && truncatedParents.Contains(parentIdx);
            var columnsComplete = objDetailed && !isTruncated && cols.Count > 0;
            if (emittedEntries < maxEntries)
            {
                qualifiedTables.Add(new SqlFormatCatalogTable(qualifiedSchema, name, cols, columnsComplete));
                emittedEntries++;
            }
            else
            {
                anyPartial = true;
                clipped = true;
            }
            if (isBilling && emittedEntries < maxEntries)
            {
                billingTables.Add(new SqlFormatCatalogTable(datasetName, name, cols, columnsComplete));
                emittedEntries++;
            }
            else if (isBilling)
            {
                anyPartial = true;
                clipped = true;
            }
        }

        return new CachedBqDatasetTables(hasChildren, isBilling, qualifiedTables, billingTables, dsCols, anyPartial);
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

    // This is a passive reader. Resolve the handle from live state, never from the provider supplied by the editor.
    private string? QueryHintTarget(LanguageContext context)
    {
        if (context.ConnectionId is not { } id) return null;
        var isBigQuery = bigQuery.Owns(id);
        if (!isBigQuery && !connections.ContainsKey(id))
            throw new RequestException("NOT_CONNECTED", "The connection is no longer open.");
        if (context.ProviderId != (isBigQuery ? Providers.BigQuery : Providers.SqlServer))
            throw new RequestException("UNSUPPORTED_PROVIDER", "The connection belongs to a different provider.");
        if (isBigQuery)
        {
            var billing = ((IBigQueryIndexSource)bigQuery).BillingProject(id);
            if (context.Project is not null && context.Project != billing)
                throw new RequestException("INVALID_PARAMS", "The project does not match the connection.");
            return billing;
        }
        var home = LanguageActiveDatabase(context with { Database = null });
        if (context.Database is { } database && database != home && Profile(id).Contained)
            throw new RequestException("INVALID_PARAMS", "The database is outside this connection's scope.");
        return context.Database ?? home;
    }

    private void BindTsqlQueryHints(QueryHintRequest request, string? target, IndexLookup? lookup, QueryHintBuilder facts, CancellationToken token)
    {
        TsqlQueryHintCatalog? catalog = null;
        if (lookup is not null && request.Context.ConnectionId is { } id && profiles.TryGetValue(id, out var profile))
        {
            // A database drop can redirect this handle to master. SCHEMA_NAME() was probed only at connect.
            var home = homes.GetValueOrDefault(id);
            var schema = BindingRevisionOf(id) == 0 ? profile.DefaultSchema : null;
            catalog = new(lookup, home, schema, profile.Contained,
                read => search.SqlHintsStale(id, read), facts, token);
        }
        new TsqlQueryHints(request, target, catalog, facts, token).Bind();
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
