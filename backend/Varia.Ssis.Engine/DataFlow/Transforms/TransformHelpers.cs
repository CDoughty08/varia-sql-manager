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

    public SsisExpressionEvaluationResult Evaluate(SsisExpressionParseResult compiled) =>
        SsisExpressionEngine.EvaluateParsed(compiled, _ctx);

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
    /// numeric types (<c>int</c>, <c>long</c>, <c>decimal</c>, <c>SqlDecimal</c>, <c>float</c>, <c>double</c>),
    /// <c>byte[]</c> sequences, and case-sensitive/insensitive strings.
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
        if (IsNumericObject(value))
        {
            var d = ConvertToDoubleCanonical(value);
            if (d == 0.0) d = 0.0; // normalize -0.0 to +0.0
            return d.GetHashCode();
        }
        return value.GetHashCode();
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
