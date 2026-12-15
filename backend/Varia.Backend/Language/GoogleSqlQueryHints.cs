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
    private readonly bool nullability = request.Families.Contains("nullability");
    private readonly bool ordinals = request.Families.Contains("ordinal");
    private readonly bool stars = request.WantsStars;
    private readonly bool inserts = request.Families.Contains("insertTarget");
    private readonly bool sets = request.Families.Contains("setMapping");
    private readonly bool trace = request.Families.Contains("trace");
    private bool Projections => types || nullability || ordinals;
    private readonly Dictionary<string, Value> locals = new(StringComparer.Ordinal);
    private int next;

    internal static void Bind(QueryHintRequest request, BigQueryLookup? lookup, QueryHintBuilder facts,
        CancellationToken token, Func<GoogleSqlHintContext> readContext, Func<DatabaseIndex, bool> current)
    {
        var catalog = new GoogleSqlHintCatalog(lookup, readContext, current, facts, token);
        new GoogleSqlQueryHints(request, catalog, facts, token).Analyze();
        catalog.CheckContext();
    }

    private void Analyze()
    {
        token.ThrowIfCancellationRequested();
        if (request.Families.Any(f => f is not ("outputType" or "nullability" or "ordinal" or "insertTarget" or "setMapping" or "trace") && !QueryHintRequest.IsStar(f)))
            facts.Incomplete("unsupported");
        if (!Projections && !inserts && !sets && !trace && !stars) return;
        var (script, stats) = GoogleSqlParser.ParseWithStats(request.Text, new(MaxNestingDepth: 64));
        token.ThrowIfCancellationRequested();
        if (stats.BudgetExhausted || script.HasErrors || script.HasUnparsedStatements)
        {
            var limit = stats.BudgetExhausted || script.Diagnostics.Any(d => d.Code is
                GoogleSqlDiagnosticCode.InputTooLong or GoogleSqlDiagnosticCode.NestingDepthExceeded);
            facts.Incomplete(limit ? "budget" : "unsupported");
            return;
        }

        // SET can change the job's default dataset for the entire script, including preceding statements.
        // Keep dynamic SQL, temp DDL and procedural blocks out of this simple lexical environment as well.
        if (script.Statements.Any(s => s is not (GoogleSqlEmptyStatement or GoogleSqlDeclareStatement or
            GoogleSqlQueryStatement or GoogleSqlInsertStatement)))
        {
            facts.Incomplete("unsupported");
            return;
        }
        var declarations = true;
        foreach (var statement in script.Statements)
        {
            token.ThrowIfCancellationRequested();
            switch (statement)
            {
                case GoogleSqlEmptyStatement: break;
                case GoogleSqlDeclareStatement declaration when declarations:
                    if (!Declare(declaration)) return;
                    break;
                case GoogleSqlQueryStatement or GoogleSqlInsertStatement when request.Focus is { } focus &&
                    (focus.End <= statement.Span.Start || focus.Start >= statement.Span.End):
                    declarations = false;
                    break;
                case GoogleSqlQueryStatement statementWithStars when stars && StarSources(statementWithStars.Query, out var body, out var inputs):
                    declarations = false;
                    if (!Project(body, Span(statementWithStars), inputs: inputs)) return;
                    break;
                case GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression select } query when Flat(select):
                    declarations = false;
                    if (!Projections && !trace && !(stars && select.Items.Any(Star))) break;
                    if (HasInvalidOperand(select) || select.GroupByClause is not null && !ordinals && !trace) facts.Incomplete("unsupported");
                    else if (!Project(select, Span(query))) return;
                    break;
                case GoogleSqlQueryStatement query:
                    declarations = false;
                    if ((Projections || sets || trace) && !MapSelect(query.Query, Span(query))) return;
                    break;
                case GoogleSqlInsertStatement insert:
                    declarations = false;
                    if (!Insert(insert)) return;
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return;
            }
        }
    }

    private bool Declare(GoogleSqlDeclareStatement declaration)
    {
        var value = declaration.Type switch
        {
            GoogleSqlSimpleTypeNode { Collate: null } simple when Scalar(simple.TypeName.Text) is { } type &&
                (simple.Parameters is null || type is "STRING" or "BYTES" or "NUMERIC" or "BIGNUMERIC") => new Value(type, null, "syntax"),
            null when declaration.DefaultExpression is { } expression => new Value(Infer(expression, null).Type, null),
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
        }
        return true;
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

    private bool Flat(GoogleSqlSelectExpression select) =>
        select is { AsModifier: null, HavingClause: null, QualifyClause: null, WindowClause: null } &&
        (select.GroupByClause is null || SimpleGrouping(select.GroupByClause)) &&
        select.FromClause?.Source is null or GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null };

    private static bool Star(GoogleSqlSelectItem item) => item is not GoogleSqlExpressionSelectItem output || Star(output.Expression);

    private static bool Star(GoogleSqlExpressionNode expression)
    {
        while (expression is GoogleSqlParenthesizedExpression parens) expression = parens.Inner;
        return expression is GoogleSqlStarExpression or GoogleSqlMemberAccessExpression { Member.Kind: GoogleSqlTokenKind.Star };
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

    private bool Project(GoogleSqlSelectExpression select, QueryHintSpan span, int? parent = null,
        GoogleSqlSetOperationExpression? operation = null, List<StarInput>? inputs = null)
    {
        var scope = next++;
        if (!span.Valid(request.Text)) { facts.Incomplete("unsupported"); return false; }
        if (!facts.Add(new QueryHintItem(scope, "scope", span, Parent: parent,
            ReturnsRows: parent is null ? true : null, SetOperator: operation?.OperatorKeyword.Text.ToLowerInvariant()))) return false;
        // A simple grouping clause still has addressable output positions. Do not infer grouped type
        // or nullability from the input row. Keep only the proven prefix for GROUP BY and ORDER BY.
        var direct = inputs is null or [{ Projection: not null }];
        var infer = (types || nullability) && select.GroupByClause is null && direct;
        List<int>? outputs = ordinals ? [] : null;
        // A star can insert a source ID between two expressions. Record actual output IDs for trace.
        List<(GoogleSqlExpressionNode Expression, int Id)>? traced = trace && direct ? [] : null;
        int? ordinal = 1;
        var source = select.FromClause?.Source as GoogleSqlTableReference;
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
                if (!AddStar(item, scope, slot, inputs)) return false;
                ordinal = null;
                continue;
            }

            var output = (GoogleSqlExpressionSelectItem)item;
            if (ordinal.HasValue) outputs?.Add(next);
            traced?.Add((output.Expression, next));
            if (!Output(output.Expression, scope, ordinal++, infer, source, output.Alias?.Alias, !direct)) return false;
        }
        if (traced is not null && !TraceProjection(traced, scope, source, inputs?[0].Id)) return false;
        if (outputs is not { } prefix) return true;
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
        return true;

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
            return facts.Add(new QueryHintItem(next++, "ordinal", site, Scope: scope, Output: prefix[position - 1], Clause: clause));
        }
    }

    private static string? OutputName(GoogleSqlExpressionSelectItem item) =>
        item.Alias is { } alias ? Identifier(alias.Alias) : OperandName(item.Expression);

    private bool Output(GoogleSqlExpressionNode expression, int scope, int? ordinal, bool infer,
        GoogleSqlTableReference? source = null, GoogleSqlToken? alias = null, bool localSource = false)
    {
        var slot = Span(expression);
        var name = alias is not null ? Identifier(alias) : OperandName(expression);
        if (alias is not null && name is null) facts.Incomplete("unsupported");
        int? aliasEnd = alias is { } trailing && trailing.Start >= slot.End && trailing.End > slot.End &&
            new QueryHintSpan(trailing.Start, trailing.End).Valid(request.Text) ? trailing.End : null;
        var value = infer ? Infer(expression, source) : Unsupported;
        if (types && value.Type is null || nullability && value.Nullable is null) facts.Incomplete(value.Reason);
        return facts.Add(new QueryHintItem(next++, "output", slot, Scope: scope, Ordinal: ordinal,
            Name: name is null ? null : new(name, "syntax"),
            Type: types && value.Type is { } type ? new(new(type), value.Evidence) : null,
            Nullable: nullability && value.Nullable is { } nullable ? new(nullable, "inferred") : null,
            Form: Form(expression, source, localSource), AliasEnd: aliasEnd));
    }

    private static string? OperandName(GoogleSqlExpressionNode expression) => expression switch
    {
        GoogleSqlIdentifierExpression column when !column.Identifier.IsKeyword("DEFAULT") => Identifier(column.Identifier),
        GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression } member => Identifier(member.Member),
        _ => null
    };

    private bool Insert(GoogleSqlInsertStatement insert)
    {
        if (insert.SourceQuery is null && !types && !nullability && !inserts && !trace) return true;
        if (insert.SourceQuery is GoogleSqlSelectExpression && !Projections && !inserts && !trace) return true;
        if (insert.Columns.Count == 0 || insert.Columns[^1].TrailingComma is not null)
        {
            facts.Incomplete("unsupported");
            return true;
        }
        if (insert.SourceQuery is { } query) return MapSelect(query, Span(insert), insert);
        if (insert.ValuesRows.Count == 0 || insert.ValuesRows.Any(r => r.Values.Count == 0 ||
            r.Values[^1].TrailingComma is not null || r.Values.Any(v => InvalidScalarStar(v.Expression))))
        {
            facts.Incomplete("unsupported");
            return true;
        }
        var root = next;
        if (!Targets(insert)) return next == root;
        var width = insert.Columns.Count;
        var matches = insert.ValuesRows.All(row => row.Values.Count == width);
        if (!matches) facts.Incomplete("unsupported");
        for (var i = 0; i < insert.ValuesRows.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            var row = insert.ValuesRows[i];
            var scope = next++;
            var span = new QueryHintSpan(row.OpenParen.Start, row.CloseParen.End);
            if (!facts.Add(new QueryHintItem(scope, "scope", span, Parent: root, ValuesRow: i + 1))) return false;
            for (var j = 0; j < row.Values.Count; j++)
            {
                token.ThrowIfCancellationRequested();
                if (!Output(row.Values[j].Expression, scope, j + 1, types || nullability)) return false;
            }
            if (matches && (inserts || trace) && !Pair("assigns", scope, root, width)) return false;
            if (trace)
                for (var j = 0; j < row.Values.Count; j++)
                    if (!Trace(row.Values[j].Expression, scope, scope + j + 1)) return false;
        }
        return true;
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
        if (!facts.Add(new QueryHintItem(root, "scope", Span(insert), Destination: path))) return false;
        foreach (var column in insert.Columns)
        {
            token.ThrowIfCancellationRequested();
            var id = column.Identifier;
            if (!facts.Add(new QueryHintItem(next, "target", new(id.Start, id.End), Scope: root, Ordinal: next - root,
                Name: new(Identifier(id), "syntax")))) return false;
            next++;
        }
        return true;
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
                if (Identifier(part) is not { } label) return null;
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

    private bool MapSelect(GoogleSqlQueryExpression query, QueryHintSpan span, GoogleSqlInsertStatement? insert = null)
    {
        var branches = new List<(GoogleSqlSelectExpression Query, GoogleSqlSetOperationExpression? Operation)>();
        if (!Branches(query, branches)) { facts.Incomplete("unsupported"); return true; }
        if (!Projections && !trace && (insert is null || !inserts) && branches.Count == 1) return true;
        var root = next;
        if (insert is null)
        {
            if (!facts.Add(new QueryHintItem(next++, "scope", span, ReturnsRows: true))) return false;
        }
        else if (!Targets(insert)) return next == root;

        // A mismatch or a star anywhere invalidates every positional route, even the matching prefix.
        var width = insert?.Columns.Count ?? branches[0].Query.Items.Count;
        var known = !branches.Any(b => b.Query.Items.Any(Star));
        var matches = known && branches.All(b => b.Query.Items.Count == width);
        if (known && !matches) facts.Incomplete("unsupported");
        var route = matches && (sets || trace || insert is not null && inserts);
        var first = next;
        foreach (var (select, operation) in branches)
        {
            token.ThrowIfCancellationRequested();
            var scope = next;
            if (!Project(select, Span(select), root, operation)) return false;
            if (!route) continue;
            if (scope != first)
            {
                if (!Pair("branch", scope, first, width)) return false;
            }
            else if (insert is not null && (inserts || trace) && !Pair("assigns", scope, root, width)) return false;
        }
        return true;
    }

    // A long UNION ALL chain is left-deep even when there are no nested parentheses.
    private bool Branches(GoogleSqlQueryExpression query, List<(GoogleSqlSelectExpression, GoogleSqlSetOperationExpression?)> branches)
    {
        // A trailing ORDER BY or LIMIT belongs at the end of the entire chain. The parser
        // can retain it on a SELECT, a set or a closing parenthesis. Grouped arms start over.
        var pending = new Stack<(GoogleSqlQueryExpression, GoogleSqlSetOperationExpression?, bool)>();
        pending.Push((query, null, true));
        while (pending.TryPop(out var entry))
        {
            token.ThrowIfCancellationRequested();
            var (node, operation, allowTail) = entry;
            switch (node)
            {
                case GoogleSqlSelectExpression select when Flat(select):
                    if (!allowTail && (select.OrderByClause is not null || select.LimitClause is not null)) return false;
                    if (HasInvalidOperand(select)) return false;
                    branches.Add((select, operation));
                    break;
                case GoogleSqlParenthesizedQueryExpression parens:
                    if (!allowTail && (parens.OrderByClause is not null || parens.LimitClause is not null)) return false;
                    if (ordinals && parens.OrderByClause is not null) facts.Incomplete("unsupported");
                    pending.Push((parens.Inner, operation, true));
                    break;
                case GoogleSqlSetOperationExpression { ColumnMatchKeywords.Count: 0, ModifierKeyword: { } modifier } set:
                    if (!allowTail && (set.OrderByClause is not null || set.LimitClause is not null)) return false;
                    if (ordinals && set.OrderByClause is not null) facts.Incomplete("unsupported");
                    var op = set.OperatorKeyword.Text.ToLowerInvariant();
                    if (!modifier.IsKeyword("DISTINCT") && !(op == "union" && modifier.IsKeyword("ALL"))) return false;
                    if (set.Left is GoogleSqlSetOperationExpression left &&
                        (!left.OperatorKeyword.IsKeyword(op) || left.ModifierKeyword?.IsKeyword(modifier.Text) != true)) return false;
                    // A second tail on the same ungrouped arm would duplicate or reorder its clauses.
                    pending.Push((set.Right, set, allowTail && set.OrderByClause is null && set.LimitClause is null));
                    pending.Push((set.Left, operation, false));
                    break;
                default:
                    return false;
            }
        }
        return true;
    }

    // Output/target ids directly follow their scope. Extra trace operands and ordinal sites come afterwards.
    private bool Pair(string kind, int from, int to, int width)
    {
        for (var i = 1; i <= width; i++)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(new QueryHintEdge(kind, from + i, to + i, "syntax"))) return false;
        }
        return true;
    }

    private bool TraceProjection(List<(GoogleSqlExpressionNode Expression, int Id)> outputs, int scope,
        GoogleSqlTableReference? source, int? sourceId)
    {
        string? qualifier = null;
        if (source is not null)
        {
            if (TablePath(source.Name) is { } path &&
                (source.Alias is { } alias ? Identifier(alias.Alias) : path[^1]) is { } name)
            {
                qualifier = Key(name);
                if (sourceId is null)
                {
                    sourceId = next;
                    if (!facts.Add(new QueryHintItem(next++, "source", Span(source.Name), Scope: scope,
                        Name: new(path[^1], "syntax")))) return false;
                }
            }
            else facts.Incomplete("unsupported");
        }
        foreach (var (expression, id) in outputs)
        {
            token.ThrowIfCancellationRequested();
            if (!Trace(expression, scope, id, sourceId, qualifier)) return false;
        }
        return true;
    }

    // A simple operand is already an output. For a calculation keep each leaf's own span, never its type
    // arguments or the contents of subqueries. Source edges are syntax links within this projection only.
    private bool Trace(GoogleSqlExpressionNode expression, int scope, int output, int? source = null, string? qualifier = null)
    {
        // Publish only after proving every operand. A supported prefix is not a complete trace.
        var leaves = new List<(GoogleSqlExpressionNode Node, string? Name, bool Column)>();
        var pending = new Stack<GoogleSqlExpressionNode>();
        pending.Push(expression);
        while (pending.TryPop(out var current))
        {
            token.ThrowIfCancellationRequested();
            switch (current)
            {
                case GoogleSqlBinaryExpression binary:
                    if (leaves.Count + pending.Count + 2 > QueryHintBuilder.MaxItems)
                    {
                        facts.Incomplete("budget");
                        return true;
                    }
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
                case GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression or GoogleSqlIdentifierExpression or
                    GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression }:
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return true;
            }

            var name = OperandName(current);
            var column = current is GoogleSqlIdentifierExpression or GoogleSqlMemberAccessExpression;
            leaves.Add((current, name, column));
            if (source is null || !column) continue;
            if (name is null) { facts.Incomplete("unsupported"); return true; }
            if (current is GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression owner })
            {
                if (Identifier(owner.Identifier) is not { } prefix || Key(prefix) != qualifier)
                {
                    facts.Incomplete("unresolved");
                    return true;
                }
            }
            else if (Key(name) == qualifier || locals.ContainsKey(Key(name)))
            {
                facts.Incomplete("ambiguous");
                return true;
            }
        }
        foreach (var (node, name, column) in leaves)
        {
            token.ThrowIfCancellationRequested();
            var operand = output;
            if (!ReferenceEquals(node, expression))
            {
                operand = next++;
                if (!facts.Add(new QueryHintItem(operand, "expression", Span(node), Scope: scope,
                    Name: name is null ? null : new(name, "syntax"))) ||
                    !facts.Add(new QueryHintEdge("contributes", operand, output, "syntax"))) return false;
            }
            if (column && source is { } id && !facts.Add(new QueryHintEdge("contributes", id, operand, "syntax"))) return false;
        }
        return true;
    }

    private string Form(GoogleSqlExpressionNode expression, GoogleSqlTableReference? source, bool localSource)
    {
        while (expression is GoogleSqlParenthesizedExpression parens) expression = parens.Inner;
        return expression switch
        {
            GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression => "literal",
            GoogleSqlUnaryExpression { Operator.Kind: GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Plus,
                Operand: GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral } } => "literal",
            GoogleSqlCastExpression => "cast",
            GoogleSqlIdentifierExpression id when id.Identifier.IsKeyword("DEFAULT") => "expression",
            GoogleSqlIdentifierExpression id when Identifier(id.Identifier) is { } name =>
                !localSource && source is null && locals.ContainsKey(Key(name)) ? "local" : "column",
            GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression owner } member
                when Identifier(owner.Identifier) is not null && Identifier(member.Member) is not null => "column",
            _ => "expression"
        };
    }

    private static QueryHintSpan Span(GoogleSqlNode node) => new(node.Span.Start, node.Span.End);

    // The expression type never inherits a declared target's width, precision or scale.
    internal sealed record Value(string? Type, bool? Nullable, string Evidence = "inferred", string Reason = "unsupported");
    internal static readonly Value Unsupported = new(null, null);
    internal static readonly Value Unresolved = new(null, null, Reason: "unresolved");

    private Value Infer(GoogleSqlExpressionNode expression, GoogleSqlTableReference? source, int depth = 0)
    {
        token.ThrowIfCancellationRequested();
        if (depth >= 64) return new(null, null, Reason: "budget");
        switch (expression)
        {
            case GoogleSqlLiteralExpression { AdditionalTokens: null or { Count: 0 } } literal:
                return Literal(literal.Token);
            case GoogleSqlTypedLiteralExpression { Type: GoogleSqlSimpleTypeNode simple, AdditionalLiteralTokens: null or { Count: 0 } }
                when Scalar(simple.TypeName.Text) is "DATE" or "TIME" or "DATETIME" or "TIMESTAMP" or "NUMERIC" or "BIGNUMERIC" or "JSON":
                return new(Scalar(simple.TypeName.Text), false);
            case GoogleSqlUnaryExpression { Operator.Kind: GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Plus,
                Operand: GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral } number } unary:
                return Number(unary.Operator.Text + number.Token.Text);
            case GoogleSqlParenthesizedExpression parens:
                return Infer(parens.Inner, source, depth + 1);
            case GoogleSqlCastExpression { TargetType: GoogleSqlSimpleTypeNode { Parameters: null, Collate: null } target,
                FormatClause: null } cast when Scalar(target.TypeName.Text) is { } type:
                var nullable = cast.CastKeyword.IsKeyword("SAFE_CAST") ? true :
                    nullability ? Infer(cast.Expression, source, depth + 1).Nullable : null;
                return new(type, nullable, "syntax");
            case GoogleSqlIdentifierExpression id when id.Identifier.IsKeyword("DEFAULT"):
                return Unsupported;
            case GoogleSqlIdentifierExpression id when Identifier(id.Identifier) is { } name:
                if (source is not null) return catalog.Column(source, null, name);
                return locals.GetValueOrDefault(Key(name), Unresolved);
            case GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression owner } member
                when source is not null && Identifier(owner.Identifier) is { } qualifier && Identifier(member.Member) is { } column:
                return catalog.Column(source, qualifier, column);
            default:
                return Unsupported;
        }
    }

    private static Value Literal(GoogleSqlToken literal) => literal.Kind switch
    {
        GoogleSqlTokenKind.NumberLiteral => Number(literal.Text),
        GoogleSqlTokenKind.StringLiteral => new(literal.IsBytesString ? "BYTES" : "STRING", false),
        _ when literal.IsKeyword("NULL") => new(null, true),
        _ when literal.IsKeyword("TRUE") || literal.IsKeyword("FALSE") => new("BOOL", false),
        _ => Unsupported
    };

    private static Value Number(string text)
    {
        if (text.AsSpan().IndexOfAny('.', 'e', 'E') >= 0)
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n)
                ? new("FLOAT64", false) : Unsupported;
        return long.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out _) ? new("INT64", false) : Unsupported;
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
    internal static string? Identifier(GoogleSqlToken token)
    {
        // The parser also represents a niladic CURRENT_* call as an identifier expression.
        if (token.Role == GoogleSqlTokenRole.FunctionName) return null;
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
