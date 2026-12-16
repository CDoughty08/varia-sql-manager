using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private HashSet<QueryHintSpan>? completedReferences;
    // A provisional scope may still be discarded and its ID reused.
    private readonly HashSet<int> inspectedColumns = [];

    // Verify coverage outside the projections, too. A subquery in a predicate
    // can consume a CTE even when the outer query has no FROM clause.
    private bool InspectStatement(GoogleSqlStatementNode statement, int root, HashSet<QueryHintSpan>? references)
    {
        var children = new List<object>();
        var pending = new Stack<GoogleSqlNode>();
        pending.Push(statement);
        while (pending.TryPop(out var node))
        {
            token.ThrowIfCancellationRequested();
            switch (node)
            {
                case GoogleSqlTableReference table:
                    references?.Add(Span(table.Name));
                    break;
                case GoogleSqlInsertStatement insert:
                    references?.Add(Span(insert.Target));
                    break;
                case GoogleSqlFunctionCallExpression function when request.Objects && next > root:
                    if (!Routine(function.Name, root)) return false;
                    break;
            }
            // Predicate subqueries can have many more sources than the published graph.
            if (references?.Count > QueryHintBuilder.MaxItems) return Reject("budget");
            children.Clear();
            node.CollectChildren(children);
            for (var i = children.Count - 1; i >= 0; i--)
                if (children[i] is GoogleSqlNode child) pending.Push(child);
        }
        return true;
    }

    private bool Routine(GoogleSqlNameNode name, int root, bool procedure = false)
    {
        // An unqualified function can be built-in or session-local.
        if (TablePath(name) is not { Length: >= 2 } || catalog.Inspect(name, routine: procedure ? "procedure" : "expression") is not { } value)
            return true;
        return Add(new QueryHintItem(next++, "source", Span(name), Scope: root, Usage: "read",
            Name: new(value.Path[^1], "syntax"), Object: value));
    }
}
