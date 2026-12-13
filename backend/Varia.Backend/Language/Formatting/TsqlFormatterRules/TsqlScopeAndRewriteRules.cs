using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

internal sealed record TsqlLocalTableDef(string Name, IReadOnlyList<string> Columns);

internal sealed record TsqlSourceBinding(
    string DisplayName,
    string? ExplicitAlias,
    string? GeneratedAlias,
    string? SchemaName,
    string? CatalogTableName,
    bool IsCte,
    bool IsTempOrVar,
    bool IsDerived,
    IReadOnlyList<string> Columns,
    bool ColumnsComplete)
{
    public string EffectiveQualifier => ExplicitAlias ?? GeneratedAlias ?? DisplayName;
    public bool IsAliased => !string.IsNullOrEmpty(ExplicitAlias) || !string.IsNullOrEmpty(GeneratedAlias);
}

internal sealed class TsqlQueryScope
{
    public List<TsqlSourceBinding> Sources { get; } = [];
    public Dictionary<NamedTableReference, string> GeneratedAliasesByNode { get; } = [];
    public Dictionary<string, string> TableNameToGeneratedAlias { get; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, TsqlSourceBinding> ByQualifier { get; } = new(StringComparer.OrdinalIgnoreCase);
    public HashSet<string> ActiveCtes { get; } = new(StringComparer.OrdinalIgnoreCase);

    public TsqlQueryScope? Parent { get; init; }
}

internal enum TsqlAnchorAction
{
    None,
    AlreadyAnchored,
    AddLeading,
    AddAndParenthesize,
    RemoveLeadingOrConjunct
}

internal sealed record TsqlAnchorPlan(
    TsqlAnchorAction Action,
    List<BooleanExpression>? RemainingConjuncts = null,
    List<(BooleanExpression AnchorExpr, string AndKeyword)>? RemovedAnchors = null);

/// <summary>
/// AST scope resolution and Rewrite planners for <c>qualifyColumns</c>, <c>autoGenAliases</c>,
/// <c>qualifyDefaultSchema</c>, <c>whereAnchor</c>, <c>havingAnchor</c>, and <c>forceBeginEnd</c>.
/// </summary>
internal sealed class TsqlScopeAndRewriteRules
{
    private readonly SqlFormatResolvedOptions options;
    private readonly FormatEnabledClasses classes;
    private readonly IReadOnlySet<string> disabledRules;
    private readonly SqlFormatCatalogMetadata? metadata;
    private readonly Dictionary<string, TsqlLocalTableDef> batchLocalTables = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> ambiguousSeen = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<string> ambiguousOrdered = [];

    public TsqlScopeAndRewriteRules(
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        SqlFormatCatalogMetadata? metadata,
        TSqlFragment? batchRoot)
    {
        this.options = options;
        this.classes = classes;
        this.disabledRules = disabledRules;
        this.metadata = metadata;
        if (batchRoot is not null)
        {
            CollectBatchLocalTables(batchRoot);
        }
    }

    public IReadOnlyList<string> AmbiguousColumns => ambiguousOrdered;

    public bool CanQualifyDefaultSchema =>
        classes.Rewrite
        && !disabledRules.Contains("qualifyDefaultSchema")
        && options.QualifyDefaultSchema == "connectionDefault"
        && metadata is not null
        && !string.IsNullOrEmpty(metadata.DefaultSchema);

    public bool CanAutoGenAliases =>
        classes.Rewrite
        && !disabledRules.Contains("autoGenAliases")
        && options.AutoGenAliases != "preserve"
        && metadata is not null;

    public bool CanQualifyColumns =>
        classes.Rewrite
        && !disabledRules.Contains("qualifyColumns")
        && options.QualifyColumns == "qualify"
        && metadata is not null;

    public string? DefaultSchema => metadata?.DefaultSchema;

    public void RecordAmbiguousColumn(string bareColumnName)
    {
        if (string.IsNullOrEmpty(bareColumnName)) return;
        if (ambiguousSeen.Add(bareColumnName))
            ambiguousOrdered.Add(bareColumnName);
    }

