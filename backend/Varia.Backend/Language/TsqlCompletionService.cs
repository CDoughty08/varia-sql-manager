using System.Buffers;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>In-process T-SQL completion provider backed by <see cref="TsqlScopeReader"/> (ScriptDom) and
/// <see cref="IndexLookup"/> (Search Objects RAM index). Zero IPC hops, zero SQL queries, full collation fidelity,
/// FK-aware JOIN ON suggestions, cross-DB/cross-schema fuzzy FROM jump, and graceful unindexed fallback.</summary>
internal static class TsqlCompletionService
{
    private const int MaxJumpHits = 50;
    private const int MaxJumpTopLevelScan = 50_000;
    private const int MaxStarDepth = 8;
    private const int MaxAggregateChars = 1_000_000;

    internal sealed class TurkishCaseComparer : IEqualityComparer<string>
    {
        public static readonly TurkishCaseComparer Instance = new();
        public bool Equals(string? x, string? y) => x is null ? y is null : y is not null && TurkishCase.Same(x, y);
        public int GetHashCode(string obj)
        {
            var hash = new HashCode();
            foreach (var ch in obj)
                hash.Add(ch switch { 'i' => 'İ', 'ı' => 'I', _ => char.ToUpperInvariant(ch) });
            return hash.ToHashCode();
        }
    }

    internal static IEqualityComparer<string> CollationComparer(LookupDatabase? db) =>
        db?.CaseSensitive == true ? StringComparer.Ordinal
        : db?.DottedI == true ? TurkishCaseComparer.Instance
        : StringComparer.OrdinalIgnoreCase;

    internal static bool IsConfirmedTableVariable(LocalTable tv, IndexLookup? lookup, string? activeDb)
    {
        if (tv.TableTypeRef is null) return true;
        if (lookup is null) return false;
        return ResolveCatalogObject(lookup, tv.TableTypeRef.Database ?? activeDb, tv.TableTypeRef.Schema, tv.TableTypeRef.Name, TableTypeKinds, out _) is not null;
    }

    internal sealed record ResolvedColumn(
        string Name,
        string? TypeText,
        bool? Nullable,
        string? Markers = null,
        string? ForeignKeyTarget = null);

    /// <summary>Collects the database names whose lookup arrays <paramref name="ctx"/> may touch, so the caller can reserve
    /// <see cref="TableLookup.BytesFor(int, int, int)"/> up front before acquiring any index gate or lease.</summary>
    internal static HashSet<string> TouchedDatabases(TsqlCompletionContext ctx) =>
        new(TouchedTiers(ctx).Keys, StringComparer.OrdinalIgnoreCase);

    /// <summary>Names the databases <paramref name="ctx"/> touches and which tier each needs: <see cref="IndexLedgerTier.Names"/>
    /// for object/schema lists and type confirmations, or <see cref="IndexLedgerTier.Names"/> | <see cref="IndexLedgerTier.Children"/>
    /// for columns, parameters, JOIN ON foreign keys, and <c>SELECT *</c> expansion. Cross-database fuzzy FROM jump never loads
    /// other databases, so only explicitly named / active databases appear here.</summary>
    internal static Dictionary<string, IndexLedgerTier> TouchedTiers(TsqlCompletionContext ctx)
    {
        var tiers = new Dictionary<string, IndexLedgerTier>(StringComparer.OrdinalIgnoreCase);
        if (ctx.Site is TsqlSiteKind.None or TsqlSiteKind.StatementStart or TsqlSiteKind.UseDatabase or TsqlSiteKind.DatePart or TsqlSiteKind.SystemGlobal or TsqlSiteKind.AfterFromTable or TsqlSiteKind.ColumnOptions
            or TsqlSiteKind.AlterColumnOptions or TsqlSiteKind.MergeAction or TsqlSiteKind.Keywords)
            return tiers;

        void Add(string? db, IndexLedgerTier tier)
        {
            if (string.IsNullOrEmpty(db)) return;
            tiers[db] = tiers.TryGetValue(db, out var existing) ? existing | tier : tier;
        }
        void AddSource(TsqlSourceRef? src, IndexLedgerTier tier)
        {
            if (src is null) return;
            if (src.ObjectRef is not null) Add(src.ObjectRef.Database ?? ctx.ActiveDatabase, tier);
            if (src.StarSources is not null)
                foreach (var star in src.StarSources) AddSource(star, tier);
        }
        void AddLocalTableSources(IndexLedgerTier tier)
        {
            foreach (var tv in ctx.TableVariables.Values)
            {
                if (tv.TableTypeRef is not null) Add(tv.TableTypeRef.Database ?? ctx.ActiveDatabase, tier);
                if (tv.SelectIntoSources is not null)
                    foreach (var src in tv.SelectIntoSources) AddSource(src, tier);
            }
            foreach (var temp in ctx.TempTables.Values)
            {
                if (temp.TableTypeRef is not null) Add(temp.TableTypeRef.Database ?? ctx.ActiveDatabase, tier);
                if (temp.SelectIntoSources is not null)
                    foreach (var src in temp.SelectIntoSources) AddSource(src, tier);
            }
        }

        const IndexLedgerTier namesAndChildren = IndexLedgerTier.Names | IndexLedgerTier.Children;
        switch (ctx.Site)
        {
            case TsqlSiteKind.CastType:
                Add(ctx.ActiveDatabase, IndexLedgerTier.Names);
                break;

            case TsqlSiteKind.LocalVariable:
                if (ctx.ExecArguments is { } args) Add(args.Procedure.Database ?? ctx.ActiveDatabase, namesAndChildren);
                foreach (var tv in ctx.TableVariables.Values)
                    if (tv.TableTypeRef is not null) Add(tv.TableTypeRef.Database ?? ctx.ActiveDatabase, IndexLedgerTier.Names);
                break;

            case TsqlSiteKind.Object:
                Add(ctx.ActiveDatabase, IndexLedgerTier.Names);
                if (SchemaOnly(ctx.ObjectHint)) break;
                foreach (var tv in ctx.TableVariables.Values)
                    if (tv.TableTypeRef is not null) Add(tv.TableTypeRef.Database ?? ctx.ActiveDatabase, IndexLedgerTier.Names);
                break;

            case TsqlSiteKind.Member:
                if (ctx.MemberIsObjectPosition)
                {
                    if (ctx.QualifierParts.Count == 1)
                    {
                        Add(ctx.ActiveDatabase, IndexLedgerTier.Names);
                        if (!SchemaOnly(ctx.ObjectHint)) Add(ctx.QualifierParts[0], IndexLedgerTier.Names);
                    }
                    else if (ctx.QualifierParts.Count >= 2)
                    {
                        Add(ctx.QualifierParts[0], IndexLedgerTier.Names);
                    }
                }
                else
                {
                    Add(ctx.ActiveDatabase, IndexLedgerTier.Names);
                    foreach (var src in ctx.Sources) AddSource(src, namesAndChildren);
                    foreach (var src in ctx.OuterSources) AddSource(src, namesAndChildren);
                    foreach (var cte in ctx.Ctes)
                        foreach (var star in cte.StarSources) AddSource(star, namesAndChildren);
                    AddLocalTableSources(namesAndChildren);
                }
                break;

            case TsqlSiteKind.InsertColumnList:
                AddSource(ctx.InsertTarget, namesAndChildren);
                break;

            case TsqlSiteKind.JoinCondition:
                AddSource(ctx.JoinRightSource, namesAndChildren);
                foreach (var src in ctx.JoinLeftSources) AddSource(src, namesAndChildren);
                foreach (var src in ctx.Sources) AddSource(src, namesAndChildren);
                foreach (var src in ctx.OuterSources) AddSource(src, namesAndChildren);
                foreach (var cte in ctx.Ctes)
                    foreach (var star in cte.StarSources) AddSource(star, namesAndChildren);
                AddLocalTableSources(namesAndChildren);
                break;

            case TsqlSiteKind.Expression:
                foreach (var src in ctx.Sources) AddSource(src, namesAndChildren);
                foreach (var src in ctx.OuterSources) AddSource(src, namesAndChildren);
                foreach (var cte in ctx.Ctes)
                    foreach (var star in cte.StarSources) AddSource(star, namesAndChildren);
                AddLocalTableSources(namesAndChildren);
                break;
        }
        return tiers;
    }

