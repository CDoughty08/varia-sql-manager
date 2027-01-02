using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow.Destinations;

/// <summary>One mapped SQL Server target. Use the same OLE DB conversion before bulk copy
/// and row-level INSERT. The pipeline buffer remains in its original SSIS type.</summary>
internal sealed record OleDbDestinationColumn(string Name, SqlDbType SqlType, int Precision = 0, int Scale = 0, int Size = 0)
{
    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

    public static OleDbDestinationColumn FromSchema(DataRow row)
    {
        int Number(string field) => row[field] is DBNull ? 0 : Convert.ToInt32(row[field], Invariant);
        return new OleDbDestinationColumn((string)row[SchemaTableColumn.ColumnName],
            (SqlDbType)Number(SchemaTableColumn.ProviderType), Number(SchemaTableColumn.NumericPrecision),
            Number(SchemaTableColumn.NumericScale), Number(SchemaTableColumn.ColumnSize));
    }

    // Keep the existing reader and parameter behavior for unrelated source/target pairs.
    private Type? MappedType(SsisDataType source) => SqlType switch
    {
        SqlDbType.Bit when source.IsDecimalLike => typeof(bool),
        SqlDbType.TinyInt when source.IsDecimalLike || source.IsFloatingPoint => typeof(byte),
        SqlDbType.SmallInt when source.IsDecimalLike || source.IsFloatingPoint || source.IsBoolean => typeof(short),
        SqlDbType.Int when source.IsDecimalLike || source.IsFloatingPoint || source.IsBoolean => typeof(int),
        SqlDbType.BigInt when source.IsDecimalLike || source.IsFloatingPoint || source.IsBoolean => typeof(long),
        SqlDbType.Float when source.IsDecimalLike => typeof(double),
        SqlDbType.Real when source.IsDecimalLike => typeof(float),
        SqlDbType.Decimal or SqlDbType.Money or SqlDbType.SmallMoney when source.IsDecimalLike => typeof(decimal),
        SqlDbType.Char or SqlDbType.VarChar or SqlDbType.Text or SqlDbType.NChar or SqlDbType.NVarChar or SqlDbType.NText
            when source.IsDecimalLike || source.IsTime || source.Kind is SsisDataTypeKind.Guid or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2 => typeof(string),
        SqlDbType.Time when source.IsDateTime => typeof(TimeSpan),
        SqlDbType.Date or SqlDbType.DateTime or SqlDbType.DateTime2 or SqlDbType.SmallDateTime
            when source.IsNumeric || source.IsTime => typeof(DateTime),
        _ => null
    };

    public Type FieldType(SsisDataType source) => MappedType(source) ?? PipelineTypeConverter.ToClrType(source);

    public void Bind(SqlParameter parameter, SsisDataType source, object? value)
    {
        if (MappedType(source) is null)
        {
            OleDbDestinationOperator.ConfigureParameterType(parameter, source);
            OleDbDestinationOperator.BindParameterValue(parameter, value);
            return;
        }
        parameter.SqlDbType = SqlType;
        if (SqlType == SqlDbType.Decimal) parameter.Precision = checked((byte)Precision);
        if (SqlType is SqlDbType.Decimal or SqlDbType.Time)
            parameter.Scale = checked((byte)Scale);
        parameter.Value = ConvertValue(source, value);
    }

    public object ConvertValue(SsisDataType source, object? value)
    {
        if (value is null or DBNull or SqlDecimal { IsNull: true }) return DBNull.Value;
        if (MappedType(source) is null) return value;
        try
        {
            return SqlType switch
            {
                SqlDbType.Bit when value is SqlDecimal flag => flag.CompareTo(new SqlDecimal(0)) != 0,
                SqlDbType.TinyInt => checked((byte)Integer(source, value)),
                SqlDbType.SmallInt => checked((short)Integer(source, value)),
                SqlDbType.Int => checked((int)Integer(source, value)),
                SqlDbType.BigInt => Integer(source, value),
                SqlDbType.Float when value is SqlDecimal d => d.ToDouble(),
                SqlDbType.Real when value is SqlDecimal f => (float)f.ToDouble(),
                SqlDbType.Decimal when value is SqlDecimal number => DecimalValue(source, number),
                SqlDbType.Money or SqlDbType.SmallMoney when value is SqlDecimal amount => Money(source, amount),
                SqlDbType.Char or SqlDbType.VarChar or SqlDbType.Text or SqlDbType.NChar or SqlDbType.NVarChar or SqlDbType.NText
                    when value is DateTime timestamp => TimestampText(timestamp),
                SqlDbType.Time when value is DateTime date && Scale is >= 0 and <= 7
                    && date.Ticks % (long)Math.Pow(10, 7 - Scale) == 0 => date.TimeOfDay,
                _ => throw Unsupported(source)
            };
        }
        catch (Exception ex) when (ex is OverflowException or SqlTypeException or InvalidCastException or FormatException or ArgumentException)
        {
            throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                $"OLE DB Destination cannot convert {source.ToSsisString()} to {SqlType} for column '{Name}'. Check the value range and column size.");
        }
    }

    private SsisEngineException Unsupported(SsisDataType source) => new(SsisEngineErrorCodes.DataFlowFailed,
        $"Local .NET cannot reproduce the OLE DB conversion from {source.ToSsisString()} to {SqlType} for column '{Name}'. Convert it in the source query or run on Windows SSIS.");

    private long Integer(SsisDataType source, object value) => value switch
    {
        bool flag => flag ? -1L : 0L,
        SqlDecimal number => checked((long)ExactScale(source, number, 0).Value),
        double or float => checked((long)Math.Round(Convert.ToDouble(value, Invariant), MidpointRounding.AwayFromZero)),
        _ => throw Unsupported(source)
    };

    private SqlDecimal ExactScale(SsisDataType source, SqlDecimal number, int scale)
    {
        if (number.Scale <= scale) return number;
        var reduced = SqlDecimal.AdjustScale(number, scale - number.Scale, false);
        // Do not guess whether the native provider would round or truncate this pair.
        return reduced.CompareTo(number) == 0 ? reduced : throw Unsupported(source);
    }

    private SqlDecimal DecimalValue(SsisDataType source, SqlDecimal number)
    {
        // DT_CY loses excess fractional digits toward zero before the provider sees the decimal.
        if (number.Scale > Scale)
            number = source.Kind == SsisDataTypeKind.Cy
                ? SqlDecimal.AdjustScale(number, Scale - number.Scale, false)
                : ExactScale(source, number, Scale);
        return SqlDecimal.ConvertToPrecScale(number, Precision, Scale);
    }

    private decimal Money(SsisDataType source, SqlDecimal number)
    {
        var amount = new SqlMoney(ExactScale(source, number, 4).Value).Value;
        if (SqlType == SqlDbType.SmallMoney && (amount is < -214748.3648m or > 214748.3647m))
            throw new OverflowException();
        return amount;
    }

    private string TimestampText(DateTime timestamp)
    {
        var text = timestamp.ToString("yyyy-MM-dd HH:mm:ss.fffffff'00'", Invariant);
        if (Size > 0 && text.Length > Size) throw new OverflowException();
        return text;
    }
}
