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
    public Dictionary<TableReference, string> GeneratedAliasesByNode { get; } = [];
    public Dictionary<string, string> TableNameToGeneratedAlias { get; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<(string Schema, string Table), string> SchemaTableToGeneratedAlias { get; } = new(new SchemaTableKeyComparer());
    public Dictionary<string, TsqlSourceBinding> ByQualifier { get; } = new(StringComparer.OrdinalIgnoreCase);
    public HashSet<string> ActiveCtes { get; } = new(StringComparer.OrdinalIgnoreCase);

    public TsqlQueryScope? Parent { get; init; }

    private sealed class SchemaTableKeyComparer : IEqualityComparer<(string Schema, string Table)>
    {
        public bool Equals((string Schema, string Table) x, (string Schema, string Table) y) =>
            string.Equals(x.Schema, y.Schema, StringComparison.OrdinalIgnoreCase)
            && string.Equals(x.Table, y.Table, StringComparison.OrdinalIgnoreCase);

        public int GetHashCode((string Schema, string Table) obj) =>
            HashCode.Combine(
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.Schema),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.Table));
    }
}

internal enum TsqlAnchorAction
{
    None,
    AlreadyAnchored,
    AddLeading,
    AddAndParenthesize,
    RemoveLeadingOrConjunct
}

internal sealed record TsqlCteColumnSet(IReadOnlyList<string> Columns, bool Complete);

