using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.MultiQuery;

namespace Varia.Backend.Language;

internal static partial class QueryCtePreviews
{
    internal static void Plan(QueryHintRequest request, TSqlScript script, QueryHintBuilder facts, CancellationToken token)
    {
        var isolated = request.Context is { ConnectionId: not null, Database: not null } &&
            script.Batches is [{ Statements.Count: 1 }] &&
            !script.ScriptTokenStream.Any(t => t.TokenType == TSqlTokenType.Go) && Isolated(request.Text);
        foreach (var batch in script.Batches)
        foreach (var statement in batch.Statements)
        {
            token.ThrowIfCancellationRequested();
            if (statement is not (SelectStatement { Into: null } or InsertStatement or DeleteStatement or UpdateStatement or MergeStatement) ||
                statement is not StatementWithCtesAndXmlNamespaces { WithCtesAndXmlNamespaces: { } clause } ||
                !Eligible(request, Span(statement))) continue;
            if (clause.CommonTableExpressions.Count > MaxDefinitions) { facts.Incomplete("budget"); continue; }
            foreach (var anchor in TsqlAnchors(request.Text, Span(statement), clause, isolated, token))
                if (!facts.Preview(anchor)) return;
        }
    }

    private static QueryHintSpan Span(TSqlFragment node) => new(node.StartOffset, node.StartOffset + node.FragmentLength);

    private static IEnumerable<QueryCteAnchor> TsqlAnchors(string text, QueryHintSpan statement,
        WithCtesAndXmlNamespaces clause, bool isolated, CancellationToken token)
    {
        var ctes = clause.CommonTableExpressions;
        if (ctes.Count is 0 or > MaxDefinitions || clause.XmlNamespaces is not null || clause.ChangeTrackingContext is not null ||
            ctes.Any(c => c.ExpressionName.QuoteType == QuoteType.DoubleQuote)) yield break;
        var definitions = ctes.Select(c => new Definition(c.ExpressionName.Value, Span(c.ExpressionName), Span(c))).ToArray();
        var chain = new Chain(definitions);
        if (!chain.Register(text, statement)) yield break;
        for (var i = 0; i < definitions.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            var d = definitions[i];
            if (d.Span.End - d.Span.Start > MaxCharacters || ReadOnlySqlValidator.InspectSubtree(ctes[i].QueryExpression, 1).Count > 0)
            {
                d.Valid = false;
                continue;
            }
            ctes[i].Accept(new TsqlDependencies(chain, d, i, token));
            if (isolated && d.Valid && d.Verified)
            {
                d.Output = TsqlOutput(ctes[i].QueryExpression, ctes[i].Columns, chain, token, 0);
                d.Verified = d.Output is { Named: true };
            }
            if (chain.Anchor(i, statement, isolated) is { } anchor) yield return anchor;
        }
    }

    // Traverse *all* nested queries, even when a scalar expression restricts this definition to inspection.
    // Only a positive allowlist may establish a closed read. No lookup of views, synonyms or function bodies.
    private sealed class TsqlDependencies(Chain chain, Definition definition, int at, CancellationToken token) : TSqlFragmentVisitor
    {
        public override void Visit(TSqlFragment node)
        {
            token.ThrowIfCancellationRequested();
            switch (node)
            {
                case NamedTableReference table:
                    var name = table.SchemaObject;
                    if (name.ServerIdentifier is not null || name.BaseIdentifier.Value.StartsWith('#')) definition.Valid = false;
                    else if (name.Identifiers.Count != 1) definition.Verified = false;
                    else chain.Source(at, name.BaseIdentifier.Value);
                    break;
                case QueryDerivedTable or QualifiedJoin or UnqualifiedJoin or JoinParenthesisTableReference:
                    break;
                case VariableReference or GlobalVariableExpression or TableReference or TableHint or
                    Identifier { QuoteType: QuoteType.DoubleQuote } or WithCtesAndXmlNamespaces:
                    definition.Valid = false;
                    break;
                case CommonTableExpression or QuerySpecification or SelectScalarExpression or SelectStarExpression or
                    ColumnReferenceExpression { ColumnType: ColumnType.Regular } or Identifier or IdentifierOrValueExpression or
                    MultiPartIdentifier or FromClause or ScalarSubquery or BinaryQueryExpression or QueryParenthesisExpression or
                    WhereClause or BooleanComparisonExpression or BooleanParenthesisExpression or BooleanBinaryExpression or
                    BooleanNotExpression or BooleanIsNullExpression or ExistsPredicate or IntegerLiteral or NumericLiteral or
                    RealLiteral or StringLiteral or NullLiteral or BinaryLiteral or UnaryExpression or BinaryExpression or
                    ParenthesisExpression:
                    break;
                default:
                    definition.Verified = false;
                    break;
            }
        }
    }

