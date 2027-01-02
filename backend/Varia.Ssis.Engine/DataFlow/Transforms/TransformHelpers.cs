using System.Data.SqlTypes;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// Reusable row-scoped <see cref="SsisExpressionEvaluationContext"/> backed by lazy column and
/// <c>#{LineageId}</c> lookups directly into the current <see cref="PipelineBatch"/> row,
/// eliminating per-row dictionary allocations while evaluating compiled <see cref="SsisExpressionParseResult"/> ASTs.
/// </summary>
internal sealed class RowExpressionScope
{
    private readonly SsisExpressionEvaluationContext _ctx;
    private PipelineBatch? _batch;
    private int _rowIndex;

    public RowExpressionScope(PipelineOperatorContext opContext)
    {
        _ctx = opContext.TaskContext.RuntimeState.BuildExpressionContext(opContext.TaskContext.Scope);
        _ctx.LazyColumnResolver = ResolveByName;
        _ctx.LazyLineageResolver = ResolveByLineage;
    }

    public void BindRow(PipelineBatch batch, int rowIndex)
    {
        _batch = batch;
        _rowIndex = rowIndex;
    }

    public static SsisExpressionParseResult Parse(string expression, PipelineSchema inputSchema) =>
        SsisExpressionParser.Parse(expression, isInputColumn: inputSchema.HasUniqueColumnName);

    public SsisExpressionEvaluationResult Evaluate(SsisExpressionParseResult compiled, bool allowStringCastTruncation = false) =>
        SsisExpressionEngine.EvaluateParsed(compiled, _ctx, allowStringCastTruncation: allowStringCastTruncation);

    private SsisExpressionVariableBinding? ResolveByName(string name)
    {
        var b = _batch;
        if (b is null || !b.Schema.TryGetOrdinalByName(name, out var ord)) return null;
        return BuildBinding(b, ord);
    }

    private SsisExpressionVariableBinding? ResolveByLineage(string lineageId)
    {
        var b = _batch;
        if (b is null || !b.Schema.TryGetOrdinalByLineageId(lineageId, out var ord)) return null;
        return BuildBinding(b, ord);
    }

    private SsisExpressionVariableBinding BuildBinding(PipelineBatch batch, int ordinal)
    {
        var col = batch.Schema[ordinal];
        var val = batch.Columns[ordinal].GetSsisValue(_rowIndex);
        return new SsisExpressionVariableBinding(
            Namespace: "Column",
            Name: col.Name,
            Value: val,
            Sensitive: false,
            IsOverride: false,
            IsColumn: true,
            InvalidDesignValueError: null,
            ReadOnly: false,
            LineageId: col.LineageId);
    }
}

public readonly record struct SortKeySpec(
    int ColumnIndex,
    bool Descending,
    bool IgnoreCase);

