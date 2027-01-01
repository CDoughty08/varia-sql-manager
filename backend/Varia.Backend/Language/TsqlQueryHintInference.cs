using Microsoft.SqlServer.TransactSql.ScriptDom;
using static Varia.Backend.Language.TsqlQueryHintTypes;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private enum CollationLabel { Default, Implicit, Explicit, Unknown }

    private readonly record struct Value(QueryHintType? Type, bool? Nullable = null, string? Evidence = null,
        CollationLabel Label = CollationLabel.Default, bool? NullExtended = null, bool BareNull = false);

    private const int MaxValueNodes = 8_000, MaxValueDepth = 32;
    private int valueNodes;
    private readonly List<Action> afterValues = [];
    private Value[] values = [];

    private void Evaluate()
    {
        // Definitions always precede references. Evaluate each output once, even for a chain of reused CTEs.
        values = new Value[slots.Count];
        for (var i = 0; i < values.Length && !OverBudget; i++)
        {
            token.ThrowIfCancellationRequested();
            var (item, evaluate) = slots[i];
            if (evaluate is null) continue;
            var value = values[i] = evaluate();
            var targetType = item.Kind == "target";
            if (targetType && !inserts && !conversions) continue;
            var publishType = types || item.Kind == "output" && request.SchemaFor(slots[item.Scope!.Value].Item.DeclarationKind);
            // Syntax can prove a type without proving nullability. Declaration-only fields have no
            // expression form, and indexed fields report missing metadata at the lookup site.
            if ((value.Evidence is null || value.Evidence == "syntax" && item.Form is not null) &&
                (publishType && value.Type is null || !targetType && nullability && value.Nullable is null))
                facts.Incomplete("unsupported");
            // The renderer owns wildcard width. Give it only the proven declaration and
            // sibling types it needs to check an expanded route with output labels off.
            var starOperand = conversions && item.Scope is { } scope &&
                (typedStarScopes.Contains(scope) || slots[scope].Item.WildcardMatch is not null);
            slots[i] = (item with
            {
                Type = (publishType || targetType || starOperand) && value.Type is { } type ? new(type, value.Evidence ?? "inferred") : null,
                Nullable = !targetType && item.Form is not null && nullability && value.Nullable is { } nullable ?
                    new(nullable, value.Evidence == "index" && value.NullExtended is null ? "index" : "inferred") : null,
                NullExtended = nullability && value.NullExtended == true && item.Form == "column" ? true : null
            }, null);
        }
        foreach (var complete in afterValues)
        {
            if (OverBudget) return;
            token.ThrowIfCancellationRequested();
            complete();
        }
    }

    private Value Unresolved(string reason = "unresolved")
    {
        facts.Incomplete(reason);
        return new(null, Evidence: "unknown");
    }

    private Value IndexedValue(TsqlQueryHintCatalog.Column? column, bool function = false, bool destination = false)
    {
        if (column is null || column.Reason is not null || column.Detail is not { } detail)
            return Unresolved(column?.Reason ?? (column?.Found == true ? "incompleteMetadata" : "unresolved"));
        var type = Indexed(detail);
        var nullable = function ? null : Metadata(detail).Nullable;
        if (function && nullability) facts.Incomplete("unsupported");
        if (type is null && (types || conversions || destination) || nullable is null && nullability && !function && !destination)
            facts.Incomplete("incompleteMetadata");
        return new(type, nullable, "index", function ? CollationLabel.Default : CollationLabel.Implicit);
    }

    private Func<Value> Field(ColumnReferenceExpression column, List<Input> inputs)
    {
        if (column.MultiPartIdentifier?.Identifiers is not { Count: 1 or 2 } parts || !Safe(parts[^1].Value))
            return () => Unresolved();
        // The catalog checks the database's case semantics for a single table. Across inputs require
        // an exact qualifier and never infer uniqueness from a missing or cold relation.
        var input = inputs is [{ Table: not null } single] ? single : Resolve(inputs, parts);
        if (input is null) return () => Unresolved();
        Func<Value> read;
        if (input.Local is { } local)
        {
            if (!local.Columns.TryGetValue(Key(parts[^1].Value), out var id) || slots[id].Item.Name?.Value != parts[^1].Value)
                return () => Unresolved();
            var temp = slots[local.Id].Item.DeclarationKind == "temp";
            read = () =>
            {
                var source = values[id];
                // SELECT INTO does not prove a later read's nullability from the initial row values.
                return new(source.Type, temp && slots[id].Item.Form is not null ? null : source.Nullable, Label: CollationLabel.Implicit);
            };
        }
        else
        {
            var probe = input.Table is null ? null : catalog?.Request(database, input.Table, parts[^1].Value,
                parts.Count == 2 ? parts[0].Value : null);
            read = () => IndexedValue(probe);
        }
        if (!input.Extend) return read;
        return () =>
        {
            var value = read();
            return value.Nullable == true || value.Type is null && value.Nullable is null ? value :
                value with { Nullable = true, NullExtended = value.Nullable == false };
        };
    }

    private bool VisitValue(int depth)
    {
        token.ThrowIfCancellationRequested();
        if (depth < MaxValueDepth && ++valueNodes <= MaxValueNodes) return true;
        oversized = true;
        return false;
    }

    private Func<Value> Compile(ScalarExpression expression, List<Input> inputs, int scope, int depth = 0)
    {
        if (!VisitValue(depth)) return () => default;
        var read = CompileCore(expression, inputs, scope, depth);
        if (expression is not PrimaryExpression { Collation: { } name }) return read;
        return () =>
        {
            var value = read();
            if (value.Type is not { } type || !Text(type) || !Safe(name.Value) ||
                !name.Value.All(c => char.IsAsciiLetterOrDigit(c) || c == '_') ||
                name.Value.Equals("database_default", StringComparison.OrdinalIgnoreCase) ||
                value.Label == CollationLabel.Explicit) return default;
            return value with { Type = type with { Collation = name.Value }, Label = CollationLabel.Explicit, Evidence = null };
        };
    }

    private Func<Value> CompileCore(ScalarExpression expression, List<Input> inputs, int scope, int depth)
    {
        Func<Value> Child(ScalarExpression child) => Compile(child, inputs, scope, depth + 1);
        switch (expression)
        {
            case Literal literal:
                var type = LiteralType(literal);
                return () => new(type, literal is NullLiteral ? true : type is null ? null : false, BareNull: literal is NullLiteral);
            case VariableReference variable:
                return variables.TryGetValue(variable.Name, out var local) && local is not null
                    ? () => new(local, Evidence: "syntax") : () => Unresolved();
            case ColumnReferenceExpression { ColumnType: ColumnType.Regular } column:
                return Field(column, inputs);
            case ParenthesisExpression parens:
                return Child(parens.Expression);
            case UnaryExpression unary when unary.UnaryExpressionType is UnaryExpressionType.Positive or UnaryExpressionType.Negative:
                var operand = Child(unary.Expression);
                return () => operand().Type is { } arg && (arg.Base is "int" or "bigint" || Decimal(arg)) ? new(arg) : default;
            case CastCall cast:
                return Cast(cast.Parameter, cast.DataType, cast);
            case TryCastCall cast:
                return Cast(cast.Parameter, cast.DataType);
            case ConvertCall convert:
                return Cast(convert.Parameter, convert.DataType);
            case TryConvertCall convert:
                return Cast(convert.Parameter, convert.DataType);
            case BinaryExpression binary:
                var first = Child(binary.FirstExpression);
                var second = Child(binary.SecondExpression);
                return () => Binary(binary, first(), second(), scope);
            case CoalesceExpression coalesce:
                return Choices(coalesce.Expressions, coalesce: true);
            case SearchedCaseExpression searched:
                if (conversions)
                    foreach (var clause in searched.WhenClauses)
                        Predicate(clause.WhenExpression, inputs, scope, "predicate", depth + 1);
                return Choices(searched.WhenClauses.Select(c => c.ThenExpression), otherwise: searched.ElseExpression);
            case SimpleCaseExpression simple:
                // A shared input compared to several WHEN values can have different conversions
                // at the same site. Keep a single unambiguous comparison.
                if (conversions && simple.WhenClauses is [var whenClause])
                    Compare(simple.InputExpression, whenClause.WhenExpression, inputs, scope, "predicate", depth + 1);
                return Choices(simple.WhenClauses.Select(c => c.ThenExpression), otherwise: simple.ElseExpression);
            case FunctionCall { CallTarget: MultiPartIdentifierCallTarget targetName, OverClause: null } function:
                if (!MayBeFunction(function)) return () => Unresolved();
                var result = catalog?.Function(database, targetName.MultiPartIdentifier, function.FunctionName.Value);
                return () => IndexedValue(result, function: true);
            case FunctionCall { CallTarget: null } call:
                return Builtin(call, inputs, scope, depth);
            default:
                return () => default;
        }

        Func<Value> Cast(ScalarExpression input, DataTypeReference declaration, CastCall? cast = null)
        {
            var targetType = Explicit(declaration, cast: true);
            if (targetType is null) return () => default;
            var read = conversions || Text(targetType) ? Child(input) : null;
            return () =>
            {
                var source = read?.Invoke() ?? default;
                var inherits = Text(targetType) && source.Type is { } original && Text(original);
                var type = inherits ? targetType with { Collation = source.Type!.Collation } : targetType;
                if (explicitCasts) Conversion(scope, input, source.Type, type, "expression", explicitCast: true);
                // A text source passes its collation through CAST. If that source is unresolved,
                // the declared width is still known but the collation precedence is not.
                var label = inherits ? source.Label : Text(targetType) && source.Type is null && !source.BareNull
                    ? CollationLabel.Unknown : CollationLabel.Default;
                return new(type, cast is not null ? CastNullable(cast, type) : null, "syntax", label);
            };
        }

        Func<Value> Choices(IEnumerable<ScalarExpression> branches, bool coalesce = false, ScalarExpression? otherwise = null)
        {
            var arms = (otherwise is null ? branches : branches.Append(otherwise)).Take(129).ToArray();
            if (arms.Length is 0 or > 128) return () => default;
            var reads = arms.Select(Child).ToArray();
            return () =>
            {
                var choices = reads.Select(read => read()).ToArray();
                var common = Merge(choices, arms);
                if (common.Type is null) return default;
                for (var i = 0; conversions && i < arms.Length; i++)
                {
                    var operand = arms[i];
                    // A decimal has the same capacity for either sign. The receiver can verify the
                    // magnitude on the literal token even with parentheses or whitespace around it.
                    if (Decimal(common.Type) && choices[i].Type?.Base == "int" && IntegerConstant(operand) is { } literal &&
                        QueryHintConversion.Fits(request.Text, Span(operand), "int", common.Type) is null)
                        operand = literal;
                    Conversion(scope, operand, choices[i].Type, common.Type, "expression");
                }
                var nullable = !coalesce && otherwise is null ? true :
                    choices.All(v => v.Nullable == false) ? false : (bool?)null;
                return common with { Nullable = nullable };
            };
        }
    }

    private Value Binary(BinaryExpression expression, Value left, Value right, int scope)
    {
        if (left.Type is not { } a || right.Type is not { } b) return default;
        // Autoparameterization can widen an integer literal to decimal(10,0). Only infer the result
        // when both choices agree, without asserting which conversion SQL Server performs.
        if (Decimal(a) && IntegerConstant(expression.SecondExpression) is { } rightConstant)
            return LiteralResult(a, b, a, LiteralDecimal(rightConstant), expression.BinaryExpressionType);
        if (Decimal(b) && IntegerConstant(expression.FirstExpression) is { } leftConstant)
            return LiteralResult(a, b, LiteralDecimal(leftConstant), b, expression.BinaryExpressionType);
        if (expression.BinaryExpressionType == BinaryExpressionType.Add && (Text(a) && Integral(b) || Text(b) && Integral(a)))
        {
            var numeric = Text(a) ? b : a;
            var input = Text(a) ? expression.FirstExpression : expression.SecondExpression;
            Conversion(scope, input, Text(a) ? a : b, numeric, "expression");
            return new(numeric);
        }
        var type = Arithmetic(a, b, expression.BinaryExpressionType);
        if (type is null) return default;
        if (Text(type)) return Collated(type, left, right);
        Conversion(scope, expression.FirstExpression, a, NumericOperand(a, b), "expression");
        Conversion(scope, expression.SecondExpression, b, NumericOperand(b, a), "expression");
        return new(type);
    }

    private static Value LiteralResult(QueryHintType a, QueryHintType b, QueryHintType exactA, QueryHintType exactB, BinaryExpressionType op)
    {
        if (op is not (BinaryExpressionType.Add or BinaryExpressionType.Subtract)) return default;
        var result = Arithmetic(a, b, op);
        return result == Arithmetic(exactA, exactB, op) ? new(result) : default;
    }

    private static QueryHintType LiteralDecimal(IntegerLiteral literal) =>
        new("decimal", Precision: (byte)Math.Max(1, literal.Value.AsSpan().TrimStart('0').Length), Scale: 0);

    private static IntegerLiteral? IntegerConstant(ScalarExpression expression) => expression switch
    {
        IntegerLiteral literal => literal,
        ParenthesisExpression parens => IntegerConstant(parens.Expression),
        UnaryExpression unary => IntegerConstant(unary.Expression),
        _ => null
    };

    private static Value InlineColumn(Func<Value>[] reads)
    {
        var cells = Array.ConvertAll(reads, read => read());
        var common = Merge(cells);
        if (common.Type is null) return default;
        return common with { Nullable = cells.Any(v => v.Nullable == true) ? true :
            cells.All(v => v.Nullable == false) ? false : null };
    }

    private static Value Merge(Value[] choices, ScalarExpression[]? arms = null)
    {
        // Only CASE and COALESCE size bare integer constants by their digits when a decimal arm is present.
        var decimalChoice = arms is null ? null : choices.Select(v => v.Type).FirstOrDefault(t => t is not null && Decimal(t));
        Value? result = null;
        for (var i = 0; i < choices.Length; i++)
        {
            var value = choices[i];
            if (value.BareNull) continue;
            if (value.Type is not { } type) return default;
            if (decimalChoice is not null && type.Base == "int" && IntegerConstant(arms![i]) is { } literal)
                type = LiteralDecimal(literal);
            if (result is not { } prior)
            {
                result = new(type, Label: value.Label);
                continue;
            }
            var next = TsqlQueryHintTypes.Common(prior.Type!, type);
            if (next is null) return default;
            result = Text(next) ? Collated(next, prior, value) : new(next);
            if (result.Value.Type is null) return default;
        }
        // CASE and COALESCE retain the spelling of their first decimal or numeric arm.
        if (decimalChoice is not null && result is { Type: { } combined } chosen && Decimal(combined))
            return chosen with { Type = combined with { Base = decimalChoice.Base } };
        return result ?? default;
    }

    private static Value Collated(QueryHintType type, Value first, Value second)
    {
        // Explicit COLLATE > column > coercible default. A missing implicit collation does not
        // prove that two indexed columns can be combined, even if their declared widths match.
        if (first.Label == CollationLabel.Unknown || second.Label == CollationLabel.Unknown) return default;
        var label = first.Label >= second.Label ? first : second;
        var collation = label.Type!.Collation;
        if (first.Label == second.Label && label.Label != CollationLabel.Default &&
            (collation is null || !string.Equals(collation, second.Type!.Collation, StringComparison.OrdinalIgnoreCase))) return default;
        return new(type with { Collation = collation }, Label: label.Label);
    }

    private static string? Computation(FunctionCall call) => call.OverClause is not null ? "window" :
        call.FunctionName.Value.ToUpperInvariant() is "SUM" or "AVG" or "MIN" or "MAX" or "COUNT" or "COUNT_BIG" ? "aggregate" : null;

    private Func<Value> Builtin(FunctionCall call, List<Input> inputs, int scope, int depth)
    {
        var name = call.FunctionName.Value.ToUpperInvariant();
        var window = call.OverClause is not null;
        var args = call.Parameters;
        if (name is "COUNT" or "COUNT_BIG" && args.Count == 1)
        {
            var input = conversions && args[0] is not ColumnReferenceExpression { ColumnType: ColumnType.Wildcard }
                ? Compile(args[0], inputs, scope, depth + 1) : null;
            return () =>
            {
                input?.Invoke();
                return new(new(name == "COUNT_BIG" ? "bigint" : "int"));
            };
        }
        if (call.OverClause?.OrderByClause is not null &&
            (args.Count == 0 && name is "ROW_NUMBER" or "RANK" or "DENSE_RANK" || args.Count == 1 && name == "NTILE"))
            return () => new(new("bigint"), false);
        if (args.Count is < 1 or > 128) return () => default;
        if (!window && name == "CONCAT" && args.Count >= 2)
        {
            var reads = args.Select(a => Compile(a, inputs, scope, depth + 1)).ToArray();
            return () =>
            {
                Value? result = null;
                foreach (var read in reads)
                {
                    var value = read();
                    if (value.Type is not { Base: "varchar" or "nvarchar" } type) return default;
                    if (result is not { } prior) result = value;
                    else
                    {
                        var width = Arithmetic(prior.Type!, type, BinaryExpressionType.Add);
                        if (width is null) return default;
                        result = Collated(width, prior, value);
                        if (result.Value.Type is null) return default;
                    }
                }
                return result!.Value with { Nullable = false, Evidence = null, NullExtended = null };
            };
        }
        var first = Compile(args[0], inputs, scope, depth + 1);
        if (!window && name == "ISNULL" && args.Count == 2)
        {
            var second = Compile(args[1], inputs, scope, depth + 1);
            return () =>
            {
                var a = first();
                var b = second();
                if (a.BareNull) return new(b.Type, b.Nullable, Label: b.Label);
                if (a.Type is null) return default;
                var result = Text(a.Type) && b.Type is { } replacement && Text(replacement)
                    ? Collated(a.Type, a, b) : new(a.Type, Label: a.Label);
                if (result.Type is null) return default;
                Conversion(scope, args[1], b.Type, result.Type, "expression");
                return result with { Nullable = a.Nullable == false || b.Nullable == false ? false : null };
            };
        }
        if (args.Count != 1 && !(window && name is "LEAD" or "LAG" && args.Count == 2)) return () => default;
        return () =>
        {
            var value = first();
            if (value.Type is not { } type) return default;
            if (name is "SUM" or "AVG" or "MIN" or "MAX" || !window && name == "ABS")
                return new(Reduction(name, type), Label: value.Label);
            if (window) return name is "FIRST_VALUE" or "LAST_VALUE" or "LAG" or "LEAD" ? new(type, Label: value.Label) : default;
            if (!Text(type)) return default;
            return name switch
            {
                "LEN" => new(new(type.Capacity?.Size is "max" ? "bigint" : "int")),
                "LOWER" or "UPPER" when type.Base is "varchar" or "nvarchar" => new(type, value.Nullable, Label: value.Label),
                _ => default
            };
        };
    }
}
