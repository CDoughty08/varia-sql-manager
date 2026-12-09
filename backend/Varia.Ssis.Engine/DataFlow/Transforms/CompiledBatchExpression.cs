using System.Data.SqlTypes;
using System.Globalization;
using System.Text;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// Unboxed tagged value used by <see cref="CompiledBatchExpression"/> to evaluate SSIS Data Flow
/// expressions across columnar <see cref="PipelineBatch"/> rows with zero per-node heap allocations.
/// </summary>
internal struct FastVal
{
    public SsisDataTypeKind Kind;
    public bool IsNull;
    public bool IsError;
    public bool IsTruncated;
    public long IntVal;      // Bool (0/1), I1..I8, UI1..UI8, DateTime.ToBinary()
    public double DoubleVal; // R4, R8
    public SqlDecimal DecVal;// Cy, Decimal, Numeric
    public string? StrVal;   // Str, Wstr, Text, NText
    public int MaxLen;
    public int CodePage;

    public static FastVal Null(SsisDataTypeKind kind) => new() { Kind = kind, IsNull = true };
    public static FastVal Error() => new() { IsError = true };
    public static FastVal FromBool(bool v) => new() { Kind = SsisDataTypeKind.Bool, IntVal = v ? 1 : 0 };
    public static FastVal FromInt32(int v) => new() { Kind = SsisDataTypeKind.I4, IntVal = v };
    public static FastVal FromInt64(long v) => new() { Kind = SsisDataTypeKind.I8, IntVal = v };
    public static FastVal FromSingle(float v) => new() { Kind = SsisDataTypeKind.R4, DoubleVal = v };
    public static FastVal FromDouble(double v) => new() { Kind = SsisDataTypeKind.R8, DoubleVal = v };
    public static FastVal FromDecimal(SqlDecimal v, SsisDataTypeKind kind = SsisDataTypeKind.Numeric) => new() { Kind = kind, DecVal = v };
    public static FastVal FromDateTime(DateTime v, SsisDataTypeKind kind = SsisDataTypeKind.DbTimestamp2) => new() { Kind = kind, IntVal = v.ToBinary() };
    public static FastVal FromString(string s, SsisDataTypeKind kind = SsisDataTypeKind.Wstr, int maxLen = 4000, int codePage = 1252, bool truncated = false) =>
        new() { Kind = kind, StrVal = s, MaxLen = maxLen, CodePage = codePage, IsTruncated = truncated };

    public bool IsInteger => Kind is SsisDataTypeKind.I1 or SsisDataTypeKind.I2 or SsisDataTypeKind.I4 or SsisDataTypeKind.I8
        or SsisDataTypeKind.UI1 or SsisDataTypeKind.UI2 or SsisDataTypeKind.UI4 or SsisDataTypeKind.UI8;

    public bool IsFloat => Kind is SsisDataTypeKind.R4 or SsisDataTypeKind.R8;
    public bool IsDecimal => Kind is SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric;
    public bool IsString => Kind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText;
    public bool IsDateTime => Kind is SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime;

    public bool IsNumeric => IsInteger || IsFloat || IsDecimal;
    public DateTime AsDateTime() => DateTime.FromBinary(IntVal);

    public double AsDouble() => Kind switch
    {
        SsisDataTypeKind.R4 or SsisDataTypeKind.R8 => DoubleVal,
        SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => DecVal.ToDouble(),
        _ => IntVal,
    };

    public SqlDecimal AsSqlDecimal() => Kind switch
    {
        SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => DecVal,
        // SqlDecimal only defines a double constructor (matching SsisExpressionEvaluator.ToSqlDecimal).
        SsisDataTypeKind.R4 or SsisDataTypeKind.R8 => new SqlDecimal(DoubleVal),
        SsisDataTypeKind.I1 or SsisDataTypeKind.I2 or SsisDataTypeKind.I4 or SsisDataTypeKind.UI1 or SsisDataTypeKind.UI2 => new SqlDecimal((int)IntVal),
        _ => new SqlDecimal(IntVal),
    };
}

/// <summary>
/// Compiles a parsed <see cref="SsisExprNode"/> AST once per <see cref="PipelineSchema"/> into a
/// pre-bound, zero-boxing delegate over <see cref="PipelineBatch"/> columns. Returns <c>null</c> for
/// uncommon constructs (e.g. dynamic variables or exotic functions) so callers fall back seamlessly
/// to <see cref="RowExpressionScope"/> with 100% SSIS expression parity.
/// </summary>
internal sealed class CompiledBatchExpression
{
    private readonly Func<PipelineBatch, int, FastVal> _eval;