    public Dictionary<string, IReadOnlyList<string>> BuildCteColumnMap(
        WithCtesAndXmlNamespaces? withClause,
        TsqlQueryScope? outerScope)
    {
        var map = new Dictionary<string, IReadOnlyList<string>>(StringComparer.OrdinalIgnoreCase);
        if (withClause is null) return map;

        foreach (var cte in withClause.CommonTableExpressions)
        {
            var cteName = cte.ExpressionName?.Value;
            if (string.IsNullOrEmpty(cteName)) continue;

            if (cte.Columns is { Count: > 0 })
            {
                map[cteName] = cte.Columns.Select(c => c.Value).ToList();
            }
            else
            {
                map[cteName] = InferQueryOutputColumns(cte.QueryExpression, map, outerScope);
            }
        }
        return map;
    }

    public TsqlQueryScope BuildScope(
        IEnumerable<TableReference>? tableReferences,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? cteColumns,
        TsqlQueryScope? parent = null,
        NamedTableReference? dmlTarget = null)
    {
        var scope = new TsqlQueryScope { Parent = parent };
        if (parent is not null)
        {
            foreach (var cte in parent.ActiveCtes) scope.ActiveCtes.Add(cte);
        }
        if (cteColumns is not null)
        {
            foreach (var cte in cteColumns.Keys) scope.ActiveCtes.Add(cte);
        }

        // First collect all existing aliases in this query so autoGenAliases never collides with them.
        var usedAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var flatRefs = new List<TableReference>();
        if (tableReferences is not null)
        {
            foreach (var tr in tableReferences)
                FlattenTableReferences(tr, flatRefs);
        }

        if (dmlTarget is not null && !flatRefs.OfType<NamedTableReference>().Any(n => SameTableRef(n, dmlTarget)))
        {
            flatRefs.Insert(0, dmlTarget);
        }

        foreach (var tr in flatRefs)
        {
            if (tr is TableReferenceWithAlias twa && twa.Alias is not null && !string.IsNullOrEmpty(twa.Alias.Value))
                usedAliases.Add(twa.Alias.Value);
        }

        foreach (var tr in flatRefs)
        {
            switch (tr)
            {
                case NamedTableReference named:
                {
                    var bareName = named.SchemaObject.BaseIdentifier?.Value ?? string.Empty;
                    var schemaName = named.SchemaObject.SchemaIdentifier?.Value;
                    var hasExplicitQualifier = schemaName is not null || named.SchemaObject.DatabaseIdentifier is not null;
                    var isTemp = TsqlIdentifierRules.IsTempName(bareName);
                    var isCte = !hasExplicitQualifier && !isTemp && scope.ActiveCtes.Contains(bareName);
                    var explicitAlias = named.Alias?.Value;

                    string? generatedAlias = null;
                    if (CanAutoGenAliases && string.IsNullOrEmpty(explicitAlias) && !string.IsNullOrEmpty(bareName) && !ReferenceEquals(named, dmlTarget))
                    {
                        generatedAlias = GenerateAlias(bareName, options.AutoGenAliases, usedAliases);
                        usedAliases.Add(generatedAlias);
                        scope.GeneratedAliasesByNode[named] = generatedAlias;
                        if (!scope.TableNameToGeneratedAlias.ContainsKey(bareName))
                            scope.TableNameToGeneratedAlias[bareName] = generatedAlias;
                    }

                    IReadOnlyList<string> cols = [];
                    var complete = false;
                    string? catalogName = null;
                    string? resolvedSchema = schemaName;

                    if (isCte)
                    {
                        if (cteColumns is not null && cteColumns.TryGetValue(bareName, out var cteCols))
                        {
                            cols = cteCols;
                            complete = cteCols.Count > 0;
                        }
                    }
                    else if (isTemp)
                    {
                        if (batchLocalTables.TryGetValue(bareName, out var localDef))
                        {
                            cols = localDef.Columns;
                            complete = localDef.Columns.Count > 0;
                        }
                    }
                    else if (metadata is not null)
                    {
                        var cat = metadata.FindTable(schemaName, bareName);
                        if (cat is not null)
                        {
                            cols = cat.Columns;
                            complete = true;
                            catalogName = cat.Name;
                            resolvedSchema = cat.Schema;
                        }
                    }

                    var binding = new TsqlSourceBinding(
                        DisplayName: bareName,
                        ExplicitAlias: explicitAlias,
                        GeneratedAlias: generatedAlias,
                        SchemaName: resolvedSchema,
                        CatalogTableName: catalogName,
                        IsCte: isCte,
                        IsTempOrVar: isTemp,
                        IsDerived: false,
                        Columns: cols,
                        ColumnsComplete: complete);

                    scope.Sources.Add(binding);
                    scope.ByQualifier[binding.EffectiveQualifier] = binding;
                    if (!binding.IsAliased && !scope.ByQualifier.ContainsKey(bareName))
                        scope.ByQualifier[bareName] = binding;
                    break;
                }

                case VariableTableReference varTbl:
                {
                    var varName = varTbl.Variable?.Name ?? string.Empty;
                    var explicitAlias = varTbl.Alias?.Value;
                    IReadOnlyList<string> cols = [];
                    var complete = false;
                    if (batchLocalTables.TryGetValue(varName, out var localDef))
                    {
                        cols = localDef.Columns;
                        complete = localDef.Columns.Count > 0;
                    }
                    var binding = new TsqlSourceBinding(
                        DisplayName: varName,
                        ExplicitAlias: explicitAlias,
                        GeneratedAlias: null,
                        SchemaName: null,
                        CatalogTableName: null,
                        IsCte: false,
                        IsTempOrVar: true,
                        IsDerived: false,
                        Columns: cols,
                        ColumnsComplete: complete);
                    scope.Sources.Add(binding);
                    scope.ByQualifier[binding.EffectiveQualifier] = binding;
                    break;
                }

                case QueryDerivedTable derived:
                {
                    var alias = derived.Alias?.Value ?? string.Empty;
                    var cols = derived.Columns is { Count: > 0 }
                        ? derived.Columns.Select(c => c.Value).ToList()
                        : InferQueryOutputColumns(derived.QueryExpression, cteColumns, scope);
                    var binding = new TsqlSourceBinding(
                        DisplayName: alias,
                        ExplicitAlias: alias,
                        GeneratedAlias: null,
                        SchemaName: null,
                        CatalogTableName: null,
                        IsCte: false,
                        IsTempOrVar: false,
                        IsDerived: true,
                        Columns: cols,
                        ColumnsComplete: cols.Count > 0);
                    scope.Sources.Add(binding);
                    if (!string.IsNullOrEmpty(alias)) scope.ByQualifier[alias] = binding;
                    break;
                }

                case OpenJsonTableReference openJson:
                {
                    var alias = openJson.Alias?.Value ?? string.Empty;
                    var cols = openJson.SchemaDeclarationItems?.Select(i => i.ColumnDefinition?.ColumnIdentifier?.Value ?? "").Where(s => s.Length > 0).ToList() ?? [];
                    var binding = new TsqlSourceBinding(
                        DisplayName: alias,
                        ExplicitAlias: alias,
                        GeneratedAlias: null,
                        SchemaName: null,
                        CatalogTableName: null,
                        IsCte: false,
                        IsTempOrVar: false,
                        IsDerived: true,
                        Columns: cols,
                        ColumnsComplete: cols.Count > 0);
                    scope.Sources.Add(binding);
                    if (!string.IsNullOrEmpty(alias)) scope.ByQualifier[alias] = binding;
                    break;
                }
            }
        }

        return scope;
    }