    internal static LanguageCompletionResult Complete(LanguageRequest request, IndexLookup? lookup, string? defaultDatabase, CancellationToken cancellationToken = default) =>
        Complete(TsqlScopeReader.ReadCompletion(request.Text, request.Position, defaultDatabase, cancellationToken), lookup, cancellationToken);

    internal static LanguageCompletionResult Complete(TsqlCompletionContext ctx, IndexLookup? lookup, CancellationToken cancellationToken = default)
    {
        if (ctx.Site == TsqlSiteKind.None) return new([], false);

        var candidates = new List<Candidate>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var incomplete = false;

        void Add(string label, int kind, string? detail, string? doc, string insertText, string? filterText, string sortKey, int priority = 50, int? insertFormat = 1)
        {
            var dedupKey = kind.ToString() + ":" + label;
            if (!seen.Add(dedupKey)) return;
            var item = new LanguageCompletionItem(
                label,
                kind,
                Bounded(detail, 4096),
                Bounded(doc, 16_384),
                insertText,
                insertFormat,
                new LanguageTextEdit(ctx.ReplacementRange, insertText),
                sortKey,
                Bounded(filterText, 1024));
            candidates.Add(new Candidate(item, priority, filterText ?? label));
        }

        switch (ctx.Site)
        {
            case TsqlSiteKind.StatementStart:
                // After BEGIN, its transaction words (SiteKeywords) follow the statement keywords.
                EmitKeywords(ctx.SiteKeywords is { } beginWords ? [.. TsqlCatalog.StatementStarterKeywords, .. beginWords] : TsqlCatalog.StatementStarterKeywords, Add);
                break;

            case TsqlSiteKind.UseDatabase:
                EmitDatabases(lookup, Add, ref incomplete);
                break;

            case TsqlSiteKind.CastType:
                EmitDataTypes(lookup, ctx.ActiveDatabase, Add, ref incomplete);
                if (ctx.TableType) EmitKeywords(TsqlCatalog.TableTypeKeywords, Add);
                break;

            case TsqlSiteKind.DatePart:
                EmitDateParts(Add);
                break;

            case TsqlSiteKind.SystemGlobal:
                EmitSystemGlobals(Add);
                break;

            case TsqlSiteKind.LocalVariable:
                if (ctx.ExecArguments is { } args && lookup is not null)
                    EmitProcedureParameters(args, ctx.ActiveDatabase, lookup, Add, ref incomplete);
                EmitLocalVariables(ctx, lookup, Add);
                EmitSystemGlobals(Add, basePriority: 70);
                break;

            case TsqlSiteKind.AfterFromTable:
                EmitKeywords(TsqlCatalog.AfterFromTableKeywords, Add);
                if (ctx.StatementMayStart) EmitKeywords([.. TsqlCatalog.StatementStarterKeywords, "END"], Add);
                break;

            case TsqlSiteKind.ColumnOptions:
                EmitKeywords(TsqlCatalog.ColumnOptionKeywords, Add);
                if (ctx.StatementMayStart) EmitKeywords([.. TsqlCatalog.StatementStarterKeywords, "END"], Add);
                break;

            case TsqlSiteKind.AlterColumnOptions:
                EmitKeywords(TsqlCatalog.AlterColumnOptionKeywords, Add);
                if (ctx.StatementMayStart) EmitKeywords([.. TsqlCatalog.StatementStarterKeywords, "END"], Add);
                break;

            case TsqlSiteKind.MergeAction:
                EmitKeywords(TsqlCatalog.MergeActionKeywords, Add);
                break;

            case TsqlSiteKind.Keywords:
                EmitKeywords(ctx.SiteKeywords ?? [], Add);
                break;

            case TsqlSiteKind.InsertColumnList:
                if (ctx.InsertTarget is not null)
                    EmitSourceColumns(ctx.InsertTarget, lookup, ctx.ActiveDatabase, qualify: false, Add, ref incomplete);
                break;

            case TsqlSiteKind.Member:
                EmitMemberCompletions(ctx, lookup, Add, ref incomplete, cancellationToken);
                break;

            case TsqlSiteKind.Object:
                EmitObjectCompletions(ctx, lookup, Add, ref incomplete, cancellationToken);
                // ALTER AUTHORIZATION ON |: the securable classes too.
                if (ctx.SiteKeywords is { } classes) EmitKeywords(classes, Add);
                break;

            case TsqlSiteKind.JoinCondition:
                EmitJoinForeignKeyConditions(ctx, lookup, Add, ref incomplete);
                EmitExpressionCompletions(ctx, lookup, Add, ref incomplete);
                break;

            case TsqlSiteKind.Expression:
                EmitExpressionCompletions(ctx, lookup, Add, ref incomplete);
                if (ctx.SetOperatorsFollow) EmitKeywords(TsqlCatalog.SetOperatorKeywords, Add);
                // SELECT where a subquery may open, keyed ahead of SERVERPROPERTY and the other functions it shares a start with.
                if (ctx.SubqueryMayOpen) Add("SELECT", 14, "Keyword", null, "SELECT", "SELECT", "0000:SELECT", priority: 80);
                // Keyed after the clause keywords: one letter keeps FROM, OVER and ORDER BY first; two letters lift these (the renderer's tier).
                if (ctx.LineKeywords is { } line)
                    for (var i = 0; i < line.Count; i++) Add(line[i], 14, "Keyword", null, line[i], line[i], $"89{i:D2}:{line[i]}", priority: 80);
                if (ctx.StatementMayStart) EmitKeywords(TsqlCatalog.StatementStarterKeywords, Add);
                break;
        }

        var result = FinalizeResult(candidates, ctx.Typed, incomplete);
        if (ctx.NameFollowers is { } followers) result = result with { NameFollowers = followers };
        if (ctx.TypesOnly) result = result with { TypesOnly = true };
        if (ctx.StatementMayStart) result = result with { StatementMayStart = true, ContinuesQuery = ctx.ContinuesQuery ? true : null };
        if (ctx.CaseOpen) result = result with { CaseOpen = true };
        if (ctx.MergeOpen) result = result with { MergeOpen = true };
        if (ctx.SortsFollow) result = result with { SortsFollow = true };
        if (ctx.LineKeywords is { Count: > 0 } lineKeywords) result = result with { LineKeywords = lineKeywords };
        if (ctx.Site is TsqlSiteKind.Keywords or TsqlSiteKind.ColumnOptions or TsqlSiteKind.AlterColumnOptions or TsqlSiteKind.MergeAction)
            result = result with { KeywordsOnly = true };
        return ctx.NamesOnly ? result with { NamesOnly = true } : result;
    }

    private sealed record Candidate(LanguageCompletionItem Item, int GroupPriority, string MatchTarget);