    private CompiledBatchExpression(Func<PipelineBatch, int, FastVal> eval) => _eval = eval;

    public FastVal Evaluate(PipelineBatch batch, int row) => _eval(batch, row);

    public static CompiledBatchExpression? TryCompile(SsisExprNode? root, PipelineSchema inputSchema)
    {
        if (root is null) return null;
        var fn = TryCompileNode(root, inputSchema);
        return fn is null ? null : new CompiledBatchExpression(fn);
    }

    private static readonly decimal CyMin = -922_337_203_685_477.5808m;
    private static readonly decimal CyMax = 922_337_203_685_477.5807m;

    /// <summary>
    /// Writes a <see cref="FastVal"/> directly into a typed <see cref="PipelineColumnBuffer"/> cell
    /// with zero boxing, returning false only on error or unhandled conversion (caller falls back).
    /// </summary>
    public static bool TryWriteToColumn(FastVal val, PipelineColumnBuffer dstCol, int row, SsisDataType targetType, out bool truncated)
    {
        // Only target-column truncation triggers destination truncationRowDisposition (not explicit in-expression casts).
        truncated = false;
        if (val.IsError) return false;
        if (val.IsNull)
        {
            dstCol.SetNull(row);
            return true;
        }

        try
        {
            switch (targetType.Kind)
            {
                case SsisDataTypeKind.Bool:
                    if (val.Kind == SsisDataTypeKind.Bool) { dstCol.SetBool(row, val.IntVal != 0); return true; }
                    if (val.IsInteger) { dstCol.SetBool(row, val.IntVal != 0); return true; }
                    return false;

                case SsisDataTypeKind.I4:
                    if (val.IsInteger) { dstCol.SetInt32(row, checked((int)val.IntVal)); return true; }
                    if (val.IsFloat)
                    {
                        if (!double.IsFinite(val.DoubleVal)) return false;
                        dstCol.SetInt32(row, Convert.ToInt32(val.DoubleVal, CultureInfo.InvariantCulture));
                        return true;
                    }
                    if (val.IsDecimal) { dstCol.SetInt32(row, Convert.ToInt32((decimal)val.DecVal, CultureInfo.InvariantCulture)); return true; }
                    return false;

                case SsisDataTypeKind.I8:
                    if (val.IsInteger) { dstCol.SetInt64(row, val.IntVal); return true; }
                    if (val.IsFloat)
                    {
                        if (!double.IsFinite(val.DoubleVal)) return false;
                        dstCol.SetInt64(row, Convert.ToInt64(val.DoubleVal, CultureInfo.InvariantCulture));
                        return true;
                    }
                    if (val.IsDecimal) { dstCol.SetInt64(row, Convert.ToInt64((decimal)val.DecVal, CultureInfo.InvariantCulture)); return true; }
                    return false;

                case SsisDataTypeKind.R4:
                {
                    if (!val.IsNumeric) return false;
                    var f = val.IsFloat ? (float)val.DoubleVal : val.IsDecimal ? (float)val.DecVal.ToDouble() : (float)val.IntVal;
                    if (!float.IsFinite(f)) return false;
                    dstCol.SetSingle(row, f);
                    return true;
                }

                case SsisDataTypeKind.R8:
                {
                    if (!val.IsNumeric) return false;
                    var d = val.AsDouble();
                    if (!double.IsFinite(d)) return false;
                    dstCol.SetDouble(row, d);
                    return true;
                }

                case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                {
                    if (!val.IsNumeric) return false;
                    SqlDecimal sd;
                    if (val.IsFloat)
                    {
                        if (!double.IsFinite(val.DoubleVal)) return false;
                        sd = val.Kind == SsisDataTypeKind.R4
                            ? new SqlDecimal(Convert.ToDecimal((float)val.DoubleVal))
                            : new SqlDecimal(Convert.ToDecimal(val.DoubleVal));
                    }
                    else
                    {
                        sd = val.AsSqlDecimal();
                    }
                    if (targetType.Kind == SsisDataTypeKind.Cy)
                    {
                        var dec = (decimal)sd;
                        if (dec < CyMin || dec > CyMax) return false;
                    }
                    var prec = (byte)Math.Clamp(targetType.Kind == SsisDataTypeKind.Cy ? 19 : targetType.Kind == SsisDataTypeKind.Decimal ? 29 : (targetType.Precision ?? 18), 1, 38);
                    var scale = (byte)Math.Clamp(targetType.Kind == SsisDataTypeKind.Cy ? 4 : (targetType.Scale ?? 0), 0, prec);
                    if (sd.Precision != prec || sd.Scale != scale) sd = SqlDecimal.ConvertToPrecScale(sd, prec, scale);
                    dstCol.SetSqlDecimal(row, sd);
                    return true;
                }

                case SsisDataTypeKind.Wstr:
                {
                    if (!val.IsString) return false;
                    var s = val.StrVal ?? string.Empty;
                    var maxChars = targetType.Length ?? 4000;
                    if (maxChars > 0 && s.Length > maxChars)
                    {
                        truncated = true;
                        dstCol.SetString(row, s[..maxChars]);
                    }
                    else
                    {
                        dstCol.SetString(row, s);
                    }
                    return true;
                }

                case SsisDataTypeKind.Str:
                {
                    if (!val.IsString) return false;
                    var s = val.StrVal ?? string.Empty;
                    var enc = PipelineTypeConverter.ResolveEncodingFailClosed(targetType.CodePage ?? 1252);
                    var maxBytes = targetType.Length ?? 8000;
                    var (res, _, _, trunc) = SsisCodePages.TruncateToCodePageBytes(s, enc, maxBytes);
                    if (trunc) truncated = true;
                    dstCol.SetString(row, res);
                    return true;
                }

                case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                    or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                {
                    if (!val.IsDateTime) return false;
                    var dt = val.AsDateTime();
                    if (targetType.Kind == SsisDataTypeKind.DbDate) dt = dt.Date;
                    dstCol.SetDateTime(row, dt);
                    return true;
                }

                default:
                    return false;
            }
        }
        catch (OverflowException)
        {
            return false;
        }
        catch (SqlTypeException)
        {
            return false;
        }
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileNode(SsisExprNode node, PipelineSchema schema) => node switch
    {
        SsisLiteralNode lit => TryCompileLiteral(lit),
        SsisLineageRefNode lin => TryCompileColumnRef(schema, lin.LineageId, null),
        SsisVariableRefNode vref when vref.IsColumn => TryCompileColumnRef(schema, null, vref.Name),
        SsisUnaryNode un => TryCompileUnary(un, schema),
        SsisCastNode cast => TryCompileCast(cast, schema),
        SsisBinaryNode bin => TryCompileBinary(bin, schema),
        SsisConditionalNode cond => TryCompileConditional(cond, schema),
        SsisFunctionCallNode call => TryCompileFunction(call, schema),
        _ => null,
    };

    private static Func<PipelineBatch, int, FastVal>? TryCompileLiteral(SsisLiteralNode lit)
    {
        var sv = lit.Value;
        if (sv.IsNull)
        {
            var nv = FastVal.Null(sv.DataType.Kind);
            return (_, _) => nv;
        }

        FastVal fv;
        switch (sv.DataType.Kind)
        {
            case SsisDataTypeKind.Bool: fv = FastVal.FromBool(sv.RawValue is true); break;
            case SsisDataTypeKind.I1 or SsisDataTypeKind.I2 or SsisDataTypeKind.I4:
                fv = FastVal.FromInt32(Convert.ToInt32(sv.RawValue, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.I8:
                fv = FastVal.FromInt64(Convert.ToInt64(sv.RawValue, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.R4:
                fv = FastVal.FromSingle(Convert.ToSingle(sv.RawValue, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.R8:
                fv = FastVal.FromDouble(Convert.ToDouble(sv.RawValue, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                fv = FastVal.FromDecimal(sv.RawValue is SqlDecimal sd ? sd : new SqlDecimal(Convert.ToDecimal(sv.RawValue, CultureInfo.InvariantCulture)), sv.DataType.Kind);
                break;
            case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
                fv = FastVal.FromString(sv.RawValue as string ?? string.Empty, sv.DataType.Kind, sv.DataType.Length ?? 4000, sv.DataType.CodePage ?? 1252);
                break;
            default:
                return null;
        }

        return (_, _) => fv;
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileColumnRef(PipelineSchema schema, string? lineageId, string? colName)
    {
        int ord = -1;
        if (!string.IsNullOrWhiteSpace(lineageId) && schema.TryGetOrdinalByLineageId(lineageId, out var lo)) ord = lo;
        else if (!string.IsNullOrWhiteSpace(colName) && schema.TryGetOrdinalByName(colName, out var no)) ord = no;
        if (ord < 0) return null;

        var colDef = schema[ord];
        var kind = colDef.DataType.Kind;
        var maxLen = colDef.DataType.Length ?? 4000;
        var cp = colDef.DataType.CodePage ?? 1252;

        return kind switch
        {
            SsisDataTypeKind.Bool => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromBool(c.BoolArray![r]); },
            SsisDataTypeKind.I1 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt32(c.I1Array![r]); },
            SsisDataTypeKind.I2 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt32(c.I2Array![r]); },
            SsisDataTypeKind.I4 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt32(c.I4Array![r]); },
            SsisDataTypeKind.I8 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt64(c.I8Array![r]); },
            SsisDataTypeKind.UI1 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt32(c.UI1Array![r]); },
            SsisDataTypeKind.UI2 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt32(c.UI2Array![r]); },
            SsisDataTypeKind.UI4 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromInt64(c.UI4Array![r]); },
            SsisDataTypeKind.R4 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromSingle(c.R4Array![r]); },
            SsisDataTypeKind.R8 => (b, r) => { var c = b.Columns[ord]; return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromDouble(c.R8Array![r]); },
            SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => (b, r) =>
            {
                var c = b.Columns[ord];
                return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromDecimal(c.DecimalArray![r], kind);
            },
            SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime => (b, r) =>
            {
                var c = b.Columns[ord];
                return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromDateTime(c.DateTimeArray![r], kind);
            },
            SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText => (b, r) =>
            {
                var c = b.Columns[ord];
                return c.IsNull(r) ? FastVal.Null(kind) : FastVal.FromString(c.StringArray![r] ?? string.Empty, kind, maxLen, cp);
            },
            _ => null,
        };
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileUnary(SsisUnaryNode un, PipelineSchema schema)
    {
        var operand = TryCompileNode(un.Operand, schema);
        if (operand is null) return null;

        return un.Operator switch
        {
            "!" => (b, r) =>
            {
                var v = operand(b, r);
                if (v.IsError) return v;
                if (v.Kind != SsisDataTypeKind.Bool) return FastVal.Error();
                if (v.IsNull) return FastVal.Null(SsisDataTypeKind.Bool);
                return FastVal.FromBool(v.IntVal == 0);
            },
            "-" => (b, r) =>
            {
                var v = operand(b, r);
                if (v.IsError) return v;
                if (!v.IsNumeric) return FastVal.Error();
                if (v.IsNull) return v;
                if (v.IsInteger)
                {
                    if (v.Kind == SsisDataTypeKind.I8)
                        return v.IntVal == long.MinValue ? FastVal.Error() : FastVal.FromInt64(-v.IntVal);
                    return v.IntVal == int.MinValue ? FastVal.FromInt64(2147483648L) : FastVal.FromInt32(-(int)v.IntVal);
                }
                if (v.Kind == SsisDataTypeKind.R4) return FastVal.FromSingle(-(float)v.DoubleVal);
                if (v.IsFloat) return FastVal.FromDouble(-v.DoubleVal);
                return FastVal.FromDecimal(-v.DecVal, v.Kind);
            },
            "+" => (b, r) =>
            {
                var v = operand(b, r);
                if (v.IsError) return v;
                return v.IsNumeric ? v : FastVal.Error();
            },
            _ => null,
        };
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileCast(SsisCastNode cast, PipelineSchema schema)
    {
        var operand = TryCompileNode(cast.Operand, schema);
        if (operand is null) return null;
        var target = cast.TargetType;

        switch (target.Kind)
        {
            case SsisDataTypeKind.R8:
                return (b, r) =>
                {
                    var v = operand(b, r);
                    if (v.IsError) return v;
                    if (v.IsNull) return FastVal.Null(SsisDataTypeKind.R8);
                    if (v.IsNumeric)
                    {
                        var d = v.AsDouble();
                        return double.IsFinite(d) ? FastVal.FromDouble(d) : FastVal.Error();
                    }
                    if (v.IsString && double.TryParse(v.StrVal, NumberStyles.Float, CultureInfo.InvariantCulture, out var pd) && double.IsFinite(pd))
                        return FastVal.FromDouble(pd);
                    return FastVal.Error();
                };

            case SsisDataTypeKind.I4:
                return (b, r) =>
                {
                    var v = operand(b, r);
                    if (v.IsError) return v;
                    if (v.IsNull) return FastVal.Null(SsisDataTypeKind.I4);
                    try
                    {
                        if (v.IsInteger) return FastVal.FromInt32(checked((int)v.IntVal));
                        if (v.IsFloat)
                        {
                            if (!double.IsFinite(v.DoubleVal)) return FastVal.Error();
                            var d = v.Kind == SsisDataTypeKind.R4 ? Convert.ToDecimal((float)v.DoubleVal) : Convert.ToDecimal(v.DoubleVal);
                            return FastVal.FromInt32(checked((int)Math.Truncate(d)));
                        }
                        if (v.IsDecimal) return FastVal.FromInt32(checked((int)(decimal)v.DecVal));
                        if (v.IsString && int.TryParse(v.StrVal, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pi)) return FastVal.FromInt32(pi);
                        return FastVal.Error();
                    }
                    catch { return FastVal.Error(); }
                };

            case SsisDataTypeKind.I8:
                return (b, r) =>
                {
                    var v = operand(b, r);
                    if (v.IsError) return v;
                    if (v.IsNull) return FastVal.Null(SsisDataTypeKind.I8);
                    try
                    {
                        if (v.IsInteger) return FastVal.FromInt64(v.IntVal);
                        if (v.IsFloat)
                        {
                            if (!double.IsFinite(v.DoubleVal)) return FastVal.Error();
                            var d = v.Kind == SsisDataTypeKind.R4 ? Convert.ToDecimal((float)v.DoubleVal) : Convert.ToDecimal(v.DoubleVal);
                            return FastVal.FromInt64(checked((long)Math.Truncate(d)));
                        }
                        if (v.IsDecimal) return FastVal.FromInt64(checked((long)(decimal)v.DecVal));
                        if (v.IsString && long.TryParse(v.StrVal, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pl)) return FastVal.FromInt64(pl);
                        return FastVal.Error();
                    }
                    catch { return FastVal.Error(); }
                };

            // Defer DT_CY casts to SsisExpressionEvaluator so float/double AwayFromZero rounding and
            // unpadded FormatDisplay() string formatting match 100% verbatim.
            case SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
            {
                var prec = (byte)Math.Clamp(target.Kind == SsisDataTypeKind.Decimal ? 29 : (target.Precision ?? 18), 1, 38);
                var scale = (byte)Math.Clamp(target.Scale ?? 0, 0, prec);
                return (b, r) =>
                {
                    var v = operand(b, r);
                    if (v.IsError) return v;
                    if (v.IsNull) return FastVal.Null(target.Kind);
                    try
                    {
                        SqlDecimal sd;
                        if (v.IsNumeric) sd = v.AsSqlDecimal();
                        else if (v.IsString)
                        {
                            var s = (v.StrVal ?? string.Empty).AsSpan().Trim();
                            const NumberStyles strictDecStyle = NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint;
                            if (s.Length <= 27 && decimal.TryParse(s, strictDecStyle, CultureInfo.InvariantCulture, out var fd))
                                sd = new SqlDecimal(fd);
                            else
                                sd = SqlDecimal.Parse(s.ToString());
                        }
                        else return FastVal.Error();
                        if (sd.Precision != prec || sd.Scale != scale) sd = SqlDecimal.ConvertToPrecScale(sd, prec, scale);
                        return FastVal.FromDecimal(sd, target.Kind);
                    }
                    catch { return FastVal.Error(); }
                };
            }

            case SsisDataTypeKind.Wstr:
            {
                var maxLen = target.Length ?? 4000;
                return (b, r) =>
                {
                    var v = operand(b, r);
                    if (v.IsError) return v;
                    if (v.IsNull) return FastVal.Null(SsisDataTypeKind.Wstr);
                    var s = v.IsString ? (v.StrVal ?? string.Empty)
                        : v.IsInteger ? v.IntVal.ToString(CultureInfo.InvariantCulture)
                        : v.Kind == SsisDataTypeKind.R4 ? ((float)v.DoubleVal).ToString(CultureInfo.InvariantCulture)
                        : v.IsFloat ? v.DoubleVal.ToString(CultureInfo.InvariantCulture)
                        : v.IsDecimal ? v.DecVal.ToString()
                        : null;
                    if (s is null) return FastVal.Error();
                    if (maxLen > 0 && s.Length > maxLen) return FastVal.FromString(s[..maxLen], SsisDataTypeKind.Wstr, maxLen, truncated: true);
                    return FastVal.FromString(s, SsisDataTypeKind.Wstr, maxLen);
                };
            }

            case SsisDataTypeKind.Str:
            {
                var maxBytes = target.Length ?? 8000;
                var cp = target.CodePage ?? 1252;
                if (!SsisCodePages.TryGetEncoding(cp, out var enc)) return null;
                return (b, r) =>
                {
                    var v = operand(b, r);
                    if (v.IsError) return v;
                    if (v.IsNull) return FastVal.Null(SsisDataTypeKind.Str);
                    var s = v.IsString ? (v.StrVal ?? string.Empty)
                        : v.IsInteger ? v.IntVal.ToString(CultureInfo.InvariantCulture)
                        : v.Kind == SsisDataTypeKind.R4 ? ((float)v.DoubleVal).ToString(CultureInfo.InvariantCulture)
                        : v.IsFloat ? v.DoubleVal.ToString(CultureInfo.InvariantCulture)
                        : v.IsDecimal ? v.DecVal.ToString()
                        : null;
                    if (s is null) return FastVal.Error();
                    var (res, _, _, trunc) = SsisCodePages.TruncateToCodePageBytes(s, enc, maxBytes);
                    return FastVal.FromString(res, SsisDataTypeKind.Str, maxBytes, cp, trunc);
                };
            }

            default:
                return null;
        }
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileBinary(SsisBinaryNode bin, PipelineSchema schema)
    {
        var left = TryCompileNode(bin.Left, schema);
        var right = TryCompileNode(bin.Right, schema);
        if (left is null || right is null) return null;

        switch (bin.Operator)
        {
            case "&&":
                return (b, r) =>
                {
                    var l = left(b, r);
                    if (l.IsError) return l;
                    if (l.Kind != SsisDataTypeKind.Bool) return FastVal.Error();
                    // SSIS 3-valued logic short-circuit: FALSE && anything == FALSE (only if RHS wouldn't be needed; check FALSE first)
                    if (!l.IsNull && l.IntVal == 0) return FastVal.FromBool(false);
                    var rv = right(b, r);
                    if (rv.IsError) return rv;
                    if (rv.Kind != SsisDataTypeKind.Bool) return FastVal.Error();
                    if (!rv.IsNull && rv.IntVal == 0) return FastVal.FromBool(false);
                    if (l.IsNull || rv.IsNull) return FastVal.Null(SsisDataTypeKind.Bool);
                    return FastVal.FromBool(true);
                };

            case "||":
                return (b, r) =>
                {
                    var l = left(b, r);
                    if (l.IsError) return l;
                    if (l.Kind != SsisDataTypeKind.Bool) return FastVal.Error();
                    // SSIS 3-valued logic short-circuit: TRUE || anything == TRUE
                    if (!l.IsNull && l.IntVal != 0) return FastVal.FromBool(true);
                    var rv = right(b, r);
                    if (rv.IsError) return rv;
                    if (rv.Kind != SsisDataTypeKind.Bool) return FastVal.Error();
                    if (!rv.IsNull && rv.IntVal != 0) return FastVal.FromBool(true);
                    if (l.IsNull || rv.IsNull) return FastVal.Null(SsisDataTypeKind.Bool);
                    return FastVal.FromBool(false);
                };

            case "==" or "!=" or "<" or "<=" or ">" or ">=":
            {
                var op = bin.Operator;
                var isOrdering = op is "<" or "<=" or ">" or ">=";
                return (b, r) =>
                {
                    var l = left(b, r);
                    if (l.IsError) return l;
                    var rv = right(b, r);
                    if (rv.IsError) return rv;

                    var bothNumeric = l.IsNumeric && rv.IsNumeric;
                    var bothString = l.IsString && rv.IsString;
                    var bothBool = l.Kind == SsisDataTypeKind.Bool && rv.Kind == SsisDataTypeKind.Bool;
                    var bothDate = l.IsDateTime && rv.IsDateTime;
                    if (!bothNumeric && !bothString && !bothDate && !(bothBool && !isOrdering))
                    {
                        return FastVal.Error();
                    }
                    if (l.IsNull || rv.IsNull) return FastVal.Null(SsisDataTypeKind.Bool);

                    int cmp;
                    if (l.IsInteger && rv.IsInteger) cmp = l.IntVal.CompareTo(rv.IntVal);
                    else if (bothString) cmp = string.CompareOrdinal(l.StrVal ?? string.Empty, rv.StrVal ?? string.Empty);
                    else if (bothNumeric && (l.IsFloat || rv.IsFloat)) cmp = l.AsDouble().CompareTo(rv.AsDouble());
                    else if (bothNumeric && (l.IsDecimal || rv.IsDecimal)) cmp = l.AsSqlDecimal().CompareTo(rv.AsSqlDecimal());
                    else if (bothBool) cmp = l.IntVal.CompareTo(rv.IntVal);
                    else cmp = l.AsDateTime().CompareTo(rv.AsDateTime());

                    return FastVal.FromBool(op switch
                    {
                        "==" => cmp == 0,
                        "!=" => cmp != 0,
                        "<" => cmp < 0,
                        "<=" => cmp <= 0,
                        ">" => cmp > 0,
                        _ => cmp >= 0,
                    });
                };
            }

            case "+" or "-" or "*" or "/" or "%":
            {
                var op = bin.Operator;
                return (b, r) =>
                {
                    var l = left(b, r);
                    if (l.IsError) return l;
                    var rv = right(b, r);
                    if (rv.IsError) return rv;

                    if (op == "+" && l.IsString && rv.IsString)
                    {
                        if (l.IsNull || rv.IsNull) return FastVal.Null(SsisDataTypeKind.Wstr);
                        var ls = l.StrVal ?? string.Empty;
                        var rs = rv.StrVal ?? string.Empty;
                        if ((long)ls.Length + rs.Length > SsisExpressionLimits.Default.MaxStringResultLength) return FastVal.Error();
                        return FastVal.FromString(ls + rs, SsisDataTypeKind.Wstr);
                    }

                    if (!l.IsNumeric || !rv.IsNumeric) return FastVal.Error();

                    if (l.IsNull || rv.IsNull)
                    {
                        var nullKind = l.IsFloat || rv.IsFloat ? SsisDataTypeKind.R8
                            : l.IsDecimal || rv.IsDecimal ? SsisDataTypeKind.Numeric
                            : (l.Kind == SsisDataTypeKind.I8 || rv.Kind == SsisDataTypeKind.I8) ? SsisDataTypeKind.I8
                            : SsisDataTypeKind.I4;
                        return FastVal.Null(nullKind);
                    }

                    try
                    {
                        if (l.IsFloat || rv.IsFloat)
                        {
                            var a = l.AsDouble();
                            var d = rv.AsDouble();
                            var res = op switch
                            {
                                "+" => a + d,
                                "-" => a - d,
                                "*" => a * d,
                                "/" => d == 0.0 ? double.NaN : a / d,
                                _ => d == 0.0 ? double.NaN : a % d,
                            };
                            return double.IsFinite(res) ? FastVal.FromDouble(res) : FastVal.Error();
                        }

                        if (l.IsDecimal || rv.IsDecimal)
                        {
                            // Delegate decimal '/' and '%' to slow path so exact 28-digit System.Decimal division matches SsisExpressionEvaluator.
                            if (op is "/" or "%") return FastVal.Error();
                            var a = l.AsSqlDecimal();
                            var d = rv.AsSqlDecimal();
                            var res = op switch
                            {
                                "+" => a + d,
                                "-" => a - d,
                                _ => a * d,
                            };
                            return FastVal.FromDecimal(res);
                        }

                        var isI8 = l.Kind == SsisDataTypeKind.I8 || rv.Kind == SsisDataTypeKind.I8;
                        if (op is "/" or "%" && rv.IntVal == 0) return FastVal.Error();
                        if (op is "/" or "%" && l.IntVal == long.MinValue && rv.IntVal == -1) return FastVal.Error();
                        long resI = op switch
                        {
                            "+" => checked(l.IntVal + rv.IntVal),
                            "-" => checked(l.IntVal - rv.IntVal),
                            "*" => checked(l.IntVal * rv.IntVal),
                            "/" => l.IntVal / rv.IntVal,
                            _ => l.IntVal % rv.IntVal,
                        };
                        return isI8 ? FastVal.FromInt64(resI) : FastVal.FromInt32(checked((int)resI));
                    }
                    catch
                    {
                        return FastVal.Error();
                    }
                };
            }

            default:
                return null;
        }
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileConditional(SsisConditionalNode cond, PipelineSchema schema)
    {
        var c = TryCompileNode(cond.Condition, schema);
        var t = TryCompileNode(cond.WhenTrue, schema);
        var f = TryCompileNode(cond.WhenFalse, schema);
        if (c is null || t is null || f is null) return null;

        return (b, r) =>
        {
            var cv = c(b, r);
            if (cv.IsError) return cv;
            if (cv.Kind != SsisDataTypeKind.Bool) return FastVal.Error();
            // On NULL condition, delegate to slow path so branch type compatibility & unified NULL type match SsisExpressionEvaluator.
            if (cv.IsNull) return FastVal.Error();
            return cv.IntVal != 0 ? t(b, r) : f(b, r);
        };
    }

    private static Func<PipelineBatch, int, FastVal>? TryCompileFunction(SsisFunctionCallNode call, PipelineSchema schema)
    {
        var name = call.FunctionName.ToUpperInvariant();
        var args = call.Arguments;

        switch (name)
        {
            case "ISNULL" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    return v.IsError ? v : FastVal.FromBool(v.IsNull);
                };
            }

            case "UPPER" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    if (v.IsError) return v;
                    if (!v.IsString) return FastVal.Error();
                    return v.IsNull ? v : FastVal.FromString((v.StrVal ?? string.Empty).ToUpperInvariant(), v.Kind, v.MaxLen, v.CodePage);
                };
            }

            case "LOWER" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    if (v.IsError) return v;
                    if (!v.IsString) return FastVal.Error();
                    return v.IsNull ? v : FastVal.FromString((v.StrVal ?? string.Empty).ToLowerInvariant(), v.Kind, v.MaxLen, v.CodePage);
                };
            }

            case "TRIM" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    if (v.IsError) return v;
                    if (!v.IsString) return FastVal.Error();
                    return v.IsNull ? v : FastVal.FromString((v.StrVal ?? string.Empty).Trim(), v.Kind, v.MaxLen, v.CodePage);
                };
            }

            case "LTRIM" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    if (v.IsError) return v;
                    if (!v.IsString) return FastVal.Error();
                    return v.IsNull ? v : FastVal.FromString((v.StrVal ?? string.Empty).TrimStart(), v.Kind, v.MaxLen, v.CodePage);
                };
            }

            case "RTRIM" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    if (v.IsError) return v;
                    if (!v.IsString) return FastVal.Error();
                    return v.IsNull ? v : FastVal.FromString((v.StrVal ?? string.Empty).TrimEnd(), v.Kind, v.MaxLen, v.CodePage);
                };
            }

            case "LEN" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) =>
                {
                    var v = a0(b, r);
                    if (v.IsError) return v;
                    if (!v.IsString) return FastVal.Error();
                    return v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32((v.StrVal ?? string.Empty).Length);
                };
            }

            case "SUBSTRING" when args.Count == 3:
            {
                var a0 = TryCompileNode(args[0], schema);
                var a1 = TryCompileNode(args[1], schema);
                var a2 = TryCompileNode(args[2], schema);
                if (a0 is null || a1 is null || a2 is null) return null;
                return (b, r) =>
                {
                    var s = a0(b, r);
                    var pos = a1(b, r);
                    var len = a2(b, r);
                    if (s.IsError || pos.IsError || len.IsError) return FastVal.Error();
                    if (!s.IsString || !pos.IsInteger || !len.IsInteger) return FastVal.Error();
                    if ((!pos.IsNull && (pos.IntVal < int.MinValue || pos.IntVal > int.MaxValue))
                        || (!len.IsNull && (len.IntVal < int.MinValue || len.IntVal > int.MaxValue)))
                    {
                        return FastVal.Error();
                    }
                    if (s.IsNull || pos.IsNull || len.IsNull) return FastVal.Null(SsisDataTypeKind.Wstr);
                    if (pos.IntVal < 1 || pos.IntVal > int.MaxValue || len.IntVal < 0 || len.IntVal > int.MaxValue) return FastVal.Error();
                    var p = (int)pos.IntVal;
                    var l = (int)len.IntVal;
                    var str = s.StrVal ?? string.Empty;
                    var idx = p - 1;
                    if (idx >= str.Length || l == 0) return FastVal.FromString(string.Empty, s.Kind, s.MaxLen, s.CodePage);
                    var take = Math.Min(l, str.Length - idx);
                    return FastVal.FromString(str.Substring(idx, take), s.Kind, s.MaxLen, s.CodePage);
                };
            }

            case "DATEPART" when args.Count == 2 && args[0] is SsisLiteralNode { Value.RawValue: string partStr }:
            {
                var dtArg = TryCompileNode(args[1], schema);
                if (dtArg is null) return null;
                var part = partStr.Trim().ToLowerInvariant();
                return part switch
                {
                    "year" or "yy" or "yyyy" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Year); },
                    "month" or "mm" or "m" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Month); },
                    "day" or "dd" or "d" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Day); },
                    "hour" or "hh" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Hour); },
                    "minute" or "mi" or "n" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Minute); },
                    "second" or "ss" or "s" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Second); },
                    "millisecond" or "ms" => (b, r) => { var v = dtArg(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Millisecond); },
                    _ => null,
                };
            }

            case "YEAR" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) => { var v = a0(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Year); };
            }

            case "MONTH" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) => { var v = a0(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Month); };
            }

            case "DAY" when args.Count == 1:
            {
                var a0 = TryCompileNode(args[0], schema);
                if (a0 is null) return null;
                return (b, r) => { var v = a0(b, r); return v.IsError ? v : !v.IsDateTime ? FastVal.Error() : v.IsNull ? FastVal.Null(SsisDataTypeKind.I4) : FastVal.FromInt32(v.AsDateTime().Day); };
            }

            default:
                return null;
        }
    }
}
