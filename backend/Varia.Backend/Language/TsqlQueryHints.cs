using System.Globalization;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

/// <summary>Plan projection slots and syntax dependencies first, then resolve all catalog keys in
/// a single pass before publishing anything. No semantic guesses from tokens.</summary>
internal sealed partial class TsqlQueryHints(QueryHintRequest request, string? target, TsqlQueryHintCatalog? catalog,
    QueryHintBuilder facts, CancellationToken token)
{
    private readonly bool types = request.Families.Contains("outputType");
    private readonly bool nullability = request.Families.Contains("nullability");
    private readonly bool ordinals = request.Families.Contains("ordinal");
    private readonly bool stars = request.WantsStars;
    private readonly bool inserts = request.Families.Contains("insertTarget");
    private readonly bool sets = request.Families.Contains("setMapping");
    private readonly bool trace = request.Families.Contains("trace");
    private bool Projections => types || nullability || ordinals;
    private readonly List<QueryHintEdge> edges = [];
    private readonly List<(QueryHintItem Item, TsqlQueryHintCatalog.Column? Column)> slots = [];
    private readonly Dictionary<string, QueryHintType?> variables = new(StringComparer.Ordinal);
    private string? database = target;
    private bool? quotedIdentifiers;

    private bool oversized;
    private bool OverBudget => oversized || slots.Count > QueryHintBuilder.MaxItems || edges.Count > QueryHintBuilder.MaxEdges - starLinks;

    internal void Bind()
    {
        if (request.Families.Any(f => f is not ("outputType" or "nullability" or "ordinal" or "insertTarget" or "setMapping" or "trace") && !QueryHintRequest.IsStar(f)))
            facts.Incomplete("unsupported");
        if (!Projections && !inserts && !sets && !trace && !stars) return;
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
        if (OverBudget || catalog?.Resolve() == false || !LinkStars())
        {
            facts.Incomplete("budget");
            return;
        }
        foreach (var (item, column) in slots)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(column is null ? item : Indexed(item, column))) return;
        }
        foreach (var edge in edges)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(edge)) return;
        }
    }

    private void Plan(TSqlScript script)
    {
        foreach (var batch in script.Batches)
        {
            variables.Clear();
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
                            if (!variables.TryAdd(name, TsqlQueryHintTypes.Explicit(declaration.DataType, cast: false)))
                                variables[name] = null;
                        }
                        break;
                    case SetVariableStatement:
                        // Assignment can change the value, never the declared type. No value-flow assumptions.
                        break;
                    case SelectStatement { Into: null } select:
                        if ((Projections || sets || trace || stars) && InFocus(select)) Select(select);
                        break;
                    case InsertStatement { InsertSpecification.InsertSource: SelectInsertSource or ValuesInsertSource } insert:
                        if (InFocus(insert)) Insert(insert);
                        break;
                    default:
                        // DDL, dynamic SQL, control flow or an unknown SET may invalidate later bindings.
                        facts.Incomplete("unsupported");
                        return;
                }
            }
        }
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
        if (select.QueryExpression is QuerySpecification query &&
            query.ForClause is null && query.GroupByClause is null && query.HavingClause is null &&
            query.SelectElements.All(element => element is SelectScalarExpression or SelectStarExpression))
        {
            var flat = select.WithCtesAndXmlNamespaces is null && Flat(query);
            var withStars = stars && query.SelectElements.Any(element => element is SelectStarExpression);
            if (!flat && !withStars) { facts.Incomplete("unsupported"); return; }
            if (Projections || trace || withStars)
                Projection(query, Span(select), starRoot: withStars ? select : null, flat: flat);
        }
        else if (select.WithCtesAndXmlNamespaces is null && (Projections || sets || trace)) MapSelect(select.QueryExpression, Span(select));
        else facts.Incomplete("unsupported");
    }

    private static bool Flat(QuerySpecification query) =>
        query.ForClause is null && query.GroupByClause is null && query.HavingClause is null &&
        (query.FromClause is null || query.FromClause.TableReferences is [NamedTableReference]) &&
        query.SelectElements.All(element => element is SelectScalarExpression or SelectStarExpression);

    private void Projection(QuerySpecification query, QueryHintSpan span, int? parent = null, string? operation = null,
        SelectStatement? starRoot = null, bool flat = true)
    {
        var source = flat ? query.FromClause?.TableReferences[0] as NamedTableReference : null;
        var scope = slots.Count;
        slots.Add((new(scope, "scope", span, Parent: parent, ReturnsRows: parent is null ? true : null, SetOperator: operation), null));
        int? ordinal = 1;
        foreach (var element in query.SelectElements)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return;
            if (element is SelectStarExpression star)
            {
                slots.Add((new(slots.Count, "star", Span(star), Scope: scope), null));
                ordinal = null;
                continue;
            }
            var scalar = (SelectScalarExpression)element;
            Output(scalar.Expression, scope, ordinal++, source, scalar);
        }
        if (ordinals && query.OrderByClause is { } orderBy)
            OrderBy(orderBy, scope, query.SelectElements.Count);
        if (starRoot is not null && !OverBudget) PlanStars(starRoot, query, scope);
        if (trace && flat && !OverBudget) TraceProjection(query, scope, source);
    }

    private void Output(ScalarExpression expression, int scope, int? ordinal, NamedTableReference? source = null,
        SelectScalarExpression? scalar = null)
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
            Name: name is null ? null : new(name, "syntax"), Form: form, AliasEnd: aliasEnd, AliasStart: aliasStart);
        if (!types && !nullability) slots.Add((item, null));
        else if (parts is { Count: 1 or 2 })
        {
            var column = source is null ? null : catalog?.Request(database, source, parts);
            if (column is null) facts.Incomplete("unresolved");
            slots.Add((item, column));
        }
        else slots.Add((Local(item, expression), null));
    }

    private void OrderBy(OrderByClause orderBy, int scope, int count)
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
            // One slot per select element, immediately after its scope. A star and every following slot
            // lack a proven ordinal, even when the sort position fits the syntactic list.
            var output = slots[scope + position].Item;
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
