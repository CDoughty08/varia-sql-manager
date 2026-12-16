using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

/// <summary>Admit a whole batch, never an inferred selection or a recovered statement. The token cursor
/// must consume the same grammar as the AST. Extra clauses (including future ScriptDom extensions) fail closed.</summary>
internal sealed record DescribeRead(QueryHintSpan Statement, QueryHintSpan[] Columns, string? Schema, string? Table)
{
    internal static DescribeRead? Parse(string text, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        var tokens = parser.GetTokenStream(new StringReader(text), out var lexErrors);
        if (lexErrors.Count != 0 || !TsqlDiagnosticService.BoundedDiagnosticSyntax(tokens)) return null;
        if (parser.Parse(tokens, out var errors) is not TSqlScript script || errors.Count != 0) return null;
        return Match(script, tokens, token);
    }

    // Passive hints may recognize the same syntax in an existing parse. A later RPC always reparses from scratch.
    internal static DescribeRead? Match(TSqlScript script, IList<TSqlParserToken> tokens, CancellationToken token)
    {
        if (script.Batches is not [var batch] || batch.Statements.Count is 0 or > 17 || batch.Statements[^1] is not SelectStatement { Into: null, QueryExpression: QuerySpecification query } select ||
            query.SelectElements.Count is 0 or > DescribeOutputRequest.MaxColumns) return null;
        token.ThrowIfCancellationRequested();
        var input = new Cursor(tokens);
        foreach (var statement in batch.Statements.SkipLast(1))
            if (statement is not DeclareVariableStatement declaration || !input.Declare(declaration)) return null;
        if (!input.Take("SELECT")) return null;
        input.Take("DISTINCT");
        NamedTableReference? table = null;
        if (query.FromClause is { } from)
        {
            if (from.TableReferences is not [NamedTableReference named] || named.SchemaObject.Identifiers.Count != 2 ||
                named.SchemaObject.BaseIdentifier.Value.StartsWith('#')) return null;
            table = named;
            input.Source = named.Alias?.Value ?? named.SchemaObject.BaseIdentifier.Value;
        }
        var spans = new List<QueryHintSpan>();
        foreach (var element in query.SelectElements)
        {
            if (spans.Count != 0 && !input.Take(",") ||
                element is not SelectScalarExpression scalar || !input.Value(scalar.Expression)) return null;
            if (scalar.ColumnName is { } alias)
            {
                input.Take("AS");
                if (alias.Identifier is not { } name || !input.Name(name)) return null;
            }
            spans.Add(Span(scalar.Expression));
        }
        if (table is not null)
        {
            if (!input.Take("FROM") || !input.Name(table.SchemaObject.SchemaIdentifier) ||
                !input.Take(".") || !input.Name(table.SchemaObject.BaseIdentifier)) return null;
            if (table.Alias is { } alias)
            {
                input.Take("AS");
                if (!input.Name(alias)) return null;
            }
        }
        if (query.WhereClause is { } where && (!input.Take("WHERE") || !input.Predicate(where.SearchCondition))) return null;
        input.Take(";");
        return input.Done ? new(Span(select), [.. spans], table?.SchemaObject.SchemaIdentifier.Value, table?.SchemaObject.BaseIdentifier.Value) : null;
    }

    private static QueryHintSpan Span(TSqlFragment node) => new(node.StartOffset, node.StartOffset + node.FragmentLength);

    private sealed class Cursor(IList<TSqlParserToken> tokens)
    {
        private readonly HashSet<string> variables = new(StringComparer.Ordinal);
        private int index;
        internal string? Source;

        private TSqlParserToken? Next()
        {
            while (index < tokens.Count && tokens[index].TokenType == TSqlTokenType.WhiteSpace) index++;
            return index < tokens.Count ? tokens[index] : null;
        }

        internal bool Done => Next() is null or { TokenType: TSqlTokenType.EndOfFile };
        internal bool Take(string keyword)
        {
            if (!string.Equals(Next()?.Text, keyword, StringComparison.OrdinalIgnoreCase)) return false;
            index++;
            return true;
        }

