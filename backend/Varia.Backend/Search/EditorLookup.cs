using System.Text;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Search;

/// <summary>language.lookup's bounds (languageLookupLimits in src/shared/language-lookup.ts).</summary>
internal static class EditorLookupLimits
{
    public const int Requests = 16, Segments = 3, SegmentChars = 1024, PrefixChars = 4608, Items = 2000, DefaultItems = 500, TotalItems = 4000, TotalBytes = 12582912;
}

/// <summary>Cross-project fuzzy jump bounds (jumpLookupLimits in src/shared/language-lookup.ts).</summary>
internal static class JumpLookupLimits
{
    public const int MinPrefixChars = 2, MaxPrefixChars = 128, Items = 50, MaxScanObjects = 100_000;
}

/// <summary>language.hydrate bounds (languageHydrateLimits in src/shared/language-lookup.ts).</summary>
internal static class LanguageHydrateLimits
{
    public const int Targets = 8, MaxNegativeEntries = 256, MaxPerMinute = 30, MaxConcurrent = 4;
}

internal static class EditorLookup
{
    private static RequestException Invalid(string what) => new("INVALID_PARAMS", "Invalid language lookup: " + what);
    private static long? SafeCount(long? value) => value is >= 0 and <= BigQueryLimits.MaxSafeInteger ? value : null;
    private static int StrBytes(string? value) => value is null ? 0 : 5 + Encoding.UTF8.GetByteCount(value);
    private static int ShardsBytes(BigQueryShardsDto? shards) =>
        shards is null ? 0 : 48 + StrBytes(shards.Prefix) + StrBytes(shards.First) + StrBytes(shards.Last);

    private static int ItemBytes(LanguageLookupItem item) =>
        3 + 5 + StrBytes(item.Name) + 5 + StrBytes(item.Kind)
        + (item.Subtype is null ? 0 : 8 + StrBytes(item.Subtype))
        + (item.Type is null ? 0 : 5 + StrBytes(item.Type))
        + (item.Nullable is null ? 0 : 10)
        + (item.Detail is null ? 0 : 7 + StrBytes(item.Detail))
        + (item.Description is null ? 0 : 12 + StrBytes(item.Description))
        + ShardsBytes(item.Shards)
        + (item.Tier is null ? 0 : 5 + StrBytes(item.Tier))
        + (item.NamesOnly is null ? 0 : 11)
        + (item.Partial is null ? 0 : 9)
        + (item.Rows is null ? 0 : 14)
        + (item.Bytes is null ? 0 : 15)
        + (item.Partitioning is null ? 0 : 13 + StrBytes(item.Partitioning))
        + (item.Clustering is null ? 0 : 11 + StrBytes(item.Clustering))
        + (item.Recent is null ? 0 : 8)
        + (item.Indexing is null ? 0 : 10)
        + (item.Project is null ? 0 : 8 + StrBytes(item.Project))
        + (item.Dataset is null ? 0 : 8 + StrBytes(item.Dataset))
        + (item.RequirePartitionFilter is null ? 0 : 25);

    private static int ObjectBytes(LanguageLookupObject? shown) => shown is null ? 0 :
        10 + 5 + StrBytes(shown.Name) + 5 + StrBytes(shown.Kind)
        + (shown.Subtype is null ? 0 : 8 + StrBytes(shown.Subtype))
        + 10
        + (shown.Rows is null ? 0 : 14)
        + (shown.Bytes is null ? 0 : 15)
        + (shown.Partitioning is null ? 0 : 13 + StrBytes(shown.Partitioning))
        + (shown.Clustering is null ? 0 : 11 + StrBytes(shown.Clustering))
        + (shown.Signature is null ? 0 : 10 + StrBytes(shown.Signature))
        + ShardsBytes(shown.Shards)
        + (shown.ColumnsCut is null ? 0 : 12)
        + (shown.Modified is null ? 0 : 48)
        + (shown.Description is null ? 0 : 12 + StrBytes(shown.Description))
        + (shown.RequirePartitionFilter is null ? 0 : 25)
        + (shown.Ambiguous is null ? 0 : 11)
        + (shown.StarVisibilityKnown is null ? 0 : 21)
        + (shown.RequestPath is null ? 0 : 17 + shown.RequestPath.Sum(StrBytes));

    private static int AnswerOverheadBytes(IReadOnlyList<string> path, string? skip, LanguageLookupObject? shown = null)
    {
        var bytes = 64 + (skip is null ? 0 : 5 + StrBytes(skip)) + ObjectBytes(shown);
        for (var i = 0; i < path.Count; i++) bytes += StrBytes(path[i]);
        return bytes;
    }

