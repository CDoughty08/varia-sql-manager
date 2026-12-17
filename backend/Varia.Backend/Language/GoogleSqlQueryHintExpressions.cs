using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    // Charge work shared across the request, including repeated references to a wide struct or routine.
    private int remaining = 125_000;

    private Value Infer(GoogleSqlExpressionNode expression, List<Relation> sources, int scope, int depth = 0,
        string context = "expression")
    {
        token.ThrowIfCancellationRequested();
        if (depth >= 48 || --remaining < 0) return TooDeep;
        Value Read(GoogleSqlExpressionNode child) => Infer(child, sources, scope, depth + 1);
        switch (expression)
        {
            case GoogleSqlLiteralExpression { AdditionalTokens: null or { Count: 0 } } literal:
                return Literal(literal.Token);
            case GoogleSqlTypedLiteralExpression { Type: GoogleSqlSimpleTypeNode simple, AdditionalLiteralTokens: null or { Count: 0 } }
                when Scalar(simple.TypeName.Text) is "DATE" or "TIME" or "DATETIME" or "TIMESTAMP" or "NUMERIC" or "BIGNUMERIC" or "JSON":
                return new(Scalar(simple.TypeName.Text), false, LiteralKind: "typed");
            case GoogleSqlUnaryExpression { Operator.Kind: GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Plus,
                Operand: GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral } number } unary:
                return Number(unary.Operator.Text + number.Token.Text);
            case GoogleSqlUnaryExpression unary:
                var operand = unary.Operator.IsKeyword("NOT")
                    ? Infer(unary.Operand, sources, scope, depth + 1, context) : Read(unary.Operand);
                return unary.Operator.IsKeyword("NOT") && operand.Type == "BOOL" ||
                    unary.Operator.Kind is GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Plus && Numeric(operand.Type)
                    ? new(operand.Type, operand.Nullable, LiteralKind: SignedNumber(unary) ? operand.LiteralKind : null) : Unsupported;
            case GoogleSqlParenthesizedExpression parens:
                return Infer(parens.Inner, sources, scope, depth + 1, context);
            case GoogleSqlCastExpression { FormatClause: null } cast:
                var target = Declared(cast.TargetType, parameters: false);
                if (target.Type is not { } type) return Unsupported;
                var input = Read(cast.Expression);
                // Equality of the outer ARRAY<STRUCT> labels cannot establish equal field layouts.
                if (target.Element is not null && input.Type != type && !input.UntypedNull ||
                    target.Element?.Fields is not null || input.Element?.Fields is not null ||
                    target.Fields is not null || input.Fields is not null || input.Element is not null && target.Element is null)
                    return Unsupported;
                if (Numeric(input.Type) && Numeric(type) || input.Type == "STRING" || type == "STRING")
                    Convert(scope, cast.Expression, input, type, explicitCast: true);
                return target with { Nullable = cast.CastKeyword.IsKeyword("SAFE_CAST") ? true : input.Nullable };
            case GoogleSqlIdentifierExpression or GoogleSqlMemberAccessExpression:
                return PathValue(expression, sources, scope, depth);
            case GoogleSqlSubscriptExpression access:
                var sequence = Read(access.Target);
                if (ElementOf(sequence) is not { } element) return Unsupported;
                var safe = false;
                var index = access.Index;
                if (index is GoogleSqlFunctionCallExpression { Arguments: [var position] } function)
                {
                    var indexKind = FunctionName(function);
                    if (indexKind is not ("OFFSET" or "ORDINAL" or "SAFE_OFFSET" or "SAFE_ORDINAL") ||
                        !Positional(function) || function.DistinctKeyword is not null || function.OverClause is not null)
                        return Unsupported;
                    safe = indexKind is "SAFE_OFFSET" or "SAFE_ORDINAL";
                    index = position.Expression;
                }
                var numberIndex = Read(index);
                return numberIndex.Type == "INT64" ? element with
                    { Evidence = "inferred", Nullable = safe ? true : MayBeNull(MayBeNull(sequence.Nullable, numberIndex.Nullable), element.Nullable) } : Unsupported;
            case GoogleSqlArrayConstructorExpression array:
                if (array.Elements.Count > QueryHintBuilder.MaxItems) return TooDeep;
                if (array.Elements is [.., { TrailingComma: not null }]) return Unsupported;
                var members = array.Elements.Select(e => e.Expression).ToArray();
                if (array.ExplicitType is { } specified)
                {
                    var declared = Declared(specified, parameters: false);
                    if (declared.Element?.Type is not { } inner || inner == "STRUCT") return Unsupported;
                    bool? nullable = false;
                    var supplied = Conversions ? new Value[members.Length] : null;
                    for (var i = 0; i < members.Length; i++)
                    {
                        var value = Read(members[i]);
                        if (!CanAssign(value, inner)) return Unsupported;
                        nullable = MayBeNull(nullable, value.Nullable);
                        if (supplied is not null) supplied[i] = value;
                    }
                    if (supplied is not null)
                        for (var i = 0; i < members.Length; i++) Convert(scope, members[i], supplied[i], inner);
                    return ArrayOf(declared.Element with { Nullable = nullable }, false);
                }
                if (members.Length == 1)
                {
                    var single = Read(members[0]);
                    return ArrayOf(single.UntypedNull ? new("INT64", true) : single, false);
                }
                var values = members.Select(Read).ToArray();
                var entry = values is [{ Fields: not null }, ..] ? StructElements(values) : Combine(members, values, scope);
                return ArrayOf(entry, false);
            case GoogleSqlStructConstructorExpression record when record.Fields.Count <= QueryHintBuilder.MaxItems &&
                record.Fields is not [.., { TrailingComma: not null }] && record.Fields.All(f => f.Name is null):
                return Struct(record, record.Fields.Select(f => Read(f.Expression)).ToArray(), scope);
            case GoogleSqlIsExpression test when test.TargetKeyword.IsKeyword("NULL"):
                if (Conversions) Infer(test.Expression, sources, scope, depth + 1, context);
                return new("BOOL", false);
            case GoogleSqlBinaryExpression { Operators: [var op] } binary:
                if (op.IsKeyword("AND") || op.IsKeyword("OR"))
                {
                    var a = Infer(binary.Left, sources, scope, depth + 1, context);
                    var b = Infer(binary.Right, sources, scope, depth + 1, context);
                    return a.Type == "BOOL" && b.Type == "BOOL" ? new("BOOL", MayBeNull(a.Nullable, b.Nullable)) : Unsupported;
                }
                return Binary(binary, Read(binary.Left), Read(binary.Right), scope, context);
            case GoogleSqlCaseExpression { InputExpression: null } conditional:
                List<GoogleSqlExpressionNode> branches = [];
                foreach (var when in conditional.WhenClauses)
                {
                    if (Read(when.Condition).Type != "BOOL") return Unsupported;
                    branches.Add(when.Result);
                }
                if (conditional.ElseClause is { } fallback) branches.Add(fallback.Result);
                var common = Combine(branches, branches.Select(Read).ToArray(), scope);
                return conditional.ElseClause is null && common.Type is not null ? common with { Nullable = true } : common;
            case GoogleSqlFunctionCallExpression call when Positional(call):
                var nodes = call.Arguments.Select(a => a.Expression).ToArray();
                return Call(call, nodes, nodes.Select(Read).ToArray(), scope);
            default:
                return Unsupported;
        }
    }

    private static bool Positional(GoogleSqlFunctionCallExpression call) =>
        call.Arguments.Count <= QueryHintBuilder.MaxItems && call.Arguments is not [.., { TrailingComma: not null }] &&
        call.HavingExtreme is null && call.InCallLimit is null && call.InCallOrderBy is null &&
        call.NullsHandlingKeyword is null && call.Arguments.All(a => a.Name is null && a.Alias is null);

    private Value Binary(GoogleSqlBinaryExpression expression, Value left, Value right, int scope, string context)
    {
        var op = expression.Operators[0].Kind;
        bool? nullable = MayBeNull(left.Nullable, right.Nullable);
        if (op == GoogleSqlTokenKind.Concat && left.Type is "STRING" or "BYTES" && left.Type == right.Type)
            return new(left.Type, nullable);
        var comparison = op is GoogleSqlTokenKind.Equal or GoogleSqlTokenKind.NotEqual or GoogleSqlTokenKind.LessThan
            or GoogleSqlTokenKind.LessThanOrEqual or GoogleSqlTokenKind.GreaterThan or GoogleSqlTokenKind.GreaterThanOrEqual;
        if (!comparison && op is not (GoogleSqlTokenKind.Plus or GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Star
            or GoogleSqlTokenKind.Slash)) return Unsupported;
        if (left.Type is null || right.Type is null || Common([left, right]) is not { } type ||
            !(comparison ? Comparable(type) : Numeric(type))) return Unsupported;
        // INT64 division returns FLOAT64 by signature. Neither operand needs a coercion to FLOAT64.
        Convert(scope, expression.Left, left, type, context);
        Convert(scope, expression.Right, right, type, context);
        return new(comparison ? "BOOL" : op == GoogleSqlTokenKind.Slash && type == "INT64" ? "FLOAT64" : type, nullable);
    }

    private Value Combine(IReadOnlyList<GoogleSqlExpressionNode> expressions, Value[] arguments, int scope, bool coalesce = false)
    {
        if (Common(arguments) is not { } type) return Unsupported;
        bool? nullable = coalesce;
        for (var i = 0; i < arguments.Length; i++)
        {
            nullable = coalesce ? Coalesced(nullable, arguments[i].Nullable) : MayBeNull(nullable, arguments[i].Nullable);
            Convert(scope, expressions[i], arguments[i], type);
        }
        var element = arguments.FirstOrDefault(v => v.Element is not null)?.Element;
        if (element is not null) element = element with { Nullable = null };
        return new(type, nullable, Element: element);
    }

    private static string? FunctionName(GoogleSqlFunctionCallExpression call) =>
        call.Name.Segments is [{ Tokens: [var name] }] && name.Kind == GoogleSqlTokenKind.Word && name.Length <= 32
            ? name.Text.ToUpperInvariant() : null;

    private Value Struct(GoogleSqlStructConstructorExpression node, Value[] supplied, int scope)
    {
        Dictionary<string, Value> fields = new(StringComparer.Ordinal);
        if (node.ExplicitType is { } type)
        {
            var declared = Declared(type, parameters: false);
            if (declared.Fields is not { } names || names.Count != supplied.Length) return Unsupported;
            var index = 0;
            foreach (var (key, field) in names)
            {
                var source = supplied[index];
                if (node.Fields[index++].Alias is not null || field.Type is null || !Comparable(field.Type) ||
                    !CanAssign(source, field.Type)) return Unsupported;
                fields.Add(key, field with { Nullable = source.Nullable });
            }
            // Publish the field conversions only after the whole constructor validates.
            if (Conversions)
            {
                index = 0;
                foreach (var field in names.Values)
                {
                    Convert(scope, node.Fields[index].Expression, supplied[index], field.Type!);
                    index++;
                }
            }
        }
        else
        {
            // Tuple syntax (x.a, x.b) has anonymous fields. Only the untyped
            // STRUCT constructor inherits names from the supplied expressions.
            if (node.StructKeyword is null) return Unsupported;
            for (var i = 0; i < supplied.Length; i++)
            {
                var field = node.Fields[i];
                var name = field.Alias?.Alias is { } alias ? Identifier(alias) : OperandName(field.Expression);
                if (name is null || !fields.TryAdd(Key(name), supplied[i])) return Unsupported;
            }
        }
        return new("STRUCT", false, Fields: fields);
    }

    // GoogleSQL compares struct fields by position. Match names as well before exposing a field path.
    // Conservatively limit multi-element constructors to identical scalar layouts.
    private Value StructElements(Value[] values)
    {
        if (values[0].Fields is not { } first) return Unsupported;
        if (first.Count > remaining / values.Length) return TooDeep;
        remaining -= first.Count * values.Length;
        if (first.Values.Any(value => !Comparable(value.Type))) return Unsupported;
        var nullable = values[0].Nullable;
        var fields = new Dictionary<string, Value>(first, StringComparer.Ordinal);
        foreach (var value in values.Skip(1))
        {
            token.ThrowIfCancellationRequested();
            if (value.Fields is not { } row || !row.Keys.SequenceEqual(first.Keys)) return Unsupported;
            nullable = MayBeNull(nullable, value.Nullable);
            foreach (var (key, item) in row)
            {
                if (item.Type != fields[key].Type) return Unsupported;
                fields[key] = new(item.Type, MayBeNull(item.Nullable, fields[key].Nullable));
            }
        }
        return new("STRUCT", nullable, Fields: fields);
    }

    private Value Call(GoogleSqlFunctionCallExpression call, GoogleSqlExpressionNode[] expressions, Value[] args, int scope)
    {
        var name = FunctionName(call);
        if (name is null) return Routine(call, args, scope);
        var window = call.OverClause is not null;
        var computation = window ? "window" : "aggregate";
        if (window && (call.DistinctKeyword is not null || call.OverClause!.Specification is not { BaseWindowName: null })) return Unsupported;
        if (window && args.Length == 0 && name is "ROW_NUMBER" or "RANK" or "DENSE_RANK")
            return new("INT64", false, Computation: computation);
        if (args is [var argument])
        {
            var type = argument.Type;
            switch (name)
            {
                case "COUNT" when expressions[0] is not GoogleSqlStarExpression || call.DistinctKeyword is null:
                case "COUNTIF" when type == "BOOL":
                    return new("INT64", false, Computation: computation);
                case "SUM" or "AVG" when Numeric(type):
                    return new(name == "AVG" && type == "INT64" ? "FLOAT64" : type, true, Computation: computation);
                case "MIN" or "MAX" when Comparable(type):
                case "STRING_AGG" when type is "STRING" or "BYTES":
                case "LOGICAL_AND" or "LOGICAL_OR" when type == "BOOL":
                    return new(type, true, Computation: computation);
                case "ARRAY_AGG" when type is not null && argument.Element is null:
                    return ArrayOf(argument, true) with { Computation = computation };
                case "LAG" or "LEAD" when window && Comparable(type):
                    return new(type, true, Computation: computation);
            }
        }
        if (window || call.DistinctKeyword is not null) return Unsupported;
        switch (name)
        {
            case "IF" when args is [{ Type: "BOOL" }, _, _]:
                return Combine(expressions[1..], args[1..], scope);
            case "COALESCE" when args.Length > 0:
            case "IFNULL" when args.Length == 2:
                return Combine(expressions, args, scope, coalesce: true);
            case "LENGTH" or "BYTE_LENGTH" when args is [{ Type: "STRING" or "BYTES" }]:
            case "CHAR_LENGTH" when args is [{ Type: "STRING" }]:
            case "ARRAY_LENGTH" when args is [{ Element: not null }]:
                return new("INT64", args[0].Nullable);
            case "LOWER" or "UPPER" when args is [{ Type: "STRING" or "BYTES" }]:
            case "ABS" when args is [_] && Numeric(args[0].Type):
                return new(args[0].Type, args[0].Nullable);
            case "CONCAT" when args.Length > 0 && args[0].Type is "STRING" or "BYTES" && args.All(a => a.Type == args[0].Type):
                return new(args[0].Type, args.Aggregate((bool?)false, (nullable, arg) => MayBeNull(nullable, arg.Nullable)));
            default:
                return Unsupported;
        }
    }
}
