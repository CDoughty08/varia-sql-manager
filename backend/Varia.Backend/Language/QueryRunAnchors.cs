using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

// These are candidate positions only. An execution needs a new execute-mode resolution and
// safety classification of the entire executable text and a matching owned session.
internal sealed record QueryRunAnchor(QueryHintSpan Span, string Kind, bool VerifiedRead);

internal static class QueryRunAnchors
{
    internal const int Limit = 100;

    internal static void Plan(QueryHintBuilder facts, TSqlScript script, CancellationToken token)
    {
        // A database or SET change persists past GO. Never infer the state of an omitted batch.
        if (script.Batches is not [var batch]) return;
        foreach (var statement in batch.Statements)
        {
            token.ThrowIfCancellationRequested();
            var kind = statement switch
            {
                SelectStatement { Into: null } => "select",
                InsertStatement => "insert",
                UpdateStatement => "update",
                DeleteStatement => "delete",
                MergeStatement => "merge",
                _ => null
            };
            if (kind is null) return;
            var start = statement.StartOffset;
            var read = statement is SelectStatement { WithCtesAndXmlNamespaces: null, On: null,
                QueryExpression: QuerySpecification { FromClause: null, WhereClause: null, HavingClause: null,
                    GroupByClause: null, TopRowFilter: null, OrderByClause: null, ForClause: null, OffsetClause: null } query } select &&
                select.OptimizerHints.Count == 0 && query.SelectElements.Count > 0 &&
                query.SelectElements.All(e => e is SelectScalarExpression column && Scalar(column.Expression, 0));
            if (!facts.RunAnchor(new(new(start, start + statement.FragmentLength), kind, read))) return;
        }
    }

    // Dependency-free scalar reads are provable without making catalog calls. A user-defined
    // function, remote source or view can never become a read just because the consumer is SELECT.
    private static bool Scalar(ScalarExpression node, int depth) => depth < 32 && node switch
    {
        IntegerLiteral or NumericLiteral or RealLiteral or StringLiteral or NullLiteral or BinaryLiteral => true,
        BinaryExpression binary => Scalar(binary.FirstExpression, depth + 1) && Scalar(binary.SecondExpression, depth + 1),
        UnaryExpression unary => Scalar(unary.Expression, depth + 1),
        ParenthesisExpression inner => Scalar(inner.Expression, depth + 1),
        _ => false
    };

    internal static void Plan(QueryHintBuilder facts, IReadOnlyList<GoogleSqlStatementNode> statements, CancellationToken token)
    {
        foreach (var statement in statements)
        {
            token.ThrowIfCancellationRequested();
            if (statement is GoogleSqlEmptyStatement) continue;
            var kind = statement switch
            {
                GoogleSqlQueryStatement => "select",
                GoogleSqlInsertStatement => "insert",
                GoogleSqlUpdateStatement => "update",
                GoogleSqlDeleteStatement => "delete",
                GoogleSqlMergeStatement => "merge",
                _ => null
            };
            if (kind is null) return;
            var read = statement is GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression
                { FromClause: null, WhereClause: null, GroupByClause: null, HavingClause: null, QualifyClause: null,
                    WindowClause: null, OrderByClause: null, LimitClause: null } select } &&
                select.Items.Count > 0 && select.Items.All(i => i is GoogleSqlExpressionSelectItem c && Scalar(c.Expression, 0));
            if (!facts.RunAnchor(new(new(statement.Span.Start, statement.Span.End), kind, read))) return;
        }
    }

    private static bool Scalar(GoogleSqlExpressionNode node, int depth) => depth < 32 && node switch
    {
        GoogleSqlLiteralExpression => true,
        GoogleSqlIdentifierExpression { Identifier.Kind: GoogleSqlTokenKind.Parameter or GoogleSqlTokenKind.PositionalParameter } => true,
        GoogleSqlBinaryExpression binary => Scalar(binary.Left, depth + 1) && Scalar(binary.Right, depth + 1),
        GoogleSqlUnaryExpression unary => Scalar(unary.Operand, depth + 1),
        GoogleSqlParenthesizedExpression inner => Scalar(inner.Inner, depth + 1),
        _ => false
    };
}
