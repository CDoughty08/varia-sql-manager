using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal static partial class QueryCtePreviews
{
    internal static void Plan(QueryHintRequest request, IReadOnlyList<GoogleSqlStatementNode> statements,
        QueryHintBuilder facts, CancellationToken token)
    {
        var isolated = request.Context is { ConnectionId: not null, Project: not null } &&
            statements.Count == 1 && Isolated(request.Text);
        foreach (var statement in statements)
        {
            token.ThrowIfCancellationRequested();
            var query = statement switch
            {
                GoogleSqlQueryStatement select => select.Query,
                GoogleSqlInsertStatement insert => insert.SourceQuery,
                _ => null
            };
            if (query is not GoogleSqlWithQueryExpression { WithClause: var clause }) continue;
            var span = new QueryHintSpan(statement.Span.Start, statement.Span.End);
            if (!Eligible(request, span)) continue;
            if (clause.Ctes.Count > MaxDefinitions) { facts.Incomplete("budget"); continue; }
            foreach (var anchor in GoogleSqlAnchors(request.Text, span, clause, isolated, token))
                if (!facts.Preview(anchor)) return;
        }
    }

    private static IEnumerable<QueryCteAnchor> GoogleSqlAnchors(string text, QueryHintSpan statement,
        GoogleSqlWithClause clause, bool isolated, CancellationToken token)
    {
        if (clause.RecursiveKeyword is not null || clause.Ctes.Count is 0 or > MaxDefinitions) yield break;
        // A GoogleSQL CTE node owns its trailing comma, which must never become part of a projection slice.
        var definitions = clause.Ctes.Select(c => new Definition(GoogleSqlQueryHints.Identifier(c.Name) ?? "",
            new(c.Name.Start, c.Name.End), new(c.Name.Start, c.CloseParen.End))).ToArray();
        var chain = new Chain(definitions);
        if (!chain.Register(text, statement)) yield break;
        for (var i = 0; i < definitions.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            var d = definitions[i];
            if (d.Span.End - d.Span.Start > MaxCharacters) { d.Valid = false; continue; }
            GoogleSqlDependencies(clause.Ctes[i].Query, chain, d, i, token);
            if (chain.Anchor(i, statement, isolated) is { } anchor) yield return anchor;
        }
    }

    private static void GoogleSqlDependencies(GoogleSqlNode root, Chain chain, Definition definition,
        int at, CancellationToken token)
    {
        var pending = new Stack<object>();
        var children = new List<object>();
        pending.Push(root);
        while (pending.TryPop(out var child))
        {
            token.ThrowIfCancellationRequested();
            switch (child)
            {
                case GoogleSqlTableReference table:
                    if (table.Name.Segments is [{ Tokens: [var first] }])
                    {
                        var name = GoogleSqlQueryHints.Identifier(first);
                        if (name is null || name.StartsWith("_SESSION.", StringComparison.OrdinalIgnoreCase))
                        { definition.Valid = false; return; }
                        chain.Source(at, name);
                    }
                    else if (table.Name.Segments[0].Tokens[0].Text.Trim('`').Equals("_SESSION", StringComparison.OrdinalIgnoreCase))
                    { definition.Valid = false; return; }
                    else definition.Verified = false;
                    break;
                case GoogleSqlWithQueryExpression or GoogleSqlTableFunctionExpression or GoogleSqlPipeQueryExpression or
                    GoogleSqlToken { Kind: GoogleSqlTokenKind.Parameter or GoogleSqlTokenKind.PositionalParameter or
                        GoogleSqlTokenKind.SystemVariable or GoogleSqlTokenKind.UnparsedBlock or GoogleSqlTokenKind.Unknown }:
                    definition.Valid = false;
                    return;
                case GoogleSqlToken or GoogleSqlSelectExpression or GoogleSqlExpressionSelectItem or GoogleSqlStarSelectItem or
                    GoogleSqlIdentifierExpression or GoogleSqlMemberAccessExpression or GoogleSqlAliasClause or
                    GoogleSqlLiteralExpression or GoogleSqlBinaryExpression or GoogleSqlUnaryExpression or
                    GoogleSqlParenthesizedExpression or GoogleSqlWhereClause or GoogleSqlFromClause or
                    GoogleSqlSubqueryExpression or GoogleSqlExistsExpression or GoogleSqlSubqueryTableExpression or
                    GoogleSqlNameNode or GoogleSqlNameSegment or GoogleSqlParenthesizedQueryExpression or
                    GoogleSqlSetOperationExpression or GoogleSqlJoinTableExpression or GoogleSqlOnJoinCondition:
                    break;
                default:
                    definition.Verified = false;
                    break;
            }
            if (child is not GoogleSqlNode node) continue;
            children.Clear();
            node.CollectChildren(children);
            foreach (var item in children) pending.Push(item);
        }
    }

    private static bool VerifyGoogleSql(string sql, int rows, CancellationToken token)
    {
        var (script, stats) = GoogleSqlParser.ParseWithStats(sql, new(MaxNestingDepth: 64));
        token.ThrowIfCancellationRequested();
        if (stats.BudgetExhausted || script.HasErrors || script.HasUnparsedStatements ||
            script.Statements is not [GoogleSqlQueryStatement { Query: GoogleSqlWithQueryExpression
                { WithClause: var clause, Body: GoogleSqlSelectExpression { LimitClause: { Offset: null } } } } select])
            return false;
        var candidate = GoogleSqlAnchors(sql, new(select.Span.Start, select.Span.End), clause, true, token).LastOrDefault();
        return Matches(sql, candidate, rows, bigQuery: true);
    }
}
