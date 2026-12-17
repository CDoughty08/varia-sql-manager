using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Language.Formatting.TsqlFormatterRules;

namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Full T-SQL CST/Doc-IR pretty-printer built directly over <see cref="TSql180Parser"/>
/// (<see cref="TSqlFragment"/> + <see cref="TSqlFragment.ScriptTokenStream"/>) and
/// <see cref="SqlFormatCore"/> Doc-IR — explicitly NOT <c>Sql180ScriptGenerator</c>,
/// preserving comments, sentinels, layout, alignment, and multi-class verification invariants.
/// </summary>
internal sealed class TsqlFormatter : ISqlDialectFormatter
{
    public const int MaxParseParenDepth = ResultNames.MaxParenDepth; // 128
    public const int MaxParseBlockDepth = 128;
    public const int MaxParseElseIfChainDepth = 1_000;
    public const int MaxParseOperatorChainLength = 50_000;
    public const int MaxParseStatementOperators = 120_000;
    public const int MaxParseUnaryPrefixDepth = 512;
    public const int MaxParseMethodChainLength = 256;
    public const int MaxParsePendingJoinDepth = 128;
    public const int MaxParseNestedParenJoinDepth = 12;

    public SqlFormatDialect Dialect => SqlFormatDialect.Tsql;

    public DialectFormatOutput Format(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata = null) =>
        Format(
            maskedSql,
            sentinelPrefix,
            options,
            enabledClasses,
            behavior,
            disabledRules,
            printConfig,
            cancellationToken,
            metadata,
            QuotedIdentifierState.On);