/// <summary>
/// Typed SSIS cell/key comparator shared by <c>Sort</c>, <c>Merge</c>, <c>Merge Join</c>, and <c>Aggregate</c>.
/// Matches SSIS NULL ordering (NULLs sort first in ascending order) and supports ordinal vs case-insensitive string comparison.
/// </summary>
internal static class PipelineValueComparer
{
    public static int CompareCells(PipelineColumnBuffer leftCol, int leftRow, PipelineColumnBuffer rightCol, int rightRow, bool ignoreCase = false)
    {
        var leftNull = leftCol.IsNull(leftRow);
        var rightNull = rightCol.IsNull(rightRow);
        if (leftNull && rightNull) return 0;
        if (leftNull) return -1;
        if (rightNull) return 1;

        // P2-24: Zero-boxing fast path when both column buffers share the same SSIS data type kind.
        var kind = leftCol.Column.DataType.Kind;
        if (kind == rightCol.Column.DataType.Kind)
        {
            switch (kind)
            {
                case SsisDataTypeKind.I4:
                    return leftCol.GetInt32(leftRow).CompareTo(rightCol.GetInt32(rightRow));
                case SsisDataTypeKind.I8:
                    return leftCol.GetInt64(leftRow).CompareTo(rightCol.GetInt64(rightRow));
                case SsisDataTypeKind.I2:
                    return leftCol.GetInt16(leftRow).CompareTo(rightCol.GetInt16(rightRow));
                case SsisDataTypeKind.I1:
                    return leftCol.GetSByte(leftRow).CompareTo(rightCol.GetSByte(rightRow));
                case SsisDataTypeKind.UI1:
                    return leftCol.GetByte(leftRow).CompareTo(rightCol.GetByte(rightRow));
                case SsisDataTypeKind.UI2:
                    return leftCol.GetUInt16(leftRow).CompareTo(rightCol.GetUInt16(rightRow));
                case SsisDataTypeKind.UI4:
                    return leftCol.GetUInt32(leftRow).CompareTo(rightCol.GetUInt32(rightRow));
                case SsisDataTypeKind.UI8:
                    return leftCol.GetUInt64(leftRow).CompareTo(rightCol.GetUInt64(rightRow));
                case SsisDataTypeKind.Bool:
                    return leftCol.GetBool(leftRow).CompareTo(rightCol.GetBool(rightRow));
                case SsisDataTypeKind.R4:
                    return leftCol.GetSingle(leftRow).CompareTo(rightCol.GetSingle(rightRow));
                case SsisDataTypeKind.R8:
                    return leftCol.GetDouble(leftRow).CompareTo(rightCol.GetDouble(rightRow));
                case SsisDataTypeKind.Cy:
                case SsisDataTypeKind.Decimal:
                case SsisDataTypeKind.Numeric:
                    return leftCol.GetSqlDecimal(leftRow).CompareTo(rightCol.GetSqlDecimal(rightRow));
                case SsisDataTypeKind.Date:
                case SsisDataTypeKind.DbDate:
                case SsisDataTypeKind.DbTimestamp:
                case SsisDataTypeKind.DbTimestamp2:
                case SsisDataTypeKind.FileTime:
                    return leftCol.GetDateTime(leftRow).CompareTo(rightCol.GetDateTime(rightRow));
                case SsisDataTypeKind.DbTimestampOffset:
                    return leftCol.GetDateTimeOffset(leftRow).CompareTo(rightCol.GetDateTimeOffset(rightRow));
                case SsisDataTypeKind.DbTime:
                case SsisDataTypeKind.DbTime2:
                    return leftCol.GetTimeSpan(leftRow).CompareTo(rightCol.GetTimeSpan(rightRow));
                case SsisDataTypeKind.Guid:
                    return leftCol.GetGuid(leftRow).CompareTo(rightCol.GetGuid(rightRow));
                case SsisDataTypeKind.Str:
                case SsisDataTypeKind.Wstr:
                case SsisDataTypeKind.Text:
                case SsisDataTypeKind.NText:
                {
                    var ls = leftCol.GetString(leftRow);
                    var rs = rightCol.GetString(rightRow);
                    return ignoreCase
                        ? StringComparer.OrdinalIgnoreCase.Compare(ls, rs)
                        : StringComparer.Ordinal.Compare(ls, rs);
                }
                case SsisDataTypeKind.Bytes:
                case SsisDataTypeKind.Image:
                {
                    var lb = leftCol.GetBytes(leftRow);
                    var rb = rightCol.GetBytes(rightRow);
                    return lb.AsSpan().SequenceCompareTo(rb.AsSpan());
                }
            }
        }

        var leftVal = leftCol.GetValueAsObject(leftRow);
        var rightVal = rightCol.GetValueAsObject(rightRow);
        return CompareNonNullValues(leftVal!, rightVal!, ignoreCase);
    }

