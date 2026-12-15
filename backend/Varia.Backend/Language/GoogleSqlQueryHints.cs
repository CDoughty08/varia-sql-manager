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
    private readonly bool inserts = request.Families.Contains("insertTarget");
    private readonly bool sets = request.Families.Contains("setMapping");
    private readonly bool trace = request.Families.Contains("trace");
    private readonly Dictionary<string, Value> locals = new(StringComparer.Ordinal);
    private int next;

    internal static void Bind(QueryHintRequest request, BigQueryLookup? lookup, QueryHintBuilder facts,
        CancellationToken token, Func<GoogleSqlHintContext> readContext, Func<DatabaseIndex, bool> current)
    {
        var catalog = new GoogleSqlHintCatalog(lookup, readContext, current, facts, token);
        var owner = new GoogleSqlQueryHints(request, catalog, facts, token);
        owner.Analyze();
        owner.Publish();
        catalog.CheckContext();
    }

    private void Analyze()
    {
        token.ThrowIfCancellationRequested();
        if (request.Families.Any(f => f is not ("outputType" or "nullability" or "ordinal" or "insertTarget" or "setMapping" or "trace" or "lineage" or "narrowing" or "implicitConversion")))
            facts.Incomplete("unsupported");
        if (!Evaluate && !ordinals && !inserts && !sets && !Follow) return;
        var (script, stats) = GoogleSqlParser.ParseWithStats(request.Text, new(MaxNestingDepth: 64, ExtendedSetMatching: sets || Follow || inserts || Evaluate));
        token.ThrowIfCancellationRequested();
        if (stats.BudgetExhausted || script.HasErrors || script.HasUnparsedStatements)
        {
            var limit = stats.BudgetExhausted || script.Diagnostics.Any(d => d.Code is
                GoogleSqlDiagnosticCode.InputTooLong or GoogleSqlDiagnosticCode.NestingDepthExceeded);
            facts.Incomplete(limit ? "budget" : "unsupported");
            return;
        }

        // SET can change the job's default dataset for the entire script, including preceding statements.
        // Only explicit, unconditional temporary DDL belongs in the lexical environment.
        if (script.Statements.Any(s => s is not (GoogleSqlEmptyStatement or GoogleSqlDeclareStatement or
            GoogleSqlQueryStatement or GoogleSqlInsertStatement) && !(BindSources && s is GoogleSqlCreateStatement or GoogleSqlUtilityStatement)))
        {
            facts.Incomplete("unsupported");
            return;
        }
        var declarations = true;
        foreach (var statement in script.Statements)
        {
            token.ThrowIfCancellationRequested();
            if (request.Focus is { } selection && selection.End <= statement.Span.Start) break;
            switch (statement)
            {
                case GoogleSqlEmptyStatement: break;
                case GoogleSqlDeclareStatement declaration when declarations:
                    if (!Declare(declaration)) return;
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
                case GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression select } query when Flat(select):
                    declarations = false;
                    if ((types || nullability || Conversions || ordinals || Follow) && !Project(select, Span(query), null, null, null, out _)) return;
                    break;
                case GoogleSqlQueryStatement query when sets || BindSources:
                    declarations = false;
                    if (!MapSelect(query.Query, Span(query))) return;
                    break;
                case GoogleSqlInsertStatement insert when inserts || sets || Follow || Conversions:
                    declarations = false;
                    if (!Insert(insert)) return;
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return;
            }
            // INSERT ... SELECT may itself read from the old shape. Invalidate provenance only
            // after binding its input, including when focus skips over the write statement.
            if (BindSources && temporary.Count != 0 && statement is GoogleSqlInsertStatement write)
            {
                if (TablePath(write.Target) is not { } path) { facts.Incomplete("unsupported"); return; }
                if (TempPath(path) && temporary.GetValueOrDefault(Key(path[^1])) is { } temp) temp.Written = true;
            }
        }
    }

    private bool Declare(GoogleSqlDeclareStatement declaration)
    {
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

    private bool SimpleProjection(GoogleSqlSelectExpression select) =>
        select is { AsModifier: null, HavingClause: null, QualifyClause: null, WindowClause: null } &&
        (select.GroupByClause is null || (ordinals || BindSources) && SimpleGrouping(select.GroupByClause));

    private bool Flat(GoogleSqlSelectExpression select) => SimpleProjection(select) &&
        select.FromClause?.Source is null or GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null };

    private static bool Star(GoogleSqlSelectItem item) => item is not GoogleSqlExpressionSelectItem output || Star(output.Expression);

    private static bool Star(GoogleSqlExpressionNode expression)
    {
        while (expression is GoogleSqlParenthesizedExpression parens) expression = parens.Inner;
        return expression is GoogleSqlStarExpression or GoogleSqlMemberAccessExpression { Member.Kind: GoogleSqlTokenKind.Star };
    }

    private bool Project(GoogleSqlSelectExpression select, QueryHintSpan span, int? parent, string? operation,
        Definition? definition, out int start)
    {
        start = 0;
        var scope = next++;
        if (!span.Valid(request.Text)) return Reject("unsupported");
        if (!Add(new QueryHintItem(scope, "scope", span, Parent: parent,
            ReturnsRows: parent is null && definition is null ? true : null, SetOperator: operation,
            DeclarationKind: definition?.Kind, Declaration: definition?.Name, Identifier: definition?.Identifier))) return false;
        if (definition is not null) definition.Scope = scope;
        List<Relation> sources = [];
        if ((BindSources || ctes.Count > 0) && !ReadSources(select.FromClause?.Source, scope, sources)) return false;
        if (Conversions && select.WhereClause is { } where)
            Infer(where.Predicate, sources, scope, context: "predicate");
        List<int>? outputs = ordinals ? [] : null;
        int? ordinal = 1;
        start = next;
        for (var i = 0; i < sources.Count; i++) sources[i].Id = start + select.Items.Count + i;
        foreach (var item in select.Items)
        {
            token.ThrowIfCancellationRequested();
            var slot = item switch
            {
                GoogleSqlStarSelectItem star => new QueryHintSpan(star.Qualifier?.Span.Start ?? star.StarToken.Start, star.StarToken.End),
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
                if (!Add(new QueryHintItem(next++, "star", slot, Scope: scope))) return false;
                ordinal = null;
                continue;
            }

            var output = (GoogleSqlExpressionSelectItem)item;
            if (ordinal.HasValue) outputs?.Add(next);
            definition?.Add(output.Alias is { } alias ? Identifier(alias.Alias) : OperandName(output.Expression), next);
            if (!Output(output.Expression, scope, ordinal++, sources, output.Alias?.Alias,
                Follow ? Resolve(output.Expression, sources) : null, select.FromClause is not null)) return false;
        }
        if (Follow)
        {
            foreach (var input in sources)
            {
                if (!Add(new QueryHintItem(next++, "source", input.Span, Scope: scope,
                    Name: input.Path.Length > 0 ? new(input.Path[^1], "syntax") : null,
                    DefinitionId: input.Definition is { Kind: not null } local ? local.Scope : null, Usage: "read"))) return false;
            }
            for (var i = 0; i < select.Items.Count; i++)
            {
                token.ThrowIfCancellationRequested();
                if (select.Items[i] is GoogleSqlExpressionSelectItem item && !Star(item) &&
                    !Trace(item.Expression, scope, start + i, sources)) return false;
            }
        }
        if (outputs is not { } prefix) return true;
        if (select.GroupByClause is { } group)
            foreach (var item in group.Items)
                if (item is GoogleSqlGroupByExpressionItem part && !Reference(part.Expression, "groupBy")) return false;
        if (select.OrderByClause is { } order)
        {
            // The parser also puts a set-wide ORDER BY on its final SELECT. Do not bind it to a branch.
            if (operation is not null) facts.Incomplete("unsupported");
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
            return Add(new QueryHintItem(next++, "ordinal", site, Scope: scope, Output: prefix[position - 1], Clause: clause));
        }
    }

    private bool Output(GoogleSqlExpressionNode expression, int scope, int? ordinal, List<Relation> sources,
        GoogleSqlToken? alias = null, Origin? origin = null, bool hasFrom = false)
    {
        var slot = Span(expression);
        var name = alias is not null ? Identifier(alias) : OperandName(expression);
        if (alias is not null && name is null) facts.Incomplete("unsupported");
        int? aliasEnd = alias is { } trailing && trailing.Start >= slot.End && trailing.End > slot.End &&
            new QueryHintSpan(trailing.Start, trailing.End).Valid(request.Text) ? trailing.End : null;
        var value = Evaluate ? Infer(expression, sources, scope) : Unsupported;
        // A CTE or CREATE TEMP TABLE AS SELECT receives the expression type, without its source's limits.
        values[next] = value.Type is null ? value : value with { Target = new(value.Type) };
        if (types && value.Type is null || nullability && value.Nullable is null ||
            Conversions && value.Type is null && !value.UntypedNull) facts.Incomplete(value.Reason);
        var form = Form(expression, hasFrom);
        return Add(new QueryHintItem(next++, "output", slot, Scope: scope, Ordinal: ordinal,
            Name: name is null ? null : new(name, "syntax"),
            Type: types && value.Type is not null ? new(Display(value), value.Evidence) : null,
            Nullable: nullability && value.Nullable is { } nullable
                ? new(nullable, value.Extended || value.Evidence != "index" ? "inferred" : "index") : null,
            NullExtended: nullability && value.Extended && form == "column" ? true : null,
            Computation: form == "expression" ? value.Computation : null,
            Form: form, AliasEnd: aliasEnd, Origin: origin?.Path,
            Qualifier: origin?.Input.Alias, Relation: origin?.Input.Id,
            SourceFree: Follow && form is "literal" or "local" ? true : null));
    }

    private static string? OperandName(GoogleSqlExpressionNode expression) => expression switch
    {
        GoogleSqlIdentifierExpression column when !column.Identifier.IsKeyword("DEFAULT") => Identifier(column.Identifier),
        GoogleSqlMemberAccessExpression member => Identifier(member.Member),
        _ => null
    };

    private bool Insert(GoogleSqlInsertStatement insert)
    {
        if (insert.Columns.Count == 0 || insert.Columns[^1].TrailingComma is not null)
        {
            facts.Incomplete("unsupported");
            return true;
        }
        if (insert.SourceQuery is { } query) return MapSelect(query, Span(insert), insert);
        if (!inserts && !Follow && !Conversions) return true;
        if (insert.ValuesRows.Count == 0 || insert.ValuesRows.Any(r => r.Values.Count == 0 ||
            r.Values[^1].TrailingComma is not null || r.Values.Any(v => Star(v.Expression))))
        {
            facts.Incomplete("unsupported");
            return true;
        }
        var root = next;
        if (!Targets(insert)) return false;
        var width = insert.Columns.Count;
        var matches = insert.ValuesRows.All(row => row.Values.Count == width);
        if (!matches) facts.Incomplete("unsupported");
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
    }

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
        if (!Add(new QueryHintItem(root, "scope", Span(insert), Destination: path))) return false;
        foreach (var column in insert.Columns)
        {
            token.ThrowIfCancellationRequested();
            var id = column.Identifier;
            var target = Conversions || types || inserts ? Target(insert.Target, path, Identifier(id)!) : Unsupported;
            var label = target.Target ?? (target.Type is not null ? Display(target) : null);
            values[next] = target;
            if (!Add(new QueryHintItem(next, "target", new(id.Start, id.End), Scope: root, Ordinal: next - root,
                Name: new(Identifier(id), "syntax"), Type: (types || inserts) && label is not null ? new(label, target.Evidence) : null))) return false;
            next++;
        }
        return TempWrite(insert, root, path);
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
                case GoogleSqlFunctionCallExpression { HavingExtreme: null, InCallOrderBy: null, InCallLimit: null, OverClause: null } call:
                    if (call.Arguments.Count > QueryHintBuilder.MaxItems) return Reject("budget");
                    for (var i = call.Arguments.Count - 1; i >= 0; i--) pending.Push(call.Arguments[i].Expression);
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
                if (sources is { Count: > 0 } || OperandName(current) is not { } local || !locals.ContainsKey(Key(local)))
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

    private string Form(GoogleSqlExpressionNode expression, bool hasFrom)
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
                !hasFrom && locals.ContainsKey(Key(name)) ? "local" : "column",
            GoogleSqlMemberAccessExpression member when Identifier(member.Member) is not null && IsPath(member) => "column",
            _ => "expression"
        };
    }

    private static QueryHintSpan Span(GoogleSqlNode node) => new(node.Span.Start, node.Span.End);

    // The expression type never inherits a declared target's width, precision or scale.
    internal sealed record Value(string? Type, bool? Nullable, string Evidence = "inferred", string Reason = "unsupported",
        QueryHintType? Target = null, Value? Element = null, Dictionary<string, Value>? Fields = null,
        bool UntypedNull = false, string? LiteralKind = null, string? Computation = null, bool Extended = false, bool Column = false);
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
    internal static string? Identifier(GoogleSqlToken token)
    {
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