    internal DialectFormatOutput Format(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQuotedIdentifiers,
        IReadOnlySet<string>? sqlCmdIncludeSentinels = null,
        bool suppressFinalSemicolon = false,
        bool initialCatalogInvalidatedByUse = false,
        bool verifyPerStatement = false)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(maskedSql))
        {
            return new DialectFormatOutput(maskedSql, [], [], [], [], HadParseErrors: false);
        }

        // ScriptDom's recursive-descent parser can overflow 512 KB / 1 MB ThreadPool stacks on deeply
        // nested expressions or long operator chains; always execute on the dedicated 32 MB format worker.
        return TsqlScopeReader.RunOnFormatThread(
            () => FormatCore(
                maskedSql,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                cancellationToken,
                metadata,
                initialQuotedIdentifiers,
                sqlCmdIncludeSentinels,
                suppressFinalSemicolon,
                initialCatalogInvalidatedByUse,
                verifyPerStatement),
            cancellationToken);
    }

    /// <summary>
    /// Targeted Layout-OFF AST in-place pass for T-SQL: applies <c>colAliasAs</c>, <c>tableAliasAs</c>,
    /// and <c>qualifyColumns</c> directly at original token offsets without mutating any whitespace,
    /// indentation, linebreaks, comments, or <c>semicolonWith</c>.
    /// </summary>
    internal DialectFormatOutput ApplyInPlaceAstEdits(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQuotedIdentifiers,
        bool initialCatalogInvalidatedByUse,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(maskedSql))
            return new DialectFormatOutput(maskedSql, [], [], [], [], HadParseErrors: false);

        return TsqlScopeReader.RunOnFormatThread(
            () => ApplyInPlaceAstEditsCore(
                maskedSql,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                metadata,
                initialQuotedIdentifiers,
                initialCatalogInvalidatedByUse,
                cancellationToken),
            cancellationToken);
    }

    private static DialectFormatOutput ApplyInPlaceAstEditsCore(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQuotedIdentifiers,
        bool initialCatalogInvalidatedByUse,
        CancellationToken cancellationToken)
    {
        var declaredEdits = new List<DeclaredTokenEdit>();
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var ambiguous = new List<string>();
        var ambiguousSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var extraInactive = new List<FormatSqlInactiveRule>();
        var qualifyColumnsPartialMetadata = false;
        var externalCatalogReferenceSeen = false;
        var nonDefaultModuleCatalogUnresolved = false;
        var catalogInvalidatedByUse = initialCatalogInvalidatedByUse;
        var hadParseErrors = false;
        string? firstParseError = null;

        var segments = SplitBatchesOnGo(maskedSql, cancellationToken);
        var output = new StringBuilder(maskedSql.Length + 64);
        var currentQiState = initialQuotedIdentifiers;
        var parsers = new ParserPair();
        var currentLine = 1;

        foreach (var seg in segments)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var segLines = CountNewlines(seg.Text);
            if (seg.IsGoLine || string.IsNullOrWhiteSpace(seg.Text))
            {
                output.Append(seg.Text);
                currentLine += segLines;
                continue;
            }

            var batchText = seg.Text;
            var depthError = CheckNestingDepth(batchText, currentLine, cancellationToken);
            if (depthError is not null)
            {
                hadParseErrors = true;
                firstParseError ??= depthError;
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", currentLine, currentLine + segLines, depthError));
                currentQiState = ScanQuotedIdentifierStateFromText(batchText, currentQiState, sqlCmdIncludeSentinels: null, cancellationToken);
                if (behavior.ParseFailurePolicy == "abort")
                    return new DialectFormatOutput(maskedSql, [], conflicts, skippedSpans, ambiguous, HadParseErrors: true, ParseErrorMessage: depthError, Aborted: true, AbortReason: depthError);
                output.Append(batchText);
                currentLine += segLines;
                continue;
            }

            var parser = parsers.Get(currentQiState != QuotedIdentifierState.Off);
            TSqlFragment fragment;
            IList<ParseError> errors;
            using (var reader = new StringReader(batchText))
            {
                fragment = parser.Parse(reader, out errors);
            }

            if (errors.Count > 0)
            {
                hadParseErrors = true;
                var err = errors[0];
                var absLine = currentLine + Math.Max(0, err.Line - 1);
                var errMsg = FormatParseErrorMessage(absLine, err.Column, err.Message);
                firstParseError ??= errMsg;
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", currentLine, currentLine + segLines, errMsg));
                currentQiState = ScanQuotedIdentifierStateFromText(batchText, currentQiState, sqlCmdIncludeSentinels: null, cancellationToken);
                if (metadata is not null && !catalogInvalidatedByUse)
                {
                    var skippedDb = ScanLastUseDatabaseFromText(batchText, cancellationToken);
                    if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                        catalogInvalidatedByUse = true;
                }
                if (behavior.ParseFailurePolicy == "abort")
                    return new DialectFormatOutput(maskedSql, [], conflicts, skippedSpans, ambiguous, HadParseErrors: true, ParseErrorMessage: errMsg, Aborted: true, AbortReason: errMsg);
                output.Append(batchText);
                currentLine += segLines;
                continue;
            }

            var inPlaceOptions = options with { AutoGenAliases = "preserve", QualifyDefaultSchema = "preserve" };
            var qiTimeline = BuildQuotedIdentifierTimeline(fragment, currentQiState, sqlCmdIncludeSentinels: null, out var nextQiState);
            var tokenStreamList = fragment.ScriptTokenStream ?? [];
            var casing = new TsqlCasingRules(inPlaceOptions, enabledClasses, disabledRules, tokenStreamList, fragment);
            var identifiers = new TsqlIdentifierRules(
                inPlaceOptions,
                enabledClasses,
                disabledRules,
                sentinelPrefix,
                metadata,
                casing,
                declaredEdits,
                tokenStreamList,
                tokIdx => ResolveQuotedIdentifierStateAt(qiTimeline, currentQiState, tokIdx));
            var scopeRules = new TsqlScopeAndRewriteRules(inPlaceOptions, enabledClasses, disabledRules, metadata, fragment);
            if (catalogInvalidatedByUse) scopeRules.SuppressMetadata();

            var visitor = new TsqlInPlaceEditVisitor(
                tokenStreamList,
                sentinelPrefix,
                inPlaceOptions,
                enabledClasses,
                disabledRules,
                metadata,
                casing,
                identifiers,
                scopeRules,
                catalogInvalidatedByUse,
                cancellationToken);
            if (fragment is TSqlScript script)
            {
                foreach (var batch in script.Batches)
                {
                    foreach (var stmt in batch.Statements)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        if (stmt is UseStatement useStmt && metadata is not null && !string.IsNullOrEmpty(useStmt.DatabaseName?.Value))
                        {
                            if (!string.Equals(useStmt.DatabaseName.Value, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                            {
                                catalogInvalidatedByUse = true;
                                scopeRules.SuppressMetadata();
                            }
                            continue;
                        }
                        stmt.Accept(visitor);
                    }
                }
            }
            else
            {
                fragment.Accept(visitor);
            }

            if (visitor.Edits.Count == 0)
            {
                output.Append(batchText);
            }
            else
            {
                // Apply edits in a single O(N) forward pass so untouched bytes stay verbatim in linear time & memory.
                // OrderBy/ThenBy is stable, tie-breaking equal StartOffset deterministically by DeleteLength then insertion order.
                var orderedEdits = visitor.Edits
                    .OrderBy(e => e.StartOffset)
                    .ThenBy(e => e.DeleteLength);
                var pos = 0;
                foreach (var edit in orderedEdits)
                {
                    if (edit.StartOffset < pos || edit.StartOffset + edit.DeleteLength > batchText.Length) continue;
                    if (edit.StartOffset > pos)
                        output.Append(batchText, pos, edit.StartOffset - pos);
                    if (edit.InsertText.Length > 0)
                        output.Append(edit.InsertText);
                    pos = edit.StartOffset + edit.DeleteLength;
                    declaredEdits.Add(edit.DeclaredEdit);
                }
                if (pos < batchText.Length)
                    output.Append(batchText, pos, batchText.Length - pos);
            }

            foreach (var amb in scopeRules.AmbiguousColumns)
                if (ambiguousSeen.Add(amb)) ambiguous.Add(amb);
            qualifyColumnsPartialMetadata |= scopeRules.QualifyColumnsPartialMetadata;
            externalCatalogReferenceSeen |= scopeRules.ExternalCatalogReferenceSeen;
            nonDefaultModuleCatalogUnresolved |= scopeRules.NonDefaultModuleCatalogUnresolved;
            currentQiState = nextQiState;
            currentLine += segLines;
        }

        var addedQualifyInactive = false;
        void AddQualifyInactive()
        {
            if (addedQualifyInactive) return;
            addedQualifyInactive = true;
            extraInactive.Add(new FormatSqlInactiveRule("qualifyColumns", "requiresMetadata"));
        }

        if (qualifyColumnsPartialMetadata)
        {
            AddQualifyInactive();
            conflicts.Add(new FormatSqlConflict("qualifyColumns", "Some tables lacked complete column metadata; unqualified columns in those queries were left unchanged."));
        }
        if ((catalogInvalidatedByUse || externalCatalogReferenceSeen || nonDefaultModuleCatalogUnresolved)
            && enabledClasses.Rewrite
            && options.QualifyColumns == "qualify"
            && !disabledRules.Contains("qualifyColumns"))
        {
            AddQualifyInactive();
        }

        return new DialectFormatOutput(
            output.ToString(),
            declaredEdits,
            conflicts,
            skippedSpans,
            ambiguous,
            HadParseErrors: hadParseErrors,
            ParseErrorMessage: firstParseError,
            InactiveRules: extraInactive);
    }

    private sealed class TsqlInPlaceEditVisitor : TSqlFragmentVisitor
    {
        public readonly record struct InPlaceEdit(int StartOffset, int DeleteLength, string InsertText, DeclaredTokenEdit DeclaredEdit);

        private readonly IList<TSqlParserToken> tokens;
        private readonly string sentinelPrefix;
        private readonly SqlFormatResolvedOptions options;
        private readonly FormatEnabledClasses classes;
        private readonly IReadOnlySet<string> disabledRules;
        private readonly TsqlCasingRules casing;
        private readonly TsqlIdentifierRules identifiers;
        private readonly TsqlScopeAndRewriteRules scopeRules;
        private readonly CancellationToken cancellationToken;
        private readonly string colAsMode;
        private readonly string tblAsMode;

        private readonly Stack<Dictionary<string, TsqlCteColumnSet>?> cteStack = new();
        private readonly Stack<TsqlQueryScope?> scopeStack = new();
        private readonly Stack<HashSet<string>> selectAliasStack = new();
        private int suppressQualifyDepth;
        private int inOrderByDepth;
        private int workCounter;

        public List<InPlaceEdit> Edits { get; } = [];

        public TsqlInPlaceEditVisitor(
            IList<TSqlParserToken> tokens,
            string sentinelPrefix,
            SqlFormatResolvedOptions options,
            FormatEnabledClasses classes,
            IReadOnlySet<string> disabledRules,
            SqlFormatCatalogMetadata? metadata,
            TsqlCasingRules casing,
            TsqlIdentifierRules identifiers,
            TsqlScopeAndRewriteRules scopeRules,
            bool catalogInvalidatedByUse,
            CancellationToken cancellationToken)
        {
            _ = metadata;
            _ = catalogInvalidatedByUse;
            this.tokens = tokens;
            this.sentinelPrefix = sentinelPrefix;
            this.options = options;
            this.classes = classes;
            this.disabledRules = disabledRules;
            this.casing = casing;
            this.identifiers = identifiers;
            this.scopeRules = scopeRules;
            this.cancellationToken = cancellationToken;
            colAsMode = classes.Normalize && !disabledRules.Contains("colAliasAs") && options.ColAliasStyle != "equalsLeft"
                ? options.ColAliasAs
                : "preserve";
            tblAsMode = classes.Normalize && !disabledRules.Contains("tableAliasAs")
                ? options.TableAliasAs
                : "preserve";
        }

        private bool IsSentinel(string? text) =>
            !string.IsNullOrEmpty(sentinelPrefix) && !string.IsNullOrEmpty(text) && text.Contains(sentinelPrefix, StringComparison.Ordinal);

        private Dictionary<string, TsqlCteColumnSet>? CurrentCtes => cteStack.Count > 0 ? cteStack.Peek() : null;
        private TsqlQueryScope? CurrentScope => scopeStack.Count > 0 ? scopeStack.Peek() : null;

        private void VisitWithCtes(WithCtesAndXmlNamespaces? withClause, Action visitBody)
        {
            if (withClause is null)
            {
                visitBody();
                return;
            }
            var fullMap = scopeRules.BuildCteColumnMap(withClause, CurrentScope);
            var progressiveMap = new Dictionary<string, TsqlCteColumnSet>(StringComparer.OrdinalIgnoreCase);
            if (CurrentCtes is { Count: > 0 } outerCtes)
            {
                foreach (var kv in outerCtes) progressiveMap[kv.Key] = kv.Value;
            }
            withClause.XmlNamespaces?.Accept(this);
            cteStack.Push(progressiveMap);
            try
            {
                foreach (var cte in withClause.CommonTableExpressions)
                {
                    var cteName = cte.ExpressionName?.Value;
                    // Push each CTE before subsequent CTE bodies so chained CTEs (`WITH x AS (...), y AS (... FROM x)`) resolve x cleanly.
                    if (!string.IsNullOrEmpty(cteName) && fullMap.TryGetValue(cteName, out var cteCols))
                        progressiveMap[cteName] = cteCols;
                    cte.QueryExpression?.Accept(this);
                }
                visitBody();
            }
            finally { cteStack.Pop(); }
        }

        public override void ExplicitVisit(SelectStatement node) =>
            VisitWithCtes(node.WithCtesAndXmlNamespaces, () =>
            {
                node.QueryExpression?.Accept(this);
                node.ComputeClauses?.ToList().ForEach(c => c.Accept(this));
                node.Into?.Accept(this);
                node.On?.Accept(this);
            });

        public override void ExplicitVisit(InsertStatement node) =>
            VisitWithCtes(node.WithCtesAndXmlNamespaces, () => node.InsertSpecification?.Accept(this));

        public override void ExplicitVisit(InsertSpecification node)
        {
            suppressQualifyDepth++;
            try
            {
                node.Target?.Accept(this);
                foreach (var c in node.Columns) c.Accept(this);
                node.OutputClause?.Accept(this);
                node.OutputIntoClause?.Accept(this);
            }
            finally { suppressQualifyDepth--; }
            node.InsertSource?.Accept(this);
        }

        public override void ExplicitVisit(UpdateStatement node) =>
            VisitWithCtes(node.WithCtesAndXmlNamespaces, () => node.UpdateSpecification?.Accept(this));

        public override void ExplicitVisit(UpdateSpecification node)
        {
            var namedTarget = node.Target as NamedTableReference;
            var scope = scopeRules.BuildScope(
                node.FromClause?.TableReferences,
                CurrentCtes,
                CurrentScope,
                dmlTarget: namedTarget,
                dmlTargetAlias: namedTarget?.Alias?.Value);
            scopeStack.Push(scope);
            try
            {
                node.TopRowFilter?.Accept(this);
                node.Target?.Accept(this);
                foreach (var setClause in node.SetClauses) setClause.Accept(this);
                node.FromClause?.Accept(this);
                node.WhereClause?.Accept(this);
                suppressQualifyDepth++;
                try
                {
                    node.OutputClause?.Accept(this);
                    node.OutputIntoClause?.Accept(this);
                }
                finally { suppressQualifyDepth--; }
            }
            finally { scopeStack.Pop(); }
        }

        public override void ExplicitVisit(AssignmentSetClause node)
        {
            suppressQualifyDepth++;
            try { node.Column?.Accept(this); }
            finally { suppressQualifyDepth--; }
            node.NewValue?.Accept(this);
        }

        public override void ExplicitVisit(DeleteStatement node) =>
            VisitWithCtes(node.WithCtesAndXmlNamespaces, () => node.DeleteSpecification?.Accept(this));

        public override void ExplicitVisit(MergeStatement node) =>
            VisitWithCtes(node.WithCtesAndXmlNamespaces, () => node.MergeSpecification?.Accept(this));

        public override void ExplicitVisit(MergeSpecification node)
        {
            if (tblAsMode != "preserve"
                && node.TableAlias is { } alias
                && alias.FirstTokenIndex >= 0
                && alias.FirstTokenIndex < tokens.Count
                && !IsSentinel(tokens[alias.FirstTokenIndex].Text))
            {
                var asIdx = FindPrecedingAsTokenIndex(alias.FirstTokenIndex - 1);
                RecordAsEdit(tblAsMode, "tableAliasAs", alias.FirstTokenIndex, asIdx);
            }
            var refs = node.TableReference is not null ? new[] { node.TableReference } : null;
            var namedTarget = node.Target as NamedTableReference;
            var scope = scopeRules.BuildScope(
                refs,
                CurrentCtes,
                CurrentScope,
                dmlTarget: namedTarget,
                dmlTargetAlias: node.TableAlias?.Value ?? namedTarget?.Alias?.Value);
            scopeStack.Push(scope);
            try
            {
                node.TopRowFilter?.Accept(this);
                node.Target?.Accept(this);
                node.TableReference?.Accept(this);
                node.SearchCondition?.Accept(this);
                foreach (var action in node.ActionClauses) action.Accept(this);
                suppressQualifyDepth++;
                try
                {
                    node.OutputClause?.Accept(this);
                    node.OutputIntoClause?.Accept(this);
                }
                finally { suppressQualifyDepth--; }
            }
            finally { scopeStack.Pop(); }
        }

        public override void ExplicitVisit(InsertMergeAction node)
        {
            suppressQualifyDepth++;
            try
            {
                foreach (var c in node.Columns) c.Accept(this);
            }
            finally { suppressQualifyDepth--; }
            node.Source?.Accept(this);
        }

        public override void ExplicitVisit(DeleteSpecification node)
        {
            var namedTarget = node.Target as NamedTableReference;
            var scope = scopeRules.BuildScope(
                node.FromClause?.TableReferences,
                CurrentCtes,
                CurrentScope,
                dmlTarget: namedTarget,
                dmlTargetAlias: namedTarget?.Alias?.Value);
            scopeStack.Push(scope);
            try
            {
                node.TopRowFilter?.Accept(this);
                node.Target?.Accept(this);
                node.FromClause?.Accept(this);
                node.WhereClause?.Accept(this);
                suppressQualifyDepth++;
                try
                {
                    node.OutputClause?.Accept(this);
                    node.OutputIntoClause?.Accept(this);
                }
                finally { suppressQualifyDepth--; }
            }
            finally { scopeStack.Pop(); }
        }

        private void Tick()
        {
            if ((++workCounter & 255) == 0)
                cancellationToken.ThrowIfCancellationRequested();
        }

        public override void Visit(TSqlFragment node) => Tick();

        private void VisitModuleBody(string? moduleSchema, TSqlFragment node)
        {
            Tick();
            var prev = scopeRules.PushEnclosingModuleSchema(moduleSchema);
            try { node.AcceptChildren(this); }
            finally { scopeRules.PopEnclosingModuleSchema(prev); }
        }

        public override void ExplicitVisit(CreateProcedureStatement node) => VisitModuleBody(node.ProcedureReference?.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(AlterProcedureStatement node) => VisitModuleBody(node.ProcedureReference?.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateOrAlterProcedureStatement node) => VisitModuleBody(node.ProcedureReference?.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateFunctionStatement node) => VisitModuleBody(node.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(AlterFunctionStatement node) => VisitModuleBody(node.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateOrAlterFunctionStatement node) => VisitModuleBody(node.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateViewStatement node) => VisitModuleBody(node.SchemaObjectName?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(AlterViewStatement node) => VisitModuleBody(node.SchemaObjectName?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateOrAlterViewStatement node) => VisitModuleBody(node.SchemaObjectName?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateTriggerStatement node) => VisitModuleBody(node.Name?.SchemaIdentifier?.Value ?? node.TriggerObject?.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(AlterTriggerStatement node) => VisitModuleBody(node.Name?.SchemaIdentifier?.Value ?? node.TriggerObject?.Name?.SchemaIdentifier?.Value, node);
        public override void ExplicitVisit(CreateOrAlterTriggerStatement node) => VisitModuleBody(node.Name?.SchemaIdentifier?.Value ?? node.TriggerObject?.Name?.SchemaIdentifier?.Value, node);

        // M1: Iterative explicit-stack overrides for deep left/right-recursive spines (no StackOverflowException on long chains!)
        public override void ExplicitVisit(BooleanBinaryExpression node)
        {
            var stack = new Stack<BooleanExpression>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                Tick();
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
            var stack = new Stack<ScalarExpression>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                Tick();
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
            var stack = new Stack<QueryExpression>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                Tick();
                var cur = stack.Pop();
                if (cur is BinaryQueryExpression bin)
                {
                    if (bin.OrderByClause is not null) bin.OrderByClause.Accept(this);
                    if (bin.OffsetClause is not null) bin.OffsetClause.Accept(this);
                    if (bin.ForClause is not null) bin.ForClause.Accept(this);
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
            var stack = new Stack<TableReference>();
            var conditions = new List<BooleanExpression>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                Tick();
                var cur = stack.Pop();
                if (cur is QualifiedJoin qj)
                {
                    if (qj.SearchCondition is not null) conditions.Add(qj.SearchCondition);
                    if (qj.SecondTableReference is not null) stack.Push(qj.SecondTableReference);
                    if (qj.FirstTableReference is not null) stack.Push(qj.FirstTableReference);
                }
                else if (cur is UnqualifiedJoin uj)
                {
                    if (uj.SecondTableReference is not null) stack.Push(uj.SecondTableReference);
                    if (uj.FirstTableReference is not null) stack.Push(uj.FirstTableReference);
                }
                else
                {
                    cur.Accept(this);
                }
            }
            foreach (var cond in conditions) cond.Accept(this);
        }

        public override void ExplicitVisit(UnqualifiedJoin node)
        {
            var stack = new Stack<TableReference>();
            stack.Push(node);
            while (stack.Count > 0)
            {
                Tick();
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

        public override void ExplicitVisit(SchemaObjectFunctionTableReference node)
        {
            Tick();
            Visit((TableReferenceWithAlias)node);
            if (TsqlScopeAndRewriteRules.IsLegacyTableHintCall(node))
            {
                suppressQualifyDepth++;
                try
                {
                    foreach (var p in node.Parameters) p.Accept(this);
                }
                finally { suppressQualifyDepth--; }
            }
            else
            {
                foreach (var p in node.Parameters) p.Accept(this);
            }
        }

        public override void ExplicitVisit(QuerySpecification node)
        {
            Tick();
            var scope = scopeRules.BuildScope(node.FromClause?.TableReferences, CurrentCtes, CurrentScope);
            var aliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var elem in node.SelectElements)
            {
                if (elem is SelectScalarExpression { ColumnName: { } colName })
                {
                    var aliasVal = colName.Identifier?.Value ?? colName.Value;
                    if (!string.IsNullOrEmpty(aliasVal)) aliases.Add(aliasVal);
                }
            }

            var prevOrderByDepth = inOrderByDepth;
            inOrderByDepth = 0;
            scopeStack.Push(scope);
            selectAliasStack.Push(aliases);
            try
            {
                node.TopRowFilter?.Accept(this);
                foreach (var elem in node.SelectElements) elem.Accept(this);
                node.FromClause?.Accept(this);
                node.WhereClause?.Accept(this);
                node.GroupByClause?.Accept(this);
                node.HavingClause?.Accept(this);
                node.WindowClause?.Accept(this);
                if (node.OrderByClause is not null)
                {
                    inOrderByDepth++;
                    try { node.OrderByClause.Accept(this); }
                    finally { inOrderByDepth--; }
                }
                node.OffsetClause?.Accept(this);
                node.ForClause?.Accept(this);
            }
            finally
            {
                inOrderByDepth = prevOrderByDepth;
                selectAliasStack.Pop();
                scopeStack.Pop();
            }
        }

        public override void ExplicitVisit(SelectScalarExpression node)
        {
            node.Expression?.Accept(this);
            if (colAsMode != "preserve"
                && node.ColumnName is { } colName
                && node.Expression is { } expr
                && colName.FirstTokenIndex >= 0
                && colName.FirstTokenIndex < tokens.Count
                && expr.LastTokenIndex >= 0
                && colName.FirstTokenIndex > expr.LastTokenIndex
                && !IsSentinel(tokens[colName.FirstTokenIndex].Text))
            {
                var asIdx = FindAsTokenIndex(expr.LastTokenIndex + 1, colName.FirstTokenIndex - 1);
                RecordAsEdit(colAsMode, "colAliasAs", colName.FirstTokenIndex, asIdx);
            }
        }

        public override void Visit(TableReferenceWithAlias node)
        {
            if (tblAsMode != "preserve"
                && node.Alias is { } alias
                && alias.FirstTokenIndex >= 0
                && alias.FirstTokenIndex < tokens.Count
                && !IsSentinel(tokens[alias.FirstTokenIndex].Text))
            {
                var asIdx = FindPrecedingAsTokenIndex(alias.FirstTokenIndex - 1);
                RecordAsEdit(tblAsMode, "tableAliasAs", alias.FirstTokenIndex, asIdx);
            }
        }

        public override void ExplicitVisit(ColumnReferenceExpression node)
        {
            if (suppressQualifyDepth > 0 || !scopeRules.CanQualifyColumns || CurrentScope is null) return;
            if (node.ColumnType != ColumnType.Regular) return;
            if (node.MultiPartIdentifier is not { Identifiers.Count: 1 } mpi) return;

            var ident = mpi.Identifiers[0];
            if (ident.FirstTokenIndex < 0 || ident.FirstTokenIndex >= tokens.Count) return;
            var tok = tokens[ident.FirstTokenIndex];
            if (IsSentinel(tok.Text)) return;
            if (inOrderByDepth > 0 && selectAliasStack.Count > 0 && selectAliasStack.Peek().Contains(ident.Value)) return;

            var (insertQual, _, _, _) = scopeRules.ResolveColumn(node, CurrentScope);
            if (string.IsNullOrEmpty(insertQual)) return;

            var qualFormatted = identifiers.FormatInsertedIdentifier(insertQual, TsqlIdentifierRole.Alias);
            Edits.Add(new InPlaceEdit(
                StartOffset: tok.Offset,
                DeleteLength: 0,
                InsertText: qualFormatted + ".",
                DeclaredEdit: new DeclaredTokenEdit("rewrite", "qualifyColumns", null, qualFormatted + ".")));
        }

        private int FindAsTokenIndex(int startIdx, int endIdx)
        {
            var hi = Math.Min(endIdx, tokens.Count - 1);
            for (var i = Math.Max(0, startIdx); i <= hi; i++)
            {
                if (tokens[i].TokenType == TSqlTokenType.As) return i;
            }
            return -1;
        }

        private int FindPrecedingAsTokenIndex(int startIdx)
        {
            for (var i = Math.Min(startIdx, tokens.Count - 1); i >= 0; i--)
            {
                var tt = tokens[i].TokenType;
                if (tt is TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment)
                    continue;
                return tt == TSqlTokenType.As ? i : -1;
            }
            return -1;
        }

        private void RecordAsEdit(string mode, string ruleName, int aliasFirstTokenIdx, int asTokenIdx)
        {
            if (mode == "always" && asTokenIdx < 0)
            {
                var asKw = casing.AsKeyword("AS", isInserted: true);
                var aliasTok = tokens[aliasFirstTokenIdx];
                Edits.Add(new InPlaceEdit(
                    StartOffset: aliasTok.Offset,
                    DeleteLength: 0,
                    InsertText: asKw + " ",
                    DeclaredEdit: new DeclaredTokenEdit("normalize", ruleName, null, asKw)));
            }
            else if (mode == "omit" && asTokenIdx >= 0)
            {
                var asTok = tokens[asTokenIdx];
                var startOffset = asTok.Offset;
                var deleteLen = asTok.Text.Length;
                // H1: When horizontal whitespace precedes `AS`, delete the entire immediately-following horizontal
                // whitespace run (stopping before any newline/comment/token) so `a   AS   x` -> `a   x` cleanly.
                // When a newline immediately follows `AS` (e.g. `FROM dbo.Orders AS\n o`), strip preceding
                // horizontal spaces on the line instead so omitting `AS` never leaves trailing whitespace.
                var prevWs = asTokenIdx > 0 && tokens[asTokenIdx - 1].TokenType == TSqlTokenType.WhiteSpace
                    ? tokens[asTokenIdx - 1].Text
                    : null;
                var hasPrecedingSpace = prevWs is { Length: > 0 } && prevWs[^1] is ' ' or '\t';
                var nextWs = asTokenIdx + 1 < tokens.Count && tokens[asTokenIdx + 1].TokenType == TSqlTokenType.WhiteSpace
                    ? tokens[asTokenIdx + 1].Text
                    : null;
                if (nextWs is { Length: > 0 })
                {
                    if (hasPrecedingSpace)
                    {
                        var horizLen = 0;
                        while (horizLen < nextWs.Length && nextWs[horizLen] is ' ' or '\t') horizLen++;
                        deleteLen += horizLen;
                        if (horizLen < nextWs.Length && nextWs[horizLen] is '\r' or '\n')
                        {
                            var backLen = 0;
                            while (backLen < prevWs!.Length && prevWs[^(backLen + 1)] is ' ' or '\t') backLen++;
                            startOffset -= backLen;
                            deleteLen += backLen;
                        }
                    }
                    else if (nextWs[0] is ' ' or '\t')
                    {
                        deleteLen += 1;
                    }
                }
                Edits.Add(new InPlaceEdit(
                    StartOffset: startOffset,
                    DeleteLength: deleteLen,
                    InsertText: "",
                    DeclaredEdit: new DeclaredTokenEdit("normalize", ruleName, asTok.Text, null)));
            }
        }
    }

    private static DialectFormatOutput FormatCore(
        string maskedSql,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQuotedIdentifiers,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        bool suppressFinalSemicolon,
        bool initialCatalogInvalidatedByUse,
        bool verifyPerStatement)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var declaredEdits = new List<DeclaredTokenEdit>();
        var conflicts = new List<FormatSqlConflict>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var ambiguous = new List<string>();
        var ambiguousSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var extraInactive = new List<FormatSqlInactiveRule>();
        var qualifyDefaultSchemaUnresolved = false;
        var qualifyColumnsPartialMetadata = false;
        var externalCatalogReferenceSeen = false;
        var nonDefaultModuleCatalogUnresolved = false;
        var catalogInvalidatedByUse = initialCatalogInvalidatedByUse;

        if (metadata is { IsCaseSensitiveOrBinary: true }
            && enabledClasses.Rewrite
            && options.IdentCase != "preserve"
            && !disabledRules.Contains("identCase"))
        {
            conflicts.Add(new FormatSqlConflict(
                "identCase",
                "identCase is skipped on case-sensitive or binary SQL Server collations."));
        }

        var segments = SplitBatchesOnGo(maskedSql, cancellationToken);
        var rootParts = new List<Doc>();
        var emittedAny = false;
        var prevWasGo = false;
        var currentQiState = initialQuotedIdentifiers;
        var parsers = new ParserPair();

        var lastNonEmptyBatchIdx = -1;
        for (var idx = segments.Count - 1; idx >= 0; idx--)
        {
            if (!segments[idx].IsGoLine && !string.IsNullOrWhiteSpace(segments[idx].Text))
            {
                lastNonEmptyBatchIdx = idx;
                break;
            }
        }

        for (var segIdx = 0; segIdx < segments.Count; segIdx++)
        {
            var seg = segments[segIdx];
            cancellationToken.ThrowIfCancellationRequested();

            if (seg.IsGoLine)
            {
                if (emittedAny)
                {
                    var beforeGo = Math.Min(options.BlankBeforeGo, options.MaxBlankLines);
                    rootParts.Add(beforeGo > 0 ? Doc.BlankLines(beforeGo) : Doc.HardLine);
                }
                rootParts.Add(FormatGoLine(seg, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits));
                emittedAny = true;
                prevWasGo = true;
                continue;
            }

            if (string.IsNullOrWhiteSpace(seg.Text))
                continue;

            var effectiveBatchMetadata = catalogInvalidatedByUse ? null : metadata;
            var batchResult = FormatBatch(
                seg.Text,
                seg.StartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                effectiveBatchMetadata,
                currentQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                ref qualifyColumnsPartialMetadata,
                ref externalCatalogReferenceSeen,
                ref nonDefaultModuleCatalogUnresolved,
                ref catalogInvalidatedByUse,
                suppressFinalSemicolon: suppressFinalSemicolon && segIdx == lastNonEmptyBatchIdx,
                verifyPerStatement,
                cancellationToken);

            currentQiState = batchResult.NextQiState;

            if (batchResult.AbortError is not null)
            {
                return new DialectFormatOutput(
                    maskedSql,
                    declaredEdits,
                    conflicts,
                    skippedSpans,
                    ambiguous,
                    HadParseErrors: true,
                    ParseErrorMessage: batchResult.AbortError,
                    InactiveRules: extraInactive);
            }

            if (batchResult.Doc is EmptyDoc) continue;

            if (emittedAny)
            {
                var blanks = prevWasGo
                    ? Math.Min(options.BlankAfterGo, options.MaxBlankLines)
                    : Math.Min(options.BlankBetweenStatements, options.MaxBlankLines);
                rootParts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            rootParts.Add(batchResult.Doc);
            emittedAny = true;
            prevWasGo = false;
        }

        void AddExtraInactive(string rule, string reason)
        {
            for (var k = 0; k < extraInactive.Count; k++)
            {
                if (string.Equals(extraInactive[k].Rule, rule, StringComparison.Ordinal))
                    return;
            }
            extraInactive.Add(new FormatSqlInactiveRule(rule, reason));
        }

        if (qualifyDefaultSchemaUnresolved)
        {
            AddExtraInactive("qualifyDefaultSchema", "requiresMetadata");
        }

        if (qualifyColumnsPartialMetadata)
        {
            AddExtraInactive("qualifyColumns", "requiresMetadata");
            conflicts.Add(new FormatSqlConflict(
                "qualifyColumns",
                "Catalog column metadata reached the 131,072-column cap; columns on truncated tables were left unqualified."));
        }

        if (catalogInvalidatedByUse && enabledClasses.Rewrite)
        {
            if (options.QualifyColumns == "qualify" && !disabledRules.Contains("qualifyColumns"))
                AddExtraInactive("qualifyColumns", "requiresMetadata");
            if (options.AutoGenAliases != "preserve" && !disabledRules.Contains("autoGenAliases"))
                AddExtraInactive("autoGenAliases", "requiresMetadata");
            if (options.QualifyDefaultSchema == "connectionDefault" && !disabledRules.Contains("qualifyDefaultSchema"))
                AddExtraInactive("qualifyDefaultSchema", "requiresMetadata");
            if (options.IdentCase != "preserve" && !disabledRules.Contains("identCase"))
                AddExtraInactive("identCase", "requiresMetadata");
        }

        if ((externalCatalogReferenceSeen || nonDefaultModuleCatalogUnresolved) && enabledClasses.Rewrite)
        {
            if (options.QualifyColumns == "qualify" && !disabledRules.Contains("qualifyColumns"))
                AddExtraInactive("qualifyColumns", "requiresMetadata");
            if (options.AutoGenAliases != "preserve" && !disabledRules.Contains("autoGenAliases"))
                AddExtraInactive("autoGenAliases", "requiresMetadata");
            if (options.IdentCase != "preserve" && !disabledRules.Contains("identCase"))
                AddExtraInactive("identCase", "requiresMetadata");
        }

        if (rootParts.Count == 0)
        {
            return new DialectFormatOutput(
                behavior.TrimTrailingWhitespace ? string.Empty : maskedSql,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                HadParseErrors: false,
                InactiveRules: extraInactive);
        }

        var printed = SqlFormatCore.Print(Doc.Concat(rootParts), printConfig, cancellationToken);
        // Where the printer put each statement that fell back: it is re-cased and re-indented, so the editor's line diff
        // cannot place it.
        for (var i = 0; i < skippedSpans.Count; i++)
        {
            var span = skippedSpans[i];
            if (span.OutputAnchorId > 0 && printed.Anchors?.TryGetValue(span.OutputAnchorId, out var lines) == true)
                skippedSpans[i] = span with { OutputStartLine = lines.StartLine, OutputEndLine = lines.EndLine };
        }
        return new DialectFormatOutput(
            printed.Text,
            declaredEdits,
            conflicts,
            skippedSpans,
            ambiguous,
            HadParseErrors: false,
            InactiveRules: extraInactive);
    }

    private sealed record BatchFormatOutcome(Doc Doc, string? AbortError, QuotedIdentifierState NextQiState);

    private static BatchFormatOutcome FormatBatch(
        string batchText,
        int batchStartLine,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQiState,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        ParserPair parsers,
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        List<string> ambiguous,
        HashSet<string> ambiguousSeen,
        ref bool qualifyDefaultSchemaUnresolved,
        ref bool qualifyColumnsPartialMetadata,
        ref bool externalCatalogReferenceSeen,
        ref bool nonDefaultModuleCatalogUnresolved,
        ref bool catalogInvalidatedByUse,
        bool suppressFinalSemicolon,
        bool verifyPerStatement,
        CancellationToken cancellationToken)
    {
        var depthError = CheckNestingDepth(batchText, batchStartLine, cancellationToken);
        if (depthError is not null)
        {
            var nextQiFromTokens = ScanQuotedIdentifierStateFromText(batchText, initialQiState, sqlCmdIncludeSentinels, cancellationToken);
            if (behavior.ParseFailurePolicy is "abort" or "casingOnly")
            {
                var abortEndLine = batchStartLine + CountNewlines(batchText);
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, abortEndLine, depthError));
                return new BatchFormatOutcome(Doc.Empty, depthError, nextQiFromTokens);
            }

            var recoveredDeep = TryRecoverStatementsBySemicolon(
                batchText,
                batchStartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                metadata,
                initialQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                ref qualifyColumnsPartialMetadata,
                ref externalCatalogReferenceSeen,
                ref nonDefaultModuleCatalogUnresolved,
                ref catalogInvalidatedByUse,
                verifyPerStatement,
                out var recoveredQi,
                cancellationToken);
            if (recoveredDeep is not null)
                return new BatchFormatOutcome(recoveredDeep, null, recoveredQi);

            if (metadata is not null && !catalogInvalidatedByUse)
            {
                var skippedDb = ScanLastUseDatabaseFromText(batchText, cancellationToken);
                if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                    catalogInvalidatedByUse = true;
            }
            var deepEndLine = batchStartLine + CountNewlines(batchText);
            skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, deepEndLine, depthError));
            return new BatchFormatOutcome(Doc.Verbatim(TrimOuterBlankLines(batchText)), null, nextQiFromTokens);
        }

        var parser = parsers.Get(initialQiState != QuotedIdentifierState.Off);
        TSqlFragment fragment;
        IList<ParseError> errors;
        using (var reader = new StringReader(batchText))
        {
            fragment = parser.Parse(reader, out errors);
        }

        if (errors.Count > 0)
        {
            var err = errors[0];
            var absLine = batchStartLine + Math.Max(0, err.Line - 1);
            var errMsg = FormatParseErrorMessage(absLine, err.Column, err.Message);
            var fallbackNextQi = ScanQuotedIdentifierStateFromText(batchText, initialQiState, sqlCmdIncludeSentinels, cancellationToken);

            if (behavior.ParseFailurePolicy is "abort" or "casingOnly")
            {
                var abortEndLine = batchStartLine + CountNewlines(batchText);
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, abortEndLine, errMsg));
                return new BatchFormatOutcome(Doc.Empty, errMsg, fallbackNextQi);
            }

            // `skipStatement`: try statement-level recovery on top-level semicolons so valid statements
            // in the same batch still format cleanly while broken statements stay verbatim.
            var recovered = TryRecoverStatementsBySemicolon(
                batchText,
                batchStartLine,
                sentinelPrefix,
                options,
                enabledClasses,
                behavior,
                disabledRules,
                printConfig,
                metadata,
                initialQiState,
                sqlCmdIncludeSentinels,
                parsers,
                declaredEdits,
                conflicts,
                skippedSpans,
                ambiguous,
                ambiguousSeen,
                ref qualifyDefaultSchemaUnresolved,
                ref qualifyColumnsPartialMetadata,
                ref externalCatalogReferenceSeen,
                ref nonDefaultModuleCatalogUnresolved,
                ref catalogInvalidatedByUse,
                verifyPerStatement,
                out var recoveredQi,
                cancellationToken);
            if (recovered is not null)
            {
                return new BatchFormatOutcome(recovered, null, recoveredQi);
            }

            if (metadata is not null && !catalogInvalidatedByUse)
            {
                var skippedDb = ScanLastUseDatabaseFromText(batchText, cancellationToken);
                if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                    catalogInvalidatedByUse = true;
            }
            var endLine = batchStartLine + CountNewlines(batchText);
            skippedSpans.Add(new FormatSqlSkippedSpan("parseError", batchStartLine, endLine, errMsg));
            return new BatchFormatOutcome(Doc.Verbatim(TrimOuterBlankLines(batchText)), null, fallbackNextQi);
        }

        var qiTimeline = BuildQuotedIdentifierTimeline(fragment, initialQiState, sqlCmdIncludeSentinels, out var nextQiState);
        var tokenStreamList = fragment.ScriptTokenStream ?? [];
        var stream = new TsqlTokenStream(tokenStreamList, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits);
        var casing = new TsqlCasingRules(options, enabledClasses, disabledRules, tokenStreamList, fragment);
        var identifiers = new TsqlIdentifierRules(
            options,
            enabledClasses,
            disabledRules,
            sentinelPrefix,
            metadata,
            casing,
            declaredEdits,
            tokenStreamList,
            tokIdx => ResolveQuotedIdentifierStateAt(qiTimeline, initialQiState, tokIdx));
        var scopeRules = new TsqlScopeAndRewriteRules(options, enabledClasses, disabledRules, metadata, fragment);

        var ctx = new TsqlDocContext(
            stream,
            options,
            enabledClasses,
            behavior,
            disabledRules,
            printConfig,
            sentinelPrefix,
            metadata,
            casing,
            identifiers,
            scopeRules,
            declaredEdits,
            conflicts,
            skippedSpans,
            cancellationToken,
            batchStartLine,
            verifyPerStatement);

        var printer = new TsqlStatementPrinter(ctx);
        Doc batchDoc;

        if (fragment is TSqlScript script)
        {
            var allStatements = new List<TSqlStatement>();
            foreach (var b in script.Batches)
                allStatements.AddRange(b.Statements);
            batchDoc = printer.FormatBatchStatements(allStatements, suppressFinalSemicolon);
        }
        else
        {
            batchDoc = ctx.EmitFragmentTokensPreserving(fragment);
        }

        if (scopeRules.QualifyDefaultSchemaUnresolved)
            qualifyDefaultSchemaUnresolved = true;
        if (scopeRules.QualifyColumnsPartialMetadata)
            qualifyColumnsPartialMetadata = true;
        if (scopeRules.ExternalCatalogReferenceSeen)
            externalCatalogReferenceSeen = true;
        if (scopeRules.NonDefaultModuleCatalogUnresolved)
            nonDefaultModuleCatalogUnresolved = true;
        if (ctx.CatalogInvalidatedByUse)
            catalogInvalidatedByUse = true;

        foreach (var col in scopeRules.AmbiguousColumns)
        {
            if (ambiguousSeen.Add(col)) ambiguous.Add(col);
        }

        return new BatchFormatOutcome(batchDoc, null, nextQiState);
    }

    private static Doc? TryRecoverStatementsBySemicolon(
        string batchText,
        int batchStartLine,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses enabledClasses,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        SqlFormatCatalogMetadata? metadata,
        QuotedIdentifierState initialQiState,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        ParserPair parsers,
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        List<string> ambiguous,
        HashSet<string> ambiguousSeen,
        ref bool qualifyDefaultSchemaUnresolved,
        ref bool qualifyColumnsPartialMetadata,
        ref bool externalCatalogReferenceSeen,
        ref bool nonDefaultModuleCatalogUnresolved,
        ref bool catalogInvalidatedByUse,
        bool verifyPerStatement,
        out QuotedIdentifierState finalQiState,
        CancellationToken cancellationToken)
    {
        finalQiState = initialQiState;
        var tokens = SqlFormatLexer.Tokenize(batchText, SqlFormatDialect.Tsql, cancellationToken);
        var splitPoints = new List<int>();
        var parenDepth = 0;
        var blockDepth = 0;
        for (var idx = 0; idx < tokens.Count; idx++)
        {
            var t = tokens[idx];
            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                else if (t.Text == ";" && parenDepth == 0 && blockDepth == 0)
                {
                    // Extend split point past same-line horizontal whitespace and same-line trailing comments
                    // through the newline so trailing comments stay attached to the statement they annotate.
                    var splitPos = t.Start + t.Length;
                    var scan = idx + 1;
                    var sameLineEnd = splitPos;
                    var consumeIdx = idx;
                    var hasCodeAfterOnSameLine = false;
                    while (scan < tokens.Count)
                    {
                        var next = tokens[scan];
                        if (next.Kind == SqlTokenKind.Newline)
                        {
                            sameLineEnd = next.Start + next.Length;
                            consumeIdx = scan;
                            break;
                        }
                        if (next.Kind is SqlTokenKind.Whitespace or SqlTokenKind.LineComment
                            || (next.Kind == SqlTokenKind.BlockComment && next.Text.IndexOfAny(['\n', '\r']) < 0))
                        {
                            sameLineEnd = next.Start + next.Length;
                            consumeIdx = scan;
                            scan++;
                            continue;
                        }
                        hasCodeAfterOnSameLine = true;
                        break;
                    }
                    if (!hasCodeAfterOnSameLine)
                    {
                        splitPos = sameLineEnd;
                        idx = consumeIdx;
                    }
                    splitPoints.Add(splitPos);
                }
            }
            else if (t.Kind == SqlTokenKind.Word)
            {
                if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
                {
                    // BEGIN TRAN / TRANSACTION / DISTRIBUTED / CONVERSATION / DIALOG do not close with END.
                    var nextWord = FindNextWord(tokens, idx + 1);
                    if (nextWord is null
                        || (!nextWord.Equals("TRAN", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("TRANSACTION", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("DISTRIBUTED", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase)
                            && !nextWord.Equals("DIALOG", StringComparison.OrdinalIgnoreCase)))
                    {
                        blockDepth++;
                    }
                }
                else if (t.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase))
                {
                    blockDepth++;
                }
                else if (t.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
                {
                    var nextWord = FindNextWord(tokens, idx + 1);
                    if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                    {
                        if (blockDepth > 0) blockDepth--;
                    }
                }
            }
        }

        if (splitPoints.Count == 0) return null;

        var slices = new List<(string Text, int StartLine)>();
        var cursor = 0;
        foreach (var sp in splitPoints)
        {
            if (sp > cursor)
            {
                var part = batchText[cursor..sp];
                if (!string.IsNullOrWhiteSpace(part))
                    slices.Add((part, batchStartLine + CountNewlines(batchText.AsSpan(0, cursor))));
                cursor = sp;
            }
        }
        if (cursor < batchText.Length)
        {
            var tail = batchText[cursor..];
            if (!string.IsNullOrWhiteSpace(tail))
                slices.Add((tail, batchStartLine + CountNewlines(batchText.AsSpan(0, cursor))));
        }

        if (slices.Count <= 1) return null;

        var parts = new List<Doc>();
        var anyParsed = false;
        var sliceQi = initialQiState;

        foreach (var (sliceText, startLine) in slices)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (parts.Count > 0)
            {
                var blanks = Math.Min(options.BlankBetweenStatements, options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            var sliceDepthErr = CheckNestingDepth(sliceText, startLine, cancellationToken);
            if (sliceDepthErr is not null)
            {
                var trimmedSlice = TrimOuterBlankLines(sliceText);
                var effectiveStartLine = startLine + CountLeadingBlankLines(sliceText);
                var endLine = effectiveStartLine + CountNewlines(trimmedSlice);
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", effectiveStartLine, endLine, sliceDepthErr));
                parts.Add(Doc.Verbatim(trimmedSlice));
                sliceQi = ScanQuotedIdentifierStateFromText(sliceText, sliceQi, sqlCmdIncludeSentinels, cancellationToken);
                if (metadata is not null && !catalogInvalidatedByUse)
                {
                    var skippedDb = ScanLastUseDatabaseFromText(sliceText, cancellationToken);
                    if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                        catalogInvalidatedByUse = true;
                }
                continue;
            }

            var parser = parsers.Get(sliceQi != QuotedIdentifierState.Off);
            TSqlFragment frag;
            IList<ParseError> errs;
            using (var r = new StringReader(sliceText))
                frag = parser.Parse(r, out errs);

            if (errs.Count == 0 && frag is TSqlScript script)
            {
                anyParsed = true;
                var effectiveSliceMeta = catalogInvalidatedByUse ? null : metadata;
                var qiTimeline = BuildQuotedIdentifierTimeline(frag, sliceQi, sqlCmdIncludeSentinels, out var nextSliceQi);
                var streamList = frag.ScriptTokenStream ?? [];
                var stream = new TsqlTokenStream(streamList, options, enabledClasses, disabledRules, sentinelPrefix, declaredEdits);
                var casing = new TsqlCasingRules(options, enabledClasses, disabledRules, streamList, frag);
                var startSliceQi = sliceQi;
                var identifiers = new TsqlIdentifierRules(
                    options,
                    enabledClasses,
                    disabledRules,
                    sentinelPrefix,
                    effectiveSliceMeta,
                    casing,
                    declaredEdits,
                    streamList,
                    tokIdx => ResolveQuotedIdentifierStateAt(qiTimeline, startSliceQi, tokIdx));
                var scopeRules = new TsqlScopeAndRewriteRules(options, enabledClasses, disabledRules, effectiveSliceMeta, frag);
                var ctx = new TsqlDocContext(stream, options, enabledClasses, behavior, disabledRules, printConfig, sentinelPrefix, effectiveSliceMeta, casing, identifiers, scopeRules, declaredEdits, conflicts, skippedSpans, cancellationToken, startLine, verifyPerStatement);
                var printer = new TsqlStatementPrinter(ctx);
                var stmts = new List<TSqlStatement>();
                foreach (var b in script.Batches) stmts.AddRange(b.Statements);
                parts.Add(printer.FormatBatchStatements(stmts));
                if (scopeRules.QualifyDefaultSchemaUnresolved)
                    qualifyDefaultSchemaUnresolved = true;
                if (scopeRules.QualifyColumnsPartialMetadata)
                    qualifyColumnsPartialMetadata = true;
                if (scopeRules.ExternalCatalogReferenceSeen)
                    externalCatalogReferenceSeen = true;
                if (scopeRules.NonDefaultModuleCatalogUnresolved)
                    nonDefaultModuleCatalogUnresolved = true;
                if (ctx.CatalogInvalidatedByUse)
                    catalogInvalidatedByUse = true;
                foreach (var col in scopeRules.AmbiguousColumns)
                {
                    if (ambiguousSeen.Add(col)) ambiguous.Add(col);
                }
                sliceQi = nextSliceQi;
            }
            else
            {
                var trimmedSlice = TrimOuterBlankLines(sliceText);
                var effectiveStartLine = startLine + CountLeadingBlankLines(sliceText);
                var endLine = effectiveStartLine + CountNewlines(trimmedSlice);
                var msg = errs.Count > 0
                    ? FormatParseErrorMessage(startLine + Math.Max(0, errs[0].Line - 1), errs[0].Column, errs[0].Message)
                    : "SQL statement could not be parsed.";
                skippedSpans.Add(new FormatSqlSkippedSpan("parseError", effectiveStartLine, endLine, msg));
                parts.Add(Doc.Verbatim(trimmedSlice));
                sliceQi = ScanQuotedIdentifierStateFromText(sliceText, sliceQi, sqlCmdIncludeSentinels, cancellationToken);
                if (metadata is not null && !catalogInvalidatedByUse)
                {
                    var skippedDb = ScanLastUseDatabaseFromText(sliceText, cancellationToken);
                    if (!string.IsNullOrEmpty(skippedDb) && !string.Equals(skippedDb, metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
                        catalogInvalidatedByUse = true;
                }
            }
        }

        finalQiState = sliceQi;
        return anyParsed ? Doc.Concat(parts) : null;
    }

    // ── Pre-Parse Depth Guard & QUOTED_IDENTIFIER State Tracking ──

    private enum CfPhase
    {
        IfPred,
        IfThenSimple,
        IfThenParen,
        IfThenNested,
        IfThenBlock,
        IfThenDone,
        IfElseExpectStmt,
        IfElseSimple,
        IfElseParen,
        IfElseNested,
        IfElseBlock,
        WhilePred,
        WhileBodySimple,
        WhileBodyParen,
        WhileBodyNested,
        WhileBodyBlock
    }

    private enum DepthBlockKind
    {
        Begin,
        BeginTry,
        BeginCatch,
        Case
    }

    private readonly record struct CfFrame(CfPhase Phase, int BlockDepth, int ParenDepth, string? SimpleStarter = null);

    internal static string? CheckNestingDepth(string sql, int baseLine, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        var parenDepth = 0;
        var blockDepth = 0;
        var consecutiveUnary = 0;
        var cfStack = new List<CfFrame>(16);
        var blockKindStack = new List<DepthBlockKind>(16);
        // Authoritative per-block ELSE IF / ELSE WHILE counter; PopCfFrame never decrements this so mid-statement
        // keywords cannot reset the budget. Released only when the block closes or a genuine unnested sibling
        // control-flow statement (`IF`/`WHILE`) or non-`ELSE` sibling block `BEGIN`/`BEGIN TRY` begins.
        var elseIfChainByBlock = new int[MaxParseBlockDepth + 2];
        var activeElseIfDepth = 0;
        // Orphan-ELSE nesting backstop: when a statement starter cascade-pops nested `IfThenNested`/
        // `WhileBodyNested`/`IfElseNested` frames and an orphan `ELSE` arrives without a matching `IfThen` frame
        // on `cfStack`, ScriptDom still holds those outer IF/WHILE frames open on its parser stack. Transfer the
        // popped nested frame count into `orphanElseDebtByBlock` until either the enclosing block closes on `END`
        // (`GO` batch boundary starts a new check) or a genuine unnested non-`ELSE` sibling `IF`/`WHILE` or block
        // `BEGIN`/`BEGIN TRY` starts at that block with no remaining `cfStack` frame at `blockDepth`.
        var cascadePoppedByBlock = new int[MaxParseBlockDepth + 2];
        var orphanElseDebtByBlock = new int[MaxParseBlockDepth + 2];
        var activeOrphanElseDebt = 0;
        var opChainByParen = new int[MaxParseParenDepth + 2];
        var maxOpChainByParen = new int[MaxParseParenDepth + 2];
        var methodChainByParen = new int[MaxParseParenDepth + 2];
        var pendingJoinByParen = new int[MaxParseParenDepth + 2];
        var isParenJoinAtDepth = new bool[MaxParseParenDepth + 2];
        var nestedParenJoinDepth = 0;
        var stmtOpCount = 0;
        SqlFormatToken? prevSig = null;

        string? RecordOperator(SqlFormatToken tok, string kindDesc)
        {
            if (++stmtOpCount > MaxParseStatementOperators)
            {
                var line = baseLine + Math.Max(0, tok.Line - 1);
                return $"Line {line}, column {tok.Column}: SQL statement exceeds {MaxParseStatementOperators:N0} operators.";
            }
            if (++opChainByParen[parenDepth] > MaxParseOperatorChainLength)
            {
                var line = baseLine + Math.Max(0, tok.Line - 1);
                return $"Line {line}, column {tok.Column}: SQL chains {kindDesc} deeper than {MaxParseOperatorChainLength}.";
            }
            return null;
        }

        void PopCfFrame()
        {
            cfStack.RemoveAt(cfStack.Count - 1);
        }

        void ReleaseBlockElseIfIfUnnested()
        {
            if (parenDepth != 0) return;
            for (var k = cfStack.Count - 1; k >= 0; k--)
            {
                if (cfStack[k].BlockDepth == blockDepth) return;
            }
            cascadePoppedByBlock[blockDepth] = 0;
            if (orphanElseDebtByBlock[blockDepth] > 0)
            {
                activeOrphanElseDebt = Math.Max(0, activeOrphanElseDebt - orphanElseDebtByBlock[blockDepth]);
                orphanElseDebtByBlock[blockDepth] = 0;
            }
            if (elseIfChainByBlock[blockDepth] == 0) return;
            activeElseIfDepth = Math.Max(0, activeElseIfDepth - elseIfChainByBlock[blockDepth]);
            elseIfChainByBlock[blockDepth] = 0;
        }

        int CascadePopCompleted(int curBlockDepth, int curParenDepth, bool stopAtIfThenDone)
        {
            var poppedNested = 0;
            while (cfStack.Count > 0)
            {
                var p = cfStack[^1];
                if (p.BlockDepth != curBlockDepth || p.ParenDepth != curParenDepth) break;
                if (p.Phase == CfPhase.IfThenNested)
                {
                    if (stopAtIfThenDone)
                    {
                        cfStack[^1] = p with { Phase = CfPhase.IfThenDone };
                        break;
                    }
                    PopCfFrame();
                    poppedNested++;
                    continue;
                }
                if (p.Phase is CfPhase.WhileBodyNested or CfPhase.IfElseNested)
                {
                    PopCfFrame();
                    poppedNested++;
                    continue;
                }
                break;
            }
            return poppedNested;
        }

        void PopFinishedBeforeStatementStarter(int curBlockDepth, int curParenDepth)
        {
            var poppedNested = 0;
            while (cfStack.Count > 0)
            {
                var top = cfStack[^1];
                if (top.BlockDepth != curBlockDepth || top.ParenDepth != curParenDepth) break;
                if (top.Phase is CfPhase.IfThenDone or CfPhase.IfThenSimple or CfPhase.WhileBodySimple or CfPhase.IfElseSimple)
                {
                    PopCfFrame();
                    poppedNested += CascadePopCompleted(curBlockDepth, curParenDepth, stopAtIfThenDone: false);
                    continue;
                }
                break;
            }
            if (poppedNested > 0 && curParenDepth == 0)
                cascadePoppedByBlock[curBlockDepth] = poppedNested;
        }

        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.IsTrivia || t.IsComment) continue;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                consecutiveUnary = 0;
                if (t.Text == "(")
                {
                    if (cfStack.Count > 0)
                    {
                        var top = cfStack[^1];
                        if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                        {
                            if (top.Phase == CfPhase.IfElseExpectStmt)
                            {
                                cfStack[^1] = top with { Phase = CfPhase.IfElseParen, SimpleStarter = null };
                            }
                            else if (parenDepth == 0
                                && top.Phase is CfPhase.IfPred or CfPhase.WhilePred
                                && IsParenQueryBodyStart(tokens, i, prevSig, inCase: blockKindStack.Count > 0 && blockKindStack[^1] == DepthBlockKind.Case))
                            {
                                cfStack[^1] = top with
                                {
                                    Phase = top.Phase == CfPhase.IfPred ? CfPhase.IfThenParen : CfPhase.WhileBodyParen,
                                    SimpleStarter = null
                                };
                            }
                        }
                    }

                    var isRightNestedParenJoin = (prevSig is { Kind: SqlTokenKind.Word } jw && jw.Text.Equals("JOIN", StringComparison.OrdinalIgnoreCase))
                        || (parenDepth > 0 && isParenJoinAtDepth[parenDepth] && prevSig is { Kind: SqlTokenKind.Punctuation, Text: "(" });
                    if (isRightNestedParenJoin)
                    {
                        var nextSigAfterOpen = FindNextSignificantToken(tokens, i + 1);
                        if (nextSigAfterOpen is { Kind: SqlTokenKind.Word } nw
                            && (nw.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                                || nw.Text.Equals("WITH", StringComparison.OrdinalIgnoreCase)))
                        {
                            isRightNestedParenJoin = false;
                        }
                    }

                    if (++parenDepth > MaxParseParenDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests parentheses deeper than {MaxParseParenDepth}.";
                    }
                    opChainByParen[parenDepth] = 0;
                    maxOpChainByParen[parenDepth] = 0;
                    methodChainByParen[parenDepth] = 0;
                    pendingJoinByParen[parenDepth] = 0;
                    isParenJoinAtDepth[parenDepth] = isRightNestedParenJoin;
                    if (isRightNestedParenJoin && ++nestedParenJoinDepth > MaxParseNestedParenJoinDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL right-nests parenthesized JOIN clauses deeper than {MaxParseNestedParenJoinDepth}.";
                    }
                }
                else if (t.Text == ")")
                {
                    if (parenDepth > 0)
                    {
                        if (isParenJoinAtDepth[parenDepth])
                        {
                            isParenJoinAtDepth[parenDepth] = false;
                            if (nestedParenJoinDepth > 0) nestedParenJoinDepth--;
                        }
                        var closedOps = Math.Max(maxOpChainByParen[parenDepth], opChainByParen[parenDepth]);
                        maxOpChainByParen[parenDepth] = 0;
                        opChainByParen[parenDepth] = 0;
                        parenDepth--;
                        // Fold the closed parenthesis level's operator depth into its parent because ScriptDom's
                        // BinaryExpression spine depth is cumulative across nested parentheses and function calls.
                        opChainByParen[parenDepth] += closedOps + 1;
                        if (opChainByParen[parenDepth] > MaxParseOperatorChainLength)
                        {
                            var line = baseLine + Math.Max(0, t.Line - 1);
                            return $"Line {line}, column {t.Column}: SQL chains operators deeper than {MaxParseOperatorChainLength}.";
                        }
                        if (cfStack.Count > 0)
                        {
                            var top = cfStack[^1];
                            if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                            {
                                if (top.Phase == CfPhase.IfThenParen)
                                {
                                    cfStack[^1] = top with { Phase = CfPhase.IfThenDone };
                                }
                                else if (top.Phase is CfPhase.WhileBodyParen or CfPhase.IfElseParen)
                                {
                                    PopCfFrame();
                                    CascadePopCompleted(blockDepth, parenDepth, stopAtIfThenDone: true);
                                }
                            }
                        }
                    }
                }
                else if (t.Text == ".")
                {
                    if (++methodChainByParen[parenDepth] > MaxParseMethodChainLength)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL chains member/method calls deeper than {MaxParseMethodChainLength}.";
                    }
                }
                else if (t.Text == ";")
                {
                    if (cfStack.Count > 0)
                    {
                        var top = cfStack[^1];
                        if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                        {
                            if (top.Phase == CfPhase.IfThenSimple)
                            {
                                cfStack[^1] = top with { Phase = CfPhase.IfThenDone };
                            }
                            else if (top.Phase is CfPhase.WhileBodySimple or CfPhase.IfElseSimple)
                            {
                                PopCfFrame();
                                CascadePopCompleted(blockDepth, parenDepth, stopAtIfThenDone: true);
                            }
                        }
                    }
                    opChainByParen[parenDepth] = 0;
                    maxOpChainByParen[parenDepth] = 0;
                    methodChainByParen[parenDepth] = 0;
                    pendingJoinByParen[parenDepth] = 0;
                    if (parenDepth == 0) stmtOpCount = 0;
                }
                else if (t.Text == ",")
                {
                    if (opChainByParen[parenDepth] > maxOpChainByParen[parenDepth])
                        maxOpChainByParen[parenDepth] = opChainByParen[parenDepth];
                    opChainByParen[parenDepth] = 0;
                    methodChainByParen[parenDepth] = 0;
                }
                prevSig = t;
                continue;
            }

            if (t.Kind == SqlTokenKind.Operator)
            {
                if (t.Text == "::")
                {
                    consecutiveUnary = 0;
                    if (++methodChainByParen[parenDepth] > MaxParseMethodChainLength)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL chains member/method calls deeper than {MaxParseMethodChainLength}.";
                    }
                    prevSig = t;
                    continue;
                }

                methodChainByParen[parenDepth] = 0;

                if (t.Text == "~")
                {
                    if (++consecutiveUnary > MaxParseUnaryPrefixDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests unary prefix operators deeper than {MaxParseUnaryPrefixDepth}.";
                    }
                    if (RecordOperator(t, "operators") is { } opErr)
                        return opErr;
                }
                else if (t.Text is "+" or "-" or "*" or "/" or "%" or "&" or "|" or "^" or "||")
                {
                    if (t.Text is "+" or "-" && IsUnaryOperatorPosition(prevSig))
                    {
                        if (++consecutiveUnary > MaxParseUnaryPrefixDepth)
                        {
                            var line = baseLine + Math.Max(0, t.Line - 1);
                            return $"Line {line}, column {t.Column}: SQL nests unary prefix operators deeper than {MaxParseUnaryPrefixDepth}.";
                        }
                    }
                    else
                    {
                        consecutiveUnary = 0;
                    }
                    if (RecordOperator(t, "binary operators") is { } binErr)
                        return binErr;
                }
                else
                {
                    consecutiveUnary = 0;
                }
                prevSig = t;
                continue;
            }

            if (t.Kind != SqlTokenKind.Word)
            {
                consecutiveUnary = 0;
                prevSig = t;
                continue;
            }

            var boundaryAllowed = IsExpressionBoundaryAllowed(prevSig) && !IsAfterAtTimeZone(tokens, i, prevSig);

            if (t.Text.Equals("NOT", StringComparison.OrdinalIgnoreCase))
            {
                // Prefix boolean `NOT` (e.g. `WHERE NOT NOT ... 1=1`) recurses in ScriptDom; ignore `IS NOT`, `NOT NULL`, `NOT IN`, etc.
                var isPrefixNot = prevSig is null
                    || prevSig.Value.Kind == SqlTokenKind.Operator
                    || (prevSig.Value.Kind == SqlTokenKind.Punctuation && prevSig.Value.Text is "(" or "," or ";")
                    || (prevSig.Value.Kind == SqlTokenKind.Word && (
                        prevSig.Value.Text.Equals("NOT", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("AND", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("OR", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("ON", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("WHEN", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("IF", StringComparison.OrdinalIgnoreCase)
                        || prevSig.Value.Text.Equals("WHILE", StringComparison.OrdinalIgnoreCase)));
                if (isPrefixNot)
                {
                    if (++consecutiveUnary > MaxParseUnaryPrefixDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests unary prefix NOT deeper than {MaxParseUnaryPrefixDepth}.";
                    }
                    if (RecordOperator(t, "boolean operators") is { } notErr)
                        return notErr;
                }
                else
                {
                    consecutiveUnary = 0;
                }
                methodChainByParen[parenDepth] = 0;
                prevSig = t;
                continue;
            }

            consecutiveUnary = 0;

            if (t.Text.Equals("AND", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("OR", StringComparison.OrdinalIgnoreCase))
            {
                methodChainByParen[parenDepth] = 0;
                if (RecordOperator(t, "boolean operators") is { } boolErr)
                    return boolErr;
                prevSig = t;
                continue;
            }

            if (boundaryAllowed && t.Text.Equals("JOIN", StringComparison.OrdinalIgnoreCase))
            {
                var prevWord = FindPrevWord(tokens, i - 1);
                // Only `CROSS JOIN` omits an `ON` clause; `INNER/LEFT/RIGHT/FULL/HASH/LOOP/MERGE/REMOTE JOIN`
                // all require `ON` and can form deeply right-nested join trees in ScriptDom.
                var isNoOnJoin = prevWord is not null
                    && prevWord.Equals("CROSS", StringComparison.OrdinalIgnoreCase);
                if (!isNoOnJoin)
                {
                    if (++pendingJoinByParen[parenDepth] > MaxParsePendingJoinDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL right-nests JOIN clauses deeper than {MaxParsePendingJoinDepth}.";
                    }
                }
                opChainByParen[parenDepth] = 0;
                methodChainByParen[parenDepth] = 0;
                prevSig = t;
                continue;
            }

            if (boundaryAllowed && t.Text.Equals("ON", StringComparison.OrdinalIgnoreCase))
            {
                if (pendingJoinByParen[parenDepth] > 0)
                    pendingJoinByParen[parenDepth]--;
                opChainByParen[parenDepth] = 0;
                methodChainByParen[parenDepth] = 0;
                prevSig = t;
                continue;
            }

            if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(tokens, i + 1);
                var isNonBlockBegin = nextWord is not null
                    && (nextWord.Equals("TRAN", StringComparison.OrdinalIgnoreCase)
                        || nextWord.Equals("TRANSACTION", StringComparison.OrdinalIgnoreCase)
                        || nextWord.Equals("DISTRIBUTED", StringComparison.OrdinalIgnoreCase)
                        || nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase)
                        || nextWord.Equals("DIALOG", StringComparison.OrdinalIgnoreCase));
                if (!isNonBlockBegin)
                {
                    var isBeginTry = nextWord is not null && nextWord.Equals("TRY", StringComparison.OrdinalIgnoreCase);
                    var isBeginCatch = nextWord is not null && nextWord.Equals("CATCH", StringComparison.OrdinalIgnoreCase);
                    if (!isBeginCatch)
                    {
                        // `BEGIN CATCH` continues the composite `BEGIN TRY ... END TRY BEGIN CATCH ... END CATCH` statement;
                        // do NOT pop the enclosing IF/WHILE frame on `BEGIN CATCH`.
                        // Release `elseIfChainByBlock` only on an unnested non-`ELSE` sibling `BEGIN` / `BEGIN TRY`
                        // (`ELSE BEGIN` and `IF <pred> BEGIN` keep their enclosing frame on `cfStack` and stay counted).
                        var prevWasElse = prevSig is { Kind: SqlTokenKind.Word } ew
                            && ew.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase);
                        PopFinishedBeforeStatementStarter(blockDepth, parenDepth);
                        if (!prevWasElse)
                            ReleaseBlockElseIfIfUnnested();
                        if (cfStack.Count > 0)
                        {
                            var top = cfStack[^1];
                            if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                            {
                                if (top.Phase == CfPhase.IfPred) cfStack[^1] = top with { Phase = CfPhase.IfThenBlock, SimpleStarter = null };
                                else if (top.Phase == CfPhase.WhilePred) cfStack[^1] = top with { Phase = CfPhase.WhileBodyBlock, SimpleStarter = null };
                                else if (top.Phase == CfPhase.IfElseExpectStmt) cfStack[^1] = top with { Phase = CfPhase.IfElseBlock, SimpleStarter = null };
                            }
                        }
                    }
                    if (++blockDepth > MaxParseBlockDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests blocks deeper than {MaxParseBlockDepth}.";
                    }
                    blockKindStack.Add(isBeginTry ? DepthBlockKind.BeginTry : (isBeginCatch ? DepthBlockKind.BeginCatch : DepthBlockKind.Begin));
                    elseIfChainByBlock[blockDepth] = 0;
                    cascadePoppedByBlock[blockDepth] = 0;
                    orphanElseDebtByBlock[blockDepth] = 0;
                }
                else
                {
                    PopFinishedBeforeStatementStarter(blockDepth, parenDepth);
                    if (cfStack.Count > 0)
                    {
                        var top = cfStack[^1];
                        if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                        {
                            if (top.Phase == CfPhase.IfPred) cfStack[^1] = top with { Phase = CfPhase.IfThenSimple, SimpleStarter = t.Text };
                            else if (top.Phase == CfPhase.WhilePred) cfStack[^1] = top with { Phase = CfPhase.WhileBodySimple, SimpleStarter = t.Text };
                            else if (top.Phase == CfPhase.IfElseExpectStmt) cfStack[^1] = top with { Phase = CfPhase.IfElseSimple, SimpleStarter = t.Text };
                        }
                    }
                }
                opChainByParen[parenDepth] = 0;
                methodChainByParen[parenDepth] = 0;
            }
            else if (t.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase) && prevSig is not { Kind: SqlTokenKind.Punctuation, Text: "." })
            {
                if (++blockDepth > MaxParseBlockDepth)
                {
                    var line = baseLine + Math.Max(0, t.Line - 1);
                    return $"Line {line}, column {t.Column}: SQL nests CASE/block expressions deeper than {MaxParseBlockDepth}.";
                }
                blockKindStack.Add(DepthBlockKind.Case);
                elseIfChainByBlock[blockDepth] = 0;
                cascadePoppedByBlock[blockDepth] = 0;
                orphanElseDebtByBlock[blockDepth] = 0;
                // Do NOT reset opChainByParen[parenDepth] on `CASE`: `CASE ... END` is an expression operand
                // and can sit inside a binary/boolean operator chain (`1 + 1 + ... + CASE WHEN 1=1 THEN 1 END + 1`).
                methodChainByParen[parenDepth] = 0;
            }
            else if (t.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(tokens, i + 1);
                if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                {
                    var closedKind = DepthBlockKind.Begin;
                    if (blockKindStack.Count > 0)
                    {
                        closedKind = blockKindStack[^1];
                        blockKindStack.RemoveAt(blockKindStack.Count - 1);
                    }

                    if (closedKind == DepthBlockKind.Case)
                    {
                        if (blockDepth > 0)
                        {
                            activeElseIfDepth = Math.Max(0, activeElseIfDepth - elseIfChainByBlock[blockDepth]);
                            elseIfChainByBlock[blockDepth] = 0;
                            activeOrphanElseDebt = Math.Max(0, activeOrphanElseDebt - orphanElseDebtByBlock[blockDepth]);
                            orphanElseDebtByBlock[blockDepth] = 0;
                            cascadePoppedByBlock[blockDepth] = 0;
                            blockDepth--;
                        }
                        // Never reset opChainByParen[parenDepth] or pop cfStack on a `CASE` expression's `END`.
                    }
                    else
                    {
                        PopFinishedBeforeStatementStarter(blockDepth, parenDepth);
                        if (blockDepth > 0)
                        {
                            activeElseIfDepth = Math.Max(0, activeElseIfDepth - elseIfChainByBlock[blockDepth]);
                            elseIfChainByBlock[blockDepth] = 0;
                            activeOrphanElseDebt = Math.Max(0, activeOrphanElseDebt - orphanElseDebtByBlock[blockDepth]);
                            orphanElseDebtByBlock[blockDepth] = 0;
                            cascadePoppedByBlock[blockDepth] = 0;
                            blockDepth--;
                        }
                        // Treat `BEGIN TRY ... END TRY BEGIN CATCH ... END CATCH` as ONE composite block:
                        // only complete the enclosing IF/WHILE frame on `END CATCH` (or plain `END`), never `END TRY`.
                        if (closedKind != DepthBlockKind.BeginTry && cfStack.Count > 0)
                        {
                            var top = cfStack[^1];
                            if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                            {
                                if (top.Phase == CfPhase.IfThenBlock)
                                {
                                    cfStack[^1] = top with { Phase = CfPhase.IfThenDone, SimpleStarter = null };
                                }
                                else if (top.Phase is CfPhase.WhileBodyBlock or CfPhase.IfElseBlock)
                                {
                                    PopCfFrame();
                                    CascadePopCompleted(blockDepth, parenDepth, stopAtIfThenDone: true);
                                }
                            }
                        }
                        opChainByParen[parenDepth] = 0;
                        methodChainByParen[parenDepth] = 0;
                    }
                }
                else
                {
                    if (parenDepth == 0)
                    {
                        PopFinishedBeforeStatementStarter(blockDepth, parenDepth);
                        if (cfStack.Count > 0)
                        {
                            var top = cfStack[^1];
                            if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                            {
                                if (top.Phase == CfPhase.IfPred) cfStack[^1] = top with { Phase = CfPhase.IfThenSimple, SimpleStarter = t.Text };
                                else if (top.Phase == CfPhase.WhilePred) cfStack[^1] = top with { Phase = CfPhase.WhileBodySimple, SimpleStarter = t.Text };
                                else if (top.Phase == CfPhase.IfElseExpectStmt) cfStack[^1] = top with { Phase = CfPhase.IfElseSimple, SimpleStarter = t.Text };
                            }
                        }
                    }
                    opChainByParen[parenDepth] = 0;
                    methodChainByParen[parenDepth] = 0;
                }
            }
            else if (t.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase))
            {
                var inCase = blockKindStack.Count > 0 && blockKindStack[^1] == DepthBlockKind.Case;
                if (!inCase)
                {
                    // Close completed inner BEGIN-less ELSE / WHILE bodies at this block/paren before matching
                    // the enclosing IF frame (matching ScriptDom's dangling-ELSE binding so valid ELSE IF ladders
                    // with inner BEGIN-less IF...ELSE or WHILE bodies do not accrue orphan-ELSE debt).
                    var poppedOnElse = 0;
                    if (cfStack.Count > 0)
                    {
                        var top = cfStack[^1];
                        if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth
                            && top.Phase is CfPhase.IfElseSimple or CfPhase.WhileBodySimple)
                        {
                            PopCfFrame();
                            poppedOnElse = CascadePopCompleted(blockDepth, parenDepth, stopAtIfThenDone: true);
                        }
                    }
                    var matchedIf = false;
                    if (cfStack.Count > 0)
                    {
                        var top = cfStack[^1];
                        if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth
                            && top.Phase is CfPhase.IfThenSimple or CfPhase.IfThenDone)
                        {
                            cfStack[^1] = top with { Phase = CfPhase.IfElseExpectStmt, SimpleStarter = null };
                            matchedIf = true;
                        }
                    }
                    if (!matchedIf && parenDepth == 0)
                    {
                        var restored = cascadePoppedByBlock[blockDepth] + poppedOnElse;
                        if (restored > 0)
                        {
                            cascadePoppedByBlock[blockDepth] = 0;
                            orphanElseDebtByBlock[blockDepth] += restored;
                            activeOrphanElseDebt += restored;
                            if (cfStack.Count + activeOrphanElseDebt > MaxParseBlockDepth)
                            {
                                var line = baseLine + Math.Max(0, t.Line - 1);
                                return $"Line {line}, column {t.Column}: SQL nests IF/WHILE statements deeper than {MaxParseBlockDepth}.";
                            }
                        }
                    }
                    opChainByParen[parenDepth] = 0;
                    methodChainByParen[parenDepth] = 0;
                }
            }
            else if (t.Text.Equals("IF", StringComparison.OrdinalIgnoreCase)
                || t.Text.Equals("WHILE", StringComparison.OrdinalIgnoreCase))
            {
                var isIf = t.Text.Equals("IF", StringComparison.OrdinalIgnoreCase);
                if (isIf && IsDropIfExistsModifier(tokens, i))
                {
                    prevSig = t;
                    continue;
                }
                var prevWasElse = prevSig is { Kind: SqlTokenKind.Word } ew
                    && ew.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase);
                PopFinishedBeforeStatementStarter(blockDepth, parenDepth);

                if (prevWasElse)
                {
                    // Cumulative ELSE IF / ELSE WHILE budget across all currently open blocks: never decremented by
                    // PopCfFrame so mid-statement keywords inside a branch body cannot bypass the ScriptDom recursion cap.
                    elseIfChainByBlock[blockDepth]++;
                    if (++activeElseIfDepth > MaxParseElseIfChainDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL chains ELSE IF/WHILE branches deeper than {MaxParseElseIfChainDepth}.";
                    }
                }

                if (isIf && cfStack.Count > 0
                    && cfStack[^1].BlockDepth == blockDepth
                    && cfStack[^1].ParenDepth == parenDepth
                    && cfStack[^1].Phase == CfPhase.IfElseExpectStmt)
                {
                    cfStack[^1] = new CfFrame(CfPhase.IfPred, blockDepth, parenDepth);
                }
                else
                {
                    if (!prevWasElse)
                        ReleaseBlockElseIfIfUnnested();

                    if (cfStack.Count > 0
                        && cfStack[^1].BlockDepth == blockDepth
                        && cfStack[^1].ParenDepth == parenDepth)
                    {
                        var top = cfStack[^1];
                        if (top.Phase == CfPhase.IfPred) cfStack[^1] = top with { Phase = CfPhase.IfThenNested, SimpleStarter = null };
                        else if (top.Phase == CfPhase.WhilePred) cfStack[^1] = top with { Phase = CfPhase.WhileBodyNested, SimpleStarter = null };
                        else if (top.Phase == CfPhase.IfElseExpectStmt) cfStack[^1] = top with { Phase = CfPhase.IfElseNested, SimpleStarter = null };
                    }

                    cfStack.Add(new CfFrame(isIf ? CfPhase.IfPred : CfPhase.WhilePred, blockDepth, parenDepth));
                    if (cfStack.Count + activeOrphanElseDebt > MaxParseBlockDepth)
                    {
                        var line = baseLine + Math.Max(0, t.Line - 1);
                        return $"Line {line}, column {t.Column}: SQL nests IF/WHILE statements deeper than {MaxParseBlockDepth}.";
                    }
                }
                opChainByParen[parenDepth] = 0;
                methodChainByParen[parenDepth] = 0;
            }
            else if (boundaryAllowed && IsStatementStarterKeyword(t.Text))
            {
                // Table hints (`JOIN t1 WITH (NOLOCK)`) and join hints (`INNER MERGE JOIN`) are NOT statement boundaries!
                if (t.Text.Equals("WITH", StringComparison.OrdinalIgnoreCase))
                {
                    var nextSig = FindNextSignificantToken(tokens, i + 1);
                    if (nextSig is { Kind: SqlTokenKind.Punctuation, Text: "(" })
                    {
                        prevSig = t;
                        continue;
                    }
                }
                else if (t.Text.Equals("MERGE", StringComparison.OrdinalIgnoreCase))
                {
                    var nextWord = FindNextWord(tokens, i + 1);
                    if (nextWord is not null && nextWord.Equals("JOIN", StringComparison.OrdinalIgnoreCase))
                    {
                        prevSig = t;
                        continue;
                    }
                }
                else if (t.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase))
                {
                    // `UPDATE(col)` is the DML trigger predicate function, never a DML `UPDATE` statement.
                    var nextSig = FindNextSignificantToken(tokens, i + 1);
                    if (nextSig is { Kind: SqlTokenKind.Punctuation, Text: "(" })
                    {
                        prevSig = t;
                        continue;
                    }
                }
                else if (t.Text.Equals("SEND", StringComparison.OrdinalIgnoreCase))
                {
                    // `SEND` is non-reserved; the Service Broker statement is always `SEND ON CONVERSATION ...`.
                    var nextWord = FindNextWord(tokens, i + 1);
                    if (nextWord is null || !nextWord.Equals("ON", StringComparison.OrdinalIgnoreCase))
                    {
                        prevSig = t;
                        continue;
                    }
                }
                else if (t.Text.Equals("GET", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("MOVE", StringComparison.OrdinalIgnoreCase))
                {
                    // `GET`/`MOVE` are non-reserved; Service Broker statements are always `GET CONVERSATION GROUP ...` / `MOVE CONVERSATION ...`.
                    var nextWord = FindNextWord(tokens, i + 1);
                    if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                    {
                        prevSig = t;
                        continue;
                    }
                }
                else if (t.Text.Equals("ENABLE", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("DISABLE", StringComparison.OrdinalIgnoreCase))
                {
                    // `ENABLE`/`DISABLE` are non-reserved; the DDL statement is always `ENABLE|DISABLE TRIGGER ...`.
                    var nextWord = FindNextWord(tokens, i + 1);
                    if (nextWord is null || !nextWord.Equals("TRIGGER", StringComparison.OrdinalIgnoreCase))
                    {
                        prevSig = t;
                        continue;
                    }
                }
                else if (t.Text.Equals("THROW", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("REVERT", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("RECEIVE", StringComparison.OrdinalIgnoreCase))
                {
                    // Guard non-reserved starters when used as identifiers/functions in expressions (e.g. `throw.fn()`, `revert = 1`).
                    var nextSig = FindNextSignificantToken(tokens, i + 1);
                    if (nextSig is { Kind: SqlTokenKind.Punctuation, Text: "." or "(" }
                        || (nextSig is { Kind: SqlTokenKind.Operator } && !(t.Text.Equals("RECEIVE", StringComparison.OrdinalIgnoreCase) && nextSig.Value.Text == "*")))
                    {
                        prevSig = t;
                        continue;
                    }
                }

                if (parenDepth == 0)
                {
                    var isSelectContinuation = t.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                        && prevSig is { Kind: SqlTokenKind.Word } pw
                        && (pw.Text.Equals("UNION", StringComparison.OrdinalIgnoreCase)
                            || pw.Text.Equals("ALL", StringComparison.OrdinalIgnoreCase)
                            || pw.Text.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
                            || pw.Text.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase));

                    // Also keep multi-keyword single statements intact inside IF/WHILE bodies:
                    // `UPDATE ... SET`, `INSERT ... SELECT/EXEC`, `MERGE ... UPDATE/DELETE/INSERT/SET`,
                    // `DECLARE ... CURSOR FOR SELECT/UPDATE`, `ALTER ... SET`, `GRANT/DENY/REVOKE ... <perm>`,
                    // `WITH c AS (...) SELECT/INSERT/UPDATE/DELETE/MERGE ...`
                    var isActiveSimpleContinuation = false;
                    if (!isSelectContinuation && cfStack.Count > 0)
                    {
                        var top = cfStack[^1];
                        if (top.BlockDepth == blockDepth
                            && top.ParenDepth == parenDepth
                            && top.Phase is CfPhase.IfThenSimple or CfPhase.WhileBodySimple or CfPhase.IfElseSimple
                            && top.SimpleStarter is not null)
                        {
                            if (t.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                                && (top.SimpleStarter.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("WITH", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("DECLARE", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                                cfStack[^1] = top with { SimpleStarter = t.Text };
                            }
                            else if (top.SimpleStarter.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                                && t.Text.Equals("SET", StringComparison.OrdinalIgnoreCase))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if (top.SimpleStarter.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                                && (t.Text.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                                cfStack[^1] = top with { SimpleStarter = t.Text };
                            }
                            else if (top.SimpleStarter.Equals("MERGE", StringComparison.OrdinalIgnoreCase)
                                && (t.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("SET", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if (top.SimpleStarter.Equals("DECLARE", StringComparison.OrdinalIgnoreCase)
                                && t.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if (top.SimpleStarter.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                                && (t.Text.Equals("SET", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("DROP", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("ENABLE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("DISABLE", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if (top.SimpleStarter.Equals("BULK", StringComparison.OrdinalIgnoreCase)
                                && t.Text.Equals("INSERT", StringComparison.OrdinalIgnoreCase))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if (t.Text.Equals("WITH", StringComparison.OrdinalIgnoreCase)
                                && (top.SimpleStarter.Equals("RAISERROR", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("BACKUP", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("RESTORE", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("DBCC", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("GRANT", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("DENY", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("REVOKE", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("BEGIN", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("END", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("KILL", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("REVERT", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("OPEN", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("SHUTDOWN", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if ((top.SimpleStarter.Equals("GRANT", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("DENY", StringComparison.OrdinalIgnoreCase)
                                    || top.SimpleStarter.Equals("REVOKE", StringComparison.OrdinalIgnoreCase))
                                && (t.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("DROP", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("BACKUP", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("RESTORE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("RECEIVE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("SEND", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                            }
                            else if (top.SimpleStarter.Equals("WITH", StringComparison.OrdinalIgnoreCase)
                                && (t.Text.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
                                    || t.Text.Equals("MERGE", StringComparison.OrdinalIgnoreCase)))
                            {
                                isActiveSimpleContinuation = true;
                                cfStack[^1] = top with { SimpleStarter = t.Text };
                            }
                        }
                    }

                    if (!isSelectContinuation && !isActiveSimpleContinuation)
                    {
                        PopFinishedBeforeStatementStarter(blockDepth, parenDepth);
                        if (cfStack.Count > 0)
                        {
                            var top = cfStack[^1];
                            if (top.BlockDepth == blockDepth && top.ParenDepth == parenDepth)
                            {
                                if (top.Phase == CfPhase.IfPred) cfStack[^1] = top with { Phase = CfPhase.IfThenSimple, SimpleStarter = t.Text };
                                else if (top.Phase == CfPhase.WhilePred) cfStack[^1] = top with { Phase = CfPhase.WhileBodySimple, SimpleStarter = t.Text };
                                else if (top.Phase == CfPhase.IfElseExpectStmt) cfStack[^1] = top with { Phase = CfPhase.IfElseSimple, SimpleStarter = t.Text };
                            }
                        }
                    }
                }
                // Only reset operator-chain depth on unambiguous reserved statement starters (never non-reserved
                // identifiers like `send`/`receive`/`throw`/`enable`/`disable` that can appear mid-expression,
                // e.g. `SUM(1) OVER send` with a SQL Server 2022 WINDOW name).
                if (IsReservedStatementStarterKeyword(t.Text))
                {
                    opChainByParen[parenDepth] = 0;
                    maxOpChainByParen[parenDepth] = 0;
                    methodChainByParen[parenDepth] = 0;
                    pendingJoinByParen[parenDepth] = 0;
                    if (parenDepth == 0)
                        stmtOpCount = 0;
                }
            }
            else if (boundaryAllowed && IsClauseBoundaryKeyword(t.Text))
            {
                opChainByParen[parenDepth] = 0;
                maxOpChainByParen[parenDepth] = 0;
                methodChainByParen[parenDepth] = 0;
                if (t.Text.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("GROUP", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("ORDER", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("UNION", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase)
                    || t.Text.Equals("OPTION", StringComparison.OrdinalIgnoreCase))
                {
                    pendingJoinByParen[parenDepth] = 0;
                }
            }

            prevSig = t;
        }

        return null;
    }

    private static string FormatParseErrorMessage(int line, int column, string? rawMessage)
    {
        var sanitized = SqlFormatService.SanitizeScriptDomErrorMessage(rawMessage);
        return SqlFormatService.TruncateSurrogateSafe($"Line {line}, column {column}: {sanitized}", SqlFormatService.MaxReasonChars);
    }

    private static bool IsExpressionBoundaryAllowed(SqlFormatToken? prevSig)
    {
        if (prevSig is null) return true;
        var prev = prevSig.Value;
        if (prev.Kind == SqlTokenKind.Operator) return false;
        if (prev.Kind == SqlTokenKind.Punctuation && prev.Text is "." or "(" or ",") return false;
        if (prev.Kind == SqlTokenKind.Word)
        {
            if (prev.Text.Equals("AS", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("AND", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("OR", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("NOT", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("BETWEEN", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("LIKE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("IN", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("IS", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("OVER", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("COLLATE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("ESCAPE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("IF", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("WHILE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("FROM", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("FOR", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsAfterAtTimeZone(IReadOnlyList<SqlFormatToken> tokens, int currentIndex, SqlFormatToken? prevSig)
    {
        if (prevSig is not { Kind: SqlTokenKind.Word } pz || !pz.Text.Equals("ZONE", StringComparison.OrdinalIgnoreCase))
            return false;
        var foundZone = false;
        var foundTime = false;
        for (var k = currentIndex - 1; k >= 0; k--)
        {
            var tok = tokens[k];
            if (tok.IsTrivia || tok.IsComment) continue;
            if (!foundZone)
            {
                if (tok.Kind != SqlTokenKind.Word || !tok.Text.Equals("ZONE", StringComparison.OrdinalIgnoreCase)) return false;
                foundZone = true;
            }
            else if (!foundTime)
            {
                if (tok.Kind != SqlTokenKind.Word || !tok.Text.Equals("TIME", StringComparison.OrdinalIgnoreCase)) return false;
                foundTime = true;
            }
            else
            {
                return tok.Kind == SqlTokenKind.Word && tok.Text.Equals("AT", StringComparison.OrdinalIgnoreCase);
            }
        }
        return false;
    }

    private static bool IsUnaryOperatorPosition(SqlFormatToken? prevSig)
    {
        if (prevSig is null) return true;
        var prev = prevSig.Value;
        if (prev.Kind == SqlTokenKind.Operator) return true;
        if (prev.Kind == SqlTokenKind.Punctuation && prev.Text is "(" or "," or ";") return true;
        if (prev.Kind == SqlTokenKind.Word)
        {
            return prev.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("AND", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("OR", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("NOT", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("WHEN", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("THEN", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("RETURN", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("SET", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("VALUES", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("BETWEEN", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("ON", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("BY", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("TOP", StringComparison.OrdinalIgnoreCase)
                || prev.Text.Equals("PRINT", StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }

    private static bool IsStatementStarterKeyword(string word) =>
        word.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("MERGE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SET", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PRINT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RETURN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BREAK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CONTINUE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DECLARE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RAISERROR", StringComparison.OrdinalIgnoreCase)
        || word.Equals("THROW", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ROLLBACK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("COMMIT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SAVE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GOTO", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WAITFOR", StringComparison.OrdinalIgnoreCase)
        || word.Equals("TRUNCATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("OPEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FETCH", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CLOSE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DEALLOCATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DROP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GRANT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REVOKE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DENY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("USE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DBCC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BACKUP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RESTORE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CHECKPOINT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("KILL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RECONFIGURE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHUTDOWN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ENABLE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DISABLE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RECEIVE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SEND", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GET", StringComparison.OrdinalIgnoreCase)
        || word.Equals("MOVE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SETUSER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BULK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REVERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WITH", StringComparison.OrdinalIgnoreCase);

    private static bool IsReservedStatementStarterKeyword(string word) =>
        word.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("MERGE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SET", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PRINT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RETURN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DECLARE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("RAISERROR", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ROLLBACK", StringComparison.OrdinalIgnoreCase)
        || word.Equals("COMMIT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GOTO", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DROP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GRANT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REVOKE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DENY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("USE", StringComparison.OrdinalIgnoreCase);

    private static bool IsClauseBoundaryKeyword(string word) =>
        word.Equals("FROM", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GROUP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ORDER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("UNION", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("VALUES", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INTO", StringComparison.OrdinalIgnoreCase)
        || word.Equals("OPTION", StringComparison.OrdinalIgnoreCase);

    private static bool IsDropIfExistsModifier(IReadOnlyList<SqlFormatToken> tokens, int ifIndex)
    {
        var existsIdx = -1;
        for (var k = ifIndex + 1; k < tokens.Count; k++)
        {
            if (tokens[k].IsTrivia || tokens[k].IsComment) continue;
            if (tokens[k].Kind == SqlTokenKind.Word && tokens[k].Text.Equals("EXISTS", StringComparison.OrdinalIgnoreCase))
            {
                existsIdx = k;
                break;
            }
            return false;
        }
        if (existsIdx < 0) return false;
        var afterExists = FindNextSignificantToken(tokens, existsIdx + 1);
        // Real `IF EXISTS (SELECT ...)` always opens `(`; `DROP ... IF EXISTS <name>` never opens `(`.
        return afterExists is not null && !(afterExists.Value.Kind == SqlTokenKind.Punctuation && afterExists.Value.Text == "(");
    }

    private static bool IsPredicateContinuationKeyword(string word) =>
        word.Equals("IF", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WHILE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXISTS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SOME", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ALL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("IN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NOT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("AND", StringComparison.OrdinalIgnoreCase)
        || word.Equals("OR", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CASE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WHEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("THEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ELSE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BETWEEN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("LIKE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("IS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("AS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ESCAPE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("COLLATE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("OVER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PARTITION", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ORDER", StringComparison.OrdinalIgnoreCase)
        || word.Equals("GROUP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("BY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FROM", StringComparison.OrdinalIgnoreCase)
        || word.Equals("JOIN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ON", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("HAVING", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("VALUES", StringComparison.OrdinalIgnoreCase)
        || word.Equals("TOP", StringComparison.OrdinalIgnoreCase)
        || word.Equals("WITH", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INTO", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SET", StringComparison.OrdinalIgnoreCase)
        || word.Equals("USING", StringComparison.OrdinalIgnoreCase)
        || word.Equals("APPLY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("UNION", StringComparison.OrdinalIgnoreCase)
        || word.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CAST", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CONVERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("TRY_CAST", StringComparison.OrdinalIgnoreCase)
        || word.Equals("TRY_CONVERT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PARSE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("TRY_PARSE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("COALESCE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NULLIF", StringComparison.OrdinalIgnoreCase)
        || word.Equals("IIF", StringComparison.OrdinalIgnoreCase)
        || word.Equals("DISTINCT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ZONE", StringComparison.OrdinalIgnoreCase);

    private static bool IsPostParenExpressionContinuation(SqlFormatToken tok, bool inCase)
    {
        if (tok.Kind == SqlTokenKind.Operator) return true;
        if (tok.Kind == SqlTokenKind.Punctuation && tok.Text is "." or ",") return true;
        if (tok.Kind == SqlTokenKind.Word)
        {
            if (tok.Text.Equals("AND", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("OR", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("IN", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("NOT", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("LIKE", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("BETWEEN", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("IS", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("COLLATE", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("AT", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("THEN", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("WHEN", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("ESCAPE", StringComparison.OrdinalIgnoreCase)
                || tok.Text.Equals("OVER", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (inCase && tok.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static bool IsParenQueryBodyStart(IReadOnlyList<SqlFormatToken> tokens, int openParenIndex, SqlFormatToken? prevSig, bool inCase)
    {
        if (prevSig is null || !IsExpressionBoundaryAllowed(prevSig)) return false;
        if (prevSig.Value.Kind == SqlTokenKind.Punctuation && prevSig.Value.Text != ")")
            return false;
        if (prevSig.Value.Kind == SqlTokenKind.Word && IsPredicateContinuationKeyword(prevSig.Value.Text))
            return false;
        var firstInside = FindNextSignificantToken(tokens, openParenIndex + 1);
        if (firstInside is null) return false;
        var startsWithQuery = firstInside.Value.Kind == SqlTokenKind.Word
            && firstInside.Value.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase);
        if (!startsWithQuery && firstInside.Value.Kind == SqlTokenKind.Punctuation && firstInside.Value.Text == "(")
        {
            // Double-parenthesized query body `IF 1=1 ((SELECT 1))` or `IF @x IS NULL ((SELECT n))` only when
            // `prevSig` cannot be a function/method name (excluding non-callable reserved keywords like `NULL`/`END`,
            // while still rejecting quoted/unquoted identifiers such as `dbo.[fn]((SELECT 1))` or `dbo.fn((SELECT 1))`).
            var prevCannotBeFn = prevSig.Value.Kind == SqlTokenKind.Word
                && (prevSig.Value.Text.Equals("NULL", StringComparison.OrdinalIgnoreCase)
                    || prevSig.Value.Text.Equals("END", StringComparison.OrdinalIgnoreCase)
                    || prevSig.Value.Text.Equals("CURRENT_TIMESTAMP", StringComparison.OrdinalIgnoreCase)
                    || prevSig.Value.Text.Equals("CURRENT_USER", StringComparison.OrdinalIgnoreCase)
                    || prevSig.Value.Text.Equals("SESSION_USER", StringComparison.OrdinalIgnoreCase)
                    || prevSig.Value.Text.Equals("SYSTEM_USER", StringComparison.OrdinalIgnoreCase)
                    || prevSig.Value.Text.Equals("USER", StringComparison.OrdinalIgnoreCase));
            var prevCouldBeFn = (prevSig.Value.Kind is SqlTokenKind.Word or SqlTokenKind.QuotedIdentifier) && !prevCannotBeFn;
            if (prevCouldBeFn) return false;
            var k = openParenIndex + 1;
            while (k < tokens.Count)
            {
                var tok = tokens[k++];
                if (tok.IsTrivia || tok.IsComment) continue;
                if (tok.Kind == SqlTokenKind.Punctuation && tok.Text == "(") continue;
                startsWithQuery = tok.Kind == SqlTokenKind.Word
                    && tok.Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase);
                break;
            }
        }
        if (!startsWithQuery) return false;

        // Structural defense-in-depth (O(N) across disjoint depth-0 parens): scan to the matching `)` and reject
        // if an expression-continuation token follows (e.g., `=`, `AND`, `OR`, `AT TIME ZONE`, `.method()`).
        var depth = 0;
        var closeIdx = -1;
        for (var k = openParenIndex; k < tokens.Count; k++)
        {
            var tok = tokens[k];
            if (tok.Kind == SqlTokenKind.Punctuation)
            {
                if (tok.Text == "(") depth++;
                else if (tok.Text == ")")
                {
                    if (--depth == 0) { closeIdx = k; break; }
                }
            }
        }
        if (closeIdx < 0) return false;
        var afterClose = FindNextSignificantToken(tokens, closeIdx + 1);
        if (afterClose is not null && IsPostParenExpressionContinuation(afterClose.Value, inCase))
            return false;
        return true;
    }

    private static SqlFormatToken? FindNextSignificantToken(IReadOnlyList<SqlFormatToken> tokens, int start)
    {
        for (var i = start; i < tokens.Count; i++)
        {
            if (tokens[i].IsTrivia || tokens[i].IsComment) continue;
            return tokens[i];
        }
        return null;
    }

    private static string? FindPrevWord(IReadOnlyList<SqlFormatToken> tokens, int start)
    {
        for (var i = start; i >= 0; i--)
        {
            if (tokens[i].IsTrivia || tokens[i].IsComment) continue;
            return tokens[i].Kind == SqlTokenKind.Word ? tokens[i].Text : null;
        }
        return null;
    }

    internal static string? ScanLastUseDatabaseFromText(string sql, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        return ScanLastUseDatabaseFromTokens(tokens, 0, sql.Length);
    }

    internal static string? ScanLastUseDatabaseFromTokens(
        IReadOnlyList<SqlFormatToken> tokens,
        int startOffset,
        int endOffset)
    {
        string? lastDb = null;
        var parenDepth = 0;
        SqlFormatToken? prevSig = null;

        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.Start >= endOffset) break;
            if (t.Start + t.Length <= startOffset || t.IsTrivia || t.IsComment) continue;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                prevSig = t;
                continue;
            }

            if (parenDepth == 0
                && t.Kind == SqlTokenKind.Word
                && t.Text.Equals("USE", StringComparison.OrdinalIgnoreCase)
                && prevSig is not { Kind: SqlTokenKind.Punctuation, Text: "." })
            {
                var next = FindNextSignificantToken(tokens, i + 1);
                if (next is { Start: var nextStart } && nextStart < endOffset)
                {
                    if (next.Value.Kind == SqlTokenKind.Word)
                    {
                        lastDb = next.Value.Text;
                    }
                    else if (next.Value.Kind == SqlTokenKind.QuotedIdentifier && next.Value.Text.Length >= 2)
                    {
                        var raw = next.Value.Text;
                        if (raw[0] == '[' && raw[^1] == ']')
                            lastDb = raw[1..^1].Replace("]]", "]", StringComparison.Ordinal);
                        else if (raw[0] == '"' && raw[^1] == '"')
                            lastDb = raw[1..^1].Replace("\"\"", "\"", StringComparison.Ordinal);
                    }
                }
            }

            prevSig = t;
        }

        return lastDb;
    }

    private static List<(int AfterTokIdx, QuotedIdentifierState State)> BuildQuotedIdentifierTimeline(
        TSqlFragment root,
        QuotedIdentifierState initial,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        out QuotedIdentifierState finalState)
    {
        var transitions = new List<(int AfterTokIdx, QuotedIdentifierState State)>();
        foreach (var stmt in TsqlCasingRules.EnumerateStatementsIterative(root))
        {
            if (stmt is PredicateSetStatement pred && (pred.Options & SetOptions.QuotedIdentifier) != 0)
            {
                transitions.Add((pred.LastTokenIndex, pred.IsOn ? QuotedIdentifierState.On : QuotedIdentifierState.Off));
            }
        }
        if (sqlCmdIncludeSentinels is { Count: > 0 } && root.ScriptTokenStream is { Count: > 0 } stream)
        {
            for (var i = 0; i < stream.Count; i++)
            {
                var tok = stream[i];
                if ((tok.TokenType == TSqlTokenType.MultilineComment || tok.TokenType == TSqlTokenType.SingleLineComment)
                    && tok.Text is { Length: > 0 } text
                    && ContainsSqlCmdIncludeSentinel(text, sqlCmdIncludeSentinels))
                {
                    transitions.Add((i, QuotedIdentifierState.Unknown));
                }
            }
        }
        if (transitions.Count > 1)
            transitions.Sort(static (a, b) => a.AfterTokIdx.CompareTo(b.AfterTokIdx));
        finalState = transitions.Count > 0 ? transitions[^1].State : initial;
        return transitions;
    }

    private static bool ContainsSqlCmdIncludeSentinel(string commentText, IReadOnlySet<string> sentinels)
    {
        foreach (var s in sentinels)
        {
            if (commentText.Contains(s, StringComparison.Ordinal))
                return true;
        }
        return false;
    }

    private static QuotedIdentifierState ResolveQuotedIdentifierStateAt(
        List<(int AfterTokIdx, QuotedIdentifierState State)> transitions,
        QuotedIdentifierState initial,
        int tokIdx)
    {
        var state = initial;
        for (var i = 0; i < transitions.Count; i++)
        {
            if (transitions[i].AfterTokIdx < tokIdx)
                state = transitions[i].State;
            else
                break;
        }
        return state;
    }

    internal static QuotedIdentifierState ScanQuotedIdentifierStateFromText(
        string sql,
        QuotedIdentifierState initial,
        IReadOnlySet<string>? sqlCmdIncludeSentinels,
        CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        return ScanQuotedIdentifierStateFromTokens(tokens, 0, sql.Length, initial, sqlCmdIncludeSentinels: sqlCmdIncludeSentinels);
    }

    internal static QuotedIdentifierState ScanQuotedIdentifierStateFromTokens(
        IReadOnlyList<SqlFormatToken> tokens,
        int startOffset,
        int endOffset,
        QuotedIdentifierState initial,
        IReadOnlyList<int>? sqlCmdIncludeOffsets = null,
        IReadOnlySet<string>? sqlCmdIncludeSentinels = null,
        int startTokenIndex = 0)
    {
        var state = initial;
        var parenDepth = 0;
        var n = tokens.Count;
        var incIdx = 0;
        if (sqlCmdIncludeOffsets is not null)
        {
            while (incIdx < sqlCmdIncludeOffsets.Count && sqlCmdIncludeOffsets[incIdx] < startOffset)
                incIdx++;
        }

        for (var i = Math.Max(0, startTokenIndex); i < n; i++)
        {
            var t = tokens[i];
            if (t.Start + t.Length <= startOffset) continue;
            if (t.Start >= endOffset) break;

            if (sqlCmdIncludeOffsets is not null)
            {
                while (incIdx < sqlCmdIncludeOffsets.Count && sqlCmdIncludeOffsets[incIdx] < t.Start)
                {
                    state = QuotedIdentifierState.Unknown;
                    incIdx++;
                }
            }

            if (t.IsTrivia) continue;
            if (t.IsComment)
            {
                if (sqlCmdIncludeSentinels is { Count: > 0 } && ContainsSqlCmdIncludeSentinel(t.Text, sqlCmdIncludeSentinels))
                    state = QuotedIdentifierState.Unknown;
                continue;
            }
            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                continue;
            }
            if (parenDepth != 0 || t.Kind != SqlTokenKind.Word) continue;
            if (!t.Text.Equals("SET", StringComparison.OrdinalIgnoreCase)) continue;

            // Scan comma-separated SET option list: `SET [opt1,] QUOTED_IDENTIFIER [, opt2] ON|OFF`
            var sawQi = false;
            var j = i + 1;
            while (j < n && tokens[j].Start < endOffset)
            {
                var next = tokens[j];
                if (next.IsTrivia || next.IsComment) { j++; continue; }
                if (next.Kind == SqlTokenKind.Punctuation && next.Text == ",") { j++; continue; }
                if (next.Kind == SqlTokenKind.Word)
                {
                    if (next.Text.Equals("QUOTED_IDENTIFIER", StringComparison.OrdinalIgnoreCase))
                    {
                        sawQi = true;
                        j++;
                        continue;
                    }
                    if (next.Text.Equals("ON", StringComparison.OrdinalIgnoreCase))
                    {
                        if (sawQi) state = QuotedIdentifierState.On;
                        i = j;
                        break;
                    }
                    if (next.Text.Equals("OFF", StringComparison.OrdinalIgnoreCase))
                    {
                        if (sawQi) state = QuotedIdentifierState.Off;
                        i = j;
                        break;
                    }
                    // Other SET options (`ANSI_NULLS`, `NOCOUNT`, etc.) may precede or follow QUOTED_IDENTIFIER
                    if (IsSetOptionWord(next.Text))
                    {
                        j++;
                        continue;
                    }
                }
                if (sawQi) state = QuotedIdentifierState.Unknown;
                break;
            }
        }

        if (sqlCmdIncludeOffsets is not null)
        {
            while (incIdx < sqlCmdIncludeOffsets.Count && sqlCmdIncludeOffsets[incIdx] < endOffset)
            {
                state = QuotedIdentifierState.Unknown;
                incIdx++;
            }
        }

        return state;
    }

    private static bool IsSetOptionWord(string word) =>
        word.Equals("ANSI_DEFAULTS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_NULL_DFLT_OFF", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_NULL_DFLT_ON", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_NULLS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_PADDING", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ANSI_WARNINGS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ARITHABORT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("ARITHIGNORE", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CONCAT_NULL_YIELDS_NULL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("CURSOR_CLOSE_ON_COMMIT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FMTONLY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("FORCEPLAN", StringComparison.OrdinalIgnoreCase)
        || word.Equals("IMPLICIT_TRANSACTIONS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NOCOUNT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NOEXEC", StringComparison.OrdinalIgnoreCase)
        || word.Equals("NUMERIC_ROUNDABORT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("PARSEONLY", StringComparison.OrdinalIgnoreCase)
        || word.Equals("REMOTE_PROC_TRANSACTIONS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHOWPLAN_ALL", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHOWPLAN_TEXT", StringComparison.OrdinalIgnoreCase)
        || word.Equals("SHOWPLAN_XML", StringComparison.OrdinalIgnoreCase)
        || word.Equals("STATISTICS", StringComparison.OrdinalIgnoreCase)
        || word.Equals("XACT_ABORT", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Determines whether a UTF-16 range <c>[startOffset, endOffset)</c> in a T-SQL document covers
    /// one or more complete statements (aligned to top-level or nested <see cref="TSqlStatement"/>
    /// boundaries, ignoring surrounding whitespace/comments and trailing semicolons). Sub-statement
    /// selections (such as a single column in a SELECT list or a WHERE predicate) return <see langword="false"/>
    /// so range formatting never parses them as standalone scripts or inserts mid-statement semicolons.
    /// </summary>
    internal static StatementRangeStatus CheckCompleteStatementRange(
        string fullSql,
        int startOffset,
        int endOffset,
        QuotedIdentifierState initialQi,
        CancellationToken cancellationToken,
        out int parseErrorLine,
        out string? parseErrorMessage)
    {
        parseErrorLine = 1;
        parseErrorMessage = null;
        // Trim whitespace and comments inside [startOffset, endOffset) to find the exact code span.
        var fullTokens = SqlFormatLexer.Tokenize(fullSql, SqlFormatDialect.Tsql, cancellationToken);
        var codeStart = -1;
        var codeEnd = -1;
        for (var i = 0; i < fullTokens.Count; i++)
        {
            var t = fullTokens[i];
            if (t.Start + t.Length <= startOffset) continue;
            if (t.Start >= endOffset) break;
            if (t.IsTrivia || t.IsComment) continue;
            if (codeStart < 0) codeStart = t.Start;
            codeEnd = t.Start + t.Length;
        }
        if (codeStart < 0 || codeEnd <= codeStart)
            return StatementRangeStatus.Complete; // Comments/whitespace only

        // Split on GO lines and locate all batches overlapping [codeStart, codeEnd) using a single forward
        // token cursor (O(tokens) total instead of O(batches × tokens)) and local statement-window slicing
        // on large batches so single-line range checks never parse a 500 KB batch.
        var segments = SplitBatchesOnGo(fullSql, cancellationToken);
        var cursor = 0;
        var tokCursor = 0;
        var qi = initialQi;
        var matchedAny = false;
        var parsers = new ParserPair();

        foreach (var seg in segments)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var segStart = cursor;
            var segEnd = cursor + seg.Text.Length;
            cursor = segEnd;

            // Advance shared forward token cursor to the start of this segment
            var advStart = tokCursor;
            while (tokCursor < fullTokens.Count && fullTokens[tokCursor].Start + fullTokens[tokCursor].Length <= segStart)
                tokCursor++;
            SqlFormatMetrics.AddWork(tokCursor - advStart + 1);

            if (seg.IsGoLine) continue;
            if (segEnd <= codeStart)
            {
                qi = ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, segEnd, qi, startTokenIndex: tokCursor);
                continue;
            }
            if (segStart >= codeEnd) break;

            if (string.IsNullOrWhiteSpace(seg.Text)) continue;

            var overlapAbsStart = Math.Max(codeStart, segStart);
            var overlapAbsEnd = Math.Min(codeEnd, segEnd);

            // Trim whitespace/comments inside this batch's overlapping slice via the forward cursor.
            var relAbsStart = -1;
            var relAbsEnd = -1;
            var scanIdx = tokCursor;
            while (scanIdx < fullTokens.Count && fullTokens[scanIdx].Start < overlapAbsEnd)
            {
                var t = fullTokens[scanIdx++];
                if (t.Start + t.Length <= overlapAbsStart) continue;
                if (t.IsTrivia || t.IsComment) continue;
                if (relAbsStart < 0) relAbsStart = t.Start;
                relAbsEnd = t.Start + t.Length;
            }
            if (relAbsStart < 0) continue;

            // For large single batches, extract only the enclosing statement window around [relAbsStart, relAbsEnd)
            // using semicolons or safe statement-starter boundaries at matching BEGIN...END depth so one-line range
            // checks parse ~100 bytes instead of 500 KB — even without semicolons or inside CREATE PROCEDURE!
            var parseAbsStart = segStart;
            var parseAbsEnd = segEnd;
            var narrowedHeuristic = false;
            if (seg.Text.Length > 4_096 && (relAbsEnd - relAbsStart) < seg.Text.Length / 2)
            {
                narrowedHeuristic = TryNarrowToEnclosingStatementWindow(
                    fullTokens, tokCursor, segStart, segEnd, relAbsStart, relAbsEnd,
                    out parseAbsStart, out parseAbsEnd);
            }

            var parseSlice = parseAbsStart == segStart && parseAbsEnd == segEnd
                ? seg.Text
                : fullSql[parseAbsStart..parseAbsEnd];
            var depthErr = CheckNestingDepth(parseSlice, seg.StartLine, cancellationToken);
            if (depthErr is not null)
            {
                parseErrorLine = seg.StartLine;
                parseErrorMessage = depthErr;
                return StatementRangeStatus.ParseError;
            }

            var sliceQi = parseAbsStart > segStart
                ? ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, parseAbsStart, qi, startTokenIndex: tokCursor)
                : qi;

            var parser = parsers.Get(sliceQi != QuotedIdentifierState.Off);
            TSqlFragment frag;
            IList<ParseError> errs;
            using (var reader = new StringReader(parseSlice))
                frag = parser.Parse(reader, out errs);

            // If heuristic narrowing (in-block or statement-starter) hit a parse error (e.g. an exotic multi-line
            // construct spanning the heuristic cut), fall back cleanly to parsing the full batch!
            if ((errs.Count > 0 || frag is not TSqlScript) && narrowedHeuristic && (parseAbsStart != segStart || parseAbsEnd != segEnd))
            {
                parseAbsStart = segStart;
                parseAbsEnd = segEnd;
                parseSlice = seg.Text;
                var fullDepthErr = CheckNestingDepth(parseSlice, seg.StartLine, cancellationToken);
                if (fullDepthErr is not null)
                {
                    parseErrorLine = seg.StartLine;
                    parseErrorMessage = fullDepthErr;
                    return StatementRangeStatus.ParseError;
                }
                parser = parsers.Get(qi != QuotedIdentifierState.Off);
                using var fullReader = new StringReader(parseSlice);
                frag = parser.Parse(fullReader, out errs);
            }
            // Conversely, if a small batch failed to parse because of a broken sibling statement elsewhere in the batch,
            // try narrowing strictly to the selected statement's semicolon-delimited window (matching BigQuery).
            else if ((errs.Count > 0 || frag is not TSqlScript) && !narrowedHeuristic && (relAbsEnd - relAbsStart) < seg.Text.Length)
            {
                var usedHeuristic = TryNarrowToEnclosingStatementWindow(
                    fullTokens, tokCursor, segStart, segEnd, relAbsStart, relAbsEnd,
                    out var winStart, out var winEnd);
                if (!usedHeuristic && (winStart > segStart || winEnd < segEnd))
                {
                    var winSlice = fullSql[winStart..winEnd];
                    if (CheckNestingDepth(winSlice, seg.StartLine, cancellationToken) is null)
                    {
                        var winQi = winStart > segStart
                            ? ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, winStart, qi, startTokenIndex: tokCursor)
                            : qi;
                        var winParser = parsers.Get(winQi != QuotedIdentifierState.Off);
                        TSqlFragment winFrag;
                        IList<ParseError> winErrs;
                        using (var winReader = new StringReader(winSlice))
                            winFrag = winParser.Parse(winReader, out winErrs);
                        if (winErrs.Count == 0 && winFrag is TSqlScript)
                        {
                            parseAbsStart = winStart;
                            parseAbsEnd = winEnd;
                            frag = winFrag;
                            errs = winErrs;
                        }
                    }
                }
            }

            qi = ScanQuotedIdentifierStateFromTokens(fullTokens, segStart, segEnd, qi, startTokenIndex: tokCursor);

            if (errs.Count > 0 || frag is not TSqlScript script)
            {
                var sliceLineOffset = 0;
                var sliceColOffset = 0;
                if (parseAbsStart > segStart)
                {
                    var lastNl = -1;
                    for (var k = segStart; k < parseAbsStart; k++)
                    {
                        if (fullSql[k] == '\n')
                        {
                            sliceLineOffset++;
                            lastNl = k;
                        }
                    }
                    sliceColOffset = lastNl >= 0 ? parseAbsStart - (lastNl + 1) : parseAbsStart - segStart;
                }
                if (errs.Count > 0)
                {
                    parseErrorLine = seg.StartLine + sliceLineOffset + Math.Max(0, errs[0].Line - 1);
                    var errCol = errs[0].Line <= 1 ? errs[0].Column + sliceColOffset : errs[0].Column;
                    parseErrorMessage = FormatParseErrorMessage(parseErrorLine, errCol, errs[0].Message);
                }
                else
                {
                    parseErrorLine = seg.StartLine + sliceLineOffset;
                    parseErrorMessage = "Syntax error prevents formatting this range.";
                }
                return StatementRangeStatus.ParseError;
            }

            var stream = frag.ScriptTokenStream ?? [];
            if (!RangeMatchesStatementList(script, stream, relAbsStart - parseAbsStart, relAbsEnd - parseAbsStart))
                return StatementRangeStatus.Partial;

            matchedAny = true;
        }

        return matchedAny ? StatementRangeStatus.Complete : StatementRangeStatus.Partial;
    }

    internal static bool IsCompleteStatementRange(
        string fullSql,
        int startOffset,
        int endOffset,
        QuotedIdentifierState initialQi,
        CancellationToken cancellationToken) =>
        CheckCompleteStatementRange(fullSql, startOffset, endOffset, initialQi, cancellationToken, out _, out _) == StatementRangeStatus.Complete;

    /// <summary>
    /// Narrows a large batch to the enclosing statement window around <c>[relAbsStart, relAbsEnd)</c>.
    /// First cuts on top-level <c>;</c> outside blocks; when semicolons do not narrow (no-semicolon batches
    /// or statements inside <c>BEGIN...END</c> of a <c>CREATE PROCEDURE</c>), narrows at the selection's
    /// matching <c>BEGIN</c> block depth using <c>;</c> or safe statement-starter boundaries.
    /// Returns <see langword="true"/> when heuristic (in-block or statement-starter) narrowing was used so
    /// the caller can safely fall back to full-batch parsing on any parse error.
    /// </summary>
    internal static bool TryNarrowToEnclosingStatementWindow(
        IReadOnlyList<SqlFormatToken> fullTokens,
        int segTokStart,
        int segStart,
        int segEnd,
        int relAbsStart,
        int relAbsEnd,
        out int windowStart,
        out int windowEnd,
        bool keepTopLevelBlocks = false)
    {
        windowStart = segStart;
        windowEnd = segEnd;

        var parenDepth = 0;
        var beginDepth = 0;
        var caseDepth = 0;
        var blockKindStack = new Stack<bool>(); // true = BEGIN block, false = CASE expression

        // Track top-level `;` window
        var lastTopSemiEnd = segStart;
        var topWindowStart = segStart;
        var topWindowEnd = segEnd;
        var foundTopEnd = false;

        // Track target depths at relAbsStart and whether selection stays cleanly at targetBeginDepth
        var sawRelStart = false;
        var targetParenDepth = -1;
        var targetBeginDepth = -1;
        var targetCaseDepth = -1;
        var selectionDropsBelowTargetBegin = false;

        // Per-depth tracking for matching-depth `;` and statement-starter boundaries
        var lastDepthSemiByBegin = new Dictionary<int, int>();
        var lastBlockOpenEndByBegin = new Dictionary<int, int>();
        var lastStarter1ByBegin = new Dictionary<int, int>();
        var lastStarter2ByBegin = new Dictionary<int, int>();
        var lastStmtStarterWordByBegin = new Dictionary<int, string>();

        var matchingSemiStart = segStart;
        var matchingSemiEnd = segEnd;
        var foundMatchingSemiEnd = false;

        var matchingStarterStart = segStart;
        var matchingStarterEnd = segEnd;
        var foundMatchingStarterEnd = false;

        // Depth-0 top-level starter window for keepTopLevelBlocks (works even when caret is inside (...), CASE, or BEGIN...END)
        var topStarterStart = segStart;
        var topStarterEnd = segEnd;
        var foundTopStarterEnd = false;

        SqlFormatToken? prevSig = null;

        for (var i = segTokStart; i < fullTokens.Count; i++)
        {
            var t = fullTokens[i];
            if (t.Start >= segEnd) break;
            if (t.IsTrivia || t.IsComment) continue;

            if (!sawRelStart && t.Start >= relAbsStart)
            {
                sawRelStart = true;
                targetParenDepth = parenDepth;
                targetBeginDepth = beginDepth;
                targetCaseDepth = caseDepth;

                // Always capture depth-0 top-level starter boundaries (1 statement earlier) for keepTopLevelBlocks,
                // regardless of whether relAbsStart sits inside (...), CASE, or BEGIN...END.
                var topPrev2 = lastStarter2ByBegin.GetValueOrDefault(0, segStart);
                var topPrev1 = lastStarter1ByBegin.GetValueOrDefault(0, segStart);
                topStarterStart = Math.Max(segStart, topPrev2 >= segStart ? topPrev2 : topPrev1);

                if (targetParenDepth == 0 && targetCaseDepth == 0)
                {
                    var blockFloor = lastBlockOpenEndByBegin.GetValueOrDefault(targetBeginDepth, segStart);
                    matchingSemiStart = Math.Max(blockFloor, lastDepthSemiByBegin.GetValueOrDefault(targetBeginDepth, segStart));
                    // Start 1 statement earlier when available so CTEs (`WITH ... SELECT`) or `IF ... <stmt>` stay intact.
                    var prev2 = lastStarter2ByBegin.GetValueOrDefault(targetBeginDepth, blockFloor);
                    var prev1 = lastStarter1ByBegin.GetValueOrDefault(targetBeginDepth, blockFloor);
                    matchingStarterStart = Math.Max(blockFloor, prev2 >= blockFloor ? prev2 : prev1);
                }
            }

            if (sawRelStart && t.Start < relAbsEnd && beginDepth < targetBeginDepth)
                selectionDropsBelowTargetBegin = true;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                else if (t.Text == ";" && parenDepth == 0 && caseDepth == 0)
                {
                    var nextWord = FindNextWord(fullTokens, i + 1);
                    var followedByElse = nextWord is not null && nextWord.Equals("ELSE", StringComparison.OrdinalIgnoreCase);
                    if (!followedByElse)
                    {
                        var semiEnd = t.Start + t.Length;
                        if (beginDepth == 0)
                        {
                            if (semiEnd <= relAbsStart)
                            {
                                lastTopSemiEnd = semiEnd;
                            }
                            else if (!foundTopEnd && semiEnd >= relAbsEnd)
                            {
                                topWindowStart = lastTopSemiEnd;
                                topWindowEnd = semiEnd;
                                foundTopEnd = true;
                                if (keepTopLevelBlocks && (topWindowEnd - topWindowStart) <= ResultNames.MaxParseChars)
                                    break;
                            }
                        }

                        if (semiEnd <= relAbsStart)
                        {
                            lastDepthSemiByBegin[beginDepth] = semiEnd;
                            lastStarter2ByBegin[beginDepth] = semiEnd;
                            lastStarter1ByBegin[beginDepth] = semiEnd;
                            lastStmtStarterWordByBegin.Remove(beginDepth);
                        }
                        else if (sawRelStart && !foundMatchingSemiEnd && beginDepth == targetBeginDepth && semiEnd >= relAbsEnd)
                        {
                            matchingSemiEnd = semiEnd;
                            foundMatchingSemiEnd = true;
                        }
                    }
                }
                prevSig = t;
                continue;
            }

            if (t.Kind != SqlTokenKind.Word)
            {
                prevSig = t;
                continue;
            }

            var boundaryAllowed = IsExpressionBoundaryAllowed(prevSig) && !IsAfterAtTimeZone(fullTokens, i, prevSig);

            if (parenDepth == 0 && caseDepth == 0 && boundaryAllowed)
            {
                if (t.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase))
                {
                    lastStmtStarterWordByBegin[beginDepth] = "ELSE";
                }
                else
                {
                    var prevStarter = lastStmtStarterWordByBegin.GetValueOrDefault(beginDepth);
                    var starterKind = ClassifyRangeNarrowingStarter(t.Text, tokens: fullTokens, index: i, prevSig: prevSig, prevStarter);
                    if (starterKind == RangeStarterKind.SafeCutPoint)
                    {
                        if (t.Start <= relAbsStart)
                        {
                            if (t.Start < relAbsStart)
                            {
                                lastStarter2ByBegin[beginDepth] = lastStarter1ByBegin.GetValueOrDefault(beginDepth, lastBlockOpenEndByBegin.GetValueOrDefault(beginDepth, segStart));
                                lastStarter1ByBegin[beginDepth] = t.Start;
                            }
                            else
                            {
                                // t.Start == relAbsStart: keep lastStarter1 as the preceding statement start so our window
                                // starts at the statement right before or right at relAbsStart!
                                lastStarter2ByBegin[beginDepth] = lastStarter1ByBegin.GetValueOrDefault(beginDepth, t.Start);
                                lastStarter1ByBegin[beginDepth] = t.Start;
                            }
                        }
                        else if (sawRelStart && t.Start >= relAbsEnd)
                        {
                            if (!foundMatchingStarterEnd && beginDepth == targetBeginDepth)
                            {
                                matchingStarterEnd = t.Start;
                                foundMatchingStarterEnd = true;
                            }
                            if (!foundTopStarterEnd && beginDepth == 0)
                            {
                                topStarterEnd = t.Start;
                                foundTopStarterEnd = true;
                            }
                        }
                        lastStmtStarterWordByBegin[beginDepth] = t.Text;
                    }
                    else if (starterKind == RangeStarterKind.ContinuationAdvance)
                    {
                        // This token is the body/continuation of an IF/WHILE/ELSE/WITH/INSERT (do NOT cut before it),
                        // but advance `lastStmtStarterWordByBegin` so subsequent top-level statements CAN narrow cleanly!
                        lastStmtStarterWordByBegin[beginDepth] = t.Text;
                    }
                }
            }

            if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(fullTokens, i + 1);
                if (nextWord is null
                    || (!nextWord.Equals("TRAN", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("TRANSACTION", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("DISTRIBUTED", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("DIALOG", StringComparison.OrdinalIgnoreCase)))
                {
                    // Skip `BEGIN TRY` / `BEGIN CATCH` token when recording body start
                    var openEnd = t.Start + t.Length;
                    if (nextWord is not null && (nextWord.Equals("TRY", StringComparison.OrdinalIgnoreCase) || nextWord.Equals("CATCH", StringComparison.OrdinalIgnoreCase)))
                    {
                        var nextSig = FindNextSignificantToken(fullTokens, i + 1);
                        if (nextSig is { } ns) openEnd = ns.Start + ns.Length;
                    }
                    beginDepth++;
                    blockKindStack.Push(true);
                    lastBlockOpenEndByBegin[beginDepth] = openEnd;
                    lastDepthSemiByBegin[beginDepth] = openEnd;
                    lastStarter1ByBegin[beginDepth] = openEnd;
                    lastStarter2ByBegin[beginDepth] = openEnd;
                    lastStmtStarterWordByBegin.Remove(beginDepth);
                }
            }
            else if (t.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase) && prevSig is not { Kind: SqlTokenKind.Punctuation, Text: "." })
            {
                caseDepth++;
                blockKindStack.Push(false);
            }
            else if (t.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(fullTokens, i + 1);
                if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                {
                    if (sawRelStart && !foundMatchingSemiEnd && beginDepth == targetBeginDepth && caseDepth == 0 && t.Start >= relAbsEnd)
                    {
                        matchingSemiEnd = t.Start;
                        foundMatchingSemiEnd = true;
                    }
                    if (sawRelStart && !foundMatchingStarterEnd && beginDepth == targetBeginDepth && caseDepth == 0 && t.Start >= relAbsEnd)
                    {
                        matchingStarterEnd = t.Start;
                        foundMatchingStarterEnd = true;
                    }
                    if (blockKindStack.Count > 0)
                    {
                        if (blockKindStack.Pop())
                        {
                            if (beginDepth > 0) beginDepth--;
                            // Closing a BEGIN...END block finishes an IF/WHILE/ELSE block body at the parent depth.
                            lastStmtStarterWordByBegin.Remove(beginDepth);
                        }
                        else { if (caseDepth > 0) caseDepth--; }
                    }
                    else if (beginDepth > 0)
                    {
                        beginDepth--;
                        lastStmtStarterWordByBegin.Remove(beginDepth);
                    }
                }
            }

            if (keepTopLevelBlocks)
            {
                if (foundTopEnd && (topWindowEnd - topWindowStart) <= ResultNames.MaxParseChars)
                    break;
                if (foundTopStarterEnd && (foundTopEnd || (t.Start - lastTopSemiEnd) > ResultNames.MaxParseChars))
                    break;
            }
            else if (foundTopEnd && (foundMatchingSemiEnd || targetBeginDepth == 0) && (foundMatchingStarterEnd || (topWindowEnd - topWindowStart) <= 8_192))
            {
                if (targetBeginDepth == 0 && foundTopEnd && (topWindowEnd - topWindowStart) <= 8_192)
                    break;
                if (foundMatchingSemiEnd && foundMatchingStarterEnd)
                    break;
            }

            prevSig = t;
        }

        if (!foundTopEnd && lastTopSemiEnd > segStart)
            topWindowStart = lastTopSemiEnd;

        var topLen = topWindowEnd - topWindowStart;
        var selLen = Math.Max(1, relAbsEnd - relAbsStart);

        // 1. In keepTopLevelBlocks mode (format-mode statement isolation), prefer the exact enclosing depth-0 `;`
        //    window whenever it contains the target and fits MaxParseChars; otherwise fall back to depth-0 starters.
        if (keepTopLevelBlocks)
        {
            if (topWindowStart <= relAbsStart && topWindowEnd >= relAbsEnd
                && topLen < segEnd - segStart && topLen <= ResultNames.MaxParseChars)
            {
                windowStart = topWindowStart;
                windowEnd = topWindowEnd;
                return false;
            }

            if (sawRelStart && topStarterStart <= relAbsStart && topStarterEnd >= relAbsEnd
                && (topStarterEnd - topStarterStart) < topLen)
            {
                windowStart = topStarterStart;
                windowEnd = topStarterEnd;
                return true;
            }

            windowStart = topWindowStart;
            windowEnd = topWindowEnd;
            return false;
        }

        // 1. Prefer exact top-level `;` narrowing whenever it already narrowed the slice cleanly.
        if (topLen < segEnd - segStart && (topLen <= 8_192 || topLen <= selLen * 4))
        {
            windowStart = topWindowStart;
            windowEnd = topWindowEnd;
            return false;
        }

        // 2. Inside BEGIN...END or in a no-semicolon batch: pick the tightest safe window.
        if (sawRelStart && targetParenDepth == 0 && targetCaseDepth == 0 && !selectionDropsBelowTargetBegin)
        {
            var semiLen = matchingSemiEnd - matchingSemiStart;
            var starterLen = matchingStarterEnd - matchingStarterStart;

            if (matchingSemiStart <= relAbsStart && matchingSemiEnd >= relAbsEnd
                && semiLen < topLen && (semiLen <= 8_192 || semiLen <= starterLen))
            {
                windowStart = matchingSemiStart;
                windowEnd = matchingSemiEnd;
                return true;
            }

            if (matchingStarterStart <= relAbsStart && matchingStarterEnd >= relAbsEnd
                && starterLen < topLen)
            {
                windowStart = matchingStarterStart;
                windowEnd = matchingStarterEnd;
                return true;
            }
        }

        windowStart = topWindowStart;
        windowEnd = topWindowEnd;
        return false;
    }

    /// <summary>
    /// Extends an enclosing statement window <c>[winStart, currentWinEnd)</c> to the next depth-0 <c>;</c>
    /// or top-level statement starter past <paramref name="currentWinEnd"/>, capped at <paramref name="maxWindowChars"/>.
    /// Used as a single wider-window retry when heuristic narrowing cuts a statement short.
    /// </summary>
    internal static bool TryWidenStatementWindowEnd(
        IReadOnlyList<SqlFormatToken> fullTokens,
        int segEnd,
        int winStart,
        int currentWinEnd,
        int maxWindowChars,
        out int widerEnd)
    {
        widerEnd = currentWinEnd;
        if (currentWinEnd >= segEnd) return false;

        var lo = 0;
        var hi = fullTokens.Count;
        while (lo < hi)
        {
            var mid = lo + ((hi - lo) >> 1);
            if (fullTokens[mid].Start + fullTokens[mid].Length <= winStart) lo = mid + 1;
            else hi = mid;
        }

        var parenDepth = 0;
        var beginDepth = 0;
        var caseDepth = 0;
        var blockKindStack = new Stack<bool>();
        var lastStmtStarterWordByBegin = new Dictionary<int, string>();
        SqlFormatToken? prevSig = null;

        var nextStarterEnd = -1;
        var maxEndOffset = Math.Min(segEnd, winStart + maxWindowChars);

        for (var i = lo; i < fullTokens.Count; i++)
        {
            var t = fullTokens[i];
            if (t.Start >= segEnd || t.Start > maxEndOffset) break;
            if (t.IsTrivia || t.IsComment) continue;

            if (t.Kind == SqlTokenKind.Punctuation)
            {
                if (t.Text == "(") parenDepth++;
                else if (t.Text == ")" && parenDepth > 0) parenDepth--;
                else if (t.Text == ";" && parenDepth == 0 && caseDepth == 0)
                {
                    var nextWord = FindNextWord(fullTokens, i + 1);
                    var followedByElse = nextWord is not null && nextWord.Equals("ELSE", StringComparison.OrdinalIgnoreCase);
                    if (!followedByElse)
                    {
                        var semiEnd = t.Start + t.Length;
                        lastStmtStarterWordByBegin.Remove(beginDepth);
                        if (beginDepth == 0 && semiEnd > currentWinEnd && semiEnd <= maxEndOffset)
                        {
                            widerEnd = semiEnd;
                            return true;
                        }
                    }
                }
                prevSig = t;
                continue;
            }

            if (t.Kind != SqlTokenKind.Word)
            {
                prevSig = t;
                continue;
            }

            if (parenDepth == 0 && caseDepth == 0 && IsExpressionBoundaryAllowed(prevSig) && !IsAfterAtTimeZone(fullTokens, i, prevSig))
            {
                if (t.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase))
                {
                    lastStmtStarterWordByBegin[beginDepth] = "ELSE";
                }
                else
                {
                    var prevStarter = lastStmtStarterWordByBegin.GetValueOrDefault(beginDepth);
                    var starterKind = ClassifyRangeNarrowingStarter(t.Text, tokens: fullTokens, index: i, prevSig: prevSig, prevStarter);
                    if (starterKind == RangeStarterKind.SafeCutPoint)
                    {
                        if (beginDepth == 0 && t.Start > currentWinEnd && t.Start <= maxEndOffset && nextStarterEnd < 0)
                            nextStarterEnd = t.Start;
                        lastStmtStarterWordByBegin[beginDepth] = t.Text;
                    }
                    else if (starterKind == RangeStarterKind.ContinuationAdvance)
                    {
                        lastStmtStarterWordByBegin[beginDepth] = t.Text;
                    }
                }
            }

            if (t.Text.Equals("BEGIN", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(fullTokens, i + 1);
                if (nextWord is null
                    || (!nextWord.Equals("TRAN", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("TRANSACTION", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("DISTRIBUTED", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase)
                        && !nextWord.Equals("DIALOG", StringComparison.OrdinalIgnoreCase)))
                {
                    beginDepth++;
                    blockKindStack.Push(true);
                    lastStmtStarterWordByBegin.Remove(beginDepth);
                }
            }
            else if (t.Text.Equals("CASE", StringComparison.OrdinalIgnoreCase) && prevSig is not { Kind: SqlTokenKind.Punctuation, Text: "." })
            {
                caseDepth++;
                blockKindStack.Push(false);
            }
            else if (t.Text.Equals("END", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(fullTokens, i + 1);
                if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                {
                    if (blockKindStack.Count > 0)
                    {
                        if (blockKindStack.Pop())
                        {
                            if (beginDepth > 0) beginDepth--;
                            lastStmtStarterWordByBegin.Remove(beginDepth);
                        }
                        else if (caseDepth > 0) caseDepth--;
                    }
                    else if (beginDepth > 0)
                    {
                        beginDepth--;
                        lastStmtStarterWordByBegin.Remove(beginDepth);
                    }
                }
            }

            prevSig = t;
        }

        if (segEnd <= maxEndOffset && segEnd > currentWinEnd)
        {
            widerEnd = segEnd;
            return true;
        }
        if (nextStarterEnd > currentWinEnd)
        {
            widerEnd = nextStarterEnd;
            return true;
        }
        return false;
    }

    private enum RangeStarterKind
    {
        None,
        ContinuationAdvance,
        SafeCutPoint
    }

    private static RangeStarterKind ClassifyRangeNarrowingStarter(
        string word,
        IReadOnlyList<SqlFormatToken> tokens,
        int index,
        SqlFormatToken? prevSig,
        string? lastStmtStarter)
    {
        if (!IsStatementStarterKeyword(word)
            && !word.Equals("IF", StringComparison.OrdinalIgnoreCase)
            && !word.Equals("WHILE", StringComparison.OrdinalIgnoreCase))
        {
            return RangeStarterKind.None;
        }

        if (word.Equals("WITH", StringComparison.OrdinalIgnoreCase))
        {
            var nextSig = FindNextSignificantToken(tokens, index + 1);
            if (nextSig is { Kind: SqlTokenKind.Punctuation, Text: "(" })
                return RangeStarterKind.None;
        }
        else if (word.Equals("MERGE", StringComparison.OrdinalIgnoreCase))
        {
            var nextWord = FindNextWord(tokens, index + 1);
            if (nextWord is not null && nextWord.Equals("JOIN", StringComparison.OrdinalIgnoreCase))
                return RangeStarterKind.None;
        }
        else if (word.Equals("GET", StringComparison.OrdinalIgnoreCase)
            || word.Equals("MOVE", StringComparison.OrdinalIgnoreCase))
        {
            var nextWord = FindNextWord(tokens, index + 1);
            if (nextWord is null || !nextWord.Equals("CONVERSATION", StringComparison.OrdinalIgnoreCase))
                return RangeStarterKind.None;
        }

        // Never cut mid-clause after continuation keywords!
        if (prevSig is { Kind: SqlTokenKind.Word } pw)
        {
            if (pw.Text.Equals("UNION", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("ALL", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("FOR", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("INTO", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("FROM", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("JOIN", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("ON", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("WHERE", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("THEN", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("WHEN", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("OUTPUT", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("VALUES", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("ORDER", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("GROUP", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("BY", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("WITH", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("OPTION", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("AFTER", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("INSTEAD", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("OF", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("CREATE", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("DROP", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("GRANT", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("REVOKE", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("DENY", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)
                || pw.Text.Equals("EXEC", StringComparison.OrdinalIgnoreCase))
            {
                return pw.Text.Equals("ELSE", StringComparison.OrdinalIgnoreCase)
                    ? RangeStarterKind.ContinuationAdvance
                    : RangeStarterKind.None;
            }
            if (word.Equals("SET", StringComparison.OrdinalIgnoreCase)
                && pw.Text.Equals("UPDATE", StringComparison.OrdinalIgnoreCase))
            {
                // `MERGE ... WHEN MATCHED THEN UPDATE SET ...` keeps lastStmtStarter as MERGE.
                return RangeStarterKind.None;
            }
        }

        // Never split `WITH cte AS (...) SELECT/INSERT/UPDATE/DELETE/MERGE ...`, `INSERT INTO t SELECT/EXEC ...`,
        // `UPDATE t SET ...`, `ALTER DATABASE/TABLE ... SET/ALTER COLUMN/DROP COLUMN|CONSTRAINT/ENABLE|DISABLE ...`,
        // `IF ... <stmt>`, `WHILE ... <stmt>`, or `ELSE <stmt>` — advance `lastStmtStarter` so later
        // independent top-level statements in the same batch CAN narrow cleanly!
        if (lastStmtStarter is not null)
        {
            if (lastStmtStarter.Equals("IF", StringComparison.OrdinalIgnoreCase)
                || lastStmtStarter.Equals("WHILE", StringComparison.OrdinalIgnoreCase)
                || lastStmtStarter.Equals("ELSE", StringComparison.OrdinalIgnoreCase))
                return RangeStarterKind.ContinuationAdvance;

            if (lastStmtStarter.Equals("WITH", StringComparison.OrdinalIgnoreCase)
                && (word.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("DELETE", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("MERGE", StringComparison.OrdinalIgnoreCase)))
                return RangeStarterKind.ContinuationAdvance;

            if (lastStmtStarter.Equals("INSERT", StringComparison.OrdinalIgnoreCase)
                && (word.Equals("SELECT", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("EXEC", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("EXECUTE", StringComparison.OrdinalIgnoreCase)))
                return RangeStarterKind.ContinuationAdvance;

            if (word.Equals("SET", StringComparison.OrdinalIgnoreCase)
                && (lastStmtStarter.Equals("UPDATE", StringComparison.OrdinalIgnoreCase)
                    || lastStmtStarter.Equals("ALTER", StringComparison.OrdinalIgnoreCase)))
                return RangeStarterKind.ContinuationAdvance;

            if (lastStmtStarter.Equals("ALTER", StringComparison.OrdinalIgnoreCase))
            {
                var nextWord = FindNextWord(tokens, index + 1);
                if (nextWord is not null)
                {
                    if (word.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                        && nextWord.Equals("COLUMN", StringComparison.OrdinalIgnoreCase))
                        return RangeStarterKind.ContinuationAdvance;

                    if (word.Equals("DROP", StringComparison.OrdinalIgnoreCase)
                        && (nextWord.Equals("COLUMN", StringComparison.OrdinalIgnoreCase)
                            || nextWord.Equals("CONSTRAINT", StringComparison.OrdinalIgnoreCase)))
                        return RangeStarterKind.ContinuationAdvance;

                    if ((word.Equals("ENABLE", StringComparison.OrdinalIgnoreCase)
                            || word.Equals("DISABLE", StringComparison.OrdinalIgnoreCase))
                        && (nextWord.Equals("TRIGGER", StringComparison.OrdinalIgnoreCase)
                            || nextWord.Equals("CHANGE_TRACKING", StringComparison.OrdinalIgnoreCase)))
                        return RangeStarterKind.ContinuationAdvance;
                }
            }
        }

        return RangeStarterKind.SafeCutPoint;
    }

    private static bool RangeMatchesStatementList(
        TSqlScript script,
        IList<TSqlParserToken> stream,
        int relStart,
        int relEnd)
    {
        // Check every statement list (batch-level and nested inside BEGIN..END, IF/ELSE, WHILE, TRY/CATCH, PROC/FN/TRIGGER)
        // iteratively to see if [relStart, relEnd] spans a contiguous sequence of complete statements.
        var listsToCheck = new Queue<IList<TSqlStatement>>();
        foreach (var b in script.Batches)
            listsToCheck.Enqueue(b.Statements);

        while (listsToCheck.Count > 0)
        {
            var list = listsToCheck.Dequeue();
            if (list.Count == 0) continue;

            var firstMatch = -1;
            var lastMatch = -1;
            var endMatched = false;
            var misaligned = false;

            for (var i = 0; i < list.Count; i++)
            {
                var s = list[i];
                var firstIdx = TsqlDocContext.EffectiveFirstTokenIndex(stream, s);
                if (firstIdx < 0 || s.LastTokenIndex < firstIdx || s.LastTokenIndex >= stream.Count)
                    continue;

                var stmtStart = stream[firstIdx].Offset;
                var lastTok = stream[s.LastTokenIndex];
                var stmtEnd = lastTok.Offset + (lastTok.Text?.Length ?? 0);

                // Also allow ending immediately BEFORE the statement's own trailing semicolon
                // (e.g. selecting `SELECT a, b FROM dbo.t` without its trailing `;`).
                var stmtEndWithoutSemi = stmtEnd;
                if (lastTok.TokenType == TSqlTokenType.Semicolon)
                {
                    for (var k = s.LastTokenIndex - 1; k >= firstIdx; k--)
                    {
                        var tt = stream[k].TokenType;
                        if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                        stmtEndWithoutSemi = stream[k].Offset + (stream[k].Text?.Length ?? 0);
                        break;
                    }
                }

                // Include an immediately following statement-terminating semicolon outside LastTokenIndex if present
                var stmtEndWithSemi = stmtEnd;
                for (var k = s.LastTokenIndex + 1; k < stream.Count; k++)
                {
                    var tt = stream[k].TokenType;
                    if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                    if (tt == TSqlTokenType.Semicolon)
                        stmtEndWithSemi = stream[k].Offset + (stream[k].Text?.Length ?? 0);
                    break;
                }

                // Also allow a leading `;` before WITH CTE
                var stmtStartWithLeadSemi = stmtStart;
                if (s is StatementWithCtesAndXmlNamespaces { WithCtesAndXmlNamespaces: not null })
                {
                    for (var k = firstIdx - 1; k >= 0; k--)
                    {
                        var tt = stream[k].TokenType;
                        if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                        if (tt == TSqlTokenType.Semicolon)
                            stmtStartWithLeadSemi = stream[k].Offset;
                        break;
                    }
                }

                if (stmtEndWithSemi <= relStart || stmtStartWithLeadSemi >= relEnd)
                    continue;

                var startOk = relStart == stmtStart || relStart == stmtStartWithLeadSemi;
                var endOk = relEnd == stmtEnd || relEnd == stmtEndWithSemi || relEnd == stmtEndWithoutSemi;

                // If the range is strictly inside this statement, enqueue its child statement lists!
                if (relStart >= stmtStart && relEnd <= stmtEndWithSemi && !(startOk && endOk))
                {
                    EnqueueChildStatementLists(s, listsToCheck);
                    misaligned = true;
                    break;
                }

                if (firstMatch < 0)
                {
                    if (!startOk) { misaligned = true; break; }
                    firstMatch = i;
                }
                if (relEnd <= stmtEndWithSemi)
                {
                    if (!endOk) { misaligned = true; break; }
                    lastMatch = i;
                    endMatched = true;
                    break;
                }
                lastMatch = i;
            }

            if (!misaligned && firstMatch >= 0 && lastMatch >= firstMatch && endMatched)
                return true;
        }

        return false;
    }

    private static void EnqueueChildStatementLists(TSqlStatement s, Queue<IList<TSqlStatement>> queue)
    {
        switch (s)
        {
            case BeginEndBlockStatement b when b.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(b.StatementList.Statements);
                break;
            case IfStatement ifs:
                if (ifs.ThenStatement is not null) queue.Enqueue([ifs.ThenStatement]);
                if (ifs.ElseStatement is not null) queue.Enqueue([ifs.ElseStatement]);
                break;
            case WhileStatement ws when ws.Statement is not null:
                queue.Enqueue([ws.Statement]);
                break;
            case TryCatchStatement tc:
                if (tc.TryStatements?.Statements is { Count: > 0 }) queue.Enqueue(tc.TryStatements.Statements);
                if (tc.CatchStatements?.Statements is { Count: > 0 }) queue.Enqueue(tc.CatchStatements.Statements);
                break;
            case ProcedureStatementBody proc when proc.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(proc.StatementList.Statements);
                break;
            case FunctionStatementBody fn when fn.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(fn.StatementList.Statements);
                break;
            case TriggerStatementBody trg when trg.StatementList?.Statements is { Count: > 0 }:
                queue.Enqueue(trg.StatementList.Statements);
                break;
        }
    }

    // ── GO Batch Splitter ──

    private sealed record BatchSegment(
        bool IsGoLine,
        string Text,
        int StartLine,
        string? GoKeyword = null,
        string? GoCount = null,
        IReadOnlyList<string>? GoTrailingComments = null);

    private static List<BatchSegment> SplitBatchesOnGo(string sql, CancellationToken cancellationToken)
    {
        var tokens = SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql, cancellationToken);
        var goLines = new List<(int LineStartOffset, int LineEndOffset, int Line, string GoWord, string? Count, IReadOnlyList<string>? Comments)>();

        var idx = 0;
        while (idx < tokens.Count)
        {
            var lineStartIdx = idx;
            var lineEndIdx = idx;
            while (lineEndIdx < tokens.Count && tokens[lineEndIdx].Kind != SqlTokenKind.Newline)
                lineEndIdx++;

            // Inspect tokens on this line [lineStartIdx..lineEndIdx)
            var sig = new List<SqlFormatToken>(4);
            for (var k = lineStartIdx; k < lineEndIdx; k++)
            {
                if (tokens[k].Kind != SqlTokenKind.Whitespace)
                    sig.Add(tokens[k]);
            }

            if (sig.Count >= 1
                && sig[0].Kind == SqlTokenKind.Word
                && sig[0].Text.Equals("GO", StringComparison.OrdinalIgnoreCase))
            {
                string? count = null;
                var commentStart = 1;
                if (sig.Count >= 2 && sig[1].Kind == SqlTokenKind.Number && IsAsciiDigits(sig[1].Text))
                {
                    count = sig[1].Text;
                    commentStart = 2;
                }

                var validGo = true;
                List<string>? comments = null;
                for (var c = commentStart; c < sig.Count; c++)
                {
                    if (!sig[c].IsComment)
                    {
                        validGo = false;
                        break;
                    }
                    comments ??= [];
                    comments.Add(sig[c].Text);
                }

                if (validGo)
                {
                    var startOff = tokens[lineStartIdx].Start;
                    var endOff = lineEndIdx < tokens.Count
                        ? tokens[lineEndIdx].Start + tokens[lineEndIdx].Length
                        : sql.Length;
                    goLines.Add((startOff, endOff, sig[0].Line, sig[0].Text, count, comments));
                }
            }

            idx = lineEndIdx + 1;
        }

        var result = new List<BatchSegment>();
        var cursor = 0;
        var currentLine = 1;

        foreach (var go in goLines)
        {
            if (go.LineStartOffset > cursor)
            {
                var batchSql = sql[cursor..go.LineStartOffset];
                result.Add(new BatchSegment(false, batchSql, currentLine));
                currentLine += CountNewlines(batchSql);
            }
            result.Add(new BatchSegment(true, sql[go.LineStartOffset..go.LineEndOffset], go.Line, go.GoWord, go.Count, go.Comments));
            cursor = go.LineEndOffset;
            currentLine = go.Line + 1;
        }

        if (cursor < sql.Length)
        {
            result.Add(new BatchSegment(false, sql[cursor..], currentLine));
        }

        return result;
    }

    private static Doc FormatGoLine(
        BatchSegment seg,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        string sentinelPrefix,
        List<DeclaredTokenEdit> declaredEdits)
    {
        var goWord = seg.GoKeyword ?? "GO";
        if (classes.Casing && !disabledRules.Contains("goCase"))
        {
            goWord = TsqlCasingRules.ApplyCase3(goWord, options.GoCase);
        }

        var text = string.IsNullOrEmpty(seg.GoCount) ? goWord : $"{goWord} {seg.GoCount}";
        if (seg.GoTrailingComments is not { Count: > 0 })
            return Doc.Text(text);

        var parts = new List<Doc>(1 + seg.GoTrailingComments.Count) { Doc.Text(text) };
        for (var i = 0; i < seg.GoTrailingComments.Count; i++)
        {
            var rawComment = seg.GoTrailingComments[i];
            var isLast = i == seg.GoTrailingComments.Count - 1;
            var comment = TsqlTokenStream.NormalizeStandaloneComment(
                rawComment,
                isBlockComment: rawComment.StartsWith("/*", StringComparison.Ordinal),
                allowStyleConversion: isLast,
                options,
                classes,
                disabledRules,
                sentinelPrefix,
                declaredEdits);
            parts.Add(Doc.LineSuffix(comment, i == 0 ? options.TrailCommentGap : 1, comment.StartsWith("--", StringComparison.Ordinal)));
        }

        return Doc.Concat(parts);
    }

    private static string? FindNextWord(IReadOnlyList<SqlFormatToken> tokens, int start)
    {
        for (var i = start; i < tokens.Count; i++)
        {
            if (tokens[i].IsTrivia || tokens[i].IsComment) continue;
            return tokens[i].Kind == SqlTokenKind.Word ? tokens[i].Text : null;
        }
        return null;
    }

    private static bool IsAsciiDigits(string text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] is < '0' or > '9') return false;
        }
        return true;
    }

    private static int CountNewlines(ReadOnlySpan<char> text)
    {
        var n = 0;
        for (var i = 0; i < text.Length; i++)
            if (text[i] == '\n') n++;
        return n;
    }

    private static int CountLeadingBlankLines(string text)
    {
        var blanks = 0;
        var pos = 0;
        while (pos < text.Length)
        {
            var lineStart = pos;
            while (pos < text.Length && text[pos] is not ('\r' or '\n')) pos++;
            if (!text.AsSpan(lineStart, pos - lineStart).IsWhiteSpace())
                break;
            if (pos < text.Length)
            {
                blanks++;
                if (text[pos] == '\r' && pos + 1 < text.Length && text[pos + 1] == '\n') pos += 2;
                else pos++;
            }
        }
        return blanks;
    }

    private static string TrimOuterBlankLines(string text)
    {
        var firstNonBlankStart = -1;
        var lastNonBlankEnd = -1;
        var pos = 0;
        while (pos < text.Length)
        {
            var lineStart = pos;
            while (pos < text.Length && text[pos] is not ('\r' or '\n')) pos++;
            var lineEnd = pos;
            if (!text.AsSpan(lineStart, lineEnd - lineStart).IsWhiteSpace())
            {
                if (firstNonBlankStart < 0) firstNonBlankStart = lineStart;
                lastNonBlankEnd = lineEnd;
            }
            if (pos < text.Length)
            {
                if (text[pos] == '\r' && pos + 1 < text.Length && text[pos + 1] == '\n') pos += 2;
                else pos++;
            }
        }
        return firstNonBlankStart < 0 ? string.Empty : text[firstNonBlankStart..lastNonBlankEnd];
    }

    private sealed class ParserPair
    {
        private TSql180Parser? qiOn;
        private TSql180Parser? qiOff;

        public TSql180Parser Get(bool initialQuotedIdentifiers) =>
            initialQuotedIdentifiers
                ? (qiOn ??= new TSql180Parser(initialQuotedIdentifiers: true))
                : (qiOff ??= new TSql180Parser(initialQuotedIdentifiers: false));
    }
}