    public static int CompareNonNullValues(object left, object right, bool ignoreCase = false)
    {
        if (left is string ls && right is string rs)
        {
            return ignoreCase
                ? StringComparer.OrdinalIgnoreCase.Compare(ls, rs)
                : StringComparer.Ordinal.Compare(ls, rs);
        }

        if (left is int li && right is int ri) return li.CompareTo(ri);
        if (left is long ll && right is long rl) return ll.CompareTo(rl);
        if (left is short ls2 && right is short rs2) return ls2.CompareTo(rs2);
        if (left is byte lb && right is byte rb) return lb.CompareTo(rb);
        if (left is sbyte lsb && right is sbyte rsb) return lsb.CompareTo(rsb);
        if (left is ushort lu2 && right is ushort ru2) return lu2.CompareTo(ru2);
        if (left is uint lu4 && right is uint ru4) return lu4.CompareTo(ru4);
        if (left is ulong lu8 && right is ulong ru8) return lu8.CompareTo(ru8);
        if (left is bool lbo && right is bool rbo) return lbo.CompareTo(rbo);
        if (left is float lf && right is float rf) return lf.CompareTo(rf);
        if (left is double ld && right is double rd) return ld.CompareTo(rd);
        if (left is SqlDecimal lsd && right is SqlDecimal rsd) return lsd.CompareTo(rsd);
        if (left is decimal ldec && right is decimal rdec) return ldec.CompareTo(rdec);
        if (left is DateTime ldt && right is DateTime rdt) return ldt.CompareTo(rdt);
        if (left is DateTimeOffset ldto && right is DateTimeOffset rdto) return ldto.CompareTo(rdto);
        if (left is TimeSpan lts && right is TimeSpan rts) return lts.CompareTo(rts);
        if (left is Guid lg && right is Guid rg) return lg.CompareTo(rg);
        if (left is byte[] lba && right is byte[] rba) return lba.AsSpan().SequenceCompareTo(rba.AsSpan());

        if (left.GetType() == right.GetType() && left is IComparable cmp)
        {
            return cmp.CompareTo(right);
        }

        // Cross-numeric fallback: if either operand is float/double, compare in IEEE-754 double space
        // so large doubles (|d| > 1e38) or NaN/Infinity never overflow SqlDecimal.
        if (IsNumericObject(left) && IsNumericObject(right))
        {
            if (left is float or double || right is float or double)
            {
                return ConvertToDoubleCanonical(left).CompareTo(ConvertToDoubleCanonical(right));
            }

            var dl = ToSqlDecimalSafe(left);
            var dr = ToSqlDecimalSafe(right);
            return dl.CompareTo(dr);
        }

        return StringComparer.Ordinal.Compare(left.ToString(), right.ToString());
    }

    /// <summary>
    /// Computes a canonical hash code consistent with <see cref="CompareNonNullValues"/> across
    /// numeric types (<c>int</c>, <c>long</c>, <c>ulong</c>, <c>decimal</c>, <c>SqlDecimal</c>, <c>float</c>, <c>double</c>)
    /// WITHOUT 53-bit IEEE-754 double truncation on 64-bit integers or 128-bit decimals,
    /// as well as <c>byte[]</c> sequences and case-sensitive/insensitive strings.
    /// </summary>
    public static int GetCanonicalHashCode(object? value, bool ignoreCase = false)
    {
        if (value is null) return 0;
        if (value is string s)
        {
            return ignoreCase
                ? StringComparer.OrdinalIgnoreCase.GetHashCode(s)
                : StringComparer.Ordinal.GetHashCode(s);
        }
        if (value is byte[] bytes)
        {
            var hc = new HashCode();
            hc.Add(bytes.Length);
            hc.AddBytes(bytes);
            return hc.ToHashCode();
        }
        return value switch
        {
            int i => HashExactInt64(i),
            long l => HashExactInt64(l),
            short sh => HashExactInt64(sh),
            sbyte sb => HashExactInt64(sb),
            byte b => HashExactInt64(b),
            ushort us => HashExactInt64(us),
            uint ui => HashExactInt64(ui),
            ulong ul => ul <= (ulong)long.MaxValue ? HashExactInt64((long)ul) : HashCanonicalSqlDecimal(new SqlDecimal((decimal)ul)),
            decimal m => HashCanonicalDecimal(m),
            SqlDecimal sd => HashCanonicalSqlDecimal(sd),
            double d => HashCanonicalDouble(d),
            float f => HashCanonicalDouble(f),
            _ => value.GetHashCode(),
        };
    }

    private static int HashExactInt64(long value) => HashCode.Combine(1, value);

    private static int HashCanonicalDecimal(decimal value)
    {
        if (value == 0m) return HashExactInt64(0L);
        if (decimal.Truncate(value) == value && value >= long.MinValue && value <= long.MaxValue)
        {
            return HashExactInt64((long)value);
        }
        return HashCanonicalSqlDecimal(new SqlDecimal(value));
    }

