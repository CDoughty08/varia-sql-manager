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
        if (request.Families.Any(f => f is not ("outputType" or "nullability" or "ordinal") && !QueryHintRequest.IsStar(f)))
            facts.Incomplete("unsupported");
        if (!types && !nullability && !ordinals && !stars) return;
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
        if (script.Statements.Any(s => s is not (GoogleSqlEmptyStatement or GoogleSqlDeclareStatement or GoogleSqlQueryStatement)))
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
                case GoogleSqlQueryStatement other when request.Focus is { } focus &&
                    (focus.End <= other.Span.Start || focus.Start >= other.Span.End):
                    declarations = false;
                    break;
                case GoogleSqlQueryStatement local when stars && LocalSources(local.Query, out var body, out var inputs):
                    declarations = false;
                    if (!Project(local, body, inputs)) return;
                    break;
                case GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression select } query
                    when select is { AsModifier: null, HavingClause: null, QualifyClause: null, WindowClause: null }
                    && (select.GroupByClause is null || SimpleGrouping(select.GroupByClause))
                    && select.FromClause?.Source is null or GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null }:
                    declarations = false;
                    // Skip the unsupported grouped facets without hiding later projections when ordinals are off.
                    if (select.GroupByClause is not null && !ordinals) facts.Incomplete("unsupported");
                    else if (!Project(query, select)) return;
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

    private bool Project(GoogleSqlQueryStatement query, GoogleSqlSelectExpression select, List<StarInput>? inputs = null)
    {
        if (!types && !nullability && !ordinals && !select.Items.Any(item => item is GoogleSqlStarSelectItem)) return true;
        var scope = next++;
        var span = Span(query);
        if (!span.Valid(request.Text)) { facts.Incomplete("unsupported"); return false; }
        if (!facts.Add(new QueryHintItem(scope, "scope", span, ReturnsRows: true))) return false;
        // A simple grouping clause still has addressable output positions. Do not infer grouped type
        // or nullability from the input row. Keep only the proven prefix for GROUP BY and ORDER BY.
        var infer = (types || nullability) && select.GroupByClause is null && inputs is null;
        List<int>? outputs = ordinals ? [] : null;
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
            if (item is not GoogleSqlExpressionSelectItem output ||
                output.Expression is GoogleSqlStarExpression or GoogleSqlMemberAccessExpression { Member.Kind: GoogleSqlTokenKind.Star })
            {
                if (!AddStar(item, scope, slot, inputs)) return false;
                ordinal = null;
                continue;
            }

            var name = OutputName(output);
            if (output.Alias is not null && name is null) facts.Incomplete("unsupported");
            int? aliasEnd = output.Alias?.Alias is { } trailing && trailing.Start >= slot.End && trailing.End > slot.End &&
                trailing.End <= span.End && new QueryHintSpan(trailing.Start, trailing.End).Valid(request.Text) ? trailing.End : null;
            var value = infer ? Infer(output.Expression, source) : Unsupported;
            if (types && value.Type is null || nullability && value.Nullable is null) facts.Incomplete(value.Reason);
            if (ordinal.HasValue) outputs?.Add(next);
            if (!facts.Add(new QueryHintItem(next++, "output", slot, Scope: scope, Ordinal: ordinal++,
                Name: name is null ? null : new(name, "syntax"),
                Type: types && value.Type is { } type ? new(new(type), value.Evidence) : null,
                Nullable: nullability && value.Nullable is { } nullable ? new(nullable, "inferred") : null,
                Form: Form(output.Expression, source, inputs is not null), AliasEnd: aliasEnd))) return false;
        }
        if (outputs is not { } prefix) return true;
        if (select.GroupByClause is { } group)
            foreach (var item in group.Items)
                if (item is GoogleSqlGroupByExpressionItem part && !Reference(part.Expression, "groupBy")) return false;
        if (select.OrderByClause is { } order)
            foreach (var item in order.Items)
                if (!Reference(item.Expression, "orderBy")) return false;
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

    private static string? OutputName(GoogleSqlExpressionSelectItem output) =>
        output.Alias is { } alias ? Identifier(alias.Alias) : output.Expression switch
        {
            GoogleSqlIdentifierExpression column => Identifier(column.Identifier),
            GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression } member => Identifier(member.Member),
            _ => null
        };

    private string Form(GoogleSqlExpressionNode expression, GoogleSqlTableReference? source, bool localSource)
    {
        while (expression is GoogleSqlParenthesizedExpression parens) expression = parens.Inner;
        return expression switch
        {
            GoogleSqlLiteralExpression or GoogleSqlTypedLiteralExpression => "literal",
            GoogleSqlUnaryExpression { Operator.Kind: GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Plus,
                Operand: GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral } } => "literal",
            GoogleSqlCastExpression => "cast",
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