    private static LanguageCompletionResult FinalizeResult(List<Candidate> candidates, string typed, bool incomplete)
    {
        var prefix = TsqlCatalog.Unquote(typed);
        var hasPrefix = prefix.Length > 0;

        var ordered = candidates
            .Select((c, idx) => (c, idx, matchRank: hasPrefix ? MatchRank(c.MatchTarget, c.Item.Label, prefix) : 0, isFk: c.Item.SortText?.StartsWith('!') == true))
            .OrderBy(x => x.isFk && (!hasPrefix || x.matchRank <= 3) ? 0 : 1)
            .ThenBy(x => hasPrefix ? x.matchRank : 0)
            .ThenBy(x => x.c.GroupPriority)
            .ThenBy(x => x.c.Item.SortText ?? x.c.Item.Label, StringComparer.OrdinalIgnoreCase)
            .ThenBy(x => x.idx);

        var items = new List<LanguageCompletionItem>(Math.Min(candidates.Count, TsqlLanguageService.MaxCompletionItems));
        var totalChars = 0;

        foreach (var entry in ordered)
        {
            if (items.Count >= TsqlLanguageService.MaxCompletionItems)
            {
                incomplete = true;
                break;
            }
            var item = entry.c.Item;
            var size = item.Label.Length + (item.Detail?.Length ?? 0) + (item.Documentation?.Length ?? 0)
                + (item.InsertText?.Length ?? 0) + (item.TextEdit?.NewText.Length ?? 0)
                + (item.SortText?.Length ?? 0) + (item.FilterText?.Length ?? 0);
            if (totalChars + size > MaxAggregateChars)
            {
                incomplete = true;
                break;
            }
            totalChars += size;
            items.Add(item);
        }

        return new LanguageCompletionResult(items, incomplete);
    }

    private static readonly SearchValues<char> PathPunctuation = SearchValues.Create("].[");

    private static int ScoreText(string raw, string p)
    {
        if (string.IsNullOrEmpty(raw)) return 4;
        if (raw.Equals(p, StringComparison.OrdinalIgnoreCase)) return 0;
        if (raw.StartsWith(p, StringComparison.OrdinalIgnoreCase)) return 1;
        if (raw.Contains(p, StringComparison.OrdinalIgnoreCase)) return 2;
        return IsSubsequence(raw, p) ? 3 : 4;
    }

    private static int MatchRank(string target, string label, string prefix)
    {
        var best = ScoreText(target, prefix);
        if (best == 0) return 0;
        var unquotedLabel = TsqlCatalog.Unquote(label);
        if (!string.Equals(unquotedLabel, target, StringComparison.Ordinal))
        {
            var labelScore = ScoreText(unquotedLabel, prefix);
            if (labelScore < best) best = labelScore;
        }
        return best;
    }

    /// <summary>Zero-allocation equivalent of <c>MatchRank(name, FormatObjectPath(null, schema, name), prefix)</c>.</summary>
    private static int ObjectMatchRank(string? schema, string name, string prefix)
    {
        var best = ScoreText(name, prefix);
        if (best == 0 || string.IsNullOrEmpty(schema)) return best;
        if (schema.Contains(']') || name.Contains(']') || prefix.AsSpan().IndexOfAny(PathPunctuation) >= 0)
            return MatchRank(name, TsqlCatalog.FormatObjectPath(null, schema, name), prefix);

        if (best > 1 && prefix.Length <= schema.Length && schema.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return 1;
        if (best > 2 && schema.Contains(prefix, StringComparison.OrdinalIgnoreCase))
            return 2;
        if (best > 3 && IsSubsequencePair(schema, name, prefix))
            return 3;
        return best;
    }

    private static bool IsSubsequencePair(string first, string second, string query)
    {
        if (query.Length > first.Length + second.Length) return false;
        var matched = 0;
        for (var i = 0; i < first.Length && matched < query.Length; i++)
        {
            if (char.ToUpperInvariant(first[i]) == char.ToUpperInvariant(query[matched]))
                matched++;
        }
        for (var i = 0; i < second.Length && matched < query.Length; i++)
        {
            if (char.ToUpperInvariant(second[i]) == char.ToUpperInvariant(query[matched]))
                matched++;
        }
        return matched == query.Length;
    }

    internal static bool IsSubsequence(string candidate, string query)
    {
        if (query.Length > candidate.Length) return false;
        var matched = 0;
        for (var i = 0; i < candidate.Length && matched < query.Length; i++)
        {
            if (char.ToUpperInvariant(candidate[i]) == char.ToUpperInvariant(query[matched]))
                matched++;
        }
        return matched == query.Length;
    }

    private delegate void AddItem(string label, int kind, string? detail, string? doc, string insertText, string? filterText, string sortKey, int priority = 50, int? insertFormat = 1);

    private static void EmitKeywords(IReadOnlyList<string> keywords, AddItem add)
    {
        for (var i = 0; i < keywords.Count; i++)
        {
            var kw = keywords[i];
            add(kw, 14, "Keyword", null, kw, kw, $"8{i:D3}:{kw}", priority: 80);
        }
    }

    private static void EmitDatabases(IndexLookup? lookup, AddItem add, ref bool incomplete)
    {
        if (lookup is null) return;
        if (lookup.IndexState == "building") incomplete = true;
        foreach (var dbName in lookup.Databases())
        {
            var db = lookup.Database(dbName);
            var bracketed = TsqlCatalog.Bracket(dbName);
            var detail = db.State switch
            {
                LookupState.Partial => "Database · partial",
                LookupState.Building => "Database · indexing…",
                LookupState.Skipped => "Database · skipped",
                _ => "Database"
            };
            add(bracketed, 9, detail, null, bracketed, dbName, $"10:{dbName}", priority: 10);
        }
    }

    private static void EmitDataTypes(IndexLookup? lookup, string? activeDb, AddItem add, ref bool incomplete)
    {
        for (var i = 0; i < TsqlCatalog.DataTypes.Count; i++)
        {
            var type = TsqlCatalog.DataTypes[i];
            add(type.Name, 14, "Data type", type.Summary, type.Name, type.Name, $"1{i:D3}:{type.Name}", priority: 10);
        }
        if (lookup is null || string.IsNullOrEmpty(activeDb)) return;
        var db = lookup.Database(activeDb);
        if (db.State == LookupState.Building || db.NamesCold) incomplete = true;
        if (lookup.LeasedNamesTable(db) is not { } table) return;
        for (var at = 0; at < table.NamesCount; at++)
        {
            if (table.Parent(at) >= 0) continue;
            var kind = table.Kind(at);
            if (kind is not ("type" or "tableType")) continue;
            var schema = table.Schema(at);
            var name = table.Name(at);
            var formatted = TsqlCatalog.FormatObjectPath(null, schema, name);
            add(formatted, 22, kind == "tableType" ? "User-defined table type" : "User-defined type", null, formatted, name, $"20:{name}", priority: 20);
        }
    }

    private static void EmitDateParts(AddItem add)
    {
        for (var i = 0; i < TsqlCatalog.DateParts.Count; i++)
        {
            var dp = TsqlCatalog.DateParts[i];
            add(dp.Name, 14, $"Date part ({dp.Abbreviations})", dp.Summary, dp.Name, dp.Name, $"1{i:D3}:{dp.Name}", priority: 10);
        }
    }

    private static void EmitSystemGlobals(AddItem add, int basePriority = 10)
    {
        for (var i = 0; i < TsqlCatalog.SystemGlobals.Count; i++)
        {
            var g = TsqlCatalog.SystemGlobals[i];
            add(g.Name, 6, g.ReturnType, g.Summary, g.Name, g.Name, $"{(basePriority == 10 ? "1" : "6")}{i:D3}:{g.Name}", priority: basePriority);
        }
    }

    private static void EmitLocalVariables(TsqlCompletionContext ctx, IndexLookup? lookup, AddItem add)
    {
        var confirmedTableVars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var t in ctx.TableVariables.Values)
        {
            if (!IsConfirmedTableVariable(t, lookup, ctx.ActiveDatabase)) continue;
            confirmedTableVars.Add(t.Name);
            add(t.Name, 6, t.TableTypeRef is { } udt ? $"Table variable ({udt.Schema}.{udt.Name})" : "Table variable", null, t.Name, t.Name, $"15:{t.Name}", priority: 15);
        }
        foreach (var v in ctx.ScalarVariables.Values)
        {
            if (confirmedTableVars.Contains(v.Name)) continue;
            add(v.Name, 6, v.TypeText ?? "Local variable", null, v.Name, v.Name, $"10:{v.Name}", priority: 10);
        }
    }