    public bool ShouldQualifyDefaultSchema(NamedTableReference named, TsqlQueryScope? scope)
    {
        if (!CanQualifyDefaultSchema) return false;
        if (named.SchemaObject.SchemaIdentifier is not null
            || named.SchemaObject.DatabaseIdentifier is not null
            || named.SchemaObject.ServerIdentifier is not null)
        {
            return false;
        }
        var bare = named.SchemaObject.BaseIdentifier?.Value;
        if (string.IsNullOrEmpty(bare)) return false;
        if (TsqlIdentifierRules.IsTempName(bare) || bare[0] == '@') return false;
        if (scope is not null && scope.ActiveCtes.Contains(bare)) return false;
        return true;
    }

    public string? FindCatalogTableSpelling(NamedTableReference named)
    {
        if (metadata is null) return null;
        var bare = named.SchemaObject.BaseIdentifier?.Value;
        if (string.IsNullOrEmpty(bare)) return null;
        return metadata.FindTable(named.SchemaObject.SchemaIdentifier?.Value, bare)?.Name;
    }

    public string? FindCatalogSchemaSpelling(NamedTableReference named)
    {
        if (metadata is null) return null;
        var bare = named.SchemaObject.BaseIdentifier?.Value;
        var schema = named.SchemaObject.SchemaIdentifier?.Value;
        if (string.IsNullOrEmpty(bare) || string.IsNullOrEmpty(schema)) return null;
        return metadata.FindTable(schema, bare)?.Schema;
    }

