using System.Globalization;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

/// <summary>Plan projection slots and syntax dependencies first, then resolve all catalog keys in
/// a single pass before publishing anything. No semantic guesses from tokens.</summary>
internal sealed partial class TsqlQueryHints(QueryHintRequest request, string? target, TsqlQueryHintCatalog? catalog,
    QueryHintBuilder facts, CancellationToken token)
{
    private readonly bool types = request.Families.Contains("outputType");
    private readonly bool inspect = request.Inspect;
    private readonly bool objects = request.Objects;
    private bool Track => trace || lineage || inspect;
    private readonly bool conversions = request.WantsConversions;
    private readonly bool explicitCasts = request.Families.Contains("narrowing");
    private bool EvaluateTypes => types || nullability || conversions;
    private readonly bool nullability = request.Families.Contains("nullability");
    private readonly bool ordinals = request.Families.Contains("ordinal");
    private readonly bool stars = request.WantsStars;
    private readonly bool starLabels = request.Families.Any(QueryHintRequest.IsStar);
    private readonly bool inserts = request.Families.Contains("insertTarget");
    private readonly bool sets = request.Families.Contains("setMapping");
    private readonly bool trace = request.Families.Contains("trace");
    private readonly bool lineage = request.Families.Contains("lineage");
    private bool Projections => EvaluateTypes || ordinals;
    private readonly List<QueryHintEdge> edges = [];
    private readonly List<(QueryHintItem Item, Func<Value>? Evaluate)> slots = [];
    private readonly Dictionary<string, QueryHintType?> variables = new(StringComparer.Ordinal);
    private string? database = target;
    private bool? quotedIdentifiers;
    private QueryHintSpan? describeCandidate;

    private bool oversized;
    private bool OverBudget => oversized || slots.Count > QueryHintBuilder.MaxItems || edges.Count > QueryHintBuilder.MaxEdges - starLinks;

    internal void Bind()
    {
        if (request.Families.Any(f => !QueryHintRequest.IsInspection(f) && !QueryHintRequest.IsStar(f) && f is not
            ("outputType" or "nullability" or "ordinal" or "insertTarget" or "setMapping" or "trace" or "lineage" or
                "argument" or "relationship" or "partialKey" or "implicitConversion" or "narrowing" or "run" or "describeSchema" or "ctePreview")))
            facts.Incomplete("unsupported");
        var local = Projections || inserts || sets || Track || starLabels || ReviewEnabled;
        var run = request.Families.Contains("run");
        var preview = request.Families.Contains("ctePreview");
        var describe = request.MayDescribe;
        if (!local && !run && !preview && !describe) return;
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        var tokens = parser.GetTokenStream(new StringReader(request.Text), out var lexErrors);
        token.ThrowIfCancellationRequested();
        if (lexErrors.Count != 0) { facts.Incomplete("unsupported"); return; }
        if (!TsqlDiagnosticService.BoundedDiagnosticSyntax(tokens)) { facts.Incomplete("budget"); return; }
        if (parser.Parse(tokens, out var errors) is not TSqlScript script || errors.Count != 0)
        {
            facts.Incomplete("unsupported");
            return;
        }
        if (run) QueryRunAnchors.Plan(facts, script, request.Text, token);
        if (preview) QueryCtePreviews.Plan(request, script, facts, token);
        if (describe) describeCandidate = DescribeRead.Match(script, tokens, token)?.Statement;
        if (!local && describeCandidate is null) return;
        Plan(script);
        if (OverBudget || catalog?.Resolve() == false)
        {
            facts.Incomplete("budget");
            return;
        }
        // Resolve conversions before registering hot projections. An exhausted graph must
        // never leave an unreferenced projection behind in the response builder.
        Evaluate();
        if (OverBudget || !LinkStars()) { facts.Incomplete("budget"); return; }
        foreach (var (item, _) in slots)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(inspections.TryGetValue(item.Id, out var inspection) ? Inspect(item, inspection) : item)) return;
        }
        foreach (var edge in edges)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(edge)) return;
        }
        if (references is not null && traversed) facts.CompleteReferences(references);
    }

    private void Plan(TSqlScript script)
    {
        // PlanStars proves its own inputs and never expands temporary tables. A
        // wildcard-only request must not spend its graph on unrelated declarations.
        var bindDeclarations = Projections || inserts || sets || Track;
        foreach (var batch in script.Batches)
        {
            variables.Clear();
            sourceFreeLocals.Clear();
            tableVariables.Clear();
            argumentVariables.Clear();
            foreach (var statement in batch.Statements)
            {
                token.ThrowIfCancellationRequested();
                if (OverBudget) return;
                // Later declarations cannot contribute to this page. Run and CTE eligibility use the full script above.
                if (request.Focus is { } focus && focus.End <= statement.StartOffset) return;
                if (quotedIdentifiers != true && HasDoubleQuote(statement))
                {
                    // The parser starts in ON mode. Do not reinterpret a possible string as a column,
                    // declaration or database switch when the actual session state is unknown or OFF.
                    facts.Incomplete("unsupported");
                    return;
                }
                ctes.Clear();
                routineStatement = statement;
                var first = slots.Count;
                switch (statement)
                {
                    case PredicateSetStatement set when PreservesBindings(set):
                        if ((set.Options & SetOptions.QuotedIdentifier) != 0) quotedIdentifiers = set.IsOn;
                        break;
                    // These statements do not change name resolution or projection types.
                    // Mapping result grids after execution has stricter rules for extra result sets.
                    case SetStatisticsStatement:
                    case SetTransactionIsolationLevelStatement:
                    case SetRowCountStatement { NumberRows: IntegerLiteral }:
                    case SetTextSizeStatement { TextSize: IntegerLiteral or UnaryExpression { Expression: IntegerLiteral } }:
                    case SetCommandStatement commands when commands.Commands.All(c => c is GeneralSetCommand
                        { CommandType: GeneralSetCommandType.LockTimeout or GeneralSetCommandType.DeadlockPriority,
                            Parameter: IntegerLiteral or IdentifierLiteral or UnaryExpression { Expression: IntegerLiteral } }):
                        break;
                    case UseStatement use:
                        database = use.DatabaseName.Value;
                        break;
                    case DeclareVariableStatement declare:
                        foreach (var declaration in declare.Declarations)
                        {
                            token.ThrowIfCancellationRequested();
                            var name = declaration.VariableName.Value;
                            if (tableVariables.ContainsKey(Key(name)))
                            {
                                variables[name] = null;
                                tableVariables[Key(name)] = null;
                                facts.Incomplete("ambiguous");
                            }
                            else if (!variables.TryAdd(name, TsqlQueryHintTypes.Explicit(declaration.DataType, cast: false)))
                                variables[name] = null;
                            if (variables[name] is not null && (declaration.Value is null || SourceFree(declaration.Value))) sourceFreeLocals[Key(name)] = name;
                            else sourceFreeLocals.Remove(Key(name));
                        }
                        break;
                    case SetVariableStatement assignment:
                        // A SET may introduce a scalar subquery. Retain the type but stop claiming a source-free value.
                        if (!SourceFree(assignment.Expression)) sourceFreeLocals.Remove(Key(assignment.Variable.Name));
                        break;
                    case DeclareTableVariableStatement { Body: { } body }:
                        if (bindDeclarations) DeclareTable(statement, body.VariableName, body.Definition, variable: true);
                        else if (arguments && catalog is not null)
                            ReserveColumns(argumentVariables, body.VariableName, body.Definition);
                        break;
                    case CreateTableStatement create when Temp(create.SchemaObjectName):
                        if (bindDeclarations) DeclareTable(statement, create.SchemaObjectName.BaseIdentifier, create.Definition, variable: false);
                        else if (arguments && catalog is not null)
                            ReserveColumns(argumentTemps, create.SchemaObjectName.BaseIdentifier, create.Definition);
                        break;
                    case DropTableStatement drop when drop.Objects.All(Temp):
                        foreach (var dropped in drop.Objects)
                        {
                            var key = Key(dropped.BaseIdentifier.Value);
                            temps.Remove(key);
                            argumentTemps.Remove(key);
                            if (bindDeclarations) droppedTemps.Add(key);
                        }
                        break;
                    case SelectStatement { Into: { } into } select when Temp(into):
                        if (bindDeclarations) Into(select);
                        else if (arguments && catalog is not null)
                            ReserveColumns(argumentTemps, into.BaseIdentifier, null, select.QueryExpression);
                        break;
                    case SelectStatement { Into: null } select:
                        InvalidateAssignments(select.QueryExpression);
                        if ((Projections || sets || Track || starLabels || describeCandidate is not null) && InFocus(select)) Select(select);
                        Review(select, first);
                        break;
                    case InsertStatement { InsertSpecification.InsertSource: SelectInsertSource or ValuesInsertSource } insert:
                        if (InFocus(insert)) Insert(insert);
                        Review(insert, first);
                        InvalidateWrites(insert.InsertSpecification, insert.WithCtesAndXmlNamespaces);
                        break;
                    case UpdateStatement update:
                        InvalidateWrites(update.UpdateSpecification, update.WithCtesAndXmlNamespaces,
                            update.UpdateSpecification.FromClause is not null);
                        InvalidateAssignments(update.UpdateSpecification.SetClauses);
                        break;
                    case DeleteStatement delete:
                        InvalidateWrites(delete.DeleteSpecification, delete.WithCtesAndXmlNamespaces,
                            delete.DeleteSpecification.FromClause is not null);
                        break;
                    case MergeStatement merge:
                        InvalidateWrites(merge.MergeSpecification, merge.WithCtesAndXmlNamespaces);
                        foreach (var clause in merge.MergeSpecification.ActionClauses)
                            if (clause.Action is UpdateMergeAction action) InvalidateAssignments(action.SetClauses);
                        break;
                    case ExecuteStatement execute when arguments || objects:
                        if (objects && InFocus(execute)) Procedure(execute);
                        Review(execute, first);
                        // A procedure may change the caller's temporary state.
                        if (statement != batch.Statements[^1] || batch != script.Batches[^1]) facts.Incomplete("unsupported");
                        return;
                    default:
                        // DDL, dynamic SQL, control flow or an unknown SET may invalidate later bindings.
                        facts.Incomplete("unsupported");
                        return;
                }
                if ((references is not null || objects) && InFocus(statement))
                    VisitInspections(statement, first);
            }
        }
        traversed = request.Focus is null;
    }

    private static bool PreservesBindings(PredicateSetStatement set)
    {
        // Beyond explicit identifier mode and execution-only options, accept the session
        // defaults we already infer under. A combined SET must qualify in its entirety.
        const SetOptions either = SetOptions.QuotedIdentifier | SetOptions.NoCount | SetOptions.XactAbort;
        const SetOptions on = SetOptions.ArithAbort | SetOptions.AnsiNulls | SetOptions.AnsiPadding |
            SetOptions.AnsiWarnings | SetOptions.AnsiNullDfltOn | SetOptions.ConcatNullYieldsNull;
        var allowed = either | (set.IsOn ? on : SetOptions.NumericRoundAbort);
        return set.Options != SetOptions.None && (set.Options & ~allowed) == 0;
    }

    private bool InFocus(TSqlStatement statement) => request.Focus is not { } focus ||
        focus.Start < statement.StartOffset + statement.FragmentLength && statement.StartOffset < focus.End;

    private static bool HasDoubleQuote(TSqlFragment statement)
    {
        for (var i = statement.FirstTokenIndex; i <= statement.LastTokenIndex; i++)
            if (statement.ScriptTokenStream[i].Text?.StartsWith('"') == true) return true;
        return false;
    }

    private static QueryHintSpan Span(TSqlFragment fragment) => new(fragment.StartOffset, fragment.StartOffset + fragment.FragmentLength);

    private void Select(SelectStatement select)
    {
        if (select.ComputeClauses.Count != 0)
        {
            facts.Incomplete("unsupported");
            return;
        }
        if (select.QueryExpression is QuerySpecification query && SimpleProjection(query))
        {
            var wildcard = (trace || lineage || starLabels) && HasStar(query);
            var span = Span(select);
            var candidate = span == describeCandidate;
            if (!Projections && !Track && !wildcard && !candidate) return;
            var scope = slots.Count;
            slots.Add((new(scope, "scope", span, ReturnsRows: true, DescribeCandidate: candidate ? true : null), null));
            // A wildcard-only request needs just the direct local shape. Keep the full declaration
            // binder for column type inheritance and for trace, even alongside a wildcard.
            var standalone = wildcard && !Projections && !Track;
            if (!standalone && !With(select.WithCtesAndXmlNamespaces, scope)) return;
            var first = Project(query, scope, 0, out var inputs, skipSources: standalone, wildcard: wildcard);
            if (wildcard && first >= 0 && !OverBudget) PlanStars(select.WithCtesAndXmlNamespaces, query, first, inputs);
        }
        else MapSelect(select.QueryExpression, Span(select), clause: select.WithCtesAndXmlNamespaces);
    }

    private static bool HasStar(QuerySpecification query) => query.SelectElements.Any(element => element is SelectStarExpression);

    private static bool SimpleProjection(QuerySpecification query) =>
        query.ForClause is null &&
        (query.GroupByClause is not { } group || group.GroupByOption is not (GroupByOption.Rollup or GroupByOption.Cube) &&
            group.GroupingSpecifications.All(g => g is ExpressionGroupingSpecification)) &&
        query.SelectElements.Count > 0 && query.SelectElements.All(element => element is SelectScalarExpression or SelectStarExpression);

    private static bool Flat(QuerySpecification query) => SimpleProjection(query) &&
        (query.FromClause is null || query.FromClause.TableReferences is [NamedTableReference]);

    private int Project(QuerySpecification query, int scope, int depth, out List<Input> inputs,
        bool skipSources = false, bool wildcard = false, bool lateral = false)
    {
        List<Input>? bound = skipSources ? [] : Sources(query, scope, depth, lateral);
        inputs = bound ?? [];
        if (bound is null)
        {
            facts.Incomplete("unresolved");
            // An unsupported join can still have independently verifiable wildcard contributors.
            if (!wildcard) return -1;
        }
        if (conversions)
        {
            Predicate(query.WhereClause?.SearchCondition, inputs, scope, "predicate");
            Predicate(query.HavingClause?.SearchCondition, inputs, scope, "predicate");
        }
        var first = slots.Count;
        int? ordinal = 1;
        foreach (var element in query.SelectElements)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return -1;
            if (element is SelectStarExpression star)
            {
                slots.Add((new(slots.Count, "star", Span(star), Scope: scope), null));
                ordinal = null;
                continue;
            }
            var scalar = (SelectScalarExpression)element;
            Output(scalar.Expression, scope, ordinal++, scalar, inputs);
        }
        if (ordinals && query.OrderByClause is { } orderBy)
            OrderBy(orderBy, scope, first, query.SelectElements.Count);
        if (Track && !OverBudget) TraceProjection(query, scope, first, inputs);
        return first;
    }

    private static ScalarExpression Unwrap(ScalarExpression expression)
    {
        while (expression is ParenthesisExpression { Collation: null } wrapper) expression = wrapper.Expression;
        return expression;
    }

    private void Output(ScalarExpression expression, int scope, int? ordinal,
        SelectScalarExpression? scalar = null, List<Input>? inputs = null)
    {
        var parts = expression is ColumnReferenceExpression { ColumnType: ColumnType.Regular } columnRef
            ? columnRef.MultiPartIdentifier?.Identifiers : null;
        // COLLATE keeps its operand for lineage but the expression has no implicit column name.
        var name = scalar?.ColumnName?.Value ??
            (parts is { Count: > 0 } && expression is ColumnReferenceExpression { Collation: null } ? parts[^1].Value : null);
        if (name is not null && !QueryHintRequest.SafeLabel(name, 128))
        {
            facts.Incomplete("unsupported");
            name = null;
        }
        var expressionSpan = Span(expression);
        var category = Unwrap(expression);
        var form = category switch
        {
            Literal => "literal",
            UnaryExpression { UnaryExpressionType: UnaryExpressionType.Positive or UnaryExpressionType.Negative } sign
                when Unwrap(sign.Expression) is IntegerLiteral or NumericLiteral or RealLiteral => "literal",
            ColumnReferenceExpression { ColumnType: ColumnType.Regular } => "column",
            CastCall or ConvertCall or TryCastCall or TryConvertCall => "cast",
            VariableReference => "local",
            _ => "expression"
        };
        // A prefix assignment ([alias] = expr) identifies the output but cannot anchor a trailing hint.
        int? aliasStart = null, aliasEnd = null;
        if (scalar?.ColumnName is { } alias)
        {
            var aliasSpan = Span(alias);
            var span = slots[scope].Item.Span;
            if (aliasSpan.Valid(request.Text) && aliasSpan.Start >= span.Start && aliasSpan.End <= span.End)
            {
                if (aliasSpan.Start >= expressionSpan.End) aliasEnd = aliasSpan.End;
                else if (aliasSpan.End <= expressionSpan.Start) aliasStart = aliasSpan.Start;
            }
        }
        var item = new QueryHintItem(slots.Count, "output", expressionSpan, Scope: scope, Ordinal: ordinal,
            Name: name is null ? null : new(name, "syntax"), Form: form, AliasEnd: aliasEnd, AliasStart: aliasStart,
            SourceFree: (trace || lineage) && SourceFree(expression) ? true : null);
        if (EvaluateTypes && category is FunctionCall { CallTarget: null } call)
            item = item with { Computation = Computation(call) };
        // Mapping can need types even when output labels are off. Compile the defining SELECT INTO
        // and its nested scopes for later INSERT targets, without probing ordinary VALUES or SELECT inputs.
        var owner = slots[scope].Item;
        var infer = EvaluateTypes || inserts && InTempDefinition(owner) ||
            request.Schema && owner.DeclarationKind is not null ||
            sets && (owner.DeclarationKind is not null || owner.Parent is not null && owner.ValuesRow is null);
        slots.Add((item, infer ? Compile(expression, inputs ?? [], scope) : null));
    }

    private bool InTempDefinition(QueryHintItem scope)
    {
        while (scope.Parent is { } parent) scope = slots[parent].Item;
        return scope.DeclarationKind == "temp";
    }

    private void OrderBy(OrderByClause orderBy, int scope, int first, int count)
    {
        foreach (var sort in orderBy.OrderByElements)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return;
            if (sort.Expression is not IntegerLiteral literal) continue;
            var span = Span(literal);
            if (!span.Valid(request.Text) || span.End - span.Start > 6) continue;
            var digits = request.Text.AsSpan(span.Start, span.End - span.Start);
            if (digits[0] == '0' || !int.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out var position)
                || position < 1 || position > count) continue;
            // Declarations precede the output list. A wildcard ends the proven ordinal prefix.
            var output = slots[first + position - 1].Item;
            if (output.Kind != "output" || output.Scope != scope || output.Ordinal != position) continue;
            slots.Add((new(slots.Count, "ordinal", span, Scope: scope, Output: output.Id, Clause: "orderBy"), null));
        }

    }
}
