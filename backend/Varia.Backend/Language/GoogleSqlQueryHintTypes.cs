using System.Globalization;
using System.Text;
using Varia.Backend.BigQuery;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    // GoogleSQL strips type parameters on reads. Keep the declared bounds solely for assignment checks.
    internal static QueryHintType? Parameters(string type, long? length, long? precision, long? scale)
    {
        if (length is null && precision is null && scale is null) return new(type);
        if (length is not null)
            return type is "STRING" or "BYTES" && length is > 0 and <= 10_485_760 && precision is null && scale is null
                ? new(type, new((int)length, type == "STRING" ? "characters" : "bytes")) : null;
        var s = scale ?? 0;
        return type is "NUMERIC" or "BIGNUMERIC" && precision is > 0 && s >= 0 && s <= (type == "NUMERIC" ? 9 : 38)
            && precision >= s && precision <= s + (type == "NUMERIC" ? 29 : 38)
            ? new(type, Precision: (byte)precision, Scale: (byte)s) : null;
    }

    private Value Declared(GoogleSqlTypeNode node, bool parameters, int depth = 0)
    {
        token.ThrowIfCancellationRequested();
        if (depth >= 24) return TooDeep;
        switch (node)
        {
            case GoogleSqlSimpleTypeNode { Collate: null } simple when Scalar(simple.TypeName.Text) is { } type:
                QueryHintType? target = new(type);
                if (simple.Parameters is { Arguments: var args })
                {
                    if (!parameters || args.Count is not (1 or 2) || args[^1].TrailingComma is not null) return Unsupported;
                    static long? Size(GoogleSqlExpressionItem item) =>
                        item.Expression is GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral } literal &&
                        long.TryParse(literal.Token.Text, NumberStyles.None, CultureInfo.InvariantCulture, out var size) ? size : null;
                    if (Size(args[0]) is not { } first || args.Count == 2 && Size(args[1]) is null) return Unsupported;
                    target = type is "STRING" or "BYTES" && args.Count == 1
                        ? Parameters(type, first, null, null)
                        : Parameters(type, null, first, args.Count == 2 ? Size(args[1]) : null);
                }
                return target is null ? Unsupported : new(type, null, "syntax", Target: target);
            case GoogleSqlArrayTypeNode array:
                return ArrayOf(Declared(array.ElementType, parameters, depth + 1), null, "syntax");
            case GoogleSqlStructTypeNode record:
                Dictionary<string, Value> fields = new(StringComparer.Ordinal);
                foreach (var field in record.Fields)
                {
                    if (field.FieldName is not { } name || Identifier(name) is not { } text ||
                        field.ConstraintsAndOptions.Count != 0 || !fields.TryAdd(Key(text), Declared(field.FieldType, parameters, depth + 1)))
                        return Unsupported;
                }
                return new("STRUCT", null, "syntax", Fields: fields);
            default:
                return Unsupported;
        }
    }

    internal static Value ArrayOf(Value element, bool? nullable, string evidence = "inferred") =>
        element.Type is null || element.Element is not null ? Unsupported :
            new("ARRAY<" + element.Type + ">", nullable, evidence, Element: element with
                { Computation = null, LiteralKind = null, Extended = false });

    // Only publish a complete, ordered field list. A large or partly unknown shape keeps its
    // proven outer kind. Never put field names or other raw metadata in the type label.
    private static QueryHintType Display(Value value)
    {
        if (value.Fields is null && value.Element?.Fields is null) return new(value.Type!);
        var label = new StringBuilder();
        var count = 0;
        return new(Append(value, 0) && label.Length <= 192 ? label.ToString() : value.Type!);

        bool Append(Value item, int depth)
        {
            if (++count > 48 || depth > 8 || label.Length > 192 || item.Type is null) return false;
            if (item.Element is { } child)
            {
                label.Append("ARRAY<");
                if (!Append(child, depth + 1)) return false;
                label.Append('>');
            }
            else if (item.Fields is { } fields)
            {
                if (fields.Count == 0) return false;
                label.Append("STRUCT<");
                var first = true;
                foreach (var member in fields.Values)
                {
                    if (!first) label.Append(", ");
                    if (!Append(member, depth + 1)) return false;
                    first = false;
                }
                label.Append('>');
            }
            else label.Append(item.Type);
            return true;
        }
    }

    private static readonly Value TooDeep = new(null, null, Reason: "budget");
    private static readonly Value Ambiguous = new(null, null, Reason: "ambiguous");
    private static bool? MayBeNull(bool? a, bool? b) => a == true || b == true ? true : a == false && b == false ? false : null;
    private static bool? Coalesced(bool? a, bool? b) => a == false || b == false ? false : a == true && b == true ? true : null;
    private static bool Numeric(string? type) => type is "INT64" or "NUMERIC" or "BIGNUMERIC" or "FLOAT64";
    private static bool Comparable(string? type) => Numeric(type) || type is "BOOL" or "BYTES" or "STRING" or "DATE" or "DATETIME" or "TIMESTAMP" or "TIME";

    // Literal coercion is distinct from promoting two non-literal operands. In particular a FLOAT64
    // literal can fit a NUMERIC expression, whereas a FLOAT64 column forces inexact arithmetic.
    private static string? Common(IReadOnlyList<Value> values)
    {
        if (values.Count == 0) return null;
        string? result = null;
        var floats = false;
        var numbers = false;
        foreach (var value in values)
        {
            if (value.UntypedNull) continue;
            if (value.Type is not { } t || value.Fields is not null || value.Element?.Fields is not null) return null;
            if (value.LiteralKind == "float") floats = true;
            if (t == "NUMERIC" && value.LiteralKind is null) numbers = true;
            if (result is null || result == t) { result = t; continue; }
            if (!Numeric(result) || !Numeric(t)) return null;
            result = t == "FLOAT64" || result == "FLOAT64" ? "FLOAT64" :
                t == "BIGNUMERIC" || result == "BIGNUMERIC" ? "BIGNUMERIC" : "NUMERIC";
        }
        if (floats && !values.Any(v => v.Type == "FLOAT64" && v.LiteralKind is null))
        {
            // Do not guess an overload for a BIGNUMERIC plus an untyped floating literal.
            if (values.Any(v => v.Type == "BIGNUMERIC")) return null;
            if (numbers) return "NUMERIC";
        }
        return result ?? "INT64"; // A set consisting entirely of untyped NULL literals.
    }

    private static bool CanAssign(Value value, string target) => value.UntypedNull || value.Type == target ||
        value.Type == "INT64" && target is "NUMERIC" or "BIGNUMERIC" or "FLOAT64" ||
        value.Type is "NUMERIC" && target is "BIGNUMERIC" or "FLOAT64" ||
        value.Type is "BIGNUMERIC" && target == "FLOAT64" || value.LiteralKind == "float" && target == "NUMERIC";

    private Value Routine(GoogleSqlFunctionCallExpression call, Value[] args, int scope)
    {
        if (call.OverClause is not null || call.DistinctKeyword is not null ||
            catalog.Routine(call.Name) is not { Arguments: { } parameters, ReturnType: { } result, ReturnColumns: null } ||
            parameters.Length != args.Length) return Unsupported;
        for (var i = 0; i < args.Length; i++)
        {
            if (parameters[i] is not { Mode: null or "IN", Kind: null or "FIXED_TYPE", Aggregate: null or false, Type: { } type } ||
                Scalar(type.Kind) is not { } scalar || !CanAssign(args[i], scalar)) return Unsupported;
        }
        for (var i = 0; i < args.Length; i++)
            Convert(scope, call.Arguments[i].Expression, args[i], Scalar(parameters[i].Type!.Kind)!);
        return RoutineType(result, 0);
    }

    private Value RoutineType(BigQueryRoutineType type, int depth)
    {
        token.ThrowIfCancellationRequested();
        if (depth > 16 || --remaining < 0) return TooDeep;
        if (type.Kind == "ARRAY" && type.Element is { } element) return ArrayOf(RoutineType(element, depth + 1), null, "index");
        if (type.Kind == "STRUCT" && type.Fields is { } fields)
        {
            if (fields.Length > remaining) return TooDeep;
            Dictionary<string, Value> members = new(StringComparer.Ordinal);
            foreach (var field in fields)
                if (field.Name is not { } name || field.Type is null ||
                    !members.TryAdd(Key(name), RoutineType(field.Type, depth + 1))) return Unsupported;
            return new("STRUCT", null, "index", Fields: members);
        }
        return Scalar(type.Kind) is { } scalar ? new(scalar, null, "index") : Unsupported;
    }
}