    public (string? InsertQualifier, string? ReplaceQualifier, string? CatalogColumnSpelling) ResolveColumn(
        ColumnReferenceExpression colRef,
        TsqlQueryScope? scope)
    {
        if (scope is null || colRef.MultiPartIdentifier is null || colRef.MultiPartIdentifier.Identifiers.Count == 0)
            return (null, null, null);

        var idents = colRef.MultiPartIdentifier.Identifiers;
        var cmp = metadata?.IsCaseSensitiveOrBinary == true ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;

        if (idents.Count >= 2)
        {
            // Already qualified (`t.Col` or `Orders.Col`)
            var qualIdent = idents[^2];
            var colIdent = idents[^1];
            string? replaceQual = null;

            // If autoGenAliases assigned an alias to an unaliased table, update existing table-qualified references!
            if (idents.Count == 2 && scope.TableNameToGeneratedAlias.TryGetValue(qualIdent.Value, out var newAlias))
            {
                replaceQual = newAlias;
            }

            string? catSpelling = null;
            var lookupKey = replaceQual ?? qualIdent.Value;
            if (scope.ByQualifier.TryGetValue(lookupKey, out var src))
            {
                catSpelling = FindMatchingColumn(src.Columns, colIdent.Value, cmp);
            }
            return (null, replaceQual, catSpelling);
        }

        // Unqualified single-part column (`Col`)
        var bareCol = idents[0].Value;
        var matches = new List<(TsqlSourceBinding Source, string ColSpelling)>();
        var anyIncomplete = false;
        foreach (var src in scope.Sources)
        {
            if (!src.ColumnsComplete) anyIncomplete = true;
            var found = FindMatchingColumn(src.Columns, bareCol, cmp);
            if (found is not null)
                matches.Add((src, found));
        }

        if (matches.Count >= 2 && scope.Sources.Count >= 2)
        {
            if (CanQualifyColumns)
                RecordAmbiguousColumn(bareCol);
            return (null, null, null);
        }

        if (matches.Count == 1)
        {
            var (src, spelling) = matches[0];
            string? insertQual = null;
            if (CanQualifyColumns && !(scope.Sources.Count == 1 && options.QualifySingleTableExempt))
            {
                // If another source has incomplete columns in a multi-table query, only qualify when all sources are known
                if (scope.Sources.Count == 1 || !anyIncomplete)
                    insertQual = src.EffectiveQualifier;
            }
            return (insertQual, null, spelling);
        }

        return (null, null, null);
    }

    /// <summary>
    /// Generates a collision-free, reserved-word-safe table alias under <c>initials</c> or <c>firstLetter</c>.
    /// Under <c>firstLetter</c>, uses true first letter + numeric suffix (<c>Orders</c> → <c>o</c>, <c>OrderNotes</c> → <c>o1</c>).
    /// </summary>
    public static string GenerateAlias(string tableName, string mode, HashSet<string> usedAliases)
    {
        var clean = tableName.TrimStart('#', '@');
        string baseAlias;
        if (mode == "firstLetter")
        {
            var firstChar = clean.FirstOrDefault(char.IsLetter);
            baseAlias = firstChar == default ? "t" : char.ToLowerInvariant(firstChar).ToString();
        }
        else
        {
            // initials: extract word starts from snake_case / PascalCase / camelCase
            var chars = new List<char>(6);
            for (var i = 0; i < clean.Length; i++)
            {
                var c = clean[i];
                if (!char.IsLetter(c)) continue;
                var isStart = i == 0
                    || !char.IsLetterOrDigit(clean[i - 1])
                    || clean[i - 1] == '_'
                    || (char.IsUpper(c) && i > 0 && char.IsLower(clean[i - 1]));
                if (isStart)
                    chars.Add(char.ToLowerInvariant(c));
            }
            baseAlias = chars.Count > 0 ? new string(chars.ToArray()) : "t";
        }

        var candidate = baseAlias;
        var suffix = 1;
        while (IsDisallowedAlias(candidate) || usedAliases.Contains(candidate))
        {
            candidate = baseAlias + suffix.ToString(System.Globalization.CultureInfo.InvariantCulture);
            suffix++;
        }
        return candidate;
    }