    private static readonly IReadOnlySet<string> ProcedureKinds = new HashSet<string>(StringComparer.Ordinal) { "procedure", "synonym" };

    private static void EmitProcedureParameters(TsqlExecArguments args, string? activeDb, IndexLookup lookup, AddItem add, ref bool incomplete)
    {
        var name = args.Procedure;
        var database = name.Database ?? activeDb;
        if (string.IsNullOrEmpty(database)) return;
        var found = lookup.Objects(database, name.Schema, name.Name, ProcedureKinds);
        var db = found.Database;
        if (db.State == LookupState.Building || db.NamesCold || db.ChildrenCold || db.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)) incomplete = true;
        if (db.State is LookupState.Skipped or LookupState.Absent || found.Value.Count == 0) return;
        var matches = found.Value;
        if (matches.Count > 1 && name.Schema is null)
            matches = matches.Where(item => CollationComparer(db).Equals(item.Schema, "dbo")).ToArray();
        if (matches.Count != 1) return;
        var procedure = matches[0];
        if (procedure.Kind == "synonym")
        {
            if (lookup.ResolveSynonym(procedure, out _, procedure: true) is not { } target) { incomplete = true; return; }
            procedure = target;
            db = lookup.Database(target.Database);
        }
        var named = new HashSet<string>(args.Named, CollationComparer(db));
        foreach (var p in lookup.Parameters(procedure).Skip(args.Positional))
        {
            if (!p.Name.StartsWith('@') || named.Contains(p.Name)) continue;
            var detail = p.Type is { } type ? $"Parameter · {type.TypeText}" : "Parameter";
            add(p.Name, 6, detail, null, p.Name, p.Name, $"01:{p.Ordinal:D4}", priority: 1);
        }
    }

    private static void EmitMemberCompletions(TsqlCompletionContext ctx, IndexLookup? lookup, AddItem add, ref bool incomplete, CancellationToken token)
    {
        var qualifier = ctx.QualifierParts;
        if (qualifier.Count == 0) return;

        // 1. Expression dot: check in-scope sources & outer sources first (`o.`, `[bob].`, `inserted.`, `#Recent.`, `@t.`).
        if (!ctx.MemberIsObjectPosition)
        {
            var matchedSource = FindSourceByQualifier(ctx, qualifier, lookup);
            if (matchedSource is not null)
            {
                EmitSourceColumns(matchedSource, lookup, ctx.ActiveDatabase, qualify: false, add, ref incomplete);
                return;
            }
            // Also check scalar/aggregate functions on schema dot in expressions (`SELECT dbo.|`).
            if (lookup is not null && !string.IsNullOrEmpty(ctx.ActiveDatabase) && qualifier.Count == 1)
            {
                var db = lookup.Database(ctx.ActiveDatabase);
                if (db.State == LookupState.Building) incomplete = true;
                EmitSchemaObjects(ctx, lookup, ctx.ActiveDatabase, qualifier[0], add, ref incomplete, token);
            }
            return;
        }

        // 2. Object dot: `dbo.|`, `AnalyticsDB.|`, `AnalyticsDB.dbo.|`, `AnalyticsDB..|`, `sys.|`, `INFORMATION_SCHEMA.|`
        if (lookup is null) return;
        if (lookup.IndexState == "building") incomplete = true;

        if (qualifier.Count == 1)
        {
            var seg = qualifier[0];
            // Schema in current DB -> objects in that schema
            if (!string.IsNullOrEmpty(ctx.ActiveDatabase))
            {
                var db = lookup.Database(ctx.ActiveDatabase);
                if (db.State == LookupState.Building) incomplete = true;
                EmitSchemaObjects(ctx, lookup, ctx.ActiveDatabase, seg, add, ref incomplete, token);
            }
            // Database name -> schemas in that database
            if (SchemaOnly(ctx.ObjectHint)) return;
            var candidateDb = lookup.Database(seg);
            if (candidateDb.State != LookupState.Absent)
            {
                if (candidateDb.State == LookupState.Building) incomplete = true;
                foreach (var schema in lookup.Schemas(candidateDb.Database))
                {
                    var bracketed = TsqlCatalog.Bracket(schema);
                    add(bracketed, 9, $"Schema · {candidateDb.Database}", null, bracketed, schema, $"25:{schema}", priority: 25);
                }
            }
        }
        else if (qualifier.Count >= 2)
        {
            var targetDb = qualifier[0];
            var targetSchema = string.IsNullOrEmpty(qualifier[1]) ? "dbo" : qualifier[1];
            var db = lookup.Database(targetDb);
            if (db.State == LookupState.Building) incomplete = true;
            if (db.State == LookupState.Absent) return;
            EmitSchemaObjects(ctx, lookup, db.Database, targetSchema, add, ref incomplete, token);
        }
    }

    // The unqualified label unquotes to the name. Ties in FinalizeResult keep ObjectsInSchema's
    // ordinal spelling and then storage order, including same-name entries of different kinds.
    private readonly record struct MemberRank(int Match, string Name, int Order) : IComparable<MemberRank>
    {
        public int CompareTo(MemberRank other)
        {
            var cmp = Match.CompareTo(other.Match);
            if (cmp != 0) return cmp;
            cmp = StringComparer.OrdinalIgnoreCase.Compare(Name, other.Name);
            if (cmp != 0) return cmp;
            cmp = StringComparer.Ordinal.Compare(Name, other.Name);
            return cmp != 0 ? cmp : Order.CompareTo(other.Order);
        }
    }

    private static void EmitSchemaObjects(TsqlCompletionContext ctx, IndexLookup lookup, string database, string schema,
        AddItem add, ref bool incomplete, CancellationToken token)
    {
        const int limit = TsqlLanguageService.MaxCompletionItems;
        var prefix = TsqlCatalog.Unquote(ctx.Typed);
        var best = new PriorityQueue<LookupObject, MemberRank>(Comparer<MemberRank>.Create(static (x, y) => y.CompareTo(x)));
        // Each eligible kind has a distinct completion kind. A duplicate outside this set cannot
        // re-enter the top K since its rank can only get worse as the scan advances.
        var kept = new HashSet<(string Kind, string Name)>();
        var more = false;
        var order = 0;
        lookup.VisitSchemaObjects(database, schema, obj =>
        {
            if (ctx.MemberIsObjectPosition ? !MatchesObjectHint(obj, ctx.ObjectHint)
                : obj.Kind != "function" || obj.Subtype is "inline" or "tableValued" or "clrTableValued") return;
            var name = obj.Name;
            var rank = new MemberRank(prefix.Length == 0 ? 0 : ScoreText(name, prefix), name, order++);
            if (!kept.Add((obj.Kind, name))) return;
            if (best.Count == limit)
            {
                more = true;
                var dropped = best.EnqueueDequeue(obj, rank);
                kept.Remove((dropped.Kind, dropped.Name));
            }
            else best.Enqueue(obj, rank);
        }, token, includeTriggers: ctx.ObjectHint == TsqlObjectHint.Trigger);
        incomplete |= more;
        var winners = new LookupObject[best.Count];
        for (var i = winners.Length - 1; i >= 0; i--) winners[i] = best.Dequeue();
        foreach (var obj in winners)
            EmitCatalogObject(obj, qualifySchema: false, qualifyDatabase: false, detailSuffix: null, add,
                priority: ctx.MemberIsObjectPosition ? 15 : 30, sortPrefix: ctx.MemberIsObjectPosition ? "20" : "30");
    }

    private static void EmitObjectCompletions(TsqlCompletionContext ctx, IndexLookup? lookup, AddItem add, ref bool incomplete, CancellationToken cancellationToken)
    {
        if (ctx.ObjectHint is TsqlObjectHint.TableDdl or TsqlObjectHint.TableOrViewDdl) EmitTempTables(ctx, add);
        else if (!SchemaOnly(ctx.ObjectHint)) EmitLocalObjects(ctx, lookup, add);
        if (ctx.ObjectHint == TsqlObjectHint.TableSource)
        {
            EmitBuiltIns(add, table: true);
            if (ctx.InTrigger)
                foreach (var name in new[] { "inserted", "deleted" })
                    add(name, 7, "Trigger table", null, name, name, $"10:{name}", priority: 10);
        }
        if (lookup is null) return;
        EmitIndexedObjects(ctx, lookup, add, ref incomplete, cancellationToken);
    }

    private static bool SchemaOnly(TsqlObjectHint hint) =>
        hint is TsqlObjectHint.ProcedureDdl or TsqlObjectHint.View or TsqlObjectHint.Function
            or TsqlObjectHint.Trigger or TsqlObjectHint.Grantable or TsqlObjectHint.DataType or TsqlObjectHint.TableDdl
            or TsqlObjectHint.TableOrViewDdl or TsqlObjectHint.Synonym or TsqlObjectHint.Sequence or TsqlObjectHint.SynonymBase or TsqlObjectHint.Any;

    private static void EmitTempTables(TsqlCompletionContext ctx, AddItem add)
    {
        foreach (var temp in ctx.TempTables.Values)
            add(temp.Name, 7, temp.Name.StartsWith("##", StringComparison.Ordinal) ? "Global temporary table" : "Temporary table", null, temp.Name, temp.Name, $"12:{temp.Name}", priority: 12);
    }

    private static void EmitLocalObjects(TsqlCompletionContext ctx, IndexLookup? lookup, AddItem add)
    {
        // 1. CTEs
        foreach (var cte in ctx.Ctes)
            add(cte.Name, 7, "CTE", null, cte.Name, cte.Name, $"10:{cte.Name}", priority: 10);

        // 2. Script-local #temp / ##global_temp tables
        EmitTempTables(ctx, add);

        // 3. Batch-local @table variables (excluding scalar UDTs that do not resolve to a tableType)
        foreach (var tv in ctx.TableVariables.Values)
        {
            if (!IsConfirmedTableVariable(tv, lookup, ctx.ActiveDatabase)) continue;
            add(tv.Name, 6, "Table variable", null, tv.Name, tv.Name, $"14:{tv.Name}", priority: 14);
        }
    }

    private static void EmitIndexedObjects(TsqlCompletionContext ctx, IndexLookup lookup, AddItem add, ref bool incomplete, CancellationToken cancellationToken)
    {
        if (lookup.IndexState == "building") incomplete = true;

        var activeDb = ctx.ActiveDatabase;
        var hasActiveDb = !string.IsNullOrEmpty(activeDb);
        var activeResolved = hasActiveDb ? lookup.Database(activeDb!) : null;
        if (activeResolved is { State: LookupState.Building } or { NamesCold: true }) incomplete = true;

        var prefix = TsqlCatalog.Unquote(ctx.Typed);
        var hasPrefix = prefix.Length > 0;

        // 4. Current DB schemas + objects in a single O(N) pass, bounded to top-K before materializing items.
        if (activeResolved is { State: not LookupState.Absent })
        {
            var schemas = lookup.Schemas(activeResolved.Database);
            foreach (var schema in schemas)
            {
                var isSystem = schema.Equals("sys", StringComparison.OrdinalIgnoreCase) || schema.Equals("INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase);
                var bracketed = TsqlCatalog.Bracket(schema);
                add(bracketed, 9, isSystem ? "System schema" : "Schema", null, bracketed, schema, $"{(isSystem ? "55" : "40")}:{schema}", priority: isSystem ? 55 : 40);
            }

            if (activeResolved.Held is { } read && lookup.LeasedNamesTable(activeResolved) is { } table && table.NamesCount > 0)
            {
                const int maxObjects = TsqlLanguageService.MaxCompletionItems;
                var topK = new PriorityQueue<ObjectCandidate, ObjectCandidate>(
                    Math.Min(table.NamesCount, maxObjects),
                    ObjectCandidateWorstFirstComparer.Instance);
                for (var at = 0; at < table.NamesCount; at++)
                {
                    if ((at & 1023) == 0) cancellationToken.ThrowIfCancellationRequested();
                    if (table.Parent(at) >= 0 && ctx.ObjectHint != TsqlObjectHint.Trigger) continue;
                    if (!MatchesObjectKind(table.Kind(at), table.Subtype(at), ctx.ObjectHint)) continue;
                    var rawSchema = ctx.ObjectHint == TsqlObjectHint.Trigger ? table.ParentSchema(at) : table.Schema(at);
                    var schema = rawSchema ?? "dbo";
                    if (schema.Equals("sys", StringComparison.OrdinalIgnoreCase)
                        || schema.Equals("INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase)) continue;
                    var name = table.Name(at);
                    var isDbo = schema.Equals("dbo", StringComparison.OrdinalIgnoreCase);
                    var priority = isDbo ? 20 : 25;
                    var rank = hasPrefix ? ObjectMatchRank(rawSchema, name, prefix) : 0;
                    var candidate = new ObjectCandidate(at, rank, priority, name, schema);
                    if (topK.Count < maxObjects)
                    {
                        topK.Enqueue(candidate, candidate);
                    }
                    else
                    {
                        incomplete = true;
                        if (CompareObjectCandidate(candidate, topK.Peek()) < 0)
                            topK.EnqueueDequeue(candidate, candidate);
                    }
                }
                if (topK.Count > 0)
                {
                    var winners = new ObjectCandidate[topK.Count];
                    for (var i = 0; i < winners.Length; i++)
                        winners[i] = topK.Dequeue();
                    Array.Sort(winners, CompareObjectCandidate);
                    foreach (var w in winners)
                    {
                        var obj = new LookupObject(activeResolved.Database, table, w.At, read);
                        var sortPrefix = w.GroupPriority == 20 ? "20" : "25";
                        EmitCatalogObject(obj, qualifySchema: true, qualifyDatabase: false, detailSuffix: $"{activeResolved.Database}.{w.Schema}",
                            add, priority: w.GroupPriority, sortPrefix: sortPrefix);
                    }
                }
            }
        }

        // 5. Indexed databases (for `[OtherDB].dbo.Table` navigation)
        if (SchemaOnly(ctx.ObjectHint)) return;
        var allDatabases = lookup.Databases();
        var hasOtherDatabases = false;
        foreach (var dbName in allDatabases)
        {
            if (activeResolved is null || !string.Equals(dbName, activeResolved.Database, StringComparison.OrdinalIgnoreCase))
                hasOtherDatabases = true;
            var bracketed = TsqlCatalog.Bracket(dbName);
            add(bracketed, 9, "Database", null, bracketed, dbName, $"45:{dbName}", priority: 45);
        }

        // 6. Cross-DB fuzzy FROM jump when 2+ characters typed!
        // When < 2 characters are typed and other databases exist, mark incomplete so interactive typing re-queries once 2+ chars exist.
        if (prefix.Length >= 2)
            EmitCrossDatabaseJump(lookup, allDatabases, activeResolved?.Database, prefix, ctx.ObjectHint, add, ref incomplete, cancellationToken);
        else if (hasOtherDatabases)
            incomplete = true;
    }

    private readonly record struct ObjectCandidate(int At, int MatchRank, int GroupPriority, string Name, string Schema);

    private static int CompareObjectCandidate(ObjectCandidate a, ObjectCandidate b)
    {
        var cmp = a.MatchRank.CompareTo(b.MatchRank);
        if (cmp != 0) return cmp;
        cmp = a.GroupPriority.CompareTo(b.GroupPriority);
        if (cmp != 0) return cmp;
        cmp = StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name);
        if (cmp != 0) return cmp;
        return a.At.CompareTo(b.At);
    }

    private sealed class ObjectCandidateWorstFirstComparer : IComparer<ObjectCandidate>
    {
        public static readonly ObjectCandidateWorstFirstComparer Instance = new();
        public int Compare(ObjectCandidate x, ObjectCandidate y) => CompareObjectCandidate(y, x);
    }

    private readonly record struct JumpCandidate(string Database, string Schema, string Name, string Kind, int Rank, DatabaseIndex Read);

    private static void EmitCrossDatabaseJump(
        IndexLookup lookup,
        IReadOnlyList<string> allDatabases,
        string? activeDb,
        string prefix,
        TsqlObjectHint hint,
        AddItem add,
        ref bool incomplete,
        CancellationToken cancellationToken)
    {
        var otherDbs = new List<DatabaseIndex>();
        foreach (var dbName in allDatabases)
        {
            if (activeDb is not null && string.Equals(dbName, activeDb, StringComparison.OrdinalIgnoreCase)) continue;
            var read = lookup.TryGetHeld(dbName);
            if (read is null) continue;
            // Cross-database fuzzy FROM jump searches only databases with hot Names (no load or wait, and never pins or marks unmatched/cold DBs used).
            if (!read.IsHot(IndexLedgerTier.Names))
            {
                incomplete = true;
                continue;
            }
            otherDbs.Add(read);
        }
        if (otherDbs.Count == 0) return;

        // Per-DB top-level object budget prevents one huge database from starving smaller databases.
        var perDbTopBudget = Math.Max(500, MaxJumpTopLevelScan / otherDbs.Count);
        var totalTopScanned = 0;
        var topK = new List<JumpCandidate>(MaxJumpHits + 1);

        static int CompareHit(JumpCandidate a, JumpCandidate b)
        {
            var cmp = a.Rank.CompareTo(b.Rank);
            if (cmp != 0) return cmp;
            cmp = StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name);
            if (cmp != 0) return cmp;
            return StringComparer.OrdinalIgnoreCase.Compare(a.Database, b.Database);
        }

        foreach (var read in otherDbs)
        {
            using var lease = lookup.TryLeaseHotNames(read);
            if (lease is null)
            {
                incomplete = true;
                continue;
            }
            var table = lease.Table;
            var dbTopScanned = 0;
            for (var at = 0; at < table.NamesCount; at++)
            {
                if ((at & 1023) == 0) cancellationToken.ThrowIfCancellationRequested();
                if (table.Parent(at) >= 0) continue;
                if (++dbTopScanned > perDbTopBudget) { incomplete = true; break; }
                if (++totalTopScanned > MaxJumpTopLevelScan) { incomplete = true; goto DoneScan; }
                var kind = table.Kind(at);
                if (!MatchesObjectKind(kind, table.Subtype(at), hint)) continue;
                var schema = table.Schema(at) ?? "dbo";
                if (schema.Equals("sys", StringComparison.OrdinalIgnoreCase) || schema.Equals("INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase)) continue;
                var name = table.Name(at);
                var rank = MatchRank(name, name, prefix);
                if (rank > 3) continue;

                var candidate = new JumpCandidate(read.Database, schema, name, kind, rank, read);
                if (topK.Count < MaxJumpHits)
                {
                    topK.Add(candidate);
                    if (topK.Count == MaxJumpHits) topK.Sort(CompareHit);
                }
                else
                {
                    incomplete = true;
                    if (CompareHit(candidate, topK[^1]) < 0)
                    {
                        topK[^1] = candidate;
                        for (var j = topK.Count - 1; j > 0 && CompareHit(topK[j], topK[j - 1]) < 0; j--)
                            (topK[j], topK[j - 1]) = (topK[j - 1], topK[j]);
                    }
                }
            }
        }

    DoneScan:
        if (topK.Count > 1 && topK.Count < MaxJumpHits) topK.Sort(CompareHit);
        foreach (var hit in topK)
        {
            lookup.MarkJumpHitUsed(hit.Read);
            EmitCatalogObjectParts(
                hit.Database,
                hit.Schema,
                hit.Name,
                hit.Kind,
                qualifySchema: true,
                qualifyDatabase: true,
                detailSuffix: null,
                add,
                priority: 30,
                sortPrefix: "30");
        }
    }

    private static void EmitJoinForeignKeyConditions(TsqlCompletionContext ctx, IndexLookup? lookup, AddItem add, ref bool incomplete)
    {
        if (lookup is null || ctx.JoinRightSource is null || ctx.JoinLeftSources.Count == 0) return;
        var rightObj = ResolveCatalogObjectForSource(ctx.JoinRightSource, lookup, ctx.ActiveDatabase, out var rightBuilding);
        if (rightBuilding) incomplete = true;
        if (rightObj is not { } rhs) return;

        var rightQual = ctx.JoinRightSource.RawQualifier;
        var emittedPredicates = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var fkIndex = 0;

        foreach (var leftSource in ctx.JoinLeftSources)
        {
            var leftObj = ResolveCatalogObjectForSource(leftSource, lookup, ctx.ActiveDatabase, out var leftBuilding);
            if (leftBuilding) incomplete = true;
            if (leftObj is not { } lhs) continue;

            var leftQual = leftSource.RawQualifier;

            // Outgoing FKs from LHS -> RHS (e.g., Orders.CustomerId -> Customers.Id)
            foreach (var fk in lookup.ForeignKeys(lhs))
            {
                if (fk.Referenced is not { } target || !SameCatalogObject(target, rhs)) continue;
                EmitFkPredicate(fk, leftQual, rightQual, leftIsFkOwner: true, emittedPredicates, ref fkIndex, add);
            }

            // Outgoing FKs from RHS -> LHS (e.g., Customers JOIN Orders ON c.Id = o.CustomerId -> emit lhs = rhs)
            foreach (var fk in lookup.ForeignKeys(rhs))
            {
                if (fk.Referenced is not { } target || !SameCatalogObject(target, lhs)) continue;
                EmitFkPredicate(fk, leftQual, rightQual, leftIsFkOwner: false, emittedPredicates, ref fkIndex, add);
            }
        }
    }

    private static void EmitFkPredicate(
        LookupForeignKey fk,
        string leftQual,
        string rightQual,
        bool leftIsFkOwner,
        HashSet<string> emittedPredicates,
        ref int fkIndex,
        AddItem add)
    {
        var clauses = new List<string>(fk.Pairs.Count);
        foreach (var (col, refCol) in fk.Pairs)
        {
            if (string.IsNullOrEmpty(col) || string.IsNullOrEmpty(refCol)) return;
            var leftCol = leftIsFkOwner ? col : refCol;
            var rightCol = leftIsFkOwner ? refCol : col;
            clauses.Add($"{leftQual}.{TsqlCatalog.Bracket(leftCol)} = {rightQual}.{TsqlCatalog.Bracket(rightCol)}");
        }
        if (clauses.Count == 0) return;
        var predicate = string.Join(" AND ", clauses);
        if (!emittedPredicates.Add(predicate)) return;
        var idx = fkIndex++;
        add(
            predicate,
            10, // Property (and !-prefixed sortText puts it unconditionally #1 ahead of columns!)
            $"FK · {fk.Entry.Name}",
            $"Foreign key join condition from {fk.Entry.Name}.",
            predicate,
            predicate,
            $"!0{idx:D2}:{predicate}",
            priority: 0);
    }

    private static void EmitExpressionCompletions(TsqlCompletionContext ctx, IndexLookup? lookup, AddItem add, ref bool incomplete)
    {
        var allSources = ctx.Sources.Concat(ctx.OuterSources).ToList();
        var qualifyMulti = allSources.Count > 1;

        // 1. In-scope columns (inner sources first, then outer correlated sources).
        foreach (var source in allSources)
        {
            var qualify = source.HasExplicitAlias || qualifyMulti;
            EmitSourceColumns(source, lookup, ctx.ActiveDatabase, qualify, add, ref incomplete);
        }

        // 2. ORDER BY output aliases (bare bracketed names, matching SqlCompletionLiveChecks).
        foreach (var alias in ctx.OutputAliases)
        {
            var bracketed = TsqlCatalog.Bracket(alias);
            add(bracketed, 5, "Column alias", null, bracketed, alias, $"05:{alias}", priority: 5);
        }

        // 3. Table aliases / source names.
        foreach (var source in allSources)
        {
            if (string.IsNullOrEmpty(source.RawQualifier)) continue;
            var detail = source.Kind switch
            {
                "cte" => "CTE alias",
                "temp" => "Temp table",
                "tableVar" => "Table variable",
                "output" => "OUTPUT virtual table",
                _ => source.ObjectRef is { } obj ? $"Alias · {(obj.Schema is not null ? obj.Schema + "." : "")}{obj.Name}" : "Alias"
            };
            add(source.RawQualifier, 10, detail, null, source.RawQualifier, source.ExposureName, $"30:{source.ExposureName}", priority: 30);
        }

        // 4. Batch-local @scalar variables.
        foreach (var v in ctx.ScalarVariables.Values)
            add(v.Name, 6, v.TypeText ?? "Local variable", null, v.Name, v.Name, $"35:{v.Name}", priority: 35);

        EmitBuiltIns(add, table: false);
        EmitKeywords(TsqlCatalog.ExpressionKeywords, add);
    }

    private static void EmitBuiltIns(AddItem add, bool table)
    {
        for (var i = 0; i < TsqlCatalog.BuiltInFunctions.Count; i++)
        {
            var fn = TsqlCatalog.BuiltInFunctions[i];
            if ((fn.ReturnType == "table") != table) continue;
            var doc = fn.Summary + (fn.Signatures.Length > 0 ? "\n\n" + string.Join("\n", fn.Signatures) : "");
            add(fn.Name, 3, $"Function · {fn.ReturnType}", doc, fn.Name, fn.Name, $"6{i:D3}:{fn.Name}", priority: 60);
        }
    }

    private static void EmitSourceColumns(
        TsqlSourceRef source,
        IndexLookup? lookup,
        string? activeDb,
        bool qualify,
        AddItem add,
        ref bool incomplete)
    {
        var (columns, colIncomplete, catalogObj) = ResolveSourceColumns(source, lookup, activeDb, depth: 0);
        if (colIncomplete) incomplete = true;

        var ownerDetail = catalogObj is { } obj
            ? $"{(obj.Schema is { Length: > 0 } s ? s + "." : "")}{obj.Name}"
            : source.ExposureName;

        for (var i = 0; i < columns.Count; i++)
        {
            var col = columns[i];
            var bracketedCol = TsqlCatalog.Bracket(col.Name);
            var label = qualify && !string.IsNullOrEmpty(source.RawQualifier)
                ? $"{source.RawQualifier}.{bracketedCol}"
                : bracketedCol;
            var detailParts = new List<string>(3);
            if (!string.IsNullOrEmpty(col.TypeText)) detailParts.Add(col.TypeText);
            if (!string.IsNullOrEmpty(col.Markers)) detailParts.Add(col.Markers);
            if (!string.IsNullOrEmpty(ownerDetail)) detailParts.Add(ownerDetail);
            var detail = detailParts.Count > 0 ? string.Join(" · ", detailParts) : null;
            var priority = source.IsOuter ? 12 : 10;
            add(label, 5, detail, col.ForeignKeyTarget is { } fk ? $"Foreign key → {fk}" : null, label, col.Name, $"0{(source.IsOuter ? "2" : "1")}{i:D4}:{col.Name}", priority: priority);
        }
    }

    internal static (List<ResolvedColumn> Columns, bool Incomplete, LookupObject? CatalogObject) ResolveSourceColumns(
        TsqlSourceRef source,
        IndexLookup? lookup,
        string? activeDb,
        int depth)
    {
        var result = new List<ResolvedColumn>();
        var dbForCollation = lookup is not null && !string.IsNullOrEmpty(source.ObjectRef?.Database ?? activeDb)
            ? lookup.Database((source.ObjectRef?.Database ?? activeDb)!)
            : null;
        var colComparer = CollationComparer(dbForCollation);
        var seen = new HashSet<string>(colComparer);
        var incomplete = false;
        LookupObject? catalogObj = null;

        if (source.ObjectRef is not null && lookup is not null)
        {
            var obj = ResolveCatalogObjectForSource(source, lookup, activeDb, out var building);
            if (building) incomplete = true;
            if (obj is { Kind: "synonym" } synonym)
            {
                obj = lookup.ResolveSynonym(synonym, out _);
                if (obj is null) incomplete = true;
            }
            if (obj is { } found)
            {
                catalogObj = found;
                var db = lookup.Database(found.Database);
                var objComparer = CollationComparer(db);
                if (!ReferenceEquals(objComparer, colComparer))
                {
                    colComparer = objComparer;
                    seen = new HashSet<string>(colComparer);
                }
                if (db.Gaps.HasFlag(LookupGaps.ChildrenLeftOut)) incomplete = true;
                var cols = lookup.Columns(found);
                var indexes = lookup.Indexes(found);
                var fks = lookup.ForeignKeys(found);
                var pkIds = new HashSet<short>();
                var ukIds = new HashSet<short>();
                foreach (var ix in indexes)
                {
                    if (ix.Kind == "key" && ix.Subtype == "primary")
                        foreach (var pkc in ix.Columns) if (!pkc.Included && pkc.ColumnId > 0) pkIds.Add(pkc.ColumnId);
                    else if (ix.Kind == "key" && ix.Subtype == "unique")
                        foreach (var ukc in ix.Columns) if (!ukc.Included && ukc.ColumnId > 0) ukIds.Add(ukc.ColumnId);
                }
                var fkMap = new Dictionary<string, string>(objComparer);
                foreach (var fk in fks)
                {
                    var target = fk.Referenced is { } r ? $"{(r.Schema is { Length: > 0 } s ? s + "." : "")}{r.Name}" : null;
                    foreach (var (colName, refCol) in fk.Pairs)
                    {
                        if (!string.IsNullOrEmpty(colName) && !fkMap.ContainsKey(colName))
                            fkMap[colName] = target is not null ? (refCol is not null ? $"{target}({refCol})" : target) : fk.Entry.Name;
                    }
                }
                foreach (var c in cols)
                {
                    var markers = new List<string>(3);
                    if (c.Ordinal > 0 && pkIds.Contains(c.Ordinal)) markers.Add("PK");
                    if (c.Ordinal > 0 && ukIds.Contains(c.Ordinal)) markers.Add("UK");
                    if (fkMap.TryGetValue(c.Name, out var fkTarget)) markers.Add("FK");
                    var flags = c.Type?.Flags ?? TypedFlags.None;
                    if ((flags & TypedFlags.Identity) != 0) markers.Add("IDENTITY");
                    if (seen.Add(c.Name))
                    {
                        result.Add(new ResolvedColumn(
                            c.Name,
                            c.Type?.TypeText,
                            c.Type?.SqlNullable,
                            markers.Count > 0 ? string.Join(" · ", markers) : null,
                            fkTarget));
                    }
                }
            }
        }

        if (source.InlineColumns is { Count: > 0 })
        {
            foreach (var c in source.InlineColumns)
                if (seen.Add(c.Name)) result.Add(new ResolvedColumn(c.Name, c.TypeText, c.Nullable));
        }

        if (source.HasStar && source.StarSources is { Count: > 0 } && depth < MaxStarDepth)
        {
            var excluded = source.ExcludedColumns is { Count: > 0 }
                ? new HashSet<string>(source.ExcludedColumns, colComparer)
                : null;
            foreach (var starSrc in source.StarSources)
            {
                var (subCols, subInc, _) = ResolveSourceColumns(starSrc, lookup, activeDb, depth + 1);
                if (subInc) incomplete = true;
                foreach (var sc in subCols)
                {
                    if (excluded is not null && excluded.Contains(sc.Name)) continue;
                    if (seen.Add(sc.Name)) result.Add(sc);
                }
            }
        }

        return (result, incomplete, catalogObj);
    }

    internal static LookupObject? ResolveCatalogObjectForSource(
        TsqlSourceRef source,
        IndexLookup lookup,
        string? activeDb,
        out bool building)
    {
        building = false;
        if (source.ObjectRef is not { } objRef) return null;
        return ResolveCatalogObject(lookup, objRef.Database ?? activeDb, objRef.Schema, objRef.Name,
            source.Kind == "tableVar" ? TableTypeKinds : QueryableKinds, out building);
    }

    internal static readonly IReadOnlySet<string> QueryableKinds = new HashSet<string>(StringComparer.Ordinal)
    {
        "table", "view", "function", "synonym", "tableType"
    };

    internal static readonly IReadOnlySet<string> TableTypeKinds = new HashSet<string>(StringComparer.Ordinal)
    {
        "tableType"
    };

    internal static LookupObject? ResolveCatalogObject(
        IndexLookup lookup,
        string? database,
        string? schema,
        string name,
        IReadOnlySet<string>? kinds,
        out bool building)
    {
        building = false;
        if (string.IsNullOrEmpty(database)) return null;
        var answer = lookup.Objects(database, schema, name, kinds);
        if (answer.Database.State == LookupState.Building) building = true;
        if (answer.Value.Count == 0) return null;
        if (answer.Value.Count == 1) return answer.Value[0];
        return answer.Value
            .OrderBy(o => schema is null && string.Equals(o.Schema, "dbo", StringComparison.OrdinalIgnoreCase) ? 0
                : schema is null && string.Equals(o.Schema, "sys", StringComparison.OrdinalIgnoreCase) ? 2 : 1)
            .ThenBy(o => o.Kind switch { "table" => 0, "view" => 1, "function" => 2, "procedure" => 3, "synonym" => 4, _ => 5 })
            .First();
    }

    private static TsqlSourceRef? FindSourceByQualifier(TsqlCompletionContext ctx, IReadOnlyList<string> qualifier, IndexLookup? lookup)
    {
        var all = ctx.Sources.Concat(ctx.OuterSources).ToList();
        if (all.Count == 0) return null;

        var db = lookup is not null && !string.IsNullOrEmpty(ctx.ActiveDatabase) ? lookup.Database(ctx.ActiveDatabase) : null;
        var caseSensitive = db?.CaseSensitive == true;
        var dottedI = !caseSensitive && db?.DottedI == true;

        bool MatchName(string a, string b) => caseSensitive
            ? string.Equals(a, b, StringComparison.Ordinal)
            : dottedI ? TurkishCase.Same(a, b) : string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

        if (qualifier.Count == 1)
        {
            var q = qualifier[0];
            // Exact case match always wins first (supports case-distinct `t` vs `T` aliases even before DB metadata confirms CS).
            var exact = all.FirstOrDefault(s => string.Equals(s.ExposureName, q, StringComparison.Ordinal));
            if (exact is not null) return exact;
            if (!caseSensitive)
                return all.FirstOrDefault(s => MatchName(s.ExposureName, q));
            return null;
        }
        if (qualifier.Count == 2)
        {
            // e.g. `dbo.Orders.` when Orders was unaliased
            return all.FirstOrDefault(s => !s.HasExplicitAlias && s.ObjectRef is { } obj
                && MatchName(obj.Name, qualifier[1])
                && (obj.Schema is null || MatchName(obj.Schema, qualifier[0])));
        }
        return null;
    }

    private static bool SameCatalogObject(LookupObject a, LookupObject b) =>
        ReferenceEquals(a.Table, b.Table) && a.At == b.At;

    private static bool MatchesObjectHint(LookupObject obj, TsqlObjectHint hint) =>
        MatchesObjectKind(obj.Kind, obj.Subtype, hint);

    private static bool MatchesObjectKind(string kind, string? subtype, TsqlObjectHint hint) => hint switch
    {
        TsqlObjectHint.Procedure or TsqlObjectHint.ProcedureDdl => kind == "procedure",
        TsqlObjectHint.TableDdl => kind == "table",
        TsqlObjectHint.TableOrViewDdl => kind is "table" or "view",
        TsqlObjectHint.Sequence => kind == "sequence",
        TsqlObjectHint.Synonym => kind == "synonym",
        TsqlObjectHint.SynonymBase => kind is "table" or "view" or "procedure" or "function",
        TsqlObjectHint.View => kind == "view",
        TsqlObjectHint.Function => kind == "function",
        TsqlObjectHint.Trigger => kind == "trigger",
        TsqlObjectHint.Grantable => kind is "table" or "view" or "procedure" or "function" or "synonym" or "sequence" or "rule" or "default",
        TsqlObjectHint.DataType => kind is "type" or "tableType",
        TsqlObjectHint.TableValuedFunction => kind == "function" && subtype is "inline" or "tableValued" or "clrTableValued",
        TsqlObjectHint.TableOrView or TsqlObjectHint.TableSource => kind is "table" or "view" or "synonym" || (kind == "function" && subtype is "inline" or "tableValued" or "clrTableValued"),
        _ => kind is "table" or "view" or "procedure" or "function" or "synonym" or "sequence" or "tableType"
    };

    private static void EmitCatalogObject(
        LookupObject obj,
        bool qualifySchema,
        bool qualifyDatabase,
        string? detailSuffix,
        AddItem add,
        int priority,
        string sortPrefix) =>
        EmitCatalogObjectParts(obj.Database, obj.Kind == "trigger" ? obj.Table.ParentSchema(obj.At) : obj.Schema,
            obj.Name, obj.Kind, qualifySchema, qualifyDatabase, detailSuffix, add, priority, sortPrefix);

    private static void EmitCatalogObjectParts(
        string database,
        string? schema,
        string name,
        string kind,
        bool qualifySchema,
        bool qualifyDatabase,
        string? detailSuffix,
        AddItem add,
        int priority,
        string sortPrefix)
    {
        var label = qualifyDatabase
            ? TsqlCatalog.FormatObjectPath(database, schema ?? "dbo", name)
            : qualifySchema
                ? TsqlCatalog.FormatObjectPath(null, schema, name)
                : TsqlCatalog.Bracket(name);
        var lspKind = kind switch
        {
            "table" => 7,
            "view" => 8,
            "procedure" => 2,
            "function" => 3,
            "sequence" => 12,
            "synonym" => 18,
            "tableType" or "type" => 22,
            "trigger" => 23,
            _ => 7
        };
        var kindLabel = kind switch
        {
            "table" => "Table",
            "view" => "View",
            "procedure" => "Procedure",
            "function" => "Function",
            "synonym" => "Synonym",
            "sequence" => "Sequence",
            "tableType" => "Table type",
            "type" => "User-defined type",
            "trigger" => "Trigger",
            _ => kind
        };
        var detail = detailSuffix is not null ? $"{kindLabel} · {detailSuffix}" : kindLabel;
        add(label, lspKind, detail, null, label, name, $"{sortPrefix}:{name}", priority: priority);
    }

    private static string? Bounded(string? text, int limit) =>
        text is { Length: > 0 } ? (text.Length <= limit ? text : text[..limit]) : null;
}
