using Microsoft.SqlServer.TransactSql.ScriptDom;
using static Varia.Backend.Language.QueryHintRelationships;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private readonly bool arguments = request.Families.Contains("argument");
    private readonly bool relationships = request.Families.Contains("relationship");
    private readonly bool partialKeys = request.Families.Contains("partialKey");
    private bool ReviewEnabled => arguments || relationships || partialKeys;

    // Additional sites follow the complete statement. They never change the contiguous output IDs.
    private void Review(TSqlStatement statement, int scope)
    {
        if (!ReviewEnabled || !InFocus(statement) || OverBudget) return;
        void Publish(QueryHintItem item)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return;
            if (slots.Count == scope)
                slots.Add((new(scope, "scope", Span(statement), ReturnsRows: statement is SelectStatement ? true : null), null));
            slots.Add((item with { Id = slots.Count }, null));
        }
        if ((relationships || partialKeys) && statement is SelectStatement { WithCtesAndXmlNamespaces: null,
            QueryExpression: QuerySpecification { FromClause.TableReferences: [QualifiedJoin join] } } &&
            Relationship(join, scope) is { } key) Publish(key);
        if (!arguments) return;
        var calls = new Calls(this, scope, Publish);
        if (statement is ExecuteStatement execute) calls.Procedure(execute);
        else statement.Accept(calls);
    }

    private HintParameter[]? Routine(SchemaObjectName name, int count, bool procedure) =>
        catalog?.Routine(database, name, count, procedure);

    private sealed class Calls(TsqlQueryHints binder, int scope, Action<QueryHintItem> publish) : TSqlFragmentVisitor
    {
        public override void Visit(FunctionCall call)
        {
            if (binder.OverBudget || call.Parameters.Count is 0 or > MaxArguments || call.UniqueRowFilter != UniqueRowFilter.NotSpecified ||
                call.OverClause is not null || call.WithinGroupClause is not null || !Safe(call.FunctionName.Value)) return;
            HintParameter[]? roles;
            string routine;
            if (call.CallTarget is null && call.FunctionName.QuoteType == QuoteType.NotQuoted)
            {
                routine = "builtIn";
                roles = BuiltIn(false, call.FunctionName.Value, call.Parameters.Count);
            }
            else if (call.CallTarget is MultiPartIdentifierCallTarget { MultiPartIdentifier.Identifiers: { Count: 1 or 2 } qualifiers })
            {
                if (!binder.MayBeFunction(call)) return;
                routine = "udf";
                var path = new SchemaObjectName();
                foreach (var part in qualifiers) path.Identifiers.Add(part);
                path.Identifiers.Add(call.FunctionName);
                roles = binder.Routine(path, call.Parameters.Count, false);
            }
            else return;
            if (roles is null || call.Parameters.Any(v => v is DefaultLiteral or ColumnReferenceExpression { ColumnType: ColumnType.Wildcard })) return;
            for (var i = 0; i < roles.Length; i++) Emit(call.Parameters[i], roles[i], routine);
        }

        internal void Procedure(ExecuteStatement statement)
        {
            if (statement.ExecuteSpecification is not { ExecuteContext: null, LinkedServer: null,
                ExecutableEntity: ExecutableProcedureReference
                { ProcedureReference.ProcedureReference: { Number: null } proc, Parameters: var parameters } } ||
                parameters.Count is 0 or > MaxArguments || parameters.Any(p => p.Variable is not null || p.ParameterValue is null or DefaultLiteral) ||
                binder.Routine(proc.Name, parameters.Count, true) is not { } roles) return;
            for (var i = 0; i < parameters.Count; i++)
                if (parameters[i].IsOutput && (roles[i].Mode != "INOUT" || parameters[i].ParameterValue is not VariableReference)) return;
            for (var i = 0; i < parameters.Count; i++) Emit(parameters[i].ParameterValue, roles[i], "procedure");
        }

        private void Emit(ScalarExpression actual, HintParameter role, string routine)
        {
            var operand = actual;
            while (operand is ParenthesisExpression { Collation: null } parens) operand = parens.Expression;
            var literal = operand is Literal or UnaryExpression { UnaryExpressionType: UnaryExpressionType.Negative or
                UnaryExpressionType.Positive, Expression: Literal };
            var name = operand switch
            {
                ColumnReferenceExpression { MultiPartIdentifier.Identifiers: [.., var last] } => last.Value,
                VariableReference variable => variable.Name,
                _ => null
            };
            publish(new(0, "argument", Span(actual), Scope: scope, Argument: new(routine, role.Name, literal,
                SameName(name, role.Name), role.Type, role.Mode)));
        }
    }

    private QueryHintItem? Relationship(QualifiedJoin join, int scope)
    {
        if (catalog is null || join.FirstTableReference is not NamedTableReference { TemporalClause: null } left ||
            join.SecondTableReference is not NamedTableReference { TemporalClause: null } right) return null;
        var a = left.Alias?.Value ?? left.SchemaObject.BaseIdentifier.Value;
        var b = right.Alias?.Value ?? right.SchemaObject.BaseIdentifier.Value;
        if (!Safe(a) || !Safe(b)) return null;
        List<HintEquality> pairs = [];
        Stack<BooleanExpression> pending = new();
        pending.Push(join.SearchCondition);
        while (pending.TryPop(out var expression))
        {
            token.ThrowIfCancellationRequested();
            switch (expression)
            {
                case BooleanParenthesisExpression parens: pending.Push(parens.Expression); break;
                case BooleanBinaryExpression { BinaryExpressionType: BooleanBinaryExpressionType.And } binary:
                    pending.Push(binary.SecondExpression);
                    pending.Push(binary.FirstExpression);
                    break;
                case BooleanComparisonExpression { ComparisonType: BooleanComparisonType.Equals,
                    FirstExpression: ColumnReferenceExpression { ColumnType: ColumnType.Regular, Collation: null,
                        MultiPartIdentifier.Identifiers: [var x, var first] },
                    SecondExpression: ColumnReferenceExpression { ColumnType: ColumnType.Regular, Collation: null,
                        MultiPartIdentifier.Identifiers: [var y, var second] } }:
                    if (!Equality(pairs, x.Value, first.Value, y.Value, second.Value)) return null;
                    break;
                default: return null;
            }
        }
        return catalog.Join(database, scope, Span(join.SearchCondition), left, right, a, b, pairs, relationships, partialKeys);
    }

    private sealed record Omitted(string[] Columns, string Evidence, QueryHintSpan Span);
    private readonly Dictionary<int, string[]> declaredTargets = [];
    private Omitted? implicitList;
    private int Width(InsertSpecification insert) => implicitList?.Columns.Length ?? insert.Columns.Count;

    private Omitted? OmittedList(InsertStatement statement)
    {
        var insert = statement.InsertSpecification;
        if (!(inserts || trace || conversions) || statement.WithCtesAndXmlNamespaces is not null) return null;
        var variable = (insert.Target as VariableTableReference)?.Variable;
        var table = (insert.Target as NamedTableReference)?.SchemaObject;
        if (variable is null && table is null) return null;
        if (variable is null && !Temp(table!))
            return catalog?.ImplicitColumns(database, table!) is { } fields ? new(fields, "index", Span(table!)) : null;
        var name = variable?.Name ?? table!.BaseIdentifier.Value;
        var declarations = variable is null ? temps : tableVariables;
        return declarations.GetValueOrDefault(Key(name)) is { } local && local.Name == name &&
            declaredTargets.TryGetValue(local.Id, out var columns) ? new(columns, "syntax", Span((TSqlFragment?)variable ?? table!)) : null;
    }

    // A local plain typed column can optionally state NULL or NOT NULL. Reject all other modifiers,
    // including identity, generated, computed, hidden and column-set declarations.
    private static bool PlainColumn(ColumnDefinition field)
    {
        if (field.DataType is not SqlDataTypeReference type || TsqlQueryHintTypes.Explicit(type, cast: false) is null) return false;
        for (var i = type.LastTokenIndex + 1; i <= field.LastTokenIndex; i++)
            if (field.ScriptTokenStream[i].TokenType is not (TSqlTokenType.WhiteSpace or TSqlTokenType.Null or TSqlTokenType.Not)) return false;
        return true;
    }
}