    private static bool IsDisallowedAlias(string alias) =>
        TsqlIdentifierRules.IsReservedWord(alias)
        || alias.Equals("do", StringComparison.OrdinalIgnoreCase)
        || alias.Equals("no", StringComparison.OrdinalIgnoreCase)
        || alias.Equals("at", StringComparison.OrdinalIgnoreCase);

    // ── WHERE / HAVING Anchor Planner ──

    public TsqlAnchorPlan PlanWhereAnchor(BooleanExpression searchCondition, bool isSelectStatement)
    {
        if (!classes.Rewrite || disabledRules.Contains("whereAnchor"))
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        var mode = options.WhereAnchor;
        if (mode is "preserve" or "TRUE") // TRUE is BigQuery-only; no-op on T-SQL
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        if (mode == "1=1" && options.WhereAnchorScope == "selectOnly" && !isSelectStatement)
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        return PlanAnchorCore(searchCondition, mode);
    }

    public TsqlAnchorPlan PlanHavingAnchor(BooleanExpression searchCondition)
    {
        if (!classes.Rewrite || disabledRules.Contains("havingAnchor"))
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        var mode = options.HavingAnchor;
        if (mode is "preserve" or "TRUE")
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        return PlanAnchorCore(searchCondition, mode);
    }

    private TsqlAnchorPlan PlanAnchorCore(BooleanExpression root, string mode)
    {
        if (mode == "1=1")
        {
            if (IsOneEqualsOne(root))
                return new TsqlAnchorPlan(TsqlAnchorAction.AlreadyAnchored);

            var conjuncts = new List<BooleanExpression>();
            if (TryFlattenTopLevelAnd(root, conjuncts) && conjuncts.Count > 0 && IsOneEqualsOne(conjuncts[0]))
                return new TsqlAnchorPlan(TsqlAnchorAction.AlreadyAnchored);

            if (HasTopLevelOr(root))
            {
                return options.WhereAnchorOrPolicy == "skip"
                    ? new TsqlAnchorPlan(TsqlAnchorAction.None)
                    : new TsqlAnchorPlan(TsqlAnchorAction.AddAndParenthesize);
            }

            return new TsqlAnchorPlan(TsqlAnchorAction.AddLeading);
        }

        if (mode == "removeExisting")
        {
            // Never remove bare `WHERE 1 = 1` or top-level `OR` (`1 = 1 OR x = 2`) or `1 = 0`.
            if (IsOneEqualsOne(root) || HasTopLevelOr(root))
                return new TsqlAnchorPlan(TsqlAnchorAction.None);

            var conjuncts = new List<BooleanExpression>();
            if (!TryFlattenTopLevelAnd(root, conjuncts) || conjuncts.Count < 2)
                return new TsqlAnchorPlan(TsqlAnchorAction.None);

            var remaining = new List<BooleanExpression>();
            var removed = new List<(BooleanExpression, string)>();
            foreach (var c in conjuncts)
            {
                if (IsOneEqualsOne(c))
                    removed.Add((c, "AND"));
                else
                    remaining.Add(c);
            }

            if (removed.Count == 0 || remaining.Count == 0)
                return new TsqlAnchorPlan(TsqlAnchorAction.None);

            return new TsqlAnchorPlan(TsqlAnchorAction.RemoveLeadingOrConjunct, remaining, removed);
        }

        return new TsqlAnchorPlan(TsqlAnchorAction.None);
    }

    public static bool IsOneEqualsOne(BooleanExpression expr)
    {
        if (expr is not BooleanComparisonExpression cmp || cmp.ComparisonType != BooleanComparisonType.Equals)
            return false;
        return cmp.FirstExpression is IntegerLiteral { Value: "1" }
            && cmp.SecondExpression is IntegerLiteral { Value: "1" };
    }

    public static bool HasTopLevelOr(BooleanExpression expr)
    {
        if (expr is BooleanBinaryExpression bin)
        {
            if (bin.BinaryExpressionType == BooleanBinaryExpressionType.Or) return true;
            return HasTopLevelOr(bin.FirstExpression) || HasTopLevelOr(bin.SecondExpression);
        }
        return false;
    }