    public static void Validate(LanguageLookupArgs args)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (args.RequestId is not null && !Guid.TryParseExact(args.RequestId, "D", out _)) throw Invalid("requestId.");
        if (args.Requests is not { Count: > 0 and <= EditorLookupLimits.Requests }) throw Invalid("requests.");
        foreach (var request in args.Requests)
        {
            if (request is null) throw Invalid("requests.");
            if (request.Mode is not (null or "children" or "jump")) throw Invalid("mode.");
            if (request.Mode == "jump")
            {
                if (request.Path is not { Count: 0 }) throw Invalid("jump needs an empty path.");
                if (request.Exact == true) throw Invalid("jump does not support exact.");
                var trimmed = request.Prefix?.Trim();
                if (string.IsNullOrEmpty(trimmed) || trimmed.Length < JumpLookupLimits.MinPrefixChars || request.Prefix!.Length > JumpLookupLimits.MaxPrefixChars)
                    throw Invalid("jump prefix.");
                if (request.Limit is < 1 or > JumpLookupLimits.Items) throw Invalid("jump limit.");
                if (request.Dataset is not null && (request.Dataset.Length is 0 or > EditorLookupLimits.SegmentChars)) throw Invalid("dataset.");
                continue;
            }
            if (request.Dataset is not null) throw Invalid("dataset.");
            if (request.Path is not { Count: <= EditorLookupLimits.Segments } || request.Path.Any(segment => segment is not { Length: > 0 and <= EditorLookupLimits.SegmentChars })) throw Invalid("path.");
            if (request.Prefix is { Length: > EditorLookupLimits.PrefixChars }) throw Invalid("prefix.");
            if (request.Exact == true && string.IsNullOrEmpty(request.Prefix)) throw Invalid("exact needs a prefix.");
            if (request.Limit is < 1 or > EditorLookupLimits.Items) throw Invalid("limit.");
        }
    }

    private static int ReserveBytes(LanguageLookupPath request) =>
        request.Path.Count * (5 + EditorLookupLimits.SegmentChars * 3) + 640;

    /// <summary>SQL Server databases whose lookup arrays <paramref name="args"/> may touch (three-part object summary paths),
    /// so the caller can reserve <see cref="TableLookup.BytesFor(int, int, int)"/> up front before taking any gate or lease.</summary>
    public static HashSet<string> TouchedSqlDatabases(LanguageLookupArgs args)
    {
        var touched = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (args.Requests is null) return touched;
        foreach (var request in args.Requests)
            if (request is { Mode: not "jump", Path.Count: >= 3 } && !string.IsNullOrEmpty(request.Path[0]))
                touched.Add(request.Path[0]);
        return touched;
    }

    /// <summary>BigQuery <c>(project, dataset)</c> units whose lookup arrays <paramref name="args"/> may touch (exact two-part
    /// object lookups and three-part object/column lookups), for up-front <see cref="TableLookup.BytesFor(int, int, int)"/> reservation.</summary>
    public static HashSet<(string Project, string Dataset)> TouchedBigQueryDatasets(LanguageLookupArgs args)
    {
        var touched = new HashSet<(string Project, string Dataset)>();
        if (args.Requests is null) return touched;
        foreach (var request in args.Requests)
        {
            if (request is null || request.Mode == "jump") continue;
            if ((request.Path.Count == 2 && request.Exact == true) || request.Path.Count >= 3)
                touched.Add((request.Path[0], request.Path[1]));
        }
        return touched;
    }

    /// <summary>BigQuery units in <paramref name="args"/> that currently have cold tiers needed to answer the request.
    /// Jumps never load or wait (they read hot tiers only); two-part lists with <c>details</c> need Children; three-part
    /// lookups need Names and (for tables/views or <c>details</c>) Children.</summary>
    public static Dictionary<string, IndexLedgerTier> RequiredBigQueryColdTiers(BigQueryLookup lookup, LanguageLookupArgs args)
    {
        var cold = new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal);
        if (args.Requests is null) return cold;
        using var _ = lookup.LeaseScope();
        void Add(DatabaseIndex read, IndexLedgerTier tiers)
        {
            if (tiers == IndexLedgerTier.None) return;
            cold[read.Key] = cold.TryGetValue(read.Key, out var existing) ? existing | tiers : tiers;
        }
        foreach (var request in args.Requests)
        {
            if (request is null || request.Mode == "jump" || request.Path.Count < 2) continue;
            var ds = lookup.Dataset(request.Path[0], request.Path[1]);
            if (ds.Held is not { } read) continue;
            ds = lookup.LeaseDataset(ds, IndexLedgerTier.Names);
            var namesCold = lookup.LeasedColdTiers(read, IndexLedgerTier.Names) != IndexLedgerTier.None;
            if (request.Path.Count == 2)
            {
                var needed = request.Details == true ? IndexLedgerTier.Names | IndexLedgerTier.Children : IndexLedgerTier.Names;
                if (!namesCold && request.Details == true && request.Exact == true && !string.IsNullOrEmpty(request.Prefix)
                    && lookup.HasPendingOverlay(ds.Project, ds.Dataset))
                {
                    var entry = lookup.Object(ds, request.Prefix);
                    var facts = entry is { } e ? lookup.FactsOf(e) : null;
                    if (lookup.OverlayFor(ds.Project, ds.Dataset, entry?.Name ?? request.Prefix, entry, facts) is not null)
                        needed = IndexLedgerTier.Names;
                }
                Add(read, lookup.LeasedColdTiers(read, needed));
            }
            else
            {
                if (namesCold)
                {
                    var needed = read.ChildrenLeftOut ? IndexLedgerTier.Names : IndexLedgerTier.Names | IndexLedgerTier.Children;
                    Add(read, lookup.LeasedColdTiers(read, needed));
                }
                else
                {
                    var entry = lookup.Object(ds, request.Path[2]);
                    if (lookup.HasPendingOverlay(ds.Project, ds.Dataset))
                    {
                        var facts = entry is { } e ? lookup.FactsOf(e) : null;
                        if (lookup.OverlayFor(ds.Project, ds.Dataset, entry?.Name ?? request.Path[2], entry, facts) is not null)
                            continue;
                    }
                    if (entry is { } found && (request.Details == true || found.Kind is not ("bqRoutine" or "bqModel")))
                        Add(read, lookup.LeasedColdTiers(read, IndexLedgerTier.Names | IndexLedgerTier.Children));
                }
            }
        }
        return cold;
    }

    /// <summary>SQL Server databases in <paramref name="args"/> that currently have cold tiers needed to answer the request.
    /// One- and two-part paths need Names; three-part paths with <c>details</c> (SQL preview drawers) also need Children.</summary>
    public static Dictionary<string, IndexLedgerTier> RequiredSqlColdTiers(IndexLookup? lookup, LanguageLookupArgs args)
    {
        var cold = new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal);
        if (lookup is null || args.Requests is null) return cold;
        using var _ = lookup.LeaseScope();
        void Add(DatabaseIndex read, IndexLedgerTier tiers)
        {
            if (tiers == IndexLedgerTier.None) return;
            cold[read.Key] = cold.TryGetValue(read.Key, out var existing) ? existing | tiers : tiers;
        }
        foreach (var request in args.Requests)
        {
            if (request is null || request.Mode == "jump" || request.Path.Count == 0) continue;
            var db = lookup.Database(request.Path[0]);
            if (db.Held is not { } read) continue;
            if (request.Path.Count < 3)
            {
                Add(read, ObjectSearchService.ColdTiers(read, IndexLedgerTier.Names));
            }
            else
            {
                var (_, stubOnly) = read.SnapshotTable();
                if (stubOnly)
                {
                    var needed = request.Details == true && !read.ChildrenLeftOut
                        ? IndexLedgerTier.Names | IndexLedgerTier.Children
                        : IndexLedgerTier.Names;
                    Add(read, ObjectSearchService.ColdTiers(read, needed));
                }
                else if (request.Details == true && !read.ChildrenLeftOut)
                {
                    var schema = request.Path[1];
                    var matches = lookup.Objects(db.Database, schema, request.Path[2]).Value;
                    if (schema == "*" && matches.Count == 0) matches = lookup.Objects(db.Database, null, request.Path[2]).Value;
                    if (matches.Count > 0) Add(read, ObjectSearchService.ColdTiers(read, IndexLedgerTier.Children));
                    if (matches is [{ Kind: "synonym" } synonym])
                    {
                        lookup.ResolveSynonym(synonym, out var target);
                        if (target?.Held is { } owner && !owner.ChildrenLeftOut)
                            Add(owner, ObjectSearchService.ColdTiers(owner, IndexLedgerTier.Names | IndexLedgerTier.Children));
                    }
                }
            }
        }
        return cold;
    }

    /// <summary>Answers every request from one snapshot of a BigQuery connection's index.</summary>
    public static LanguageLookupResult Answer(BigQueryLookup lookup, LanguageLookupArgs args, IReadOnlySet<string>? loadingUnits = null)
    {
        Validate(args);
        using var _ = lookup.LeaseScope();
        var left = EditorLookupLimits.TotalItems;
        var bytesLeft = EditorLookupLimits.TotalBytes - 64;
        var reserveForLater = 0;
        for (var i = 1; i < args.Requests.Count; i++) reserveForLater += ReserveBytes(args.Requests[i]);
        var answers = new List<LanguageLookupAnswer>(args.Requests.Count);
        for (var i = 0; i < args.Requests.Count; i++)
        {
            if (i > 0) reserveForLater -= ReserveBytes(args.Requests[i]);
            answers.Add(One(lookup, args.Requests[i], ref left, ref bytesLeft, reserveForLater, loadingUnits));
        }
        return new(lookup.Index, answers);
    }

    /// <summary>Answers every request from one snapshot of a SQL Server connection's Search Objects index (in-process RAM read).</summary>
    public static LanguageLookupResult Answer(IndexLookup? lookup, LanguageLookupArgs args, IReadOnlySet<string>? loadingUnits = null)
    {
        Validate(args);
        if (lookup is null)
            return new("none", [.. args.Requests.Select(request => new LanguageLookupAnswer("absent", [.. request.Path], [], false))]);
        using var _ = lookup.LeaseScope();
        var left = EditorLookupLimits.TotalItems;
        var bytesLeft = EditorLookupLimits.TotalBytes - 64;
        var reserveForLater = 0;
        for (var i = 1; i < args.Requests.Count; i++) reserveForLater += ReserveBytes(args.Requests[i]);
        var answers = new List<LanguageLookupAnswer>(args.Requests.Count);
        for (var i = 0; i < args.Requests.Count; i++)
        {
            if (i > 0) reserveForLater -= ReserveBytes(args.Requests[i]);
            answers.Add(OneSql(lookup, args.Requests[i], ref left, ref bytesLeft, reserveForLater, loadingUnits));
        }
        return new(lookup.IndexState, answers);
    }

    private const int SqlSummaryDetailChars = 512;
    private static string ClipDetail(string text) => text.Length <= SqlSummaryDetailChars ? text : text[..(SqlSummaryDetailChars - 1)] + "…";

    private static LanguageLookupAnswer OneSql(IndexLookup lookup, LanguageLookupPath request, ref int left, ref int bytesLeft, int reserveForLater, IReadOnlySet<string>? loadingUnits)
    {
        var path = request.Path;
        var prefix = request.Prefix ?? "";
        var exact = request.Exact == true;
        var limit = Math.Min(request.Limit ?? EditorLookupLimits.DefaultItems, left);
        bool IsLoading(LookupDatabase db, bool needChildren) =>
            db.Held is { } read && loadingUnits is not null && loadingUnits.Contains(read.Key)
            && (db.NamesCold || (needChildren && db.ChildrenCold));
        bool Keeps(string name) => exact ? string.Equals(name, prefix, StringComparison.OrdinalIgnoreCase) : name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        (List<LanguageLookupItem> Items, bool Truncated) Take(IEnumerable<LanguageLookupItem> items, ref int remaining, ref int remainingBytes, int overheadBytes)
        {
            var available = Math.Max(0, remainingBytes - reserveForLater - overheadBytes);
            var spentOnItems = 0;
            var list = new List<LanguageLookupItem>();
            var truncated = false;
            foreach (var item in items)
            {
                if (list.Count >= limit) { truncated = true; break; }
                var itemBytes = ItemBytes(item);
                if (itemBytes > available) { truncated = true; break; }
                available -= itemBytes;
                spentOnItems += itemBytes;
                list.Add(item);
            }
            remainingBytes = Math.Max(0, remainingBytes - overheadBytes - spentOnItems);
            remaining -= list.Count;
            return (list, truncated);
        }
        switch (path.Count)
        {
            case 0:
            {
                var names = lookup.Databases().Where(Keeps);
                var (items, truncated) = Take(names.Select(name =>
                {
                    var db = lookup.Database(name);
                    return new LanguageLookupItem(name, "database", Partial: db.State == LookupState.Partial ? true : null);
                }), ref left, ref bytesLeft, AnswerOverheadBytes([], null));
                return new(lookup.IndexState == "building" ? "building" : "ready", [], items, truncated);
            }
            case 1:
            {
                var db = lookup.Database(path[0]);
                var resolvedPath = new List<string> { db.Database };
                if (db.State is LookupState.Absent or LookupState.Skipped)
                {
                    bytesLeft = Math.Max(0, bytesLeft - AnswerOverheadBytes(resolvedPath, db.Skip?.Code));
                    return new(State(db.State), resolvedPath, [], false, Skip: db.Skip?.Code);
                }
                var schemas = lookup.Schemas(db.Database).Where(Keeps);
                var (items, truncated) = Take(schemas.Select(schema => new LanguageLookupItem(schema, "schema")), ref left, ref bytesLeft, AnswerOverheadBytes(resolvedPath, db.Skip?.Code));
                return new(IsLoading(db, needChildren: false) ? "loading" : State(db.State), resolvedPath, items, truncated, Skip: db.Skip?.Code);
            }
            case 2:
            {
                var db = lookup.Database(path[0]);
                var resolvedPath = new List<string> { db.Database, path[1] };
                if (db.State is LookupState.Absent or LookupState.Skipped)
                {
                    bytesLeft = Math.Max(0, bytesLeft - AnswerOverheadBytes(resolvedPath, db.Skip?.Code));
                    return new(State(db.State), resolvedPath, [], false, Skip: db.Skip?.Code);
                }
                var objects = lookup.ObjectsInSchema(db.Database, path[1]).Where(entry => Keeps(entry.Name));
                var (items, truncated) = Take(objects.Select(entry => new LanguageLookupItem(entry.Name, entry.Kind, entry.Subtype,
                    Partial: db.Gaps.HasFlag(LookupGaps.ChildrenLeftOut) ? true : null)), ref left, ref bytesLeft, AnswerOverheadBytes(resolvedPath, db.Skip?.Code));
                return new(IsLoading(db, needChildren: false) ? "loading" : State(db.State), resolvedPath, items, truncated, Skip: db.Skip?.Code);
            }
            default:
            {
                var summary = path[1] == "*"
                    ? lookup.ObjectSummary(path[0], "*", path[2]) ?? lookup.ObjectSummary(path[0], null, path[2])
                    : lookup.ObjectSummary(path[0], path[1], path[2]);
                if (summary is null)
                {
                    var db = lookup.Database(path[0]);
                    var earlyPath = new List<string> { db.Database, path[1] };
                    bytesLeft = Math.Max(0, bytesLeft - AnswerOverheadBytes(earlyPath, db.Skip?.Code));
                    return new(IsLoading(db, needChildren: false) ? "loading" : State(db.State), earlyPath, [], false, Skip: db.Skip?.Code);
                }
                var entry = summary.Object;
                // Preserve the synonym's own request path and identity. Only its column list
                // comes from the base, subject to the same visibility and truncation checks.
                LookupDatabase? target = null;
                if (request.Details == true && summary.SingleMatch && entry.Kind == "synonym"
                    && lookup.ResolveSynonym(entry, out target) is { } owner)
                    summary = summary with { Columns = lookup.Columns(owner) };
                var resolvedSchema = entry.Schema is { Length: > 0 } s ? s : path[1];
                var resolvedPath = new List<string> { summary.Database.Database, resolvedSchema, entry.Name };
                var detailed = !summary.Database.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)
                    && (target is null || !target.NamesCold && !target.ChildrenCold && !target.Gaps.HasFlag(LookupGaps.ChildrenLeftOut));
                var signature = SqlSignature(summary);
                // Show the existing HIDDEN and COLUMN_SET markers, but do not treat an unmarked
                // column as visible unless the complete object has both catalog facts for each column.
                var visibility = detailed && string.IsNullOrEmpty(prefix) && summary.Columns.Count > 0 &&
                    summary.Columns.All(c => c.Type is { Hidden: not null, ColumnSet: not null });
                // Objects applied the catalog's case rule (including Turkish I), and Resolve only falls back
                // to a unique database name. Neither a best-effort pick nor unknown case is proof for an edit.
                var changedCase = path[0] != resolvedPath[0] || path[1] != "*" && path[1] != resolvedSchema || path[2] != entry.Name;
                var echo = changedCase && summary.SingleMatch && entry.Schema is { Length: > 0 }
                    && summary.Database is { CaseSensitive: false, NamesCold: false, State: LookupState.Ready or LookupState.Partial };
                var shown = new LanguageLookupObject(entry.Name, entry.Kind, entry.Subtype, detailed,
                    Signature: signature is null ? null : ClipDetail(signature), Modified: entry.Table.Modified(entry.At),
                    Ambiguous: summary.Ambiguous ? true : null, StarVisibilityKnown: visibility ? true : null,
                    RequestPath: echo ? [.. path] : null);
                var answerState = IsLoading(summary.Database, needChildren: request.Details == true)
                    || target is not null && IsLoading(target, needChildren: true) ? "loading" : State(summary.Database.State);
                var baseOverhead = AnswerOverheadBytes(resolvedPath, summary.Database.Skip?.Code);
                var availableForObject = Math.Max(0, bytesLeft - reserveForLater - baseOverhead);
                if (ObjectBytes(shown) > availableForObject)
                {
                    bytesLeft = Math.Max(0, bytesLeft - baseOverhead);
                    return new(answerState, resolvedPath, [], true, null, summary.Database.Skip?.Code);
                }
                var (items, truncated) = Take(SqlSummaryItems(summary).Where(item => string.IsNullOrEmpty(prefix) || Keeps(item.Name)),
                    ref left, ref bytesLeft, baseOverhead + ObjectBytes(shown));
                return new(answerState, resolvedPath, items, truncated, shown, summary.Database.Skip?.Code);
            }
        }
    }

    private static string? SqlSignature(LookupObjectSummary summary)
    {
        if (summary.Object.Kind is not ("procedure" or "function")) return null;
        var parts = summary.Parameters.Take(24).Select(parameter =>
        {
            var type = parameter.Type?.TypeText;
            var flags = parameter.Type?.Flags ?? TypedFlags.None;
            var suffix = (flags & TypedFlags.Output) != 0 ? " OUTPUT" : (flags & TypedFlags.ReadOnly) != 0 ? " READONLY" : "";
            return type is null ? parameter.Name : $"{parameter.Name} {type}{suffix}";
        }).ToList();
        var more = summary.Parameters.Count > 24 ? ", …" : "";
        var ret = summary.Object.Type?.TypeText is { Length: > 0 } returnType ? $" RETURNS {returnType}" : "";
        return parts.Count == 0 && ret.Length == 0 ? null : $"({string.Join(", ", parts)}{more}){ret}";
    }

    private static IEnumerable<LanguageLookupItem> SqlSummaryItems(LookupObjectSummary summary)
    {
        var comparer = summary.Database.CaseSensitive == true ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;
        var pkColumnIds = new HashSet<short>();
        var ukColumnIds = new HashSet<short>();
        var pkColumns = new HashSet<string>(comparer);
        var ukColumns = new HashSet<string>(comparer);
        var fkColumns = new HashSet<string>(comparer);
        foreach (var index in summary.Indexes)
        {
            if (index.Kind == "key" && index.Subtype == "primary")
            {
                foreach (var keyCol in index.Columns)
                {
                    if (keyCol.Included) continue;
                    if (keyCol.ColumnId > 0) pkColumnIds.Add(keyCol.ColumnId);
                    else if (keyCol.Name is { Length: > 0 }) pkColumns.Add(keyCol.Name);
                }
            }
            else if (index.Kind == "key" && index.Subtype == "unique")
            {
                foreach (var keyCol in index.Columns)
                {
                    if (keyCol.Included) continue;
                    if (keyCol.ColumnId > 0) ukColumnIds.Add(keyCol.ColumnId);
                    else if (keyCol.Name is { Length: > 0 }) ukColumns.Add(keyCol.Name);
                }
            }
        }
        foreach (var fk in summary.ForeignKeys)
            foreach (var (column, _) in fk.Pairs) if (column is { Length: > 0 }) fkColumns.Add(column);

        foreach (var column in summary.Columns)
        {
            var markers = new List<string>();
            if ((column.Ordinal > 0 && pkColumnIds.Contains(column.Ordinal)) || pkColumns.Contains(column.Name)) markers.Add("PK");
            if ((column.Ordinal > 0 && ukColumnIds.Contains(column.Ordinal)) || ukColumns.Contains(column.Name)) markers.Add("UK");
            if (fkColumns.Contains(column.Name)) markers.Add("FK");
            var flags = column.Type?.Flags ?? TypedFlags.None;
            if ((flags & TypedFlags.Identity) != 0) markers.Add("IDENTITY");
            if ((flags & TypedFlags.Computed) != 0) markers.Add("COMPUTED");
            if ((flags & TypedFlags.Default) != 0) markers.Add("DEFAULT");
            if ((flags & TypedFlags.Hidden) != 0) markers.Add("HIDDEN");
            if ((flags & TypedFlags.ColumnSet) != 0) markers.Add("COLUMN_SET");
            yield return new LanguageLookupItem(
                column.Name, "column", column.Entry.Subtype,
                Type: column.Type?.TypeText,
                Nullable: column.Type?.SqlNullable,
                Detail: markers.Count > 0 ? ClipDetail(string.Join(" · ", markers)) : null);
        }
        foreach (var parameter in summary.Parameters)
        {
            var markers = new List<string>();
            var flags = parameter.Type?.Flags ?? TypedFlags.None;
            if ((flags & TypedFlags.Output) != 0) markers.Add("OUTPUT");
            if ((flags & TypedFlags.ReadOnly) != 0) markers.Add("READONLY");
            if ((flags & TypedFlags.Default) != 0) markers.Add("DEFAULT");
            yield return new LanguageLookupItem(
                parameter.Name, "parameter", parameter.Entry.Subtype,
                Type: parameter.Type?.TypeText,
                Detail: markers.Count > 0 ? ClipDetail(string.Join(" · ", markers)) : null);
        }
        foreach (var index in summary.Indexes)
        {
            var keys = index.Columns.Where(c => !c.Included && c.Name is { Length: > 0 }).Select(c => c.Descending ? c.Name + " DESC" : c.Name!).ToList();
            var included = index.Columns.Where(c => c.Included && c.Name is { Length: > 0 }).Select(c => c.Name!).ToList();
            var text = keys.Count > 0 ? "(" + string.Join(", ", keys) + ")" : "";
            if (included.Count > 0) text += (text.Length > 0 ? " " : "") + "INCLUDE (" + string.Join(", ", included) + ")";
            yield return new LanguageLookupItem(index.Entry.Name, index.Kind, index.Subtype, Detail: text.Length > 0 ? ClipDetail(text) : null);
        }
        foreach (var fk in summary.ForeignKeys)
        {
            var cols = fk.Pairs.Select(p => p.Column).Where(n => n is { Length: > 0 }).ToList();
            var refs = fk.Pairs.Select(p => p.ReferencedColumn).Where(n => n is { Length: > 0 }).ToList();
            var target = fk.Referenced is { } r ? (r.Schema is { Length: > 0 } s ? $"{s}.{r.Name}" : r.Name) : "?";
            var detail = $"({string.Join(", ", cols)}) → {target}" + (refs.Count > 0 ? $"({string.Join(", ", refs)})" : "");
            yield return new LanguageLookupItem(fk.Entry.Name, "foreignKey", "outgoing", Detail: ClipDetail(detail));
        }
        foreach (var fk in summary.ReferencedBy)
        {
            var cols = fk.Pairs.Select(p => p.Column).Where(n => n is { Length: > 0 }).ToList();
            var refs = fk.Pairs.Select(p => p.ReferencedColumn).Where(n => n is { Length: > 0 }).ToList();
            var source = fk.Table.Schema is { Length: > 0 } s ? $"{s}.{fk.Table.Name}" : fk.Table.Name;
            var detail = $"{source}({string.Join(", ", cols)}) → ({string.Join(", ", refs)})";
            yield return new LanguageLookupItem(fk.Entry.Name, "foreignKey", "incoming", Detail: ClipDetail(detail));
        }
    }

    private static string State(LookupState state) => state switch
    {
        LookupState.Ready => "ready", LookupState.Partial => "partial", LookupState.Building => "building", LookupState.Skipped => "skipped", _ => "absent"
    };

    private static LanguageLookupAnswer One(BigQueryLookup lookup, LanguageLookupPath request, ref int left, ref int bytesLeft, int reserveForLater, IReadOnlySet<string>? loadingUnits)
    {
        var path = request.Path;
        var prefix = request.Prefix ?? "";
        var exact = request.Exact == true;
        var limit = Math.Min(request.Limit ?? EditorLookupLimits.DefaultItems, left);
        bool IsLoading(BigQueryLookupDataset dataset, IndexLedgerTier needed) =>
            dataset.Held is { } read && loadingUnits is not null && loadingUnits.Contains(read.Key)
            && lookup.LeasedColdTiers(read, needed) != IndexLedgerTier.None;
        bool Keeps(string name) => exact ? string.Equals(name, prefix, StringComparison.OrdinalIgnoreCase) : name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        // Names that tell case apart keep the one an exact request resolves to: the exact spelling, else the only one that differs in case.
        static IEnumerable<string> Resolved(IEnumerable<string> names, string name)
        {
            var close = names.Where(known => string.Equals(known, name, StringComparison.OrdinalIgnoreCase)).ToList();
            return close.Contains(name, StringComparer.Ordinal) ? [name] : close.Count == 1 ? close : [];
        }
        (List<LanguageLookupItem> Items, bool Truncated) Take(IEnumerable<LanguageLookupItem> items, ref int remaining, ref int remainingBytes, int overheadBytes)
        {
            var available = Math.Max(0, remainingBytes - reserveForLater - overheadBytes);
            var spentOnItems = 0;
            var list = new List<LanguageLookupItem>();
            var truncated = false;
            foreach (var item in items)
            {
                if (list.Count >= limit) { truncated = true; break; }
                var itemBytes = ItemBytes(item);
                if (itemBytes > available) { truncated = true; break; }
                available -= itemBytes;
                spentOnItems += itemBytes;
                list.Add(item);
            }
            remainingBytes = Math.Max(0, remainingBytes - overheadBytes - spentOnItems);
            remaining -= list.Count;
            return (list, truncated);
        }
        if (request.Mode == "jump")
        {
            var jumpLimit = Math.Min(request.Limit ?? JumpLookupLimits.Items, left);
            if (jumpLimit <= 0)
            {
                bytesLeft = Math.Max(0, bytesLeft - AnswerOverheadBytes([], null));
                return new(lookup.Index == "none" ? "absent" : "ready", [], [], lookup.HasAnyHeldObject());
            }
            var details = request.Details == true;
            var hits = lookup.JumpObjects(prefix.Trim(), request.Dataset, jumpLimit, out var jumpTruncated);
            var anyColdDetails = false;
            var (items, truncated) = Take(hits.Select(hit =>
            {
                var entry = hit.Entry;
                var facts = lookup.FactsOf(entry);
                var ds = lookup.Dataset(hit.Project, hit.Dataset);
                var overlay = lookup.OverlayFor(hit.Project, hit.Dataset, entry.Name, entry, facts);
                if (overlay is not null)
                {
                    var d = overlay.Detail;
                    return new LanguageLookupItem(entry.Name, overlay.Kind, overlay.Subtype ?? entry.Subtype, Detail: d.Signature,
                        Description: details ? d.Description : null, Shards: lookup.ShardsOf(entry),
                        Tier: hit.Tier, NamesOnly: hit.NamesOnly ? true : null,
                        Partial: d.ColumnsCut ? true : null,
                        Rows: SafeCount(d.Rows), Bytes: SafeCount(d.Bytes),
                        Partitioning: d.Partitioning, Clustering: d.Clustering,
                        Recent: hit.Recent ? true : null, Project: hit.Project, Dataset: hit.Dataset,
                        RequirePartitionFilter: d.RequirePartitionFilter ? true : null);
                }
                var childCold = entry.Table.ChildrenCold;
                if (details && childCold) anyColdDetails = true;
                return new LanguageLookupItem(entry.Name, entry.Kind, entry.Subtype, Detail: facts?.Signature,
                    Description: details && !childCold ? lookup.DescriptionOf(entry) : null, Shards: lookup.ShardsOf(entry),
                    Tier: hit.Tier, NamesOnly: hit.NamesOnly ? true : null,
                    Partial: !IsDetailed(lookup, ds, entry, facts) || facts?.ColumnsCut == true || (details && childCold) ? true : null,
                    Rows: SafeCount(facts?.Rows), Bytes: SafeCount(facts?.Bytes),
                    Partitioning: facts?.Partitioning, Clustering: facts?.Clustering,
                    Recent: hit.Recent ? true : null, Project: hit.Project, Dataset: hit.Dataset,
                    RequirePartitionFilter: facts?.RequirePartitionFilter == true ? true : null);
            }), ref left, ref bytesLeft, AnswerOverheadBytes([], null));
            return new(lookup.Index == "none" ? "absent" : anyColdDetails ? "partial" : "ready", [], items, truncated || jumpTruncated);
        }
        switch (path.Count)
        {
            case 0:
            {
                var names = exact ? Resolved(lookup.Projects, prefix) : lookup.Projects.Where(Keeps);
                var (items, truncated) = Take(names.Select(name => new LanguageLookupItem(name, "bqProject", Detail: lookup.NamesOnly(name) ? "names" : null,
                    Tier: lookup.ProjectTier(name), NamesOnly: lookup.NamesOnly(name) ? true : null,
                    Partial: lookup.ProjectState(name) == LookupState.Partial ? true : null,
                    Recent: lookup.IsRecent(name) ? true : null, Indexing: lookup.Wave3Pending(name) ? true : null)), ref left, ref bytesLeft, AnswerOverheadBytes([], null));
                return new("ready", [], items, truncated);
            }
            case 1:
            {
                var project = lookup.Project(path[0]);
                if (project is null)
                {
                    bytesLeft = Math.Max(0, bytesLeft - AnswerOverheadBytes(path, null));
                    return new("absent", [.. path], [], false);
                }
                var datasets = lookup.Datasets(project);
                var names = exact ? Resolved(datasets, prefix) : datasets.Where(Keeps);
                var resolvedPath = new List<string> { project };
                var (items, truncated) = Take(names.Select(name => new LanguageLookupItem(name, "bqDataset",
                    Partial: lookup.Dataset(project, name).State == LookupState.Partial ? true : null)), ref left, ref bytesLeft, AnswerOverheadBytes(resolvedPath, null));
                return new(State(lookup.ProjectState(project)), resolvedPath, items, truncated);
            }
            case 2:
            {
                var details = request.Details == true;
                var needed = details ? IndexLedgerTier.Names | IndexLedgerTier.Children : IndexLedgerTier.Names;
                var dataset = lookup.LeaseDataset(lookup.Dataset(path[0], path[1]), needed);
                var namesCold = dataset.Held is { } heldRead && lookup.LeasedColdTiers(heldRead, IndexLedgerTier.Names) != IndexLedgerTier.None;
                var resolved = dataset.State == LookupState.Absent && lookup.Project(path[0]) is null ? [.. path] : new List<string> { dataset.Project, dataset.Dataset };
                var objectList = namesCold
                    ? new List<LookupObject>()
                    : exact
                        ? (lookup.Object(dataset, prefix) is { } one ? [one] : new List<LookupObject>())
                        : lookup.Objects(dataset).Where(entry => Keeps(entry.Name)).OrderBy(entry => entry.Name, StringComparer.OrdinalIgnoreCase).ThenBy(entry => entry.Name, StringComparer.Ordinal).ToList();
                var seenNames = new HashSet<string>(objectList.Select(e => e.Name), StringComparer.Ordinal);
                var exactOverlayHit = false;
                var mapped = new List<LanguageLookupItem>(objectList.Count);
                foreach (var entry in objectList)
                {
                    var facts = lookup.FactsOf(entry);
                    var overlay = lookup.OverlayFor(dataset.Project, dataset.Dataset, entry.Name, entry, facts);
                    if (overlay is not null)
                    {
                        if (exact) exactOverlayHit = true;
                        var d = overlay.Detail;
                        mapped.Add(new LanguageLookupItem(entry.Name, overlay.Kind, overlay.Subtype ?? entry.Subtype, Detail: d.Signature,
                            Description: details ? d.Description : null, Shards: lookup.ShardsOf(entry),
                            Partial: d.ColumnsCut ? true : null,
                            Rows: SafeCount(d.Rows), Bytes: SafeCount(d.Bytes),
                            Partitioning: d.Partitioning, Clustering: d.Clustering,
                            RequirePartitionFilter: d.RequirePartitionFilter ? true : null));
                    }
                    else
                    {
                        mapped.Add(new LanguageLookupItem(entry.Name, entry.Kind, entry.Subtype, Detail: facts?.Signature,
                            Description: details ? lookup.DescriptionOf(entry) : null, Shards: lookup.ShardsOf(entry),
                            Partial: !IsDetailed(lookup, dataset, entry, facts) || facts?.ColumnsCut == true ? true : null,
                            Rows: SafeCount(facts?.Rows), Bytes: SafeCount(facts?.Bytes),
                            Partitioning: facts?.Partitioning, Clustering: facts?.Clustering,
                            RequirePartitionFilter: facts?.RequirePartitionFilter == true ? true : null));
                    }
                }
                IEnumerable<LanguageLookupItem> unlisted;
                if (namesCold)
                {
                    // Do not expose unlisted overlay objects before Names loads to compare Created/DetailFetch against held entries.
                    unlisted = [];
                }
                else if (exact)
                {
                    if (objectList.Count > 0)
                    {
                        unlisted = [];
                    }
                    else
                    {
                        PendingBigQueryObject? exactMatch = null;
                        PendingBigQueryObject? ciMatch = null;
                        var ciMatches = 0;
                        foreach (var item in lookup.UnlistedOverlayObjects(dataset.Project, dataset.Dataset, seenNames))
                        {
                            if (string.Equals(item.Name, prefix, StringComparison.Ordinal)) { exactMatch = item; break; }
                            if (string.Equals(item.Name, prefix, StringComparison.OrdinalIgnoreCase)) { ciMatch = item; ciMatches++; }
                        }
                        var chosen = exactMatch ?? (ciMatches == 1 ? ciMatch : null);
                        if (chosen is { } c)
                        {
                            exactOverlayHit = true;
                            unlisted = [new LanguageLookupItem(c.Name, c.Kind, c.Subtype, Detail: c.Detail.Signature,
                                Description: details ? c.Detail.Description : null,
                                Partial: c.Detail.ColumnsCut ? true : null,
                                Rows: SafeCount(c.Detail.Rows), Bytes: SafeCount(c.Detail.Bytes),
                                Partitioning: c.Detail.Partitioning, Clustering: c.Detail.Clustering,
                                RequirePartitionFilter: c.Detail.RequirePartitionFilter ? true : null)];
                        }
                        else
                        {
                            unlisted = [];
                        }
                    }
                }
                else
                {
                    unlisted = lookup.UnlistedOverlayObjects(dataset.Project, dataset.Dataset, seenNames)
                        .Where(item => Keeps(item.Name))
                        .Select(item =>
                        {
                            var d = item.Detail;
                            return new LanguageLookupItem(item.Name, item.Kind, item.Subtype, Detail: d.Signature,
                                Description: details ? d.Description : null,
                                Partial: d.ColumnsCut ? true : null,
                                Rows: SafeCount(d.Rows), Bytes: SafeCount(d.Bytes),
                                Partitioning: d.Partitioning, Clustering: d.Clustering,
                                RequirePartitionFilter: d.RequirePartitionFilter ? true : null);
                        });
                }
                if (!namesCold && !exact && lookup.ShortLivedTables(dataset.Project, dataset.Dataset) is { Count: > 0 } shortLived)
                {
                    // Short-lived tables made in this connection's query tabs, names only, after what the index holds, which wins by name.
                    var pending = unlisted.ToList();
                    var taken = new HashSet<string>(seenNames.Concat(pending.Select(item => item.Name)), StringComparer.Ordinal);
                    unlisted = pending.Concat(shortLived.Where(table => Keeps(table.Name) && !taken.Contains(table.Name))
                        .OrderBy(table => table.Name, StringComparer.OrdinalIgnoreCase).ThenBy(table => table.Name, StringComparer.Ordinal)
                        .Select(table => new LanguageLookupItem(table.Name, table.Kind, table.Subtype, Partial: true)));
                }
                var (items, truncated) = Take(mapped.Concat(unlisted), ref left, ref bytesLeft, AnswerOverheadBytes(resolved, dataset.Skip?.Code));
                var case2State = !namesCold && exactOverlayHit
                    ? State(lookup.DatasetStateWithoutChildrenCold(dataset))
                    : IsLoading(dataset, needed) ? "loading" : State(dataset.State);
                return new(case2State, resolved, items, truncated, Skip: dataset.Skip?.Code);
            }
            default:
            {
                var dataset = lookup.LeaseDataset(lookup.Dataset(path[0], path[1]), IndexLedgerTier.Names | IndexLedgerTier.Children);
                var namesCold = dataset.Held is { } heldRead && lookup.LeasedColdTiers(heldRead, IndexLedgerTier.Names) != IndexLedgerTier.None;
                var owner = namesCold ? null : lookup.Object(dataset, path[2]);
                var heldFacts = owner is { } heldEntry ? lookup.FactsOf(heldEntry) : null;
                // On a stub-only dataset (Names cold), wait for Names before comparing overlay Created/DetailFetch against held facts.
                var overlay = namesCold ? null : lookup.OverlayFor(dataset.Project, dataset.Dataset, owner?.Name ?? path[2], owner, heldFacts);
                if (owner is null && overlay is null)
                {
                    var earlyPath = lookup.Project(path[0]) is null ? [.. path] : new List<string> { dataset.Project, dataset.Dataset };
                    bytesLeft = Math.Max(0, bytesLeft - AnswerOverheadBytes(earlyPath, dataset.Skip?.Code));
                    if (IsLoading(dataset, IndexLedgerTier.Names))
                        return new("loading", earlyPath, [], false, Skip: dataset.Skip?.Code);
                    // A dataset populated only by individual JIT-hydrated objects has no full listing, so any other object is absent.
                    var missingState = lookup.IsHydratedOnly(dataset.Project, dataset.Dataset) ? LookupState.Absent : dataset.State;
                    return new(State(missingState), earlyPath, [], false, Skip: dataset.Skip?.Code);
                }
                var details = request.Details == true;
                if (overlay is not null)
                {
                    var d = overlay.Detail;
                    var resolvedName = owner?.Name ?? overlay.Name;
                    var overlayMod = d.Modified is { } modMs ? DateTimeOffset.FromUnixTimeMilliseconds(modMs).UtcDateTime
                        : (owner is { } owm ? owm.Table.Modified(owm.At) : null);
                    var shownOverlay = new LanguageLookupObject(resolvedName, overlay.Kind, overlay.Subtype ?? owner?.Subtype, Detailed: true,
                        SafeCount(d.Rows), SafeCount(d.Bytes), d.Partitioning, d.Clustering, d.Signature,
                        owner is { } ow ? lookup.ShardsOf(ow) : null, d.ColumnsCut ? true : null,
                        overlayMod, d.Description, d.RequirePartitionFilter ? true : null);
                    var resolvedOverlayPath = new List<string> { dataset.Project, dataset.Dataset, resolvedName };
                    var overlayState = State(lookup.DatasetStateWithoutChildrenCold(dataset));
                    var overlayOverhead = AnswerOverheadBytes(resolvedOverlayPath, dataset.Skip?.Code);
                    var availOverlay = Math.Max(0, bytesLeft - reserveForLater - overlayOverhead);
                    if (ObjectBytes(shownOverlay) > availOverlay)
                    {
                        bytesLeft = Math.Max(0, bytesLeft - overlayOverhead);
                        return new(overlayState, resolvedOverlayPath, [], true, null, dataset.Skip?.Code);
                    }
                    var overlayCols = d.Columns.Where(c => Keeps(c.Path))
                        .Select(c => new LanguageLookupItem(c.Path, "bqColumn", Type: c.Type, Nullable: c.Nullable,
                            Description: details ? c.Description : null));
                    var (overlayItems, overlayTruncated) = Take(overlayCols, ref left, ref bytesLeft, overlayOverhead + ObjectBytes(shownOverlay));
                    return new(overlayState, resolvedOverlayPath, overlayItems, overlayTruncated, shownOverlay, dataset.Skip?.Code);
                }
                var entry = owner!.Value;
                var facts = heldFacts;
                var detailed = IsDetailed(lookup, dataset, entry, facts);
                var shown = new LanguageLookupObject(entry.Name, entry.Kind, entry.Subtype, detailed, SafeCount(facts?.Rows), SafeCount(facts?.Bytes), facts?.Partitioning, facts?.Clustering,
                    facts?.Signature, lookup.ShardsOf(entry), facts?.ColumnsCut == true ? true : null, entry.Table.Modified(entry.At), lookup.DescriptionOf(entry),
                    facts?.RequirePartitionFilter == true ? true : null);
                var needChildren = details || entry.Kind is not ("bqRoutine" or "bqModel");
                var answerState = IsLoading(dataset, needChildren ? IndexLedgerTier.Names | IndexLedgerTier.Children : IndexLedgerTier.Names)
                    ? "loading"
                    : State(dataset.State);
                var columns = lookup.Columns(entry).Where(column => Keeps(column.Name));
                var resolvedPath = new List<string> { dataset.Project, dataset.Dataset, entry.Name };
                var baseOverhead = AnswerOverheadBytes(resolvedPath, dataset.Skip?.Code);
                var availableForObject = Math.Max(0, bytesLeft - reserveForLater - baseOverhead);
                if (ObjectBytes(shown) > availableForObject)
                {
                    bytesLeft = Math.Max(0, bytesLeft - baseOverhead);
                    return new(answerState, resolvedPath, [], true, null, dataset.Skip?.Code);
                }
                var (items, truncated) = Take(columns.Select(column => new LanguageLookupItem(column.Name, "bqColumn", column.Entry.Subtype, column.Type?.TypeName,
                    column.Type is { } type ? (type.Flags & TypedFlags.Nullable) != 0 : null, Description: details ? lookup.DescriptionOf(column) : null)),
                    ref left, ref bytesLeft, baseOverhead + ObjectBytes(shown));
                return new(answerState, resolvedPath, items, truncated, shown, dataset.Skip?.Code);
            }
        }
    }

    // Columns the budget left out make the object's details incomplete, whatever its facts say.
    // A model has no columns for the second pass to read: outside a project read by name only, it is as detailed as it gets.
    // Columns left out (or evicted) take a table's detail; a routine's signature and a model's facts have no children and stay.
    private static bool IsDetailed(BigQueryLookup lookup, BigQueryLookupDataset dataset, LookupObject entry, BigQueryObjectFacts? facts) =>
        (facts?.Detailed == true || entry.Kind == "bqModel" && !lookup.NamesOnly(dataset.Project))
            && (entry.Kind is "bqRoutine" or "bqModel" || dataset.Held?.ChildrenLeftOut != true && !entry.Table.ChildrenCold && entry.Table.Count > 0);
}
