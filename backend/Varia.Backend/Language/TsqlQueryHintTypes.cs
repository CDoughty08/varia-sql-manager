using System.Globalization;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>Only built-in types with proven facets. Never promote an alias, an untyped column
/// or a missing capacity to a fully specified type.</summary>
internal static class TsqlQueryHintTypes
{
    private static bool Fixed(string name) => name is "tinyint" or "smallint" or "int" or "bigint" or "bit" or
        "money" or "smallmoney" or "date" or "datetime" or "smalldatetime" or "uniqueidentifier" or "real";
    private static bool Sized(string name) => name is "binary" or "varbinary" or "char" or "varchar" or "nchar" or "nvarchar";
    private static bool Unicode(string name) => name is "nchar" or "nvarchar";

    private static QueryHintType? Capacity(string name, int size)
    {
        var unit = Unicode(name) ? "utf16" : "bytes";
        if (size == -1 && name is "varchar" or "nvarchar" or "varbinary") return new(name, new("max", unit));
        return size >= 1 && size <= (Unicode(name) ? 4000 : 8000) ? new(name, new(size, unit)) : null;
    }

    private static QueryHintType? Number(string name, int precision, int scale) =>
        precision is >= 1 and <= 38 && scale >= 0 && scale <= precision
            ? new(name, Precision: (byte)precision, Scale: (byte)scale) : null;

    private static QueryHintType? Time(string name, int scale) =>
        scale is >= 0 and <= 7 ? new(name, Scale: (byte)scale) : null;

    internal static QueryHintType? Indexed(TypedDetail column)
    {
        if (column.UserDefinedType || column.TableType || column.SystemTypeId != column.UserTypeId) return null;
        var name = column.TypeName;
        if (Sized(name))
        {
            var bytes = column.MaxLength;
            if (Unicode(name) && bytes != -1)
                return bytes > 0 && bytes % 2 == 0 ? Capacity(name, bytes / 2) : null;
            return Capacity(name, bytes);
        }
        if (name is "decimal" or "numeric") return Number(name, column.Precision, column.Scale);
        if (name is "time" or "datetime2" or "datetimeoffset") return Time(name, column.Scale);
        return Fixed(name) ? new(name) : null;
    }

    internal static QueryHintType? Explicit(DataTypeReference dataType, bool cast)
    {
        if (dataType is not SqlDataTypeReference sql) return null;
        var name = sql.SqlDataTypeOption.ToString().ToLowerInvariant();
        var args = sql.Parameters;
        int Parameter(int index, int fallback) => index >= args.Count ? fallback :
            args[index] is IntegerLiteral literal && Integer(literal, out var value) ? value : -2;
        if (args.Count <= 1 && Sized(name))
            return Capacity(name, args is [MaxLiteral] ? -1 : Parameter(0, cast ? 30 : 1));
        if (args.Count <= 2 && name is "decimal" or "numeric") return Number(name, Parameter(0, 18), Parameter(1, 0));
        if (args.Count <= 1 && name is "time" or "datetime2" or "datetimeoffset") return Time(name, Parameter(0, 7));
        return args.Count == 0 && Fixed(name) ? new(name) : null;
    }

    internal static QueryHintType? LiteralType(Literal literal) => literal switch
    {
        IntegerLiteral i when Integer(i, out _) => new("int"),
        StringLiteral { IsNational: true } s => Capacity("nvarchar", s.Value.Length),
        // Only ASCII has a known byte count without a code page or UTF-8 collation.
        StringLiteral s when s.Value.All(ch => ch <= 127) => Capacity("varchar", s.Value.Length),
        _ => null
    };

    private static bool Integer(IntegerLiteral literal, out int value) =>
        int.TryParse(literal.Value, NumberStyles.None, CultureInfo.InvariantCulture, out value);

    internal static bool? CastNullable(CastCall cast, QueryHintType target)
    {
        if (cast.Parameter is NullLiteral) return true;
        if (cast.Parameter is IntegerLiteral i && Integer(i, out var value))
        {
            if (target.Base is "int" or "bigint" or "bit" || target.Base == "tinyint" && value <= byte.MaxValue ||
                target.Base == "smallint" && value <= short.MaxValue) return false;
        }
        if (cast.Parameter is StringLiteral && target.Base is "char" or "nchar" or "varchar" or "nvarchar") return false;
        return null;
    }
}
