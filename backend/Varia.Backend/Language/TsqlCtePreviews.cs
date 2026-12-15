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