    private static int HashCanonicalSqlDecimal(SqlDecimal value)
    {
        if (value.IsNull) return 0;
        if (value == 0) return HashExactInt64(0L);

        // Strip trailing fractional zeros so 1.50 and 1.5 hash identically.
        var normalized = StripTrailingZeros(value);
        if (normalized.Scale == 0 && normalized >= new SqlDecimal(long.MinValue) && normalized <= new SqlDecimal(long.MaxValue))
        {
            return HashExactInt64((long)(decimal)normalized);
        }

        var data = normalized.Data;
        return HashCode.Combine(2, normalized.IsPositive, normalized.Scale, data[0], data[1], data[2], data[3]);
    }

    private static SqlDecimal StripTrailingZeros(SqlDecimal value)
    {
        var scale = value.Scale;
        if (scale == 0) return value;

        var current = value;
        while (scale > 0)
        {
            var truncated = SqlDecimal.AdjustScale(current, -1, fRound: false);
            var restored = SqlDecimal.AdjustScale(truncated, 1, fRound: false);
            if (restored != current) break;
            current = truncated;
            scale--;
        }
        return current;
    }

    private static int HashCanonicalDouble(double d)
    {
        if (d == 0.0) return HashExactInt64(0L);
        if (double.IsFinite(d))
        {
            // Exact integers within IEEE-754 double's 53-bit exact integer range hash via HashExactInt64
            // so 42.0d == 42L == 42 == 42m.
            if (Math.Abs(d) <= 9007199254740992.0 && Math.Truncate(d) == d)
            {
                return HashExactInt64((long)d);
            }
            // Exact finite binary fractions representable cleanly in decimal (e.g. 1.5d == 1.5m).
            if (Math.Abs(d) <= 7.9e28)
            {
                try
                {
                    var m = (decimal)d;
                    if ((double)m == d)
                    {
                        return HashCanonicalDecimal(m);
                    }
                }
                catch (OverflowException) { }
            }
        }
        return HashCode.Combine(3, d);
    }

    public static int CompareRowsByKeys(PipelineBatch leftBatch, int leftRow, PipelineBatch rightBatch, int rightRow, IReadOnlyList<SortKeySpec> keys)
    {
        for (var k = 0; k < keys.Count; k++)
        {
            var key = keys[k];
            var cmp = CompareCells(leftBatch.Columns[key.ColumnIndex], leftRow, rightBatch.Columns[key.ColumnIndex], rightRow, key.IgnoreCase);
            if (cmp != 0) return key.Descending ? -cmp : cmp;
        }
        return 0;
    }

    private static bool IsNumericObject(object v) =>
        v is sbyte or byte or short or ushort or int or uint or long or ulong or float or double or decimal or SqlDecimal;

    private static double ConvertToDoubleCanonical(object v) => v switch
    {
        double d => d,
        float f => f,
        SqlDecimal sd => sd.ToDouble(),
        decimal m => (double)m,
        _ => Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture),
    };

    private static SqlDecimal ToSqlDecimalSafe(object v) => v switch
    {
        SqlDecimal sd => sd,
        decimal d => new SqlDecimal(d),
        long l => new SqlDecimal(l),
        int i => new SqlDecimal(i),
        double db => new SqlDecimal(db),
        float fl => new SqlDecimal(fl),
        _ => new SqlDecimal(Convert.ToDecimal(v, System.Globalization.CultureInfo.InvariantCulture)),
    };
}

internal sealed class PipelineValueEqualityComparer : IEqualityComparer<object>
{
    private readonly bool _ignoreCase;

    public PipelineValueEqualityComparer(bool ignoreCase = false)
    {
        _ignoreCase = ignoreCase;
    }

    public new bool Equals(object? x, object? y)
    {
        if (ReferenceEquals(x, y)) return true;
        if (x is null || y is null) return false;
        return PipelineValueComparer.CompareNonNullValues(x, y, _ignoreCase) == 0;
    }

    public int GetHashCode(object obj) => PipelineValueComparer.GetCanonicalHashCode(obj, _ignoreCase);
}
