using Microsoft.SqlServer.TransactSql.ScriptDom;
using static Varia.Backend.Language.TsqlQueryHintTypes;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private Func<Value>? Target(InsertSpecification insert, string column)
    {
        var table = insert.Target as NamedTableReference;
        var variable = (insert.Target as VariableTableReference)?.Variable;
        if (variable is not null || table is not null && Temp(table.SchemaObject))
        {
            var name = variable?.Name ?? table!.SchemaObject.BaseIdentifier.Value;
            var definitions = variable is null ? temps : tableVariables;
            if (definitions.GetValueOrDefault(Key(name)) is not { } local || name != local.Name ||
                !local.Columns.TryGetValue(Key(column), out var id) || slots[id].Item.Name?.Value != column)
                return null;
            return () => new(values[id].Type, Evidence: slots[id].Item.Form is null ? "syntax" : null);
        }
        if (table is null || catalog is null || table.SchemaObject.Identifiers.Count == 1 &&
            ctes.ContainsKey(Key(table.SchemaObject.BaseIdentifier.Value))) return null;
        var probe = catalog.Request(database, table, column);
        return () => IndexedValue(probe, destination: true);
    }

    private void Results(List<int> starts, int width, int? destination, bool rows = false)
    {
        for (var offset = 0; offset < width && !OverBudget; offset++)
        {
            token.ThrowIfCancellationRequested();
            var indexes = starts.Select(first => first + offset).ToArray();
            var local = indexes.Select(i => values[i]).ToArray();
            var first = slots[indexes[0]].Item;
            if (!rows && indexes.Length > 1)
            {
                // Mixed multi-operator sets can coerce intermediate results in a different order.
                // Only a pair, or one homogeneous type across all branches, is a single proven step.
                if (indexes.Length > 2 && local.Any(v => v.Type != local[0].Type)) continue;
                var common = Merge(local).Type;
                if (common is null) continue;
                if (request.WantsSetType) slots[first.Id] = (first with { SetType = new(common, "inferred") }, null);
                foreach (var index in indexes)
                    Conversion(slots[index].Item, values[index].Type, common, "set");
            }
            // A multi-row VALUES constructor can apply set-like conversions before assignment.
            // Do not point at a branch as the source of a conversion applied to a combined value.
            if (!conversions || destination is not { } targetStart || local.Any(v => v.Type != local[0].Type)) continue;
            var targetType = values[targetStart + offset].Type;
            foreach (var index in rows ? indexes : [first.Id])
                Conversion(slots[index].Item, values[index].Type, targetType, "write", combined: !rows && indexes.Length > 1);
        }
    }

    private void Predicate(BooleanExpression? condition, List<Input> inputs, int scope, string context, int depth = 0)
    {
        if (condition is null || !VisitValue(depth)) return;
        switch (condition)
        {
            case BooleanParenthesisExpression parens:
                Predicate(parens.Expression, inputs, scope, context, depth + 1);
                break;
            case BooleanNotExpression negation:
                Predicate(negation.Expression, inputs, scope, context, depth + 1);
                break;
            case BooleanBinaryExpression binary:
                Predicate(binary.FirstExpression, inputs, scope, context, depth + 1);
                Predicate(binary.SecondExpression, inputs, scope, context, depth + 1);
                break;
            case BooleanComparisonExpression comparison:
                Compare(comparison.FirstExpression, comparison.SecondExpression, inputs, scope, context, depth + 1);
                break;
        }
    }

    private void Compare(ScalarExpression lhs, ScalarExpression rhs, List<Input> inputs, int scope, string context, int depth)
    {
        var first = Compile(lhs, inputs, scope, depth);
        var second = Compile(rhs, inputs, scope, depth);
        afterValues.Add(() =>
        {
            var left = first();
            var right = second();
            if (left.Type is not { } a || right.Type is not { } b) return;
            if (Text(a) && Text(b))
            {
                if (Collated(a, left, right).Type is null) return;
                Promote(lhs, a, b);
                Promote(rhs, b, a);
            }
            else if (Text(a) && Integral(b)) Conversion(scope, lhs, a, b, context);
            else if (Text(b) && Integral(a)) Conversion(scope, rhs, b, a, context);
            else
            {
                if (Decimal(a) && IntegerConstant(rhs) is not null ||
                    Decimal(b) && IntegerConstant(lhs) is not null) return;
                Conversion(scope, lhs, a, NumericOperand(a, b), context);
                Conversion(scope, rhs, b, NumericOperand(b, a), context);
            }
        });

        void Promote(ScalarExpression operand, QueryHintType from, QueryHintType other)
        {
            // A comparison does not truncate the wider operand to a short literal's width.
            if (from.Base != "varchar" || other.Base != "nvarchar") return;
            if (from.Capacity?.Size is int size && size is > 0 and <= 4000)
                Conversion(scope, operand, from, new("nvarchar", new(size, "utf16"), Collation: from.Collation), context);
        }
    }

    // A set write is anchored at its first projection, but the conversion acts on the combined result.
    private void Conversion(QueryHintItem item, QueryHintType? from, QueryHintType? to, string context, bool combined = false) =>
        Conversion(item.Scope!.Value, item.Span, !combined && item.Form == "column", from, to, context, combined: combined);

    private void Conversion(int scope, ScalarExpression operand, QueryHintType? from, QueryHintType? to,
        string context, bool explicitCast = false)
    {
        if (!conversions || from is null || to is null) return;
        var inner = Unwrap(operand);
        var loss = explicitCast && inner is StringLiteral literal && literal.FirstTokenIndex == literal.LastTokenIndex &&
            from.Capacity is { Size: int length } left && to.Capacity is { Size: int limit } right &&
            Text(from) && Text(to) && left.Unit == right.Unit && length > limit &&
            literal.Value.AsSpan(limit).ContainsAnyExcept(' ');
        // The receiver verifies a certain loss against the literal itself. Leave mapped writes
        // and sets on the exact output span even when an expression contains parentheses.
        Conversion(scope, Span(loss ? inner : operand), inner is ColumnReferenceExpression, from, to, context, explicitCast, loss);
    }

    private void Conversion(int scope, QueryHintSpan span, bool column, QueryHintType? from, QueryHintType? to,
        string context, bool explicitCast = false, bool certain = false, bool combined = false)
    {
        if (!conversions || OverBudget || from is null || to is null || from == to ||
            (from.Collation is null || to.Collation is null) && from == to with { Collation = from.Collation } ||
            Decimal(from) && Decimal(to) && from.Precision == to.Precision && from.Scale == to.Scale) return;
        if (!Compatible(from, to)) return;
        slots.Add((new(slots.Count, "conversion", span, Scope: scope, Conversion:
            new(from, to, context, column, explicitCast, certain ? true : null,
                IntegerFits: column || combined ? null : QueryHintConversion.Fits(request.Text, span, from.Base, to))), null));
    }

    private static bool Compatible(QueryHintType from, QueryHintType to) =>
        (Text(from) || Integral(from) || Decimal(from)) && (Text(to) || Integral(to) || Decimal(to)) ||
        from.Base is "binary" or "varbinary" && to.Base is "binary" or "varbinary" ||
        NumericOperand(from, to) is not null;
}
