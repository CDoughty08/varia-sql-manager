using System.Globalization;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

/// <summary>Plan projection slots and syntax dependencies first, then resolve all catalog keys in
/// a single pass before publishing anything. No semantic guesses from tokens.</summary>
internal sealed partial class TsqlQueryHints(QueryHintRequest request, string? target, TsqlQueryHintCatalog? catalog,
    QueryHintBuilder facts, CancellationToken token)
{
    private readonly bool types = request.Families.Contains("outputType") || request.Schema;
    private readonly bool inspect = request.Inspect;
    private readonly bool objects = request.Objects;
    private bool Track => trace || lineage || inspect;
    private readonly bool nullability = request.Families.Contains("nullability");
    private readonly bool ordinals = request.Families.Contains("ordinal");
    private readonly bool inserts = request.Families.Contains("insertTarget");
    private readonly bool sets = request.Families.Contains("setMapping");
    private readonly bool trace = request.Families.Contains("trace");
    private readonly bool lineage = request.Families.Contains("lineage");
    private readonly List<QueryHintEdge> edges = [];
    private readonly List<(QueryHintItem Item, TsqlQueryHintCatalog.Column? Column)> slots = [];
    private readonly Dictionary<string, QueryHintType?> variables = new(StringComparer.Ordinal);
    private string? database = target;
    private bool? quotedIdentifiers;

    private bool oversized;
    private bool OverBudget => oversized || slots.Count > QueryHintBuilder.MaxItems || edges.Count > QueryHintBuilder.MaxEdges;

    internal void Bind()
    {
        if (request.Families.Any(f => !QueryHintRequest.IsInspection(f) && f is not ("outputType" or "nullability" or "ordinal" or "insertTarget" or "setMapping" or "trace" or "lineage")))
            facts.Incomplete("unsupported");
        if (!types && !nullability && !ordinals && !inserts && !sets && !Track) return;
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
        Plan(script);
        if (OverBudget || catalog?.Resolve() == false)
        {
            facts.Incomplete("budget");
            return;
        }
        for (var i = 0; i < slots.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            var (item, column) = slots[i];
            if (column is not null) item = Indexed(item, column);
            if (inspections.TryGetValue(i, out var inspection)) item = Inspect(item, inspection);
            // Definitions always precede uses. Propagate only a proven direct type, never a nullable flag.
            if (inheritedTypes.TryGetValue(i, out var source))
            {
                if (slots[source].Item.Type?.Value is { } type) item = item with { Type = new(type, "inferred") };
                else facts.Incomplete("unresolved");
            }
            slots[i] = (item, null);
            if (!facts.Add(item)) return;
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
        foreach (var batch in script.Batches)
        {
            variables.Clear();
            sourceFreeLocals.Clear();
            tableVariables.Clear();
            foreach (var statement in batch.Statements)
            {
                token.ThrowIfCancellationRequested();
                if (OverBudget) return;
                if (quotedIdentifiers != true && HasDoubleQuote(statement))
                {
                    // The parser starts in ON mode. Do not reinterpret a possible string as a column,
                    // declaration or database switch when the actual session state is unknown or OFF.
                    facts.Incomplete("unsupported");
                    return;
                }
                ctes.Clear();
                var root = slots.Count;
                cteTarget = statement is InsertStatement { WithCtesAndXmlNamespaces: { } with, InsertSpecification.Target:
                    NamedTableReference { SchemaObject.Identifiers: [var namePart] } } &&
                    with.CommonTableExpressions.Any(cte => string.Equals(Key(cte.ExpressionName.Value), Key(namePart.Value), StringComparison.OrdinalIgnoreCase));
                switch (statement)
                {
                    case PredicateSetStatement set when (set.Options & ~(SetOptions.QuotedIdentifier | SetOptions.NoCount)) == 0:
                        if ((set.Options & SetOptions.QuotedIdentifier) != 0) quotedIdentifiers = set.IsOn;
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
                            if (variables[name] is not null && (declaration.Value is null || SourceFree(declaration.Value))) sourceFreeLocals.Add(name);
                            else sourceFreeLocals.Remove(name);
                        }
                        break;
                    case SetVariableStatement assignment:
                        // A SET may introduce a scalar subquery. Retain the type but stop claiming a source-free value.
                        if (!SourceFree(assignment.Expression)) sourceFreeLocals.Remove(assignment.Variable.Name);
                        break;
                    case DeclareTableVariableStatement { Body: { } body }:
                        DeclareTable(statement, body.VariableName, body.Definition, variable: true);
                        break;
                    case CreateTableStatement create when Temp(create.SchemaObjectName):
                        DeclareTable(statement, create.SchemaObjectName.BaseIdentifier, create.Definition, variable: false);
                        break;
                    case DropTableStatement drop when drop.Objects.All(Temp):
                        foreach (var dropped in drop.Objects) temps.Remove(Key(dropped.BaseIdentifier.Value));
                        break;
                    case SelectStatement { Into: { } into } select when Temp(into):
                        Into(select);
                        break;
                    case ExecuteStatement execute when request.Objects:
                        Procedure(execute);
                        // A call may change temp state. Do not inspect later statements through it.
                        if (statement != batch.Statements.Last() || batch != script.Batches.Last()) facts.Incomplete("unsupported");
                        return;
                    case SelectStatement { Into: null } select:
                        if (InFocus(select)) Select(select);
                        break;
                    case InsertStatement { InsertSpecification.InsertSource: SelectInsertSource or ValuesInsertSource } insert:
                        if (InFocus(insert)) Insert(insert);
                        if (insert.InsertSpecification.Target is NamedTableReference { SchemaObject: var path } && Temp(path) &&
                            temps.GetValueOrDefault(Key(path.BaseIdentifier.Value)) is { } prior) written.Add(prior.Id);
                        break;
                    default:
                        // DDL, dynamic SQL, control flow or an unknown SET may invalidate later bindings.
                        facts.Incomplete("unsupported");
                        return;
                }
                if (inspect && (references is not null || request.Objects) && InFocus(statement))
                    statement.Accept(new InspectionVisitor(this, root));
            }
        }
        traversed = request.Focus is null;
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
            if (!types && !nullability && !ordinals && !Track) return;
            if (!Flat(query) && !Track && query.FromClause?.TableReferences is not [QueryDerivedTable or VariableTableReference])
            {
                facts.Incomplete("unsupported");
                return;
            }
            var scope = slots.Count;
            slots.Add((new(scope, "scope", Span(select), ReturnsRows: true), null));
            if (With(select.WithCtesAndXmlNamespaces, scope)) Project(query, scope, 0);
        }
        else if (sets || Track) MapSelect(select.QueryExpression, Span(select), clause: select.WithCtesAndXmlNamespaces);
        else facts.Incomplete("unsupported");
    }

    private static bool SimpleProjection(QuerySpecification query) =>
        query.ForClause is null && query.GroupByClause is null && query.HavingClause is null &&
        query.SelectElements.All(element => element is SelectScalarExpression or SelectStarExpression);

    private static bool Flat(QuerySpecification query) => SimpleProjection(query) &&
        (query.FromClause is null || query.FromClause.TableReferences is [NamedTableReference]);

    private int Project(QuerySpecification query, int scope, int depth)
    {
        var inputs = Sources(query, scope, depth);
        if (inputs is null) { facts.Incomplete("unresolved"); return -1; }
        var source = inputs.Count == 1 ? inputs[0].Table : null;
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
            Output(scalar.Expression, scope, ordinal++, source, scalar, inputs);
        }
        if (ordinals && query.OrderByClause is { } orderBy)
            OrderBy(orderBy, scope, first, query.SelectElements.Count);
        if (Track && !OverBudget) TraceProjection(query, scope, first, inputs);
        return first;
    }

    private void Output(ScalarExpression expression, int scope, int? ordinal, NamedTableReference? source = null,
        SelectScalarExpression? scalar = null, List<Input>? inputs = null)
    {
        var parts = expression is ColumnReferenceExpression { ColumnType: ColumnType.Regular } columnRef
            ? columnRef.MultiPartIdentifier?.Identifiers : null;
        var name = scalar?.ColumnName?.Value ?? (parts is { Count: > 0 } ? parts[^1].Value : null);
        if (name is not null && !QueryHintRequest.SafeLabel(name, 128))
        {
            facts.Incomplete("unsupported");
            name = null;
        }
        var expressionSpan = Span(expression);
        var form = expression switch
        {
            Literal => "literal",
            ColumnReferenceExpression { ColumnType: ColumnType.Regular } => "column",
            CastCall => "cast",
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
        if (!types && !nullability) slots.Add((item, null));
        else if (parts is { Count: 1 or 2 })
        {
            if (inputs is not null && Resolve(inputs, parts)?.Local is not null)
            {
                slots.Add((item, null));
                if (!trace && !lineage) BindField((ColumnReferenceExpression)expression, item.Id, inputs, true);
                if (nullability) facts.Incomplete("unsupported");
                return;
            }
            var column = source is null ? null : catalog?.Request(database, source, parts);
            if (column is null) facts.Incomplete("unresolved");
            slots.Add((item, column));
        }
        else slots.Add((Local(item, expression), null));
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

    private QueryHintItem Local(QueryHintItem item, ScalarExpression expression)
    {
        QueryHintType? type = null;
        bool? nullable = null;
        var evidence = "syntax";
        switch (expression)
        {
            case Literal literal:
                evidence = "inferred";
                type = TsqlQueryHintTypes.LiteralType(literal);
                nullable = literal is NullLiteral ? true : type is not null ? false : null;
                break;
            case CastCall cast:
                type = TsqlQueryHintTypes.Explicit(cast.DataType, cast: true);
                if (type is not null) nullable = TsqlQueryHintTypes.CastNullable(cast, type);
                break;
            case VariableReference variable:
                if (!variables.TryGetValue(variable.Name, out type))
                {
                    facts.Incomplete("unresolved");
                    return item;
                }
                break;
        }
        if (types && type is null || nullability && nullable is null) facts.Incomplete("unsupported");
        return item with
        {
            Type = types && type is not null ? new(type, evidence) : null,
            Nullable = nullability && nullable is not null ? new(nullable, "inferred") : null
        };
    }

    private QueryHintItem Indexed(QueryHintItem item, TsqlQueryHintCatalog.Column column)
    {
        if (column.Reason is not null || column.Detail is not { } detail)
        {
            facts.Incomplete(column.Reason ?? (column.Found ? "incompleteMetadata" : "unresolved"));
            return item;
        }
        var type = types ? TsqlQueryHintTypes.Indexed(detail) : null;
        var nullable = nullability ? detail.SqlNullable : null;
        if (types && type is null || nullability && nullable is null) facts.Incomplete("incompleteMetadata");
        return item with
        {
            Type = type is not null ? new(type, "index") : null,
            Nullable = nullable is not null ? new(nullable, "index") : null
        };
    }
}