        // Require a single token for literals, names and variables. Never accept a quoted string as an identifier.
        private bool Single(TSqlFragment node)
        {
            if (Next() is null || index != node.FirstTokenIndex || index != node.LastTokenIndex) return false;
            index++;
            return true;
        }
        internal bool Name(Identifier name) => QueryHintRequest.SafeLabel(name.Value, 128) &&
            Next()?.Text.StartsWith('"') == false && Single(name);

        private bool LiteralValue(ScalarExpression value) =>
            value is IntegerLiteral or NumericLiteral or StringLiteral or NullLiteral && Single(value);

        private bool Type(DataTypeReference type, bool cast)
        {
            if (type is not SqlDataTypeReference builtin || TsqlQueryHintTypes.Explicit(type, cast) is not { } known ||
                !Take(known.Base)) return false;
            if (builtin.Parameters.Count == 0) return true;
            if (!Take("(")) return false;
            for (var i = 0; i < builtin.Parameters.Count; i++)
                if (i != 0 && !Take(",") || !Single(builtin.Parameters[i])) return false;
            return Take(")");
        }

        internal bool Declare(DeclareVariableStatement statement)
        {
            if (!Take("DECLARE")) return false;
            for (var i = 0; i < statement.Declarations.Count; i++)
            {
                var item = statement.Declarations[i];
                if (i != 0 && !Take(",") || variables.Count >= 16 || item.VariableName.Value.StartsWith("@@", StringComparison.Ordinal) ||
                    !variables.Add(item.VariableName.Value) || !Single(item.VariableName)) return false;
                Take("AS");
                if (!Type(item.DataType, false) || !Take("=") || item.Value is null || !LiteralValue(item.Value)) return false;
            }
            Take(";");
            return true;
        }

        internal bool Value(ScalarExpression value, int depth = 0)
        {
            if (depth >= 16) return false;
            switch (value)
            {
                case ColumnReferenceExpression { ColumnType: ColumnType.Regular, MultiPartIdentifier: { } path }:
                    if (Source is null || path.Identifiers.Count is < 1 or > 2) return false;
                    if (path.Identifiers.Count == 2 && (path.Identifiers[0].Value != Source || !Name(path.Identifiers[0]) || !Take("."))) return false;
                    return Name(path.Identifiers[^1]);
                case VariableReference variable:
                    return variables.Contains(variable.Name) && Single(variable);
                case CastCall cast:
                    return Take("CAST") && Take("(") && Value(cast.Parameter, depth + 1) && Take("AS") && Type(cast.DataType, true) && Take(")");
                case ParenthesisExpression parens:
                    return Take("(") && Value(parens.Expression, depth + 1) && Take(")");
                case BinaryExpression binary:
                    return Value(binary.FirstExpression, depth + 1) && (Take("+") || Take("-") || Take("*") || Take("/") || Take("%"))
                        && Value(binary.SecondExpression, depth + 1);
                case FunctionCall { CallTarget: null } call:
                    var name = call.FunctionName.Value.ToUpperInvariant();
                    if (name is not ("COUNT" or "COUNT_BIG" or "SUM" or "AVG" or "MIN" or "MAX" or "LEN" or "LOWER" or "UPPER" or "ABS" or "ISNULL")
                        || !Take(name) || !Take("(") || call.Parameters.Count != (name == "ISNULL" ? 2 : 1)) return false;
                    if (name is "COUNT" or "COUNT_BIG" && Take("*")) return Take(")");
                    return Value(call.Parameters[0], depth + 1) &&
                        (call.Parameters.Count == 1 || Take(",") && Value(call.Parameters[1], depth + 1)) && Take(")");
                default: return LiteralValue(value);
            }
        }

        internal bool Predicate(BooleanExpression expression, int depth = 0) => depth < 16 && (expression switch
        {
            BooleanParenthesisExpression nested => Take("(") && Predicate(nested.Expression, depth + 1) && Take(")"),
            BooleanBinaryExpression binary => Predicate(binary.FirstExpression, depth + 1) && (Take("AND") || Take("OR"))
                && Predicate(binary.SecondExpression, depth + 1),
            BooleanComparisonExpression comparison => Value(comparison.FirstExpression) && (Take("=") || Take("<") || Take(">"))
                && Value(comparison.SecondExpression),
            BooleanIsNullExpression test => Value(test.Expression) && Take("IS") && (!test.IsNot || Take("NOT")) && Take("NULL"),
            _ => false
        });
    }
}