internal sealed record TsqlAnchorPlan(
    TsqlAnchorAction Action,
    List<BooleanExpression>? RemainingConjuncts = null,
    List<string>? RemovedAnchorSlices = null);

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
    private readonly IList<TSqlParserToken>? tokenStream;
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
        this.tokenStream = batchRoot?.ScriptTokenStream;
        if (batchRoot is not null)
        {
            CollectBatchLocalTables(batchRoot);
        }
    }

    public IReadOnlyList<string> AmbiguousColumns => ambiguousOrdered;

    public bool QualifyDefaultSchemaUnresolved { get; private set; }

    public bool QualifyColumnsPartialMetadata { get; private set; }

    public bool ExternalCatalogReferenceSeen { get; private set; }

    public bool NonDefaultModuleCatalogUnresolved { get; private set; }

    private bool metadataSuppressed;
    private string? activeModuleSchema;

    public void SuppressMetadata() => metadataSuppressed = true;

    public string? PushEnclosingModuleSchema(string? moduleSchema)
    {
        var previous = activeModuleSchema;
        if (!string.IsNullOrEmpty(moduleSchema))
            activeModuleSchema = moduleSchema;
        return previous;
    }

    public void PopEnclosingModuleSchema(string? previous) => activeModuleSchema = previous;

    private bool IsInNonDefaultModuleSchema =>
        !string.IsNullOrEmpty(activeModuleSchema)
        && (metadata is null
            || string.IsNullOrEmpty(metadata.DefaultSchema)
            || !string.Equals(activeModuleSchema, metadata.DefaultSchema, StringComparison.OrdinalIgnoreCase));

    private static bool IsUnqualifiedTableRef(SchemaObjectName schemaObject) =>
        schemaObject.SchemaIdentifier is null
        && schemaObject.DatabaseIdentifier is null
        && schemaObject.ServerIdentifier is null;

    internal readonly record struct StatementAliasState(
        HashSet<string>? ExplicitAliases,
        HashSet<string>? OpaqueQualifiers);

    // Explicit aliases and opaque table-source dot-qualifiers declared anywhere inside the current statement
    // (including descendant derived tables and subqueries), populated only when CanAutoGenAliases is active
    // so outer auto-generated aliases never collide with inner aliases or break opaque APPLY/TVF/VALUES references.
    private HashSet<string>? activeStatementExplicitAliases;
    private HashSet<string>? activeStatementOpaqueQualifiers;

    public StatementAliasState? PushStatementExplicitAliases(TSqlFragment stmt)
    {
        var previous = new StatementAliasState(activeStatementExplicitAliases, activeStatementOpaqueQualifiers);
        if (!CanAutoGenAliases)
            return previous;

        var collector = new ExplicitAliasCollector(tokenStream);
        stmt.Accept(collector);
        if (collector.Aliases.Count > 0)
        {
            if (previous.ExplicitAliases is { Count: > 0 })
            {
                var merged = new HashSet<string>(previous.ExplicitAliases, StringComparer.OrdinalIgnoreCase);
                merged.UnionWith(collector.Aliases);
                activeStatementExplicitAliases = merged;
            }
            else
            {
                activeStatementExplicitAliases = collector.Aliases;
            }
        }
        if (collector.OpaqueQualifiers.Count > 0)
        {
            if (previous.OpaqueQualifiers is { Count: > 0 })
            {
                var mergedOpaque = new HashSet<string>(previous.OpaqueQualifiers, StringComparer.OrdinalIgnoreCase);
                mergedOpaque.UnionWith(collector.OpaqueQualifiers);
                activeStatementOpaqueQualifiers = mergedOpaque;
            }
            else
            {
                activeStatementOpaqueQualifiers = collector.OpaqueQualifiers;
            }
        }
        return previous;
    }

    public void PopStatementExplicitAliases(StatementAliasState? previous)
    {
        if (previous is { } prev)
        {
            activeStatementExplicitAliases = prev.ExplicitAliases;
            activeStatementOpaqueQualifiers = prev.OpaqueQualifiers;
        }
    }

    private sealed class ExplicitAliasCollector(IList<TSqlParserToken>? tokenStream = null) : TSqlFragmentVisitor
    {
        public HashSet<string> Aliases { get; } = new(StringComparer.OrdinalIgnoreCase);
        public HashSet<string> OpaqueQualifiers { get; } = new(StringComparer.OrdinalIgnoreCase);

        public override void Visit(TableReference node)
        {
            if (tokenStream is not null && IsOpaqueTableReference(node))
                CollectDotQualifiersInRange(tokenStream, node.FirstTokenIndex, node.LastTokenIndex, OpaqueQualifiers);
            base.Visit(node);
        }

        public override void Visit(TableReferenceWithAlias node)
        {
            if (node.Alias is { Value.Length: > 0 } alias)
                Aliases.Add(alias.Value);
            base.Visit(node);
        }

        public override void Visit(MultiPartIdentifierCallTarget node)
        {
            // Method calls on table columns (e.g. `Orders.Geo.STIsValid()`, `dbo.Orders.XmlCol.value(...)`)
            // carry the table qualifier inside `MultiPartIdentifierCallTarget` instead of `ColumnReferenceExpression`.
            // Mark those qualifiers as opaque so `autoGenAliases` leaves the referenced table unaliased (preventing Msg 4104).
            var idents = node.MultiPartIdentifier?.Identifiers;
            if (idents is { Count: >= 2 })
            {
                for (var k = 0; k < idents.Count - 1; k++)
                {
                    if (!string.IsNullOrEmpty(idents[k].Value))
                        OpaqueQualifiers.Add(idents[k].Value);
                }
            }
            base.Visit(node);
        }

        public override void Visit(FullTextPredicate node)
        {
            // `CONTAINS(Orders.Name, 'x')` / `FREETEXT(Orders.Name, 'x')` / `CONTAINS(Orders.*, 'x')`
            // are emitted token-preservingly; mark any table qualifier referenced inside them as opaque
            // so `autoGenAliases` never invalidates the qualifier (Msg 4104).
            if (node.Columns is { Count: > 0 })
            {
                foreach (var col in node.Columns)
                {
                    var idents = col.MultiPartIdentifier?.Identifiers;
                    if (idents is { Count: >= 2 })
                    {
                        var qual = idents[^2].Value;
                        if (!string.IsNullOrEmpty(qual)) OpaqueQualifiers.Add(qual);
                    }
                }
            }
            if (tokenStream is not null)
                CollectDotQualifiersInRange(tokenStream, node.FirstTokenIndex, node.LastTokenIndex, OpaqueQualifiers);
            base.Visit(node);
        }

        public override void ExplicitVisit(BooleanBinaryExpression node)
        {
            var stack = new Stack<TSqlFragment>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                var cur = stack.Pop();
                if (cur is BooleanBinaryExpression bin)
                {
                    if (bin.SecondExpression is not null) stack.Push(bin.SecondExpression);
                    if (bin.FirstExpression is not null) stack.Push(bin.FirstExpression);
                }
                else
                {
                    cur.Accept(this);
                }
            }
        }

        public override void ExplicitVisit(BinaryExpression node)
        {
            var stack = new Stack<TSqlFragment>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                var cur = stack.Pop();
                if (cur is BinaryExpression bin)
                {
                    if (bin.SecondExpression is not null) stack.Push(bin.SecondExpression);
                    if (bin.FirstExpression is not null) stack.Push(bin.FirstExpression);
                }
                else
                {
                    cur.Accept(this);
                }
            }
        }

        public override void ExplicitVisit(BinaryQueryExpression node)
        {
            var stack = new Stack<TSqlFragment>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                var cur = stack.Pop();
                if (cur is BinaryQueryExpression bin)
                {
                    if (bin.OrderByClause is not null) stack.Push(bin.OrderByClause);
                    if (bin.OffsetClause is not null) stack.Push(bin.OffsetClause);
                    if (bin.SecondQueryExpression is not null) stack.Push(bin.SecondQueryExpression);
                    if (bin.FirstQueryExpression is not null) stack.Push(bin.FirstQueryExpression);
                }
                else
                {
                    cur.Accept(this);
                }
            }
        }

        public override void ExplicitVisit(QualifiedJoin node)
        {
            var stack = new Stack<TSqlFragment>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                var cur = stack.Pop();
                if (cur is QualifiedJoin qj)
                {
                    if (qj.SearchCondition is not null) stack.Push(qj.SearchCondition);
                    if (qj.SecondTableReference is not null) stack.Push(qj.SecondTableReference);
                    if (qj.FirstTableReference is not null) stack.Push(qj.FirstTableReference);
                }
                else
                {
                    cur.Accept(this);
                }
            }
        }

        public override void ExplicitVisit(UnqualifiedJoin node)
        {
            var stack = new Stack<TSqlFragment>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                var cur = stack.Pop();
                if (cur is UnqualifiedJoin uj)
                {
                    if (uj.SecondTableReference is not null) stack.Push(uj.SecondTableReference);
                    if (uj.FirstTableReference is not null) stack.Push(uj.FirstTableReference);
                }
                else
                {
                    cur.Accept(this);
                }
            }
        }
    }

    public void RollbackAmbiguousTo(int count)
    {
        if (count < 0 || count >= ambiguousOrdered.Count) return;
        for (var i = ambiguousOrdered.Count - 1; i >= count; i--)
        {
            ambiguousSeen.Remove(ambiguousOrdered[i]);
            ambiguousOrdered.RemoveAt(i);
        }
    }

    public static readonly HashSet<string> LegacyTableHintNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "NOLOCK", "READUNCOMMITTED", "READCOMMITTED", "READCOMMITTEDLOCK", "REPEATABLEREAD",
        "SERIALIZABLE", "UPDLOCK", "XLOCK", "HOLDLOCK", "TABLOCK", "TABLOCKX", "PAGLOCK",
        "ROWLOCK", "READPAST", "NOWAIT", "FORCESEEK", "FORCESCAN", "SNAPSHOT", "NOEXPAND",
        "FASTFIRSTROW", "KEEPIDENTITY", "KEEPDEFAULTS", "IGNORE_CONSTRAINTS", "IGNORE_TRIGGERS"
    };

    public static bool IsLegacyTableHintCall(SchemaObjectFunctionTableReference tvf) =>
        tvf.Parameters.Count > 0
        && tvf.Parameters.All(p => p is ColumnReferenceExpression { MultiPartIdentifier.Identifiers.Count: 1 } col
            && LegacyTableHintNames.Contains(col.MultiPartIdentifier.Identifiers[0].Value));

    public bool CanQualifyDefaultSchema =>
        !metadataSuppressed
        && classes.Rewrite
        && !disabledRules.Contains("qualifyDefaultSchema")
        && options.QualifyDefaultSchema == "connectionDefault"
        && metadata is not null
        && !string.IsNullOrEmpty(metadata.DefaultSchema);

    public bool CanAutoGenAliases =>
        !metadataSuppressed
        && classes.Rewrite
        && !disabledRules.Contains("autoGenAliases")
        && options.AutoGenAliases != "preserve"
        && metadata is not null;

    public bool CanQualifyColumns =>
        !metadataSuppressed
        && classes.Rewrite
        && !disabledRules.Contains("qualifyColumns")
        && options.QualifyColumns == "qualify"
        && metadata is not null;

    public string? DefaultSchema => metadataSuppressed ? null : metadata?.DefaultSchema;

    public void RecordAmbiguousColumn(string bareColumnName)
    {
        if (string.IsNullOrEmpty(bareColumnName)) return;
        if (ambiguousSeen.Add(bareColumnName))
            ambiguousOrdered.Add(bareColumnName);
    }

    public Dictionary<string, TsqlCteColumnSet> BuildCteColumnMap(
        WithCtesAndXmlNamespaces? withClause,
        TsqlQueryScope? outerScope)
    {
        var map = new Dictionary<string, TsqlCteColumnSet>(StringComparer.OrdinalIgnoreCase);
        if (withClause is null) return map;

        foreach (var cte in withClause.CommonTableExpressions)
        {
            var cteName = cte.ExpressionName?.Value;
            if (string.IsNullOrEmpty(cteName)) continue;

            if (cte.Columns is { Count: > 0 })
            {
                map[cteName] = new TsqlCteColumnSet(cte.Columns.Select(c => c.Value).ToList(), Complete: true);
            }
            else
            {
                var (cols, complete) = InferQueryOutputColumns(cte.QueryExpression, map, outerScope);
                map[cteName] = new TsqlCteColumnSet(cols, complete);
            }
        }
        return map;
    }

    public TsqlQueryScope BuildScope(
        IEnumerable<TableReference>? tableReferences,
        IReadOnlyDictionary<string, TsqlCteColumnSet>? cteColumns,
        TsqlQueryScope? parent = null,
        NamedTableReference? dmlTarget = null,
        string? dmlTargetAlias = null)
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

        // First collect all existing aliases in this query, every enclosing outer scope, and explicit aliases
        // in descendant subqueries of the same statement so autoGenAliases never shadows outer or inner aliases.
        var usedAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (activeStatementExplicitAliases is { Count: > 0 })
        {
            foreach (var a in activeStatementExplicitAliases)
                usedAliases.Add(a);
        }
        if (!string.IsNullOrEmpty(dmlTargetAlias))
            usedAliases.Add(dmlTargetAlias);
        for (var outer = parent; outer is not null; outer = outer.Parent)
        {
            foreach (var src in outer.Sources)
            {
                if (!string.IsNullOrEmpty(src.EffectiveQualifier)) usedAliases.Add(src.EffectiveQualifier);
                if (!string.IsNullOrEmpty(src.ExplicitAlias)) usedAliases.Add(src.ExplicitAlias);
                if (!string.IsNullOrEmpty(src.GeneratedAlias)) usedAliases.Add(src.GeneratedAlias);
                if (!string.IsNullOrEmpty(src.DisplayName)) usedAliases.Add(src.DisplayName);
            }
        }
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

        HashSet<string>? opaqueReferencedQualifiers = activeStatementOpaqueQualifiers is { Count: > 0 }
            ? new HashSet<string>(activeStatementOpaqueQualifiers, StringComparer.OrdinalIgnoreCase)
            : null;
        if (CanAutoGenAliases && tokenStream is not null)
        {
            foreach (var tr in flatRefs)
            {
                if (IsOpaqueTableReference(tr))
                {
                    opaqueReferencedQualifiers ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    CollectDotQualifiersInRange(tokenStream, tr.FirstTokenIndex, tr.LastTokenIndex, opaqueReferencedQualifiers);
                }
            }
        }

        foreach (var tr in flatRefs)
        {
            switch (tr)
            {
                case NamedTableReference named:
                {
                    var isDmlTarget = dmlTarget is not null && (ReferenceEquals(named, dmlTarget) || SameTableRef(named, dmlTarget));
                    var effectiveAlias = named.Alias?.Value ?? (isDmlTarget ? dmlTargetAlias : null);
                    var referencedInOpaque = opaqueReferencedQualifiers is not null
                        && named.SchemaObject.BaseIdentifier?.Value is { Length: > 0 } tblBare
                        && opaqueReferencedQualifiers.Contains(tblBare);
                    AddSchemaObjectSource(
                        scope,
                        named,
                        named.SchemaObject,
                        effectiveAlias,
                        skipAutoAlias: isDmlTarget || referencedInOpaque,
                        usedAliases,
                        cteColumns);
                    break;
                }

                case SchemaObjectFunctionTableReference tvf when IsLegacyTableHintCall(tvf):
                {
                    var referencedInOpaque = opaqueReferencedQualifiers is not null
                        && tvf.SchemaObject.BaseIdentifier?.Value is { Length: > 0 } tvfBare
                        && opaqueReferencedQualifiers.Contains(tvfBare);
                    AddSchemaObjectSource(
                        scope,
                        tvf,
                        tvf.SchemaObject,
                        tvf.Alias?.Value,
                        skipAutoAlias: referencedInOpaque || (dmlTarget is not null && SameSchemaObject(tvf.SchemaObject, dmlTarget.SchemaObject)),
                        usedAliases,
                        cteColumns);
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
                    IReadOnlyList<string> cols;
                    bool complete;
                    if (derived.Columns is { Count: > 0 })
                    {
                        cols = derived.Columns.Select(c => c.Value).ToList();
                        complete = true;
                    }
                    else
                    {
                        (cols, complete) = InferQueryOutputColumns(derived.QueryExpression, cteColumns, scope);
                    }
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
                        ColumnsComplete: complete);
                    scope.Sources.Add(binding);
                    if (!string.IsNullOrEmpty(alias)) scope.ByQualifier[alias] = binding;
                    break;
                }

                case InlineDerivedTable inlineDerived:
                {
                    var alias = inlineDerived.Alias?.Value ?? string.Empty;
                    var cols = inlineDerived.Columns is { Count: > 0 }
                        ? inlineDerived.Columns.Select(c => c.Value).ToList()
                        : (IReadOnlyList<string>)[];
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

                default:
                {
                    // Unknown/opaque table sources (TVFs, PIVOT/UNPIVOT, OPENROWSET, CHANGETABLE, etc.)
                    // must be recorded as incomplete sources so multi-table `qualifyColumns` never mis-attributes columns!
                    var alias = (tr as TableReferenceWithAlias)?.Alias?.Value;
                    var binding = new TsqlSourceBinding(
                        DisplayName: alias ?? string.Empty,
                        ExplicitAlias: alias,
                        GeneratedAlias: null,
                        SchemaName: null,
                        CatalogTableName: null,
                        IsCte: false,
                        IsTempOrVar: false,
                        IsDerived: true,
                        Columns: [],
                        ColumnsComplete: false);
                    scope.Sources.Add(binding);
                    if (!string.IsNullOrEmpty(alias)) scope.ByQualifier[alias] = binding;
                    break;
                }
            }
        }

        return scope;
    }

    private void AddSchemaObjectSource(
        TsqlQueryScope scope,
        TableReference node,
        SchemaObjectName schemaObject,
        string? explicitAlias,
        bool skipAutoAlias,
        HashSet<string> usedAliases,
        IReadOnlyDictionary<string, TsqlCteColumnSet>? cteColumns)
    {
        var bareName = schemaObject.BaseIdentifier?.Value ?? string.Empty;
        var schemaName = schemaObject.SchemaIdentifier?.Value;
        var hasExplicitQualifier = schemaName is not null || schemaObject.DatabaseIdentifier is not null;
        var isTemp = TsqlIdentifierRules.IsTempName(bareName);
        var isCte = !hasExplicitQualifier && !isTemp && scope.ActiveCtes.Contains(bareName);

        IReadOnlyList<string> cols = [];
        var complete = false;
        string? catalogName = null;
        string? resolvedSchema = schemaName;

        var isUnqualifiedInNonDefaultModule = !isCte && !isTemp && IsInNonDefaultModuleSchema && IsUnqualifiedTableRef(schemaObject);
        if (isCte)
        {
            if (cteColumns is not null && cteColumns.TryGetValue(bareName, out var cteInfo))
            {
                cols = cteInfo.Columns;
                complete = cteInfo.Complete;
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
        else if (metadata is not null && !metadataSuppressed)
        {
            if (IsExternalCatalogReference(schemaObject))
            {
                ExternalCatalogReferenceSeen = true;
            }
            else if (isUnqualifiedInNonDefaultModule)
            {
                // Inside a module whose schema differs from DefaultSchema (e.g. `sales.p` when DefaultSchema is `dbo`),
                // SQL Server resolves unqualified names against the module's schema first; never bind them against DefaultSchema.
                NonDefaultModuleCatalogUnresolved = true;
            }
            else
            {
                var cat = metadata.FindTable(schemaName, bareName);
                if (cat is not null)
                {
                    cols = cat.Columns;
                    complete = cat.ColumnsComplete;
                    catalogName = cat.Name;
                    resolvedSchema = cat.Schema;
                }
            }
        }

        string? generatedAlias = null;
        var hasDatabaseOrServer = schemaObject.DatabaseIdentifier is not null || schemaObject.ServerIdentifier is not null;
        if (CanAutoGenAliases && string.IsNullOrEmpty(explicitAlias) && !string.IsNullOrEmpty(bareName) && !skipAutoAlias && !hasDatabaseOrServer && !isUnqualifiedInNonDefaultModule)
        {
            generatedAlias = GenerateAlias(bareName, options.AutoGenAliases, usedAliases);
            usedAliases.Add(generatedAlias);
            scope.GeneratedAliasesByNode[node] = generatedAlias;
            if (!scope.TableNameToGeneratedAlias.ContainsKey(bareName))
                scope.TableNameToGeneratedAlias[bareName] = generatedAlias;
            var effSchema = schemaName ?? resolvedSchema ?? metadata?.DefaultSchema;
            if (!string.IsNullOrEmpty(effSchema) && !scope.SchemaTableToGeneratedAlias.ContainsKey((effSchema, bareName)))
                scope.SchemaTableToGeneratedAlias[(effSchema, bareName)] = generatedAlias;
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
    }

    public bool ShouldQualifyDefaultSchema(NamedTableReference named, TsqlQueryScope? scope) =>
        ShouldQualifyDefaultSchema(named.SchemaObject, scope);

    public bool ShouldQualifyDefaultSchema(SchemaObjectName schemaObject, TsqlQueryScope? scope)
    {
        if (!CanQualifyDefaultSchema) return false;
        if (schemaObject.SchemaIdentifier is not null
            || schemaObject.DatabaseIdentifier is not null
            || schemaObject.ServerIdentifier is not null)
        {
            return false;
        }
        var bare = schemaObject.BaseIdentifier?.Value;
        if (string.IsNullOrEmpty(bare)) return false;
        if (TsqlIdentifierRules.IsTempName(bare) || bare[0] == '@') return false;
        if (scope is not null && scope.ActiveCtes.Contains(bare)) return false;
        if (IsInNonDefaultModuleSchema)
        {
            QualifyDefaultSchemaUnresolved = true;
            return false;
        }
        if (metadata!.FindUniqueTableInDefaultSchema(bare) is null)
        {
            QualifyDefaultSchemaUnresolved = true;
            return false;
        }
        return true;
    }

    public string? FindCatalogTableSpelling(NamedTableReference named) => FindCatalogTableSpelling(named.SchemaObject);

    public string? FindCatalogTableSpelling(SchemaObjectName schemaObject)
    {
        if (metadata is null || metadataSuppressed) return null;
        if (IsExternalCatalogReference(schemaObject))
        {
            ExternalCatalogReferenceSeen = true;
            return null;
        }
        if (IsInNonDefaultModuleSchema && IsUnqualifiedTableRef(schemaObject))
        {
            NonDefaultModuleCatalogUnresolved = true;
            return null;
        }
        var bare = schemaObject.BaseIdentifier?.Value;
        if (string.IsNullOrEmpty(bare)) return null;
        return metadata.FindTable(schemaObject.SchemaIdentifier?.Value, bare)?.Name;
    }

    public string? FindCatalogSchemaSpelling(NamedTableReference named) => FindCatalogSchemaSpelling(named.SchemaObject);

    public string? FindCatalogSchemaSpelling(SchemaObjectName schemaObject)
    {
        if (metadata is null || metadataSuppressed) return null;
        if (IsExternalCatalogReference(schemaObject))
        {
            ExternalCatalogReferenceSeen = true;
            return null;
        }
        var bare = schemaObject.BaseIdentifier?.Value;
        var schema = schemaObject.SchemaIdentifier?.Value;
        if (string.IsNullOrEmpty(bare) || string.IsNullOrEmpty(schema)) return null;
        return metadata.FindTable(schema, bare)?.Schema;
    }

    private bool IsExternalCatalogReference(SchemaObjectName schemaObject)
    {
        if (schemaObject.ServerIdentifier is not null)
            return true;
        if (schemaObject.DatabaseIdentifier is { Value: var dbName } && !string.IsNullOrEmpty(dbName))
        {
            return string.IsNullOrEmpty(metadata?.DatabaseName)
                || !string.Equals(dbName, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    public string? TryResolveGeneratedAliasForQualifier(MultiPartIdentifier qualifier, TsqlQueryScope? scope)
    {
        if (scope is null || qualifier.Identifiers.Count == 0) return null;
        if (qualifier.Identifiers.Count == 1)
        {
            return scope.TableNameToGeneratedAlias.TryGetValue(qualifier.Identifiers[0].Value, out var alias) ? alias : null;
        }
        if (qualifier.Identifiers.Count == 2)
        {
            var schema = qualifier.Identifiers[0].Value;
            var tbl = qualifier.Identifiers[1].Value;
            return scope.SchemaTableToGeneratedAlias.TryGetValue((schema, tbl), out var alias) ? alias : null;
        }
        return null;
    }

    public (string? InsertQualifier, string? ReplaceQualifier, bool StripSchemaQualifier, string? CatalogColumnSpelling) ResolveColumn(
        ColumnReferenceExpression colRef,
        TsqlQueryScope? scope)
    {
        if (scope is null || colRef.MultiPartIdentifier is null || colRef.MultiPartIdentifier.Identifiers.Count == 0)
            return (null, null, false, null);

        var idents = colRef.MultiPartIdentifier.Identifiers;
        var cmp = metadata?.IsCaseSensitiveOrBinary == true ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;

        if (idents.Count >= 2)
        {
            // Already qualified (`t.Col`, `Orders.Col`, or `dbo.Orders.Col`)
            var qualIdent = idents[^2];
            var colIdent = idents[^1];
            string? replaceQual = null;
            var stripSchema = false;

            // If autoGenAliases assigned an alias to an unaliased table in this scope (or an enclosing
            // outer scope for a correlated reference), update existing table- or schema.table-qualified references!
            if (idents.Count == 2)
            {
                if (scope.TableNameToGeneratedAlias.TryGetValue(qualIdent.Value, out var newAlias))
                {
                    replaceQual = newAlias;
                }
                else if (!scope.ByQualifier.ContainsKey(qualIdent.Value))
                {
                    for (var outer = scope.Parent; outer is not null; outer = outer.Parent)
                    {
                        if (outer.TableNameToGeneratedAlias.TryGetValue(qualIdent.Value, out var outerAlias))
                        {
                            if (!IsAliasShadowedBetween(scope, outer, outerAlias))
                                replaceQual = outerAlias;
                            break;
                        }
                        if (outer.ByQualifier.ContainsKey(qualIdent.Value))
                            break;
                    }
                }
            }
            else if (idents.Count == 3)
            {
                if (scope.SchemaTableToGeneratedAlias.TryGetValue((idents[0].Value, idents[1].Value), out var schemaAlias))
                {
                    replaceQual = schemaAlias;
                    stripSchema = true;
                }
                else if (!scope.ByQualifier.ContainsKey(idents[1].Value))
                {
                    for (var outer = scope.Parent; outer is not null; outer = outer.Parent)
                    {
                        if (outer.SchemaTableToGeneratedAlias.TryGetValue((idents[0].Value, idents[1].Value), out var outerSchemaAlias))
                        {
                            if (!IsAliasShadowedBetween(scope, outer, outerSchemaAlias))
                            {
                                replaceQual = outerSchemaAlias;
                                stripSchema = true;
                            }
                            break;
                        }
                        if (outer.ByQualifier.ContainsKey(idents[1].Value))
                            break;
                    }
                }
            }

            string? catSpelling = null;
            var lookupKey = replaceQual ?? qualIdent.Value;
            for (var s = scope; s is not null; s = s.Parent)
            {
                if (s.ByQualifier.TryGetValue(lookupKey, out var src))
                {
                    catSpelling = FindMatchingColumn(src.Columns, colIdent.Value, cmp);
                    break;
                }
            }
            return (null, replaceQual, stripSchema, catSpelling);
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
            return (null, null, false, null);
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
                else if (metadata?.IsPartialColumns == true)
                    QualifyColumnsPartialMetadata = true;
            }
            return (insertQual, null, false, spelling);
        }

        if (matches.Count == 0 && anyIncomplete && CanQualifyColumns && metadata?.IsPartialColumns == true)
            QualifyColumnsPartialMetadata = true;

        return (null, null, false, null);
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

    public TsqlAnchorPlan PlanWhereAnchor(BooleanExpression searchCondition, bool isSelectStatement, TsqlTokenStream? stream = null)
    {
        if (!classes.Rewrite || disabledRules.Contains("whereAnchor"))
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        var mode = options.WhereAnchor;
        if (mode is "preserve" or "TRUE") // TRUE is BigQuery-only; no-op on T-SQL
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        if (mode == "1=1" && options.WhereAnchorScope == "selectOnly" && !isSelectStatement)
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        return PlanAnchorCore(searchCondition, mode, stream);
    }

    public TsqlAnchorPlan PlanHavingAnchor(BooleanExpression searchCondition, TsqlTokenStream? stream = null)
    {
        if (!classes.Rewrite || disabledRules.Contains("havingAnchor"))
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        var mode = options.HavingAnchor;
        if (mode is "preserve" or "TRUE")
            return new TsqlAnchorPlan(TsqlAnchorAction.None);

        return PlanAnchorCore(searchCondition, mode, stream);
    }

    private TsqlAnchorPlan PlanAnchorCore(BooleanExpression root, string mode, TsqlTokenStream? stream)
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

            var firstRemainingIdx = -1;
            for (var i = 0; i < conjuncts.Count; i++)
            {
                if (!IsOneEqualsOne(conjuncts[i]))
                {
                    firstRemainingIdx = i;
                    break;
                }
            }
            if (firstRemainingIdx < 0)
                return new TsqlAnchorPlan(TsqlAnchorAction.None);

            var remaining = new List<BooleanExpression>();
            var removedSlices = new List<string>();
            for (var i = 0; i < conjuncts.Count; i++)
            {
                if (!IsOneEqualsOne(conjuncts[i]))
                {
                    remaining.Add(conjuncts[i]);
                    continue;
                }

                // Coalesce contiguous runs of removed `1 = 1` anchors into a single exact source slice
                // (e.g. `1 = 1 and 1 = 1 AND` or `AND 1 = 1 and 1 = 1`) so mixed-case consecutive runs
                // verify and boundary-shift cleanly as one contiguous unit under Casing: OFF!
                var runStart = i;
                var runEnd = i;
                while (runEnd + 1 < conjuncts.Count && IsOneEqualsOne(conjuncts[runEnd + 1]))
                    runEnd++;

                var andBefore = runStart > firstRemainingIdx;
                string slice;
                if (stream is not null)
                {
                    if (andBefore)
                    {
                        var leadAndIdx = stream.FindTokenIndex(TSqlTokenType.And, conjuncts[runStart - 1].LastTokenIndex + 1, conjuncts[runStart].FirstTokenIndex - 1);
                        var startTok = leadAndIdx >= 0 ? leadAndIdx : conjuncts[runStart].FirstTokenIndex;
                        slice = stream.GetRawSlice(startTok, conjuncts[runEnd].LastTokenIndex);
                    }
                    else
                    {
                        var trailAndIdx = stream.FindTokenIndex(TSqlTokenType.And, conjuncts[runEnd].LastTokenIndex + 1, conjuncts[runEnd + 1].FirstTokenIndex - 1);
                        var endTok = trailAndIdx >= 0 ? trailAndIdx : conjuncts[runEnd].LastTokenIndex;
                        slice = stream.GetRawSlice(conjuncts[runStart].FirstTokenIndex, endTok);
                    }
                }
                else
                {
                    var parts = new List<string>();
                    for (var k = runStart; k <= runEnd; k++)
                        parts.Add(andBefore ? "AND 1 = 1" : "1 = 1 AND");
                    slice = string.Join(' ', parts);
                }
                removedSlices.Add(slice);
                i = runEnd;
            }

            if (removedSlices.Count == 0 || remaining.Count == 0)
                return new TsqlAnchorPlan(TsqlAnchorAction.None);

            return new TsqlAnchorPlan(TsqlAnchorAction.RemoveLeadingOrConjunct, remaining, removedSlices);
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
        var stack = new Stack<BooleanExpression>();
        stack.Push(expr);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            if (cur is BooleanBinaryExpression bin)
            {
                if (bin.BinaryExpressionType == BooleanBinaryExpressionType.Or) return true;
                stack.Push(bin.SecondExpression);
                stack.Push(bin.FirstExpression);
            }
        }
        return false;
    }

    public static bool TryFlattenTopLevelAnd(BooleanExpression expr, List<BooleanExpression> output)
    {
        var stack = new Stack<BooleanExpression>();
        stack.Push(expr);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            if (cur is BooleanBinaryExpression bin)
            {
                if (bin.BinaryExpressionType == BooleanBinaryExpressionType.Or) return false;
                stack.Push(bin.SecondExpression);
                stack.Push(bin.FirstExpression);
            }
            else
            {
                output.Add(cur);
            }
        }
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
        var stack = new Stack<TableReference>();
        stack.Push(tr);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            switch (cur)
            {
                case QualifiedJoin qj:
                    stack.Push(qj.SecondTableReference);
                    stack.Push(qj.FirstTableReference);
                    break;
                case UnqualifiedJoin uj:
                    stack.Push(uj.SecondTableReference);
                    stack.Push(uj.FirstTableReference);
                    break;
                case JoinParenthesisTableReference jpt:
                    stack.Push(jpt.Join);
                    break;
                default:
                    output.Add(cur);
                    break;
            }
        }
    }

    private bool SameTableRef(NamedTableReference a, NamedTableReference b) =>
        SameSchemaObject(a.SchemaObject, b.SchemaObject);

    private bool SameSchemaObject(SchemaObjectName a, SchemaObjectName b)
    {
        var defaultSchema = metadata?.DefaultSchema ?? "dbo";
        var aSchema = string.IsNullOrEmpty(a.SchemaIdentifier?.Value) ? defaultSchema : a.SchemaIdentifier.Value;
        var bSchema = string.IsNullOrEmpty(b.SchemaIdentifier?.Value) ? defaultSchema : b.SchemaIdentifier.Value;
        return string.Equals(a.BaseIdentifier?.Value, b.BaseIdentifier?.Value, StringComparison.OrdinalIgnoreCase)
            && string.Equals(aSchema, bSchema, StringComparison.OrdinalIgnoreCase)
            && string.Equals(a.DatabaseIdentifier?.Value, b.DatabaseIdentifier?.Value, StringComparison.OrdinalIgnoreCase)
            && string.Equals(a.ServerIdentifier?.Value, b.ServerIdentifier?.Value, StringComparison.OrdinalIgnoreCase);
    }

    private static (IReadOnlyList<string> Columns, bool Complete) InferQueryOutputColumns(
        QueryExpression? query,
        IReadOnlyDictionary<string, TsqlCteColumnSet>? cteColumns,
        TsqlQueryScope? outerScope)
    {
        var result = new List<string>();
        while (query is QueryParenthesisExpression paren)
            query = paren.QueryExpression;
        if (query is BinaryQueryExpression bin)
            query = bin.FirstQueryExpression;
        if (query is not QuerySpecification spec || spec.SelectElements.Count == 0)
            return (result, false);

        var complete = true;
        foreach (var elem in spec.SelectElements)
        {
            if (elem is SelectScalarExpression scalar)
            {
                if (scalar.ColumnName?.Value is { Length: > 0 } aliasName)
                {
                    result.Add(aliasName);
                }
                else if (scalar.Expression is ColumnReferenceExpression colRef
                    && colRef.ColumnType == ColumnType.Regular
                    && colRef.MultiPartIdentifier?.Identifiers is { Count: > 0 } ids)
                {
                    result.Add(ids[^1].Value);
                }
                else
                {
                    complete = false;
                }
            }
            else
            {
                // SelectStarExpression (`*` / `t.*`) or other non-scalar element: output column set is incomplete
                complete = false;
            }
        }
        return (result, complete && result.Count > 0);
    }

    private void CollectBatchLocalTables(TSqlFragment root)
    {
        // Iterative statement-tree walk (zero C# stack recursion on deeply nested blocks).
        foreach (var stmt in TsqlCasingRules.EnumerateStatementsIterative(root))
        {
            if (stmt is CreateTableStatement createTbl)
            {
                var name = createTbl.SchemaObjectName?.BaseIdentifier?.Value;
                if (!string.IsNullOrEmpty(name) && TsqlIdentifierRules.IsTempName(name))
                {
                    var cols = createTbl.Definition?.ColumnDefinitions?
                        .Select(c => c.ColumnIdentifier?.Value ?? "")
                        .Where(s => s.Length > 0)
                        .ToList() ?? [];
                    batchLocalTables[name] = new TsqlLocalTableDef(name, cols);
                }
            }
            else if (stmt is DeclareTableVariableStatement declTbl && declTbl.Body is { } body)
            {
                AddDeclareTableVariableBody(body);
            }
            else if (stmt is FunctionStatementBody { ReturnType: TableValuedFunctionReturnType { DeclareTableVariableBody: { } tvfBody } })
            {
                AddDeclareTableVariableBody(tvfBody);
            }
        }
    }

    private void AddDeclareTableVariableBody(DeclareTableVariableBody body)
    {
        var name = body.VariableName?.Value;
        if (!string.IsNullOrEmpty(name))
        {
            var cols = body.Definition?.ColumnDefinitions?
                .Select(c => c.ColumnIdentifier?.Value ?? "")
                .Where(s => s.Length > 0)
                .ToList() ?? [];
            batchLocalTables[name] = new TsqlLocalTableDef(name, cols);
        }
    }

    private static bool IsOpaqueTableReference(TableReference tr) => tr switch
    {
        NamedTableReference => false,
        QueryDerivedTable => false,
        VariableTableReference => false,
        OpenJsonTableReference => false,
        JoinParenthesisTableReference => false,
        QualifiedJoin => false,
        UnqualifiedJoin => false,
        SchemaObjectFunctionTableReference tvf when IsLegacyTableHintCall(tvf) => false,
        _ => true
    };

    private static void CollectDotQualifiersInRange(
        IList<TSqlParserToken> stream,
        int startIdx,
        int endIdx,
        HashSet<string> target)
    {
        if (startIdx < 0 || endIdx < startIdx) return;
        var hi = Math.Min(endIdx, stream.Count - 1);
        for (var i = startIdx; i <= hi; i++)
        {
            var tok = stream[i];
            if (tok.TokenType is not (TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier))
                continue;
            // Check whether the next non-trivia/non-comment token is `.`
            var next = i + 1;
            while (next <= hi && (TsqlTokenStream.IsTrivia(stream[next].TokenType) || TsqlTokenStream.IsComment(stream[next].TokenType)))
                next++;
            if (next <= hi && stream[next].TokenType == TSqlTokenType.Dot && tok.Text is { Length: > 0 } raw)
            {
                target.Add(UnquoteIdentText(raw));
            }
        }
    }

    private static string UnquoteIdentText(string raw)
    {
        if (raw.Length >= 2 && raw[0] == '[' && raw[^1] == ']')
            return raw[1..^1].Replace("]]", "]", StringComparison.Ordinal);
        if (raw.Length >= 2 && raw[0] == '"' && raw[^1] == '"')
            return raw[1..^1].Replace("\"\"", "\"", StringComparison.Ordinal);
        return raw;
    }

    private static bool IsAliasShadowedBetween(TsqlQueryScope inner, TsqlQueryScope outer, string alias)
    {
        for (var cur = inner; cur is not null && !ReferenceEquals(cur, outer); cur = cur.Parent)
        {
            if (cur.ByQualifier.ContainsKey(alias))
                return true;
        }
        return false;
    }
}
