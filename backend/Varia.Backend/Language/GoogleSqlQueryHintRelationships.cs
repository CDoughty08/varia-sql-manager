using Varia.Backend.BigQuery;
using static Varia.Backend.Language.QueryHintRelationships;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private readonly bool arguments = request.Families.Contains("argument");
    private readonly bool relationships = request.Families.Contains("relationship");
    private readonly bool partialKeys = request.Families.Contains("partialKey");
    private bool ReviewEnabled => arguments || relationships || partialKeys;

    private bool Review(GoogleSqlStatementNode statement, int scope)
    {
        if (!ReviewEnabled || statement is not (GoogleSqlQueryStatement or GoogleSqlInsertStatement or GoogleSqlCallStatement) ||
            request.Focus is { } focus && (focus.End <= statement.Span.Start || focus.Start >= statement.Span.End)) return true;

        bool Publish(QueryHintItem item)
        {
            if (next == scope && !Add(new QueryHintItem(next++, "scope", Span(statement),
                ReturnsRows: statement is GoogleSqlQueryStatement ? true : null))) return false;
            return Add(item with { Id = next++ });
        }

        if ((relationships || partialKeys) && statement is GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression
            { FromClause.Source: GoogleSqlJoinTableExpression join } } && Relationship(join, scope) is { } key && !Publish(key))
            return false;
        if (!arguments) return true;
        Stack<GoogleSqlNode> pending = new();
        List<object> children = [];
        pending.Push(statement);
        while (pending.TryPop(out var node))
        {
            token.ThrowIfCancellationRequested();
            if (node is GoogleSqlCallStatement procedure && !Emit(procedure.ProcedureName, procedure.Arguments, true)) return false;
            if (node is GoogleSqlFunctionCallExpression { DistinctKeyword: null, OverClause: null, NullsHandlingKeyword: null,
                HavingExtreme: null, InCallLimit: null, InCallOrderBy: null } call && !Emit(call.Name, call.Arguments, false)) return false;
            children.Clear();
            node.CollectChildren(children);
            for (var i = children.Count - 1; i >= 0; i--) if (children[i] is GoogleSqlNode child) pending.Push(child);
        }
        return true;

        bool Emit(GoogleSqlNameNode name, IReadOnlyList<GoogleSqlArgumentNode> args, bool procedure)
        {
            if (args.Count is 0 or > MaxArguments || args[^1].TrailingComma is not null ||
                args.Any(arg => arg.Name is not null || arg.Alias is not null || arg.ArrowToken is not null)) return true;
            var routine = procedure ? "procedure" : "udf";
            HintParameter[]? roles;
            if (!procedure && name.Segments is [{ Tokens: [{ Kind: GoogleSqlTokenKind.Word } function] }])
            {
                routine = "builtIn";
                roles = BuiltIn(true, function.Text, args.Count);
            }
            else roles = catalog.Parameters(name, args.Count, procedure);
            if (roles is null || args.Any(arg => InvalidScalarStar(arg.Expression))) return true;
            for (var i = 0; i < args.Count; i++)
                if (roles[i].Mode is "OUT" or "INOUT" && (args[i].Expression is not GoogleSqlIdentifierExpression variable ||
                    Identifier(variable.Identifier) is null)) return true;
            for (var i = 0; i < args.Count; i++)
            {
                var actual = args[i].Expression;
                var operand = actual;
                while (operand is GoogleSqlParenthesizedExpression parens) operand = parens.Inner;
                var role = roles[i];
                // A named parameter can repeat its role without naming a column or an OUT variable.
                var actualName = operand is GoogleSqlIdentifierExpression { Identifier: { Kind: GoogleSqlTokenKind.Parameter } parameter }
                    && parameter.Text.StartsWith('@') && !parameter.Text.StartsWith("@@", StringComparison.Ordinal)
                    ? parameter.Text : OperandName(operand);
                if (!Publish(new(0, "argument", Span(actual), Scope: scope, Argument: new(routine, role.Name,
                    Form(operand, hasFrom: false) == "literal", SameName(actualName, role.Name),
                    role.Type, role.Mode)))) return false;
            }
            return true;
        }
    }

    private QueryHintItem? Relationship(GoogleSqlJoinTableExpression join, int scope)
    {
        if (join is not { Left: GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } left,
                Right: GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } right,
                Condition: GoogleSqlOnJoinCondition on } || Alias(left) is not { } a || Alias(right) is not { } b ||
            TablePath(right.Name) is { Length: > 1 } path && Key(path[0]) == Key(a)) return null;
        List<HintEquality> pairs = [];
        Stack<GoogleSqlExpressionNode> pending = new();
        pending.Push(on.Predicate);
        while (pending.TryPop(out var expression))
        {
            token.ThrowIfCancellationRequested();
            switch (expression)
            {
                case GoogleSqlParenthesizedExpression parens: pending.Push(parens.Inner); break;
                case GoogleSqlBinaryExpression { Operators: [var op] } binary when op.IsKeyword("AND"):
                    pending.Push(binary.Right);
                    pending.Push(binary.Left);
                    break;
                case GoogleSqlBinaryExpression { Operators: [{ Kind: GoogleSqlTokenKind.Equal }],
                    Left: GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression x } first,
                    Right: GoogleSqlMemberAccessExpression { Target: GoogleSqlIdentifierExpression y } second }:
                    if (!Equality(pairs, Identifier(x.Identifier), Identifier(first.Member),
                        Identifier(y.Identifier), Identifier(second.Member))) return null;
                    break;
                default: return null;
            }
        }
        return catalog.Join(scope, Span(on.Predicate), left.Name, right.Name, a, b, pairs, relationships, partialKeys);

        string? Alias(GoogleSqlTableReference table)
        {
            if (TablePath(table.Name) is not { } name || TempPath(name) && temporary.ContainsKey(Key(name[^1]))) return null;
            return table.Alias is { } alias ? Identifier(alias.Alias) : name[^1];
        }
    }

    private string[]? implicitList;
    private int Width(GoogleSqlInsertStatement insert) => implicitList?.Length ?? insert.Columns.Count;

    private string[]? OmittedList(GoogleSqlInsertStatement insert)
    {
        // REST does not prove a missing GeneratedColumn means a writable field, nor can we infer the
        // ingestion-time partition policy from a display label. Local plain declarations can prove both.
        if (!(inserts || trace || Conversions) || insert.OpenColumnsParen is not null || TablePath(insert.Target) is not { } path ||
            !TempPath(path) || temporary.GetValueOrDefault(Key(path[^1])) is not { } temp || temp.Name != path[^1])
            return null;
        return temp.DeclaredTargets;
    }
}
