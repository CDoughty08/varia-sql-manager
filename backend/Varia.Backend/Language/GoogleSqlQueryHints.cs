using System.Globalization;
using Varia.Backend.BigQuery;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>Bind a narrow, provable subset of GoogleSQL. One invocation owns its declarations and catalog.
/// An unsupported expression still occupies its slot. A star has no known width, even in a warm catalog.</summary>
internal sealed partial class GoogleSqlQueryHints(QueryHintRequest request, GoogleSqlHintCatalog catalog,
    QueryHintBuilder facts, CancellationToken token)
{
    private readonly bool types = request.Families.Contains("outputType");
    private readonly bool inspect = request.Inspect;
    private bool Track => Follow || inspect;
    private readonly bool nullability = request.Families.Contains("nullability");
    private readonly bool ordinals = request.Families.Contains("ordinal");
    private readonly bool inserts = request.Families.Contains("insertTarget");
    private readonly bool sets = request.Families.Contains("setMapping");
    private readonly bool trace = request.Families.Contains("trace");
    private readonly bool stars = request.Families.Any(QueryHintRequest.IsStar);
    private readonly Dictionary<string, Value> locals = new(StringComparer.Ordinal);
    private readonly HashSet<string> sourceFreeLocals = new(StringComparer.Ordinal);
    private bool localInitializersInvalidated;
    private int next;

    internal static void Bind(QueryHintRequest request, BigQueryLookup? lookup, QueryHintBuilder facts,
        CancellationToken token, Func<GoogleSqlHintContext> readContext, Func<DatabaseIndex, bool> current)
    {
        var catalog = new GoogleSqlHintCatalog(lookup, readContext, current, facts, token, request);
        var owner = new GoogleSqlQueryHints(request, catalog, facts, token);
        owner.Analyze();
        owner.Publish();
        catalog.CheckContext();
    }

    private void Analyze()
    {
        token.ThrowIfCancellationRequested();
        // A dialect directive is leading trivia. Check the document before Run or Preview CTE
        // can isolate a statement that would silently drop it.
        if (BigQueryErrors.IsLegacySql(request.Text))
        {
            facts.Incomplete("unsupported");
            return;
        }
        if (request.Families.Any(f => !QueryHintRequest.IsStar(f) && !QueryHintRequest.IsInspection(f) && f is not
            ("outputType" or "nullability" or "ordinal" or "insertTarget" or "setMapping" or "trace" or "lineage" or
                "argument" or "relationship" or "partialKey" or "narrowing" or "implicitConversion" or "run" or "ctePreview")))
            facts.Incomplete("unsupported");
        var run = request.Families.Contains("run");
        var preview = request.Families.Contains("ctePreview");
        var local = BindSources || ReviewEnabled;
        if (!local && !run && !preview) return;
        var (script, stats) = GoogleSqlParser.ParseWithStats(request.Text, new(MaxNestingDepth: 64));
        token.ThrowIfCancellationRequested();
        if (stats.BudgetExhausted || script.HasErrors || script.HasUnparsedStatements)
        {
            var limit = stats.BudgetExhausted || script.Diagnostics.Any(d => d.Code is
                GoogleSqlDiagnosticCode.InputTooLong or GoogleSqlDiagnosticCode.NestingDepthExceeded);
            facts.Incomplete(limit ? "budget" : "unsupported");
            return;
        }

        if (run) QueryRunAnchors.Plan(facts, script.Statements, request.Text, token);
        if (preview) QueryCtePreviews.Plan(request, script.Statements, facts, token);
        if (!local) return;

        // Only explicit, unconditional temporary DDL belongs in the lexical environment.
        if (script.Statements.Any(s => s is not (GoogleSqlEmptyStatement or GoogleSqlDeclareStatement or GoogleSqlSetStatement or
            GoogleSqlQueryStatement or GoogleSqlInsertStatement or GoogleSqlCreateStatement or GoogleSqlUtilityStatement or
            GoogleSqlCallStatement)))
        {
            facts.Incomplete("unsupported");
            return;
        }
        // Execution omits the tab dataset for the entire job if any SET assigns the project,
        // even when a focused query precedes that assignment. Explicit defaults start at SET.
        if (script.Statements.Any(s => s is GoogleSqlSetStatement) && GoogleSqlScanner.SessionDefaults(request.Text).SetsProject)
            catalog.SetDataset(null);
        var declarations = true;
        HashSet<QueryHintSpan>? references = request.References && request.Focus is null ? [] : null;
        foreach (var statement in script.Statements)
        {
            token.ThrowIfCancellationRequested();
            // A rejected read or INSERT mapping is local to that statement. A failed
            // declaration, unsafe DDL or exhausted graph still terminates this analysis.
            if (facts.Exhausted || OverBudget) return;
            if (request.Focus is { } selection && selection.End <= statement.Span.Start) break;
            var first = next;
            switch (statement)
            {
                case GoogleSqlEmptyStatement: break;
                case GoogleSqlDeclareStatement declaration when declarations:
                    if (!Declare(declaration)) return;
                    break;
                case GoogleSqlSetStatement set:
                    declarations = false;
                    if (set.Target is GoogleSqlStructConstructorExpression tuple)
                    {
                        // A tuple can unpack a subquery. Invalidate each affected fact independently.
                        foreach (var field in tuple.Fields) Assign(field.Expression, null);
                    }
                    else Assign(set.Target, set.Value);
                    break;
                case GoogleSqlCreateStatement create:
                    declarations = false;
                    if (!CreateTemp(create)) return;
                    break;
                case GoogleSqlUtilityStatement drop:
                    declarations = false;
                    if (!DropTemp(drop)) return;
                    break;
                case GoogleSqlQueryStatement or GoogleSqlInsertStatement when request.Focus is { } focus &&
                    (focus.End <= statement.Span.Start || focus.Start >= statement.Span.End):
                    declarations = false;
                    break;
                case GoogleSqlCallStatement call:
                    // A procedure is a barrier even if inspection and argument labels are disabled.
                    if (request.Objects && (request.Focus is null || request.Focus.Start < call.Span.End) &&
                        (!Add(new QueryHintItem(next++, "scope", Span(call))) ||
                        !Routine(call.ProcedureName, first, procedure: true))) return;
                    if (arguments && !Review(statement, first)) return;
                    if (!ReferenceEquals(statement, script.Statements[^1])) facts.Incomplete("unsupported");
                    return;
                case GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression select } query when Flat(select):
                    declarations = false;
                    if (!Projects && !Conversions && !Track && !(stars && select.Items.Any(Star))) break;
                    if (HasInvalidOperand(select)) facts.Incomplete("unsupported");
                    else Project(select, Span(query), null, null, null, out _, out _);
                    break;
                case GoogleSqlQueryStatement query:
                    declarations = false;
                    if (Projects || Track || Conversions || HasRequestedShape(query.Query)) MapSelect(query.Query, Span(query));
                    break;
                case GoogleSqlInsertStatement insert:
                    declarations = false;
                    if (Projects || inserts || Track || Conversions || insert.SourceQuery is { } input && HasRequestedShape(input))
                        Insert(insert);
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return;
            }
            if (OverBudget || !Review(statement, first)) return;
            if ((references is not null || request.Objects && next > first) && !InspectStatement(statement, first, references)) return;
            // INSERT ... SELECT may itself read from the old shape. Invalidate provenance only
            // after binding its input, including when focus skips over the write statement.
            if (BindSources && temporary.Count != 0 && statement is GoogleSqlInsertStatement write)
            {
                if (TablePath(write.Target) is not { } path) { facts.Incomplete("unsupported"); return; }
                if (TempPath(path) && temporary.GetValueOrDefault(Key(path[^1])) is { } temp) temp.Written = true;
            }
        }
        completedReferences = references;
    }

    private void Assign(GoogleSqlExpressionNode target, GoogleSqlExpressionNode? value)
    {
        token.ThrowIfCancellationRequested();
        if (target is not GoogleSqlIdentifierExpression { Identifier: var variable }) return;
        if (variable.Kind != GoogleSqlTokenKind.SystemVariable)
        {
            // The new value preserves the declared shape, but can change nested nullability and lineage.
            if (Identifier(variable) is not { } name)
            {
                // An escaped target can name any local. DECLARE cannot follow SET, so invalidate
                // initializers once. A later assignment can prove source-free lineage again.
                sourceFreeLocals.Clear();
                if (!localInitializersInvalidated)
                {
                    foreach (var local in locals.Keys.ToArray())
                        locals[local] = locals[local] with { TypeOnly = true, Nullable = null };
                    localInitializersInvalidated = true;
                }
                facts.Incomplete("unsupported");
                return;
            }
            var key = Key(name);
            if (!locals.TryGetValue(key, out var prior)) return;
            locals[key] = prior with { TypeOnly = true, Nullable = null };
            if (!Follow) return;
            if (value is not null && SourceFree(value)) sourceFreeLocals.Add(key);
            else sourceFreeLocals.Remove(key);
            return;
        }

        // Resolve validates the exact spelling with BqNames. Never evaluate expressions or
        // use the previous default for a parameter, escaped string or concatenated literal.
        var literal = value as GoogleSqlLiteralExpression;
        var text = literal is { AdditionalTokens: null or { Count: 0 },
            Token: { Kind: GoogleSqlTokenKind.StringLiteral, IsBytesString: false, IsRawString: false, IsTripleQuoted: false } t }
            ? t.Text[1..^1] : null;
        if (variable.Text.Equals("@@dataset_project_id", StringComparison.OrdinalIgnoreCase))
            catalog.SetProject(text, literal?.Token.IsKeyword("NULL") == true);
        else if (variable.Text.Equals("@@dataset_id", StringComparison.OrdinalIgnoreCase)) catalog.SetDataset(text);
    }

    private bool Declare(GoogleSqlDeclareStatement declaration)
    {
        var sourceFree = Follow && (declaration.DefaultExpression is null || SourceFree(declaration.DefaultExpression));
        var value = declaration.Type switch
        {
            { } type => Declared(type, parameters: true),
            null when declaration.DefaultExpression is { } expression => Infer(expression, [], -1) with
                { Nullable = null, LiteralKind = null, Computation = null, Extended = false },
            _ => Unsupported
        };
        foreach (var variable in declaration.Variables)
        {
            token.ThrowIfCancellationRequested();
            if (locals.Count >= QueryHintBuilder.MaxItems) { facts.Incomplete("budget"); return false; }
            if (Identifier(variable.Identifier) is not { } name || !locals.TryAdd(Key(name), value))
            {
                facts.Incomplete("ambiguous");
                return false;
            }
            if (sourceFree) sourceFreeLocals.Add(Key(name));
        }
        return true;
    }

    // A declared scalar type says nothing about where its value came from. In particular,
    // DEFAULT can read a table or depend on another declaration that read one.
    private bool SourceFree(GoogleSqlExpressionNode expression)
    {
        for (var depth = 0; depth < 64; depth++)
        {
            switch (expression)
            {
                case GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression: return true;
                case GoogleSqlIdentifierExpression id:
                    return Identifier(id.Identifier) is { } name && sourceFreeLocals.Contains(Key(name));
                case GoogleSqlParenthesizedExpression parens: expression = parens.Inner; break;
                case GoogleSqlUnaryExpression unary: expression = unary.Operand; break;
                case GoogleSqlCastExpression { FormatClause: null } cast: expression = cast.Expression; break;
                default: return false;
            }
        }
        return false;
    }

    private bool SimpleGrouping(GoogleSqlGroupByClause group)
    {
        if (group.AllKeyword is not null) return false;
        foreach (var item in group.Items)
        {
            token.ThrowIfCancellationRequested();
            if (item is not GoogleSqlGroupByExpressionItem { Alias: null, DirectionKeyword: null, NullsKeyword: null }) return false;
        }
        return true;
    }

    private bool SimpleProjection(GoogleSqlSelectExpression select) =>
        select is { AsModifier: null, HavingClause: null, QualifyClause: null, WindowClause: null } &&
        (select.GroupByClause is null || SimpleGrouping(select.GroupByClause));

    private bool Flat(GoogleSqlSelectExpression select) => SimpleProjection(select) &&
        select.FromClause?.Source is null or GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null };

    private static bool Star(GoogleSqlSelectItem item) => item is not GoogleSqlExpressionSelectItem output || Star(output.Expression);

    private static bool Star(GoogleSqlExpressionNode expression)
    {
        while (expression is GoogleSqlParenthesizedExpression parens) expression = parens.Inner;
        return expression is GoogleSqlStarExpression or GoogleSqlMemberAccessExpression { Member.Kind: GoogleSqlTokenKind.Star };
    }

    // A request for stars or sets must not spend its graph on unrelated projections.
    // Look through nested FROM bodies, but not multiplication, COUNT(*) or scalar subqueries.
    private bool HasRequestedShape(GoogleSqlQueryExpression query)
    {
        var span = query.Span;
        if (!sets && (!stars || !request.Text.AsSpan(span.Start, span.Length).Contains('*'))) return false;
        List<object> pending = [query];
        while (pending.Count > 0)
        {
            token.ThrowIfCancellationRequested();
            var current = pending[^1];
            pending.RemoveAt(pending.Count - 1);
            if (sets && current is GoogleSqlSetOperationExpression) return true;
            if (stars && current is GoogleSqlSelectItem item && Star(item)) return true;
            if (current is GoogleSqlNode node && current is not GoogleSqlExpressionNode) node.CollectChildren(pending);
        }
        return false;
    }

    private bool HasInvalidOperand(GoogleSqlSelectExpression select) =>
        select.Items.Any(item => item is GoogleSqlExpressionSelectItem output &&
            !Star(output.Expression) && InvalidScalarStar(output.Expression));

    // The parser accepts * as a primary expression for COUNT(*). A star used as a scalar operand
    // cannot establish a source position. Multiplication is an operator token, not a star expression.
    private bool InvalidScalarStar(GoogleSqlExpressionNode expression)
    {
        token.ThrowIfCancellationRequested();
        if (expression is GoogleSqlIdentifierExpression or GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression) return false;
        var span = expression.Span;
        if (!request.Text.AsSpan(span.Start, span.Length).Contains('*')) return false;
        List<object> pending = [expression];
        while (pending.Count > 0)
        {
            token.ThrowIfCancellationRequested();
            var current = pending[^1];
            pending.RemoveAt(pending.Count - 1);
            switch (current)
            {
                case GoogleSqlStarExpression or GoogleSqlMemberAccessExpression { Member.Kind: GoogleSqlTokenKind.Star }:
                    return true;
                case GoogleSqlQueryExpression: // A subquery owns its own projection.
                    break;
                case GoogleSqlFunctionCallExpression
                {
                    Name.Segments: [{ Tokens: [var name] }], DistinctKeyword: null,
                    Arguments: [{ Name: null, Expression: GoogleSqlStarExpression, Alias: null, TrailingComma: null }],
                    NullsHandlingKeyword: null, HavingExtreme: null, InCallOrderBy: null, InCallLimit: null
                } count when name.IsKeyword("COUNT"):
                    if (count.OverClause is { } over) pending.Add(over);
                    break;
                case GoogleSqlNode node:
                    node.CollectChildren(pending);
                    break;
            }
        }
        return false;
    }

    private enum StarDemand { None, LocalOnly, Full }

    // A single opaque table cannot change the positions of explicit outputs. Never detach
    // a join operand or bypass local identity, alias validation or a temporary tombstone.
    private bool DetachedTable(GoogleSqlTableReference? table)
    {
        if (table is not { ForSystemTime: null, WithOffset: null, TableSample: null } ||
            table.Alias is { } alias && Identifier(alias.Alias) is null) return false;
        var single = Single(table.Name);
        if (single is not null && ctes.ContainsKey(Key(single))) return false;
        if (TablePath(table.Name) is { } path)
            return path.Length == 2 && TempPath(path) && !temporary.ContainsKey(Key(path[1]));
        // A quoted path such as `project.dataset.events_*` is a safe token but cannot
        // supply a physical schema. Single rejects escapes and unterminated identifiers.
        return single is not null && !temporary.ContainsKey(Key(single)) &&
            !single.StartsWith("_SESSION.", StringComparison.OrdinalIgnoreCase);
    }

    private bool Project(GoogleSqlSelectExpression select, QueryHintSpan span, int? parent, GoogleSqlSetOperationExpression? operation,
        Definition? definition, out int start, out bool detachedStar, StarDemand demand = StarDemand.None, bool inferShape = false)
    {
        start = 0;
        detachedStar = false;
        if (!span.Valid(request.Text)) return Reject("unsupported");
        var before = CaptureGraph();
        var scope = next++;
        if (!Add(new QueryHintItem(scope, "scope", span, Parent: parent,
            ReturnsRows: parent is null && definition is null ? true : null,
            SetOperator: operation?.OperatorKeyword.Text.ToLowerInvariant(),
            DeclarationKind: definition?.Kind, Declaration: definition?.Name, Identifier: definition?.Identifier))) return false;
        if (definition is not null) definition.Scope = scope;
        List<Relation> sources = [];
        // A mapping elsewhere in the script must not spend the projection budget here.
        if (stars || Follow) demand = StarDemand.Full;
        var wildcard = demand != StarDemand.None && select.Items.Any(Star);
        var detached = DetachedTable(select.FromClause?.Source as GoogleSqlTableReference);
        if (detached)
        {
            detachedStar = wildcard;
            if (Track) facts.Incomplete("unresolved");
            // Keep an opaque input inside inference, including recursive calls. An empty
            // source list would resolve a possible column as a script variable.
            sources.Add(new([], null, Span(select.FromClause!.Source), null, null));
        }
        else
        {
            var shape = definition is { Kind: "cte" or "derived" or null, StarColumns: not null };
            if (!ReadSources(select.FromClause?.Source, scope, sources, shape)) return false;
            if (shape && sources.Exists(s => s.Element is { Type: null }))
            {
                // Keep the explicit names for a wildcard without linking an unverified
                // array. A literal or a cast may still prove its own type.
                definition!.OpaqueArray = true;
                facts.Incomplete("unresolved");
            }
        }
        if (Conversions && select.WhereClause is { } where)
            Infer(where.Predicate, sources, scope, context: "predicate");
        var opaque = definition?.OpaqueArray == true;
        var independent = false;
        var follow = Follow && !detached && !opaque;
        var inputs = !detached && wildcard && (demand == StarDemand.Full || sources.TrueForAll(s => s.Definition is not null)) &&
            StarSources(select, sources) ? sources : null;
        // Keep the projection contiguous for ordinal, branch and target IDs. A wildcard
        // references sources and replacement expressions emitted after all its siblings.
        List<GoogleSqlReplaceItem> replacements = [];
        List<int>? outputs = ordinals ? [] : null;
        int? ordinal = 1;
        start = next;
        for (var i = 0; i < sources.Count; i++) sources[i].Id = start + select.Items.Count + i;
        var afterSources = start + select.Items.Count + sources.Count;
        foreach (var item in select.Items)
        {
            token.ThrowIfCancellationRequested();
            var slot = item switch
            {
                GoogleSqlStarSelectItem star => new QueryHintSpan(star.Qualifier?.Span.Start ?? star.StarToken.Start,
                    star.ReplaceClause?.CloseParen.End ?? star.ExceptClause?.CloseParen.End ?? star.StarToken.End),
                GoogleSqlExpressionSelectItem expression => Span(expression.Expression),
                _ => null
            };
            if (slot is null || !slot.Valid(request.Text) || slot.Start < span.Start || slot.End > span.End)
            {
                facts.Incomplete("unsupported");
                return false;
            }
            if (Star(item))
            {
                var previous = replacements.Count;
                if (!AddStar(item, scope, slot, inputs, replacements, afterSources)) return false;
                // The expressions in REPLACE can have their own conversions even
                // when no one requested the star's width, sources or output types.
                if (Conversions && replacements.Count == previous &&
                    item is GoogleSqlStarSelectItem { ReplaceClause: { } clause })
                {
                    if (clause.Items.Count > QueryHintBuilder.MaxItems) return Reject("budget");
                    foreach (var replacement in clause.Items)
                    {
                        token.ThrowIfCancellationRequested();
                        Infer(replacement.Expression, sources, scope);
                        if (OverBudget) return false;
                    }
                }
                ordinal = null;
                continue;
            }

            var output = (GoogleSqlExpressionSelectItem)item;
            if (ordinal.HasValue) outputs?.Add(next);
            definition?.Add(OutputName(output), next);
            if (!Output(output.Expression, scope, ordinal++, sources, output.Alias?.Alias,
                follow ? Resolve(output.Expression, sources) : null, select.FromClause is not null, inferShape)) return false;
            if (opaque && values[next - 1] is { Type: not null } or { Nullable: not null }) independent = true;
        }
        List<(QueryHintSpan Span, QueryHintObject Object)>? inspectedStars = null;
        if (Track && !detached && !opaque || inputs is not null && inputs.Exists(input => input.Selected))
        {
            foreach (var input in sources)
            {
                token.ThrowIfCancellationRequested();
                var name = (input.Selected ? input.Alias : null) ?? input.Path.LastOrDefault();
                var projection = input.Selected ? input.HotStar?.Projection : null;
                if (projection is not null && !projected.Exists(p => ReferenceEquals(p, projection)))
                {
                    projected.Add(projection);
                    projectedColumns += projection.Columns.Length;
                    if (OverBudget) return false;
                }
                var target = request.Objects && input.Function is { } function ? catalog.Inspect(function.Name, function.Alias?.Alias, routine: "tableValued") :
                    request.Objects && input.Table is { } table ? catalog.Inspect(table.Name, table.Alias?.Alias) : null;
                // A projected source names a range variable, while inspection names the physical
                // object. Preserve both proofs without shifting the planned replacement IDs.
                if (projection is not null && target is not null) (inspectedStars ??= []).Add((input.Span, target));
                if (!Add(new QueryHintItem(next++, "source", input.Span, Scope: scope,
                    Name: name is null ? null : new(name, "syntax"), Path: projection?.Path,
                    Local: input.Selected && input.Definition is not null ? true : null,
                    DefinitionId: input.Definition is { Kind: not null, ShapeOnly: false } local ? local.Scope : null,
                    Usage: projection is not null && target is not null || input.Definition?.ShapeOnly == true ||
                        input.Element is { Type: null } ? null : "read",
                    Object: projection is null ? target : null))) return false;
            }
        }
        if (replacements.Count > 0 && !Replacements(replacements, scope, sources)) return false;
        if (inspectedStars is not null)
            foreach (var (site, inspected) in inspectedStars)
                if (!Add(new QueryHintItem(next++, "source", site, Scope: scope,
                    Name: new(inspected.Path[^1], "syntax"), Usage: "read", Object: inspected))) return false;
        if (follow)
        {
            for (var i = 0; i < select.Items.Count; i++)
            {
                token.ThrowIfCancellationRequested();
                if (select.Items[i] is GoogleSqlExpressionSelectItem item && !Star(item) &&
                    !Trace(item.Expression, scope, start + i, sources)) return false;
            }
        }
        if (outputs is not { } prefix) return Finish();
        if (select.GroupByClause is { } group)
            foreach (var item in group.Items)
                if (item is GoogleSqlGroupByExpressionItem part && !Reference(part.Expression, "groupBy")) return false;
        if (select.OrderByClause is { } order)
        {
            // Only a direct right arm can carry the set's trailing ORDER BY. Parentheses give
            // the enclosed SELECT its own output order, including in a middle or final arm.
            if (ReferenceEquals(operation?.Right, select)) facts.Incomplete("unsupported");
            else foreach (var item in order.Items)
                if (!Reference(item.Expression, "orderBy")) return false;
        }
        return Finish();

        bool Finish()
        {
            if (!opaque || independent) return true;
            // No independent evidence survived. Retire the provisional IDs before
            // reusing them so the outer query cannot mistake one for a known value.
            definition!.Unknown = true;
            return DiscardGraph(before);
        }

        bool Reference(GoogleSqlExpressionNode expression, string clause)
        {
            token.ThrowIfCancellationRequested();
            // Only a bare, canonical decimal position. Never descend into functions, window clauses or expressions.
            if (expression is not GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral } literal) return true;
            var digits = literal.Token;
            if (digits.Length is < 1 or > 6 || digits.Text[0] is < '1' or > '9' ||
                !int.TryParse(digits.Text, NumberStyles.None, CultureInfo.InvariantCulture, out var position)) return true;
            if (position > prefix.Count) return true;
            var site = new QueryHintSpan(digits.Start, digits.End);
            if (!site.Valid(request.Text) || site.End > span.End || site.Start < span.Start)
            {
                facts.Incomplete("unsupported");
                return false;
            }
            // The position points to an explicit projection, independently of its input type.
            independent = true;
            return Add(new QueryHintItem(next++, "ordinal", site, Scope: scope, Output: prefix[position - 1], Clause: clause));
        }
    }

    private static string? OutputName(GoogleSqlExpressionSelectItem item) =>
        item.Alias is { } alias ? Identifier(alias.Alias) : OperandName(item.Expression);

    private bool Output(GoogleSqlExpressionNode expression, int scope, int? ordinal, List<Relation> sources,
        GoogleSqlToken? alias = null, Origin? origin = null, bool hasFrom = false, bool inferShape = false)
    {
        var slot = Span(expression);
        var name = alias is not null ? Identifier(alias) : OperandName(expression);
        if (alias is not null && name is null) facts.Incomplete("unsupported");
        int? aliasEnd = alias is { } trailing && trailing.Start >= slot.End && trailing.End > slot.End &&
            new QueryHintSpan(trailing.Start, trailing.End).Valid(request.Text) ? trailing.End : null;
        var value = Evaluate || inferShape ? Infer(expression, sources, scope) : Unsupported;
        // A CTE or CREATE TEMP TABLE AS SELECT receives the expression type, without its source's limits.
        values[next] = value.Type is null ? value : value with
        {
            // Structured destinations need their complete display shape. A bare kind does not prove assignability.
            Target = value.Fields is null && value.Element?.Fields is null ? new(value.Type) : null
        };
        var publishType = types || request.SchemaFor(slots[scope].DeclarationKind);
        if (publishType && value.Type is null || nullability && value.Nullable is null ||
            Conversions && value.Type is null && !value.UntypedNull) facts.Incomplete(value.Reason);
        var form = Form(expression, hasFrom);
        return Add(new QueryHintItem(next++, "output", slot, Scope: scope, Ordinal: ordinal,
            Name: name is null ? null : new(name, "syntax"),
            Type: publishType && value.Type is not null ? new(Display(value), value.Evidence) : null,
            Nullable: nullability && value.Nullable is { } nullable
                ? new(nullable, value.InferredNullable || value.Extended || value.Evidence != "index" ? "inferred" : "index") : null,
            NullExtended: nullability && value.Nullable == true && value.Extended && form == "column" ? true : null,
            Computation: Evaluate && form == "expression" ? value.Computation : null,
            Form: form, AliasEnd: aliasEnd, Origin: origin?.Path,
            Qualifier: origin?.Input.Alias, Relation: origin?.Input.Id,
            SourceFree: Follow && form is "literal" or "local" && SourceFree(expression) ? true : null));
    }

    private static string? OperandName(GoogleSqlExpressionNode expression) => expression switch
    {
        GoogleSqlIdentifierExpression column when !column.Identifier.IsKeyword("DEFAULT") => Identifier(column.Identifier),
        GoogleSqlMemberAccessExpression member => Identifier(member.Member),
        _ => null
    };

    private bool Insert(GoogleSqlInsertStatement insert)
    {
        if (insert.SourceQuery is null && !types && !nullability && !inserts && !Track && !Conversions) return true;
        if (insert.SourceQuery is GoogleSqlSelectExpression && !Projects && !stars && !inserts && !Track && !Conversions) return true;
        implicitList = insert.Columns.Count == 0 ? OmittedList(insert) : null;
        // Omitted targets cannot prove assignments, but do not affect the expressions in each VALUES row.
        var projectRows = (types || nullability || Conversions) && insert.OpenColumnsParen is null && insert.SourceQuery is null;
        if (insert.Columns.Count == 0 ? implicitList is null && !projectRows : insert.Columns[^1].TrailingComma is not null)
        {
            // Preserve the input projection even when this provider cannot prove a writable shape.
            if (insert.OpenColumnsParen is null && insert.SourceQuery is { } source)
            {
                if (inserts || trace || Conversions) facts.Incomplete("unsupported");
                if (!Projects && !Conversions && !Track && !HasRequestedShape(source)) return true;
                return MapInput(source);
            }
            if (!inspect || inserts || trace || Conversions || insert.OpenColumnsParen is not null) facts.Incomplete("unsupported");
            return UnmappedWrite();
        }
        if (insert.SourceQuery is { } query) return MapInput(query);
        if (insert.ValuesRows.Count == 0 || insert.ValuesRows.Any(r => r.Values.Count == 0 ||
            r.Values[^1].TrailingComma is not null || r.Values.Any(v => InvalidScalarStar(v.Expression))))
        {
            facts.Incomplete("unsupported");
            return true;
        }
        var root = next;
        if (!Targets(insert)) return next == root;
        if (inspect && !inserts && !Follow && !Conversions && !types && !nullability) return true;
        var width = Width(insert);
        var expected = width > 0 ? width : insert.ValuesRows[0].Values.Count;
        var uniform = insert.ValuesRows.All(row => row.Values.Count == expected);
        if (!uniform || width == 0 && (inserts || trace || Conversions)) facts.Incomplete("unsupported");
        var matches = width > 0 && uniform;
        for (var i = 0; i < insert.ValuesRows.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            var row = insert.ValuesRows[i];
            var scope = next++;
            var span = new QueryHintSpan(row.OpenParen.Start, row.CloseParen.End);
            if (!Add(new QueryHintItem(scope, "scope", span, Parent: root, ValuesRow: i + 1))) return false;
            for (var j = 0; j < row.Values.Count; j++)
            {
                token.ThrowIfCancellationRequested();
                if (!Output(row.Values[j].Expression, scope, j + 1, [])) return false;
            }
            if (matches && (inserts || trace || Conversions) && !Pair("assigns", scope, root, width)) return false;
            if (matches && Conversions)
                for (var j = 0; j < width; j++) Write(scope + j + 1, root + j + 1);
            if (Follow)
                for (var j = 0; j < row.Values.Count; j++)
                    if (!Trace(row.Values[j].Expression, scope, scope + j + 1)) return false;
        }
        return true;

        bool MapInput(GoogleSqlQueryExpression input)
        {
            var before = next;
            if (MapSelect(input, Span(insert), insert)) return true;
            // WITH may already have emitted the target before its body failed.
            return next == before && !facts.Exhausted && UnmappedWrite();
        }

        bool UnmappedWrite()
        {
            // A rejected projection still writes the named object. Never bypass
            // validation of an explicit column list or infer targets from a failed input.
            if (!Track || insert.OpenColumnsParen is not null || insert.Columns.Count != 0 ||
                TablePath(insert.Target) is not { } path || !inspect && (!TempPath(path) ||
                temporary.GetValueOrDefault(Key(path[^1]))?.Name != path[^1])) return true;
            var scopeId = next++;
            return Add(new QueryHintItem(scopeId, "scope", Span(insert))) && TempWrite(insert, scopeId, path);
        }
    }

    // Validate before allocating the root. If validation fails the statement can be skipped and
    // independent projections in later statements remain eligible. Stop on any budget failure.
    private bool Targets(GoogleSqlInsertStatement insert)
    {
        if (TablePath(insert.Target) is not { } path) { facts.Incomplete("unsupported"); return false; }
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var column in insert.Columns)
        {
            token.ThrowIfCancellationRequested();
            if (Identifier(column.Identifier) is not { } name || !BqNames.IsColumn(name))
            {
                facts.Incomplete("unsupported");
                return false;
            }
            if (!names.Add(name)) { facts.Incomplete("ambiguous"); return false; }
        }
        var root = next++;
        if (!Add(new QueryHintItem(root, "scope", Span(insert), Destination: Width(insert) > 0 ? path : null))) return false;
        if (implicitList is not null)
        {
            var span = Span(insert.Target);
            foreach (var column in implicitList)
                if (!AddTarget(column, span, true)) return false;
        }
        foreach (var column in insert.Columns)
        {
            var id = column.Identifier;
            if (!AddTarget(Identifier(id)!, new(id.Start, id.End), false)) return false;
        }
        return TempWrite(insert, root, path);

        bool AddTarget(string name, QueryHintSpan span, bool omitted)
        {
            token.ThrowIfCancellationRequested();
            var target = Conversions || types || inserts ? Target(insert.Target, path, name) : Unsupported;
            var label = target.Target ?? (target.Type is not null ? Display(target) : null);
            values[next] = target;
            var id = next++;
            return Add(new QueryHintItem(id, "target", span, Scope: root, Ordinal: id - root, Implicit: omitted ? true : null,
                Name: new(name, "syntax"), Type: (types || inserts) && label is not null ? new(label, target.Evidence) : null));
        }
    }

    // Preserve only explicitly written path components. Never fill in project/dataset defaults for a syntax fact.
    private static string[]? TablePath(GoogleSqlNameNode name)
    {
        if (name.Segments.Count is < 1 or > 3) return null;
        var path = new string[name.Segments.Count];
        for (var i = 0; i < path.Length; i++)
        {
            var segment = name.Segments[i];
            if (segment.Tokens is [var part])
            {
                if (Identifier(part, callablePath: true) is not { } label) return null;
                if (path.Length == 1 && part.Kind == GoogleSqlTokenKind.BacktickIdentifier)
                {
                    path = label.Split('.');
                    if (path.Length > 3) path = [string.Join('.', path[..^2]), path[^2], path[^1]];
                    break;
                }
                path[i] = label;
            }
            else if (i == 0 && segment.Text.Length == segment.Span.Length) path[i] = segment.Text;
            else return null;
        }
        return BqNames.IsTable(path[^1]) && (path.Length < 2 || BqNames.IsDataset(path[^2])) &&
            (path.Length < 3 || BqNames.IsProject(path[0])) && path.All(p => QueryHintRequest.SafeLabel(p)) ? path : null;
    }

    // The first output or target follows its base ID. Extra trace operands and ordinal sites follow the list.
    private bool Pair(string kind, int from, int to, int width)
    {
        for (var i = 1; i <= width; i++)
        {
            token.ThrowIfCancellationRequested();
            if (!Add(new QueryHintEdge(kind, from + i, to + i, "syntax"))) return false;
        }
        return true;
    }

    // These built-ins parse their date part or normalization mode as an identifier.
    // Only skip the exact syntax slot, keeping real values such as the optional time zone.
    private static bool SyntaxArgument(GoogleSqlFunctionCallExpression call, out int index)
    {
        var name = call.Name.Segments[0].Tokens[0].Text.ToUpperInvariant();
        var normalize = name is "NORMALIZE" or "NORMALIZE_AND_CASEFOLD";
        index = name switch
        {
            "DATE_DIFF" or "DATETIME_DIFF" or "TIME_DIFF" or "TIMESTAMP_DIFF" => 2,
            "DATE_TRUNC" or "DATETIME_TRUNC" or "TIME_TRUNC" or "TIMESTAMP_TRUNC" => 1,
            _ when (normalize || name == "LAST_DAY") && call.Arguments.Count > 1 => 1,
            _ => -1
        };
        if (index < 0) return true;
        if (call.Arguments.Count <= index || call.Arguments.Any(arg => arg.Name is not null || arg.Alias is not null)) return false;
        var expression = call.Arguments[index].Expression;
        if (expression is GoogleSqlIdentifierExpression { Identifier.Kind: GoogleSqlTokenKind.Word } id)
        {
            var word = id.Identifier.Text.ToUpperInvariant();
            return normalize ? word is "NFC" or "NFD" or "NFKC" or "NFKD" :
                word is "MICROSECOND" or "MILLISECOND" or "SECOND" or "MINUTE" or "HOUR" or
                    "DAY" or "WEEK" or "ISOWEEK" or "MONTH" or "QUARTER" or "YEAR" or "ISOYEAR";
        }
        return !normalize && expression is GoogleSqlFunctionCallExpression
        {
            Name.Segments: [{ Tokens: [var week] }], DistinctKeyword: null, NullsHandlingKeyword: null,
            HavingExtreme: null, InCallOrderBy: null, InCallLimit: null, OverClause: null,
            Arguments: [{ Name: null, Alias: null, Expression: GoogleSqlIdentifierExpression { Identifier.Kind: GoogleSqlTokenKind.Word } day }]
        } && week.IsKeyword("WEEK") && day.Identifier.Text.ToUpperInvariant() is
            "SUNDAY" or "MONDAY" or "TUESDAY" or "WEDNESDAY" or "THURSDAY" or "FRIDAY" or "SATURDAY";
    }

    // A simple operand is already an output. Calculations retain each leaf's own span.
    private bool Trace(GoogleSqlExpressionNode expression, int scope, int output, List<Relation>? sources = null)
    {
        // A partial expression would make a multi-source origin look like a single source.
        // Validate every input before emitting any of its edges.
        var leaves = new List<(GoogleSqlExpressionNode Node, Origin? Source)>();
        var pending = new Stack<GoogleSqlExpressionNode>();
        pending.Push(expression);
        while (pending.TryPop(out var current))
        {
            token.ThrowIfCancellationRequested();
            if (leaves.Count + pending.Count >= QueryHintBuilder.MaxItems) return Reject("budget");
            switch (current)
            {
                case GoogleSqlBinaryExpression binary:
                    pending.Push(binary.Right);
                    pending.Push(binary.Left);
                    continue;
                case GoogleSqlCastExpression { FormatClause: null } cast:
                    pending.Push(cast.Expression);
                    continue;
                case GoogleSqlParenthesizedExpression parens:
                    pending.Push(parens.Inner);
                    continue;
                case GoogleSqlUnaryExpression unary:
                    pending.Push(unary.Operand);
                    continue;
                // A qualified routine can read other tables. Its arguments alone cannot prove its inputs.
                case GoogleSqlFunctionCallExpression { Name.Segments: [{ Tokens: [{ Kind: GoogleSqlTokenKind.Word }] }],
                    HavingExtreme: null, InCallOrderBy: null, InCallLimit: null, OverClause: null } call:
                    if (call.Arguments.Count > QueryHintBuilder.MaxItems) return Reject("budget");
                    if (!SyntaxArgument(call, out var syntax)) { facts.Incomplete("unsupported"); return true; }
                    for (var i = call.Arguments.Count - 1; i >= 0; i--)
                        if (i != syntax) pending.Push(call.Arguments[i].Expression);
                    continue;
                case GoogleSqlCaseExpression condition:
                    if (condition.WhenClauses.Count > QueryHintBuilder.MaxItems / 2) return Reject("budget");
                    if (condition.ElseClause is { } fallback) pending.Push(fallback.Result);
                    for (var i = condition.WhenClauses.Count - 1; i >= 0; i--)
                    {
                        pending.Push(condition.WhenClauses[i].Result);
                        pending.Push(condition.WhenClauses[i].Condition);
                    }
                    if (condition.InputExpression is { } input) pending.Push(input);
                    continue;
                case GoogleSqlSubqueryExpression { Query: GoogleSqlSelectExpression
                    { FromClause: null, WhereClause: null, GroupByClause: null, OrderByClause: null, LimitClause: null,
                        Items: [GoogleSqlExpressionSelectItem sole] } scalar } when Flat(scalar):
                    // A source-free scalar SELECT cannot introduce a nearer alias.
                    pending.Push(sole.Expression);
                    continue;
                case GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression or GoogleSqlIdentifierExpression or
                    GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression }:
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return true;
            }

            var origin = Resolve(current, sources);
            if (origin is null && current is GoogleSqlIdentifierExpression or GoogleSqlMemberAccessExpression)
            {
                if (sources is { Count: > 0 } || !SourceFree(current))
                {
                    facts.Incomplete("unresolved");
                    return true;
                }
            }
            leaves.Add((current, origin));
        }
        foreach (var (current, origin) in leaves)
        {
            token.ThrowIfCancellationRequested();
            var operand = output;
            if (!ReferenceEquals(current, expression))
            {
                var name = OperandName(current);
                operand = next++;
                if (!Add(new QueryHintItem(operand, "expression", Span(current), Scope: scope,
                    Name: name is null ? null : new(name, "syntax"), Origin: origin?.Path,
                    Qualifier: origin?.Input.Alias, Relation: origin?.Input.Id, SourceFree: origin is null ? true : null)) ||
                    !Add(new QueryHintEdge("contributes", operand, output, "syntax"))) return false;
            }
            if (!SourceLinks(origin, operand)) return false;
        }
        return true;
    }

    private static GoogleSqlExpressionNode Unwrap(GoogleSqlExpressionNode node)
    {
        while (node is GoogleSqlParenthesizedExpression parens) node = parens.Inner;
        return node;
    }

    private static bool SignedNumber(GoogleSqlUnaryExpression signed) =>
        signed.Operator.Kind is GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Plus &&
        Unwrap(signed.Operand) is GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral };

    private string Form(GoogleSqlExpressionNode expression, bool hasFrom)
    {
        return Unwrap(expression) switch
        {
            GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression => "literal",
            GoogleSqlUnaryExpression signed when SignedNumber(signed) => "literal",
            GoogleSqlCastExpression => "cast",
            GoogleSqlIdentifierExpression id when id.Identifier.IsKeyword("DEFAULT") => "expression",
            var path when PathRoot(path) is { } root && Identifier(root.Identifier) is { } name &&
                (path is not GoogleSqlMemberAccessExpression member || Identifier(member.Member) is not null) =>
                !hasFrom && locals.ContainsKey(Key(name)) ? "local" : "column",
            _ => "expression"
        };
    }

    private static QueryHintSpan Span(GoogleSqlNode node) => new(node.Span.Start, node.Span.End);

    // The expression type never inherits a declared target's width, precision or scale.
    internal sealed record Value(string? Type, bool? Nullable, string Evidence = "inferred", string Reason = "unsupported",
        QueryHintType? Target = null, Value? Element = null, Dictionary<string, Value>? Fields = null,
        bool UntypedNull = false, string? LiteralKind = null, string? Computation = null, bool Extended = false, bool Column = false,
        bool TypeOnly = false, bool InferredNullable = false);
    internal static readonly Value Unsupported = new(null, null);
    internal static readonly Value Unresolved = new(null, null, Reason: "unresolved");

    private static Value Literal(GoogleSqlToken literal) => literal.Kind switch
    {
        GoogleSqlTokenKind.NumberLiteral => Number(literal.Text),
        GoogleSqlTokenKind.StringLiteral => new(literal.IsBytesString ? "BYTES" : "STRING", false, LiteralKind: "string"),
        _ when literal.IsKeyword("NULL") => new(null, true, UntypedNull: true),
        _ when literal.IsKeyword("TRUE") || literal.IsKeyword("FALSE") => new("BOOL", false),
        _ => Unsupported
    };

    private static Value Number(string text)
    {
        if (text.AsSpan().IndexOfAny('.', 'e', 'E') >= 0)
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n)
                ? new("FLOAT64", false, LiteralKind: "float") : Unsupported;
        return long.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out _)
            ? new("INT64", false, LiteralKind: "integer") : Unsupported;
    }

    internal static string? Scalar(string name) => name.Length > 16 ? null : name.ToUpperInvariant() switch
    {
        "INT64" or "INT" or "INTEGER" or "SMALLINT" or "BIGINT" or "TINYINT" or "BYTEINT" => "INT64",
        "BOOL" or "BOOLEAN" => "BOOL",
        "NUMERIC" or "DECIMAL" => "NUMERIC",
        "BIGNUMERIC" or "BIGDECIMAL" => "BIGNUMERIC",
        "FLOAT64" or "STRING" or "BYTES" or "DATE" or "TIME" or "DATETIME" or "TIMESTAMP" or "GEOGRAPHY" or "JSON" => name.ToUpperInvariant(),
        _ => null
    };

    // Do not interpret escapes as literal names, permit control characters or fold unrelated Unicode names.
    internal static string? Identifier(GoogleSqlToken token, bool callablePath = false)
    {
        // The parser also represents a niladic CURRENT_* call as an identifier expression.
        if (!callablePath && token.Role == GoogleSqlTokenRole.FunctionName) return null;
        var name = token.Kind switch
        {
            GoogleSqlTokenKind.Word => token.Text,
            GoogleSqlTokenKind.BacktickIdentifier when !token.IsUnterminated && token.Length > 2 &&
                !token.Text.Contains('\\') => token.Text[1..^1],
            _ => null
        };
        return QueryHintRequest.SafeLabel(name) ? name : null;
    }

    internal static string Key(string name) => name.All(char.IsAscii) ? name.ToUpperInvariant() : name;
}