    // Only a single local input has unambiguous resolution here. Keep joins, set operations,
    // correlations and unsupported output shapes available for inspection without execution.
    private static LocalColumns? TsqlOutput(QueryExpression expression, IList<Identifier>? renamed,
        Chain chain, CancellationToken token, int depth)
    {
        token.ThrowIfCancellationRequested();
        if (depth > MaxDefinitions || expression is not QuerySpecification query) return null;
        LocalColumns? source = null;
        string? qualifier = null;
        switch (query.FromClause?.TableReferences)
        {
            case null: break;
            case [NamedTableReference table]:
                var name = table.SchemaObject.BaseIdentifier.Value;
                source = chain.Local(name);
                qualifier = table.Alias?.Value ?? name;
                break;
            case [QueryDerivedTable { Alias: { } alias } derived]:
                source = TsqlOutput(derived.QueryExpression, derived.Columns, chain, token, depth + 1);
                qualifier = alias.Value;
                break;
            default: return null;
        }
        if (query.FromClause is not null && source is not { Named: true }) return null;
        var binding = new TsqlBindings(source, qualifier, chain, token, depth);
        var result = new LocalColumns();
        foreach (var item in query.SelectElements)
        {
            token.ThrowIfCancellationRequested();
            if (item is SelectStarExpression star)
            {
                if (star.Qualifier is not null && (star.Qualifier.Identifiers is not [var q] || q.Value != qualifier) ||
                    !result.Expand(source)) return null;
                continue;
            }
            if (item is not SelectScalarExpression scalar) return null;
            scalar.Expression.Accept(binding);
            var outputName = scalar.ColumnName?.Value ??
                (scalar.Expression is ColumnReferenceExpression { ColumnType: ColumnType.Regular, Collation: null } column
                    ? column.MultiPartIdentifier?.Identifiers.LastOrDefault()?.Value : null);
            if (!binding.Valid || !result.Add(outputName)) return null;
        }
        query.WhereClause?.Accept(binding);
        if (!binding.Valid || result.Width == 0) return null;
        if (renamed is not { Count: > 0 }) return result;
        if (renamed.Count != result.Width) return null;
        var output = new LocalColumns();
        foreach (var field in renamed)
            if (!output.Add(field.Value)) return null;
        return output;
    }

    private sealed class TsqlBindings(LocalColumns? source, string? qualifier, Chain chain,
        CancellationToken token, int depth) : TSqlFragmentVisitor
    {
        internal bool Valid = true;
        public override void ExplicitVisit(ColumnReferenceExpression node)
        {
            token.ThrowIfCancellationRequested();
            Valid &= node.MultiPartIdentifier?.Identifiers switch
            {
                [var name] => source?.Contains(name.Value) == true,
                [var q, var name] => q.Value == qualifier && source?.Contains(name.Value) == true,
                _ => false
            };
        }

        public override void ExplicitVisit(ScalarSubquery node) =>
            Valid &= TsqlOutput(node.QueryExpression, null, chain, token, depth + 1) is { Width: 1 };
    }

    private static bool VerifyTsql(string sql, int rows, CancellationToken token)
    {
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        var tokens = parser.GetTokenStream(new StringReader(sql), out var lexErrors);
        token.ThrowIfCancellationRequested();
        if (lexErrors.Count != 0 || !TsqlDiagnosticService.BoundedDiagnosticSyntax(tokens) ||
            parser.Parse(tokens, out var errors) is not TSqlScript { Batches: [{ Statements: [
                SelectStatement { Into: null, WithCtesAndXmlNamespaces: { } clause,
                    QueryExpression: QuerySpecification { TopRowFilter: not null } } select] }] } || errors.Count != 0)
            return false;
        var candidate = TsqlAnchors(sql, Span(select), clause, true, token).LastOrDefault();
        return Matches(sql, candidate, rows, bigQuery: false);
    }
}
