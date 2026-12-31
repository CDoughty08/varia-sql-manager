using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

// Common types (CASE, sets) and the type of an arithmetic result have different precision rules.
// Neither of those types necessarily describes the coercion of an individual operand.
internal static partial class TsqlQueryHintTypes
{
    internal static bool Text(QueryHintType type) => type.Base is "char" or "nchar" or "varchar" or "nvarchar";
    internal static bool Decimal(QueryHintType type) => type.Base is "decimal" or "numeric";
    internal static bool Integral(QueryHintType type) => type.Base is "tinyint" or "smallint" or "int" or "bigint";

    private static int Rank(QueryHintType type) => type.Base switch
    {
        "tinyint" => 1, "smallint" => 2, "int" => 3, "bigint" => 4,
        "smallmoney" => 5, "money" => 6, "decimal" or "numeric" => 7,
        _ => 0
    };

    internal static QueryHintType? NumericOperand(QueryHintType input, QueryHintType other)
    {
        if (Rank(input) == 0 || Rank(other) == 0) return null;
        if (Rank(input) >= Rank(other)) return input;
        return Decimal(other) ? AsDecimal(input) : other;
    }

    private static QueryHintType AsDecimal(QueryHintType type) => type.Base switch
    {
        "tinyint" => new("decimal", Precision: 3, Scale: 0),
        "smallint" => new("decimal", Precision: 5, Scale: 0),
        "int" => new("decimal", Precision: 10, Scale: 0),
        "bigint" => new("decimal", Precision: 19, Scale: 0),
        "smallmoney" => new("decimal", Precision: 10, Scale: 4),
        "money" => new("decimal", Precision: 19, Scale: 4),
        _ => type
    };

    internal static QueryHintType? Common(QueryHintType a, QueryHintType b)
    {
        if (a == b) return a;
        if (Sized(a.Base) && Sized(b.Base)) return CombineWidths(a, b, add: false);
        if (Text(a) && Integral(b)) return b;
        if (Text(b) && Integral(a)) return a;
        if (Rank(a) == 0 || Rank(b) == 0) return null;
        if (Decimal(a) || Decimal(b)) return DecimalResult(a, b, null);
        return Rank(a) > Rank(b) ? a : b;
    }

    internal static QueryHintType? Arithmetic(QueryHintType a, QueryHintType b, BinaryExpressionType op)
    {
        if (op is not (BinaryExpressionType.Add or BinaryExpressionType.Subtract or BinaryExpressionType.Multiply
            or BinaryExpressionType.Divide or BinaryExpressionType.Modulo)) return null;
        if (op == BinaryExpressionType.Add && Sized(a.Base) && Sized(b.Base)) return CombineWidths(a, b, add: true);
        if (Rank(a) == 0 || Rank(b) == 0) return null;
        if (Decimal(a) || Decimal(b)) return DecimalResult(a, b, op);
        if (op == BinaryExpressionType.Modulo && (!Integral(a) || !Integral(b))) return null;
        return Rank(a) > Rank(b) ? a : b;
    }

    private static QueryHintType? CombineWidths(QueryHintType a, QueryHintType b, bool add)
    {
        if (a.Capacity is not { } left || b.Capacity is not { } right || Text(a) != Text(b)) return null;
        // Do not reinterpret a byte budget as a number of Unicode characters.
        if (left.Unit != right.Unit) return null;
        var name = a.Base == b.Base ? a.Base : !Text(a) ? "varbinary" : Unicode(a.Base) ? "nvarchar" : "varchar";
        if (left.Size is not int x || right.Size is not int y) return Capacity(name, -1);
        return Capacity(name, add ? Math.Min(x + y, Unicode(name) ? 4000 : 8000) : Math.Max(x, y));
    }

    private static QueryHintType? DecimalResult(QueryHintType left, QueryHintType right, BinaryExpressionType? op)
    {
        var a = AsDecimal(left);
        var b = AsDecimal(right);
        int p1 = a.Precision!.Value, s1 = a.Scale!.Value, p2 = b.Precision!.Value, s2 = b.Scale!.Value;
        int whole = Math.Max(p1 - s1, p2 - s2), scale = Math.Max(s1, s2);
        switch (op)
        {
            case BinaryExpressionType.Add:
            case BinaryExpressionType.Subtract:
                // Preserve the operands' integral places first. A carry only widens precision if there is room.
                scale = Math.Min(scale, 38 - whole);
                var name = left.Base == "numeric" || right.Base == "numeric" ? "numeric" : "decimal";
                return Number(name, Math.Min(38, whole + scale + 1), scale);
            case BinaryExpressionType.Modulo:
                whole = Math.Min(p1 - s1, p2 - s2);
                break;
            case BinaryExpressionType.Multiply:
                scale = s1 + s2;
                whole = p1 + p2 + 1 - scale;
                break;
            case BinaryExpressionType.Divide:
                whole = p1 - s1 + s2;
                scale = Math.Max(6, s1 + p2 + 1);
                break;
        }
        var precision = Math.Min(38, whole + scale);
        // SQL Server preserves at least six fractional digits on large products and quotients,
        // unless the original result already has a smaller scale. Overflow is still possible.
        var floor = op is BinaryExpressionType.Multiply or BinaryExpressionType.Divide ? 6 : 0;
        return Number("decimal", precision, Math.Min(scale, Math.Max(floor, 38 - whole)));
    }

    internal static QueryHintType? Reduction(string name, QueryHintType input) => name switch
    {
        "MIN" or "MAX" when input.Base is not ("bit" or "binary" or "varbinary") => input,
        "ABS" or "SUM" or "AVG" when Integral(input) => input.Base == "bigint" ? input : new("int"),
        // Use the result metadata SQL Server exposes for ABS, which keeps the input precision and scale.
        "ABS" when Decimal(input) => input,
        "SUM" or "AVG" when Decimal(input) =>
            Number("decimal", 38, name == "AVG" ? Math.Max(6, (int)input.Scale!.Value) : input.Scale!.Value),
        "ABS" or "SUM" or "AVG" when input.Base is "smallmoney" or "money" => new("money"),
        "ABS" or "SUM" or "AVG" when input.Base == "real" => new("float"),
        _ => null
    };
}