    public static bool TryFlattenTopLevelAnd(BooleanExpression expr, List<BooleanExpression> output)
    {
        if (expr is BooleanBinaryExpression bin)
        {
            if (bin.BinaryExpressionType == BooleanBinaryExpressionType.Or) return false;
            return TryFlattenTopLevelAnd(bin.FirstExpression, output)
                && TryFlattenTopLevelAnd(bin.SecondExpression, output);
        }
        output.Add(expr);
        return true;
    }

    private static string? FindMatchingColumn(IReadOnlyList<string> cols, string target, StringComparison cmp)
    {
        for (var i = 0; i < cols.Count; i++)
        {
            if (string.Equals(cols[i], target, cmp))
                return cols[i];
        }
        return null;
    }

    private static void FlattenTableReferences(TableReference tr, List<TableReference> output)
    {
        switch (tr)
        {
            case QualifiedJoin qj:
                FlattenTableReferences(qj.FirstTableReference, output);
                FlattenTableReferences(qj.SecondTableReference, output);
                break;
            case UnqualifiedJoin uj:
                FlattenTableReferences(uj.FirstTableReference, output);
                FlattenTableReferences(uj.SecondTableReference, output);
                break;
            case JoinParenthesisTableReference jpt:
                FlattenTableReferences(jpt.Join, output);
                break;
            default:
                output.Add(tr);
                break;
        }
    }

    private static bool SameTableRef(NamedTableReference a, NamedTableReference b) =>
        string.Equals(a.SchemaObject.BaseIdentifier?.Value, b.SchemaObject.BaseIdentifier?.Value, StringComparison.OrdinalIgnoreCase)
        && string.Equals(a.SchemaObject.SchemaIdentifier?.Value, b.SchemaObject.SchemaIdentifier?.Value, StringComparison.OrdinalIgnoreCase);

    private static List<string> InferQueryOutputColumns(
        QueryExpression? query,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? cteColumns,
        TsqlQueryScope? outerScope)
    {
        var result = new List<string>();
        while (query is QueryParenthesisExpression paren)
            query = paren.QueryExpression;
        if (query is BinaryQueryExpression bin)
            query = bin.FirstQueryExpression;
        if (query is not QuerySpecification spec) return result;

        foreach (var elem in spec.SelectElements)
        {
            if (elem is SelectScalarExpression scalar)
            {
                if (scalar.ColumnName?.Value is { Length: > 0 } aliasName)
                {
                    result.Add(aliasName);
                }
                else if (scalar.Expression is ColumnReferenceExpression colRef
                    && colRef.MultiPartIdentifier?.Identifiers is { Count: > 0 } ids)
                {
                    result.Add(ids[^1].Value);
                }
            }
        }
        return result;
    }

    private void CollectBatchLocalTables(TSqlFragment root)
    {
        var collector = new LocalTableCollector(batchLocalTables);
        root.Accept(collector);
    }

    private sealed class LocalTableCollector(Dictionary<string, TsqlLocalTableDef> tables) : TSqlFragmentVisitor
    {
        public override void ExplicitVisit(CreateTableStatement node)
        {
            var name = node.SchemaObjectName?.BaseIdentifier?.Value;
            if (!string.IsNullOrEmpty(name) && TsqlIdentifierRules.IsTempName(name))
            {
                var cols = node.Definition?.ColumnDefinitions?
                    .Select(c => c.ColumnIdentifier?.Value ?? "")
                    .Where(s => s.Length > 0)
                    .ToList() ?? [];
                tables[name] = new TsqlLocalTableDef(name, cols);
            }
            base.ExplicitVisit(node);
        }

        public override void ExplicitVisit(DeclareTableVariableBody node)
        {
            var name = node.VariableName?.Value;
            if (!string.IsNullOrEmpty(name))
            {
                var cols = node.Definition?.ColumnDefinitions?
                    .Select(c => c.ColumnIdentifier?.Value ?? "")
                    .Where(s => s.Length > 0)
                    .ToList() ?? [];
                tables[name] = new TsqlLocalTableDef(name, cols);
            }
            base.ExplicitVisit(node);
        }
    }
}
