using System.Data;
using System.Data.SqlTypes;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using ScriptDataType = Varia.Ssis.ScriptSdk.SsisDataType;

namespace Varia.Ssis.Engine.DataFlow;

public enum PipelineErrorDisposition
{
    FailComponent = 0,
    IgnoreFailure = 1,
    RedirectRow = 2,
    NotUsed = 3,
}

public sealed record PipelineColumnDef(
    int Index,
    string Name,
    string LineageId,
    int NumericLineageId,
    SsisDataType DataType,
    PipelineErrorDisposition ErrorRowDisposition = PipelineErrorDisposition.FailComponent,
    PipelineErrorDisposition TruncationRowDisposition = PipelineErrorDisposition.FailComponent,
    string? ExternalMetadataColumnId = null,
    string? SourceColumnLineageId = null,
    int SortKeyPosition = 0,
    int ComparisonFlags = 0)
{
    public bool IsErrorMetaColumn =>
        Name.Equals("ErrorCode", StringComparison.OrdinalIgnoreCase)
        || Name.Equals("ErrorColumn", StringComparison.OrdinalIgnoreCase);

    public int EstimatedWidthBytes => DataType.Kind switch
    {
        SsisDataTypeKind.Bool or SsisDataTypeKind.I1 or SsisDataTypeKind.UI1 => 1,
        SsisDataTypeKind.I2 or SsisDataTypeKind.UI2 => 2,
        SsisDataTypeKind.I4 or SsisDataTypeKind.UI4 or SsisDataTypeKind.R4 => 4,
        SsisDataTypeKind.I8 or SsisDataTypeKind.UI8 or SsisDataTypeKind.R8
            or SsisDataTypeKind.Date or SsisDataTypeKind.DbDate
            or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2
            or SsisDataTypeKind.FileTime or SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2 => 8,
        SsisDataTypeKind.Guid or SsisDataTypeKind.DbTimestampOffset => 16,
        SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => 24,
        SsisDataTypeKind.Str => Math.Clamp(DataType.Length ?? 64, 16, 1024),
        SsisDataTypeKind.Wstr => Math.Clamp((DataType.Length ?? 64) * 2, 16, 2048),
        SsisDataTypeKind.Bytes => Math.Clamp(DataType.Length ?? 64, 16, 2048),
        SsisDataTypeKind.Text or SsisDataTypeKind.NText or SsisDataTypeKind.Image => 256,
        _ => 32,
    };
}

public readonly record struct ConversionOutcome(
    bool Succeeded,
    bool Truncated,
    object? Value,
    int ErrorCode,
    string? ErrorMessage)
{
    public static ConversionOutcome Ok(object? value, bool truncated = false) =>
        new(true, truncated, value, truncated ? ErrorDispositionEngine.TruncationErrorCode : 0, null);

    public static ConversionOutcome Fail(int errorCode, string message) =>
        new(false, false, null, errorCode, message);
}

/// <summary>
/// Converts SSIS XML column metadata, CLR types, <see cref="SsisDataType"/>, and <see cref="ScriptDataType"/>,
/// and performs exact SSIS data conversions with codepage-byte truncation and 38-digit <see cref="SqlDecimal"/> fidelity.
/// </summary>
public static class PipelineTypeConverter
{
    public static PipelineErrorDisposition ParseDisposition(string? raw, PipelineErrorDisposition defaultValue = PipelineErrorDisposition.FailComponent)
    {
        if (string.IsNullOrWhiteSpace(raw)) return defaultValue;
        return raw.Trim().ToUpperInvariant() switch
        {
            "RD_FAILCOMPONENT" or "FAILCOMPONENT" or "2" => PipelineErrorDisposition.FailComponent,
            "RD_IGNOREFAILURE" or "IGNOREFAILURE" or "1" => PipelineErrorDisposition.IgnoreFailure,
            "RD_REDIRECTROW" or "REDIRECTROW" or "4" => PipelineErrorDisposition.RedirectRow,
            "RD_NOTUSED" or "NOTUSED" or "0" => PipelineErrorDisposition.NotUsed,
            _ => defaultValue,
        };
    }

    public static int ComputeNumericLineageId(string? lineageId, int fallbackSeed)
    {
        if (!string.IsNullOrWhiteSpace(lineageId))
        {
            var trimmed = lineageId.Trim();
            if (int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var numeric) && numeric > 0)
            {
                return numeric;
            }
            // Deterministic positive 31-bit hash for refId-style lineage IDs (e.g. Package\DF\Src.Outputs[Out].Columns[Id]).
            unchecked
            {
                uint hash = 2166136261u;
                foreach (var ch in trimmed)
                {
                    hash ^= char.ToUpperInvariant(ch);
                    hash *= 16777619u;
                }
                var positive = (int)(hash & 0x7FFFFFFF);
                return positive == 0 ? Math.Max(1, fallbackSeed) : positive;
            }
        }
        return Math.Max(1, fallbackSeed);
    }

    public static SsisDataType ParseXmlDataType(
        string? xmlType,
        int? length = null,
        int? precision = null,
        int? scale = null,
        int? codePage = null)
    {
        if (string.IsNullOrWhiteSpace(xmlType))
        {
            return SsisDataType.Wstr(length ?? 4000);
        }

        var normalized = xmlType.Trim().ToLowerInvariant();
        if (normalized.StartsWith("dt_", StringComparison.Ordinal))
        {
            normalized = normalized[3..];
        }

        return normalized switch
        {
            "bool" or "boolean" => SsisDataType.Bool,
            "i1" or "sbyte" => SsisDataType.I1,
            "i2" or "int16" => SsisDataType.I2,
            "i4" or "int32" or "int" => SsisDataType.I4,
            "i8" or "int64" => SsisDataType.I8,
            "ui1" or "byte" => SsisDataType.UI1,
            "ui2" or "uint16" => SsisDataType.UI2,
            "ui4" or "uint32" => SsisDataType.UI4,
            "ui8" or "uint64" => SsisDataType.UI8,
            "r4" or "single" or "float" => SsisDataType.R4,
            "r8" or "double" => SsisDataType.R8,
            "cy" or "currency" => SsisDataType.Cy,
            "decimal" => SsisDataType.Decimal(scale ?? 4),
            "numeric" => SsisDataType.Numeric(precision ?? 18, scale ?? 0),
            "str" => SsisDataType.Str(length ?? 255, codePage ?? 1252),
            "wstr" or "string" or "bstr" => SsisDataType.Wstr(length ?? 4000),
            "text" => SsisDataType.Text(codePage ?? 1252),
            "ntext" => SsisDataType.NText,
            "bytes" => SsisDataType.Bytes(length ?? 256),
            "image" => SsisDataType.Image,
            "date" => SsisDataType.Date,
            "dbdate" => SsisDataType.DbDate,
            "dbtime" => SsisDataType.DbTime,
            "dbtime2" => SsisDataType.DbTime2(scale ?? 7),
            "dbtimestamp" or "datetime" => SsisDataType.DbTimestamp,
            "dbtimestamp2" => SsisDataType.DbTimestamp2(scale ?? 7),
            "dbtimestampoffset" => SsisDataType.DbTimestampOffset(scale ?? 7),
            "filetime" => SsisDataType.FileTime,
            "guid" => SsisDataType.Guid,
            _ => SsisDataType.TryParse(xmlType, out var parsed) ? parsed : SsisDataType.Wstr(length ?? 4000),
        };
    }

    public static SsisDataType FromClrType(Type clrType, int? maxLength = null, int? precision = null, int? scale = null)
    {
        var t = Nullable.GetUnderlyingType(clrType) ?? clrType;
        if (t == typeof(bool)) return SsisDataType.Bool;
        if (t == typeof(sbyte)) return SsisDataType.I1;
        if (t == typeof(short)) return SsisDataType.I2;
        if (t == typeof(int)) return SsisDataType.I4;
        if (t == typeof(long)) return SsisDataType.I8;
        if (t == typeof(byte)) return SsisDataType.UI1;
        if (t == typeof(ushort)) return SsisDataType.UI2;
        if (t == typeof(uint)) return SsisDataType.UI4;
        if (t == typeof(ulong)) return SsisDataType.UI8;
        if (t == typeof(float)) return SsisDataType.R4;
        if (t == typeof(double)) return SsisDataType.R8;
        if (t == typeof(decimal) || t == typeof(SqlDecimal)) return SsisDataType.Numeric(precision ?? 18, scale ?? 4);
        if (t == typeof(DateTime)) return SsisDataType.DbTimestamp;
        if (t == typeof(DateTimeOffset)) return SsisDataType.DbTimestampOffset(scale ?? 7);
        if (t == typeof(TimeSpan)) return SsisDataType.DbTime2(scale ?? 7);
        if (t == typeof(Guid)) return SsisDataType.Guid;
        if (t == typeof(byte[])) return SsisDataType.Bytes(maxLength is > 0 and <= 8000 ? maxLength.Value : 8000);
        if (t == typeof(string)) return SsisDataType.Wstr(maxLength is > 0 and <= 4000 ? maxLength.Value : 4000);
        return SsisDataType.Wstr(4000);
    }

    public static ScriptDataType ToScriptDataType(SsisDataType type) => type.Kind switch
    {
        SsisDataTypeKind.Bool => ScriptDataType.DT_BOOL,
        SsisDataTypeKind.I1 => ScriptDataType.DT_I1,
        SsisDataTypeKind.I2 => ScriptDataType.DT_I2,
        SsisDataTypeKind.I4 => ScriptDataType.DT_I4,
        SsisDataTypeKind.I8 => ScriptDataType.DT_I8,
        SsisDataTypeKind.UI1 => ScriptDataType.DT_UI1,
        SsisDataTypeKind.UI2 => ScriptDataType.DT_UI2,
        SsisDataTypeKind.UI4 => ScriptDataType.DT_UI4,
        SsisDataTypeKind.UI8 => ScriptDataType.DT_UI8,
        SsisDataTypeKind.R4 => ScriptDataType.DT_R4,
        SsisDataTypeKind.R8 => ScriptDataType.DT_R8,
        SsisDataTypeKind.Cy => ScriptDataType.DT_CY,
        SsisDataTypeKind.Decimal => ScriptDataType.DT_DECIMAL,
        SsisDataTypeKind.Numeric => ScriptDataType.DT_NUMERIC,
        SsisDataTypeKind.Str => ScriptDataType.DT_STR,
        SsisDataTypeKind.Wstr => ScriptDataType.DT_WSTR,
        SsisDataTypeKind.Text => ScriptDataType.DT_TEXT,
        SsisDataTypeKind.NText => ScriptDataType.DT_NTEXT,
        SsisDataTypeKind.Bytes => ScriptDataType.DT_BYTES,
        SsisDataTypeKind.Image => ScriptDataType.DT_IMAGE,
        SsisDataTypeKind.Date => ScriptDataType.DT_DATE,
        SsisDataTypeKind.DbDate => ScriptDataType.DT_DBDATE,
        SsisDataTypeKind.DbTime => ScriptDataType.DT_DBTIME,
        SsisDataTypeKind.DbTime2 => ScriptDataType.DT_DBTIME2,
        SsisDataTypeKind.DbTimestamp => ScriptDataType.DT_DBTIMESTAMP,
        SsisDataTypeKind.DbTimestamp2 => ScriptDataType.DT_DBTIMESTAMP2,
        SsisDataTypeKind.DbTimestampOffset => ScriptDataType.DT_DBTIMESTAMPOFFSET,
        SsisDataTypeKind.FileTime => ScriptDataType.DT_FILETIME,
        SsisDataTypeKind.Guid => ScriptDataType.DT_GUID,
        _ => ScriptDataType.DT_WSTR,
    };

    public static Type ToClrType(SsisDataType type) => type.Kind switch
    {
        SsisDataTypeKind.Bool => typeof(bool),
        SsisDataTypeKind.I1 => typeof(sbyte),
        SsisDataTypeKind.I2 => typeof(short),
        SsisDataTypeKind.I4 => typeof(int),
        SsisDataTypeKind.I8 => typeof(long),
        SsisDataTypeKind.UI1 => typeof(byte),
        SsisDataTypeKind.UI2 => typeof(ushort),
        SsisDataTypeKind.UI4 => typeof(uint),
        SsisDataTypeKind.UI8 => typeof(ulong),
        SsisDataTypeKind.R4 => typeof(float),
        SsisDataTypeKind.R8 => typeof(double),
        SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => typeof(decimal),
        SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
            or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime => typeof(DateTime),
        SsisDataTypeKind.DbTimestampOffset => typeof(DateTimeOffset),
        SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2 => typeof(TimeSpan),
        SsisDataTypeKind.Guid => typeof(Guid),
        SsisDataTypeKind.Bytes or SsisDataTypeKind.Image => typeof(byte[]),
        _ => typeof(string),
    };

    public static DbType ToDbType(SsisDataType type) => type.Kind switch
    {
        SsisDataTypeKind.Bool => DbType.Boolean,
        SsisDataTypeKind.I1 => DbType.SByte,
        SsisDataTypeKind.I2 => DbType.Int16,
        SsisDataTypeKind.I4 => DbType.Int32,
        SsisDataTypeKind.I8 => DbType.Int64,
        SsisDataTypeKind.UI1 => DbType.Byte,
        SsisDataTypeKind.UI2 => DbType.UInt16,
        SsisDataTypeKind.UI4 => DbType.UInt32,
        SsisDataTypeKind.UI8 => DbType.UInt64,
        SsisDataTypeKind.R4 => DbType.Single,
        SsisDataTypeKind.R8 => DbType.Double,
        SsisDataTypeKind.Cy => DbType.Currency,
        SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => DbType.Decimal,
        SsisDataTypeKind.Str or SsisDataTypeKind.Text => DbType.AnsiString,
        SsisDataTypeKind.Wstr or SsisDataTypeKind.NText => DbType.String,
        SsisDataTypeKind.Date or SsisDataTypeKind.DbDate => DbType.Date,
        SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2 => DbType.Time,
        SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.FileTime => DbType.DateTime,
        SsisDataTypeKind.DbTimestamp2 => DbType.DateTime2,
        SsisDataTypeKind.DbTimestampOffset => DbType.DateTimeOffset,
        SsisDataTypeKind.Guid => DbType.Guid,
        SsisDataTypeKind.Bytes or SsisDataTypeKind.Image => DbType.Binary,
        _ => DbType.String,
    };

    /// <summary>
    /// Resolves a code page using <see cref="Varia.Ssis.Core.Expressions.SsisCodePages"/> and fails closed
    /// with <see cref="SsisEngineErrorCodes.UnknownCodePage"/> on unknown or invalid code pages.
    /// </summary>
    public static Encoding ResolveEncodingFailClosed(int codePage)
    {
        var effectiveCp = codePage == 0 ? 1252 : codePage;
        if (Varia.Ssis.Core.Expressions.SsisCodePages.TryGetEncoding(effectiveCp, out var enc))
        {
            return enc;
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.UnknownCodePage,
            $"Unknown or unsupported SSIS code page '{codePage}'. Verify that the column or Flat File connection code page is valid.");
    }

    public static ConversionOutcome ConvertValue(object? raw, SsisDataType targetType)
    {
        if (raw is null || raw == DBNull.Value)
        {
            return ConversionOutcome.Ok(null);
        }

        if (raw is SsisValue sv)
        {
            if (sv.IsNull) return ConversionOutcome.Ok(null);
            raw = sv.RawValue!;
        }

        try
        {
            switch (targetType.Kind)
            {
                case SsisDataTypeKind.Bool:
                {
                    if (raw is bool b) return ConversionOutcome.Ok(b);
                    if (raw is SqlDecimal sdB) return ConversionOutcome.Ok(sdB.CompareTo(new SqlDecimal(0)) != 0);
                    if (raw is string s)
                    {
                        var t = s.Trim();
                        if (bool.TryParse(t, out var pb)) return ConversionOutcome.Ok(pb);
                        if (t is "1" or "-1") return ConversionOutcome.Ok(true);
                        if (t == "0") return ConversionOutcome.Ok(false);
                        return ConversionOutcome.Fail(ErrorDispositionEngine.ConversionErrorCode, $"Cannot convert '{s}' to DT_BOOL.");
                    }
                    return ConversionOutcome.Ok(Convert.ToBoolean(raw, CultureInfo.InvariantCulture));
                }

                case SsisDataTypeKind.I1:
                    return ConversionOutcome.Ok(raw is sbyte vI1 ? vI1 : raw is SqlDecimal sdI1 ? Convert.ToSByte((decimal)sdI1) : Convert.ToSByte(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.I2:
                    return ConversionOutcome.Ok(raw is short vI2 ? vI2 : raw is SqlDecimal sdI2 ? Convert.ToInt16((decimal)sdI2) : Convert.ToInt16(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.I4:
                    return ConversionOutcome.Ok(raw is int vI4 ? vI4 : raw is SqlDecimal sdI4 ? Convert.ToInt32((decimal)sdI4) : Convert.ToInt32(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.I8:
                    return ConversionOutcome.Ok(raw is long vI8 ? vI8 : raw is int vI8FromI4 ? (long)vI8FromI4 : raw is SqlDecimal sdI8 ? Convert.ToInt64((decimal)sdI8) : Convert.ToInt64(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.UI1:
                    return ConversionOutcome.Ok(raw is byte vU1 ? vU1 : raw is SqlDecimal sdU1 ? Convert.ToByte((decimal)sdU1) : Convert.ToByte(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.UI2:
                    return ConversionOutcome.Ok(raw is ushort vU2 ? vU2 : raw is SqlDecimal sdU2 ? Convert.ToUInt16((decimal)sdU2) : Convert.ToUInt16(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.UI4:
                    return ConversionOutcome.Ok(raw is uint vU4 ? vU4 : raw is SqlDecimal sdU4 ? Convert.ToUInt32((decimal)sdU4) : Convert.ToUInt32(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.UI8:
                    return ConversionOutcome.Ok(raw is ulong vU8 ? vU8 : raw is SqlDecimal sdU8 ? Convert.ToUInt64((decimal)sdU8) : Convert.ToUInt64(raw, CultureInfo.InvariantCulture));
                case SsisDataTypeKind.R4:
                {
                    var f = raw is float vR4 ? vR4 : raw is SqlDecimal sdF ? (float)sdF.ToDouble() : Convert.ToSingle(raw, CultureInfo.InvariantCulture);
                    if (!float.IsFinite(f)) return ConversionOutcome.Fail(ErrorDispositionEngine.ConversionErrorCode, "Non-finite DT_R4 value.");
                    return ConversionOutcome.Ok(f);
                }
                case SsisDataTypeKind.R8:
                {
                    var d = raw is double vR8 ? vR8 : raw is SqlDecimal sdD ? sdD.ToDouble() : Convert.ToDouble(raw, CultureInfo.InvariantCulture);
                    if (!double.IsFinite(d)) return ConversionOutcome.Fail(ErrorDispositionEngine.ConversionErrorCode, "Non-finite DT_R8 value.");
                    return ConversionOutcome.Ok(d);
                }
                case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                {
                    SqlDecimal sd;
                    if (raw is SqlDecimal existing)
                    {
                        sd = existing;
                    }
                    else if (raw is decimal dec)
                    {
                        sd = new SqlDecimal(dec);
                    }
                    else if (raw is string strVal)
                    {
                        var trimmedSpan = strVal.AsSpan().Trim();
                        // Fast path: <= 27 chars fits lossless in C# decimal without exception-driven SqlDecimal.Parse fallback.
                        if (trimmedSpan.Length <= 27 && decimal.TryParse(trimmedSpan, NumberStyles.Number, CultureInfo.InvariantCulture, out var fastDec))
                        {
                            sd = new SqlDecimal(fastDec);
                        }
                        else
                        {
                            var trimmed = trimmedSpan.Length == strVal.Length ? strVal : trimmedSpan.ToString();
                            try
                            {
                                sd = SqlDecimal.Parse(trimmed);
                            }
                            catch (Exception ex) when (ex is FormatException or OverflowException or SqlTypeException)
                            {
                                if (decimal.TryParse(trimmed, NumberStyles.Number, CultureInfo.InvariantCulture, out var parsedDec))
                                {
                                    sd = new SqlDecimal(parsedDec);
                                }
                                else
                                {
                                    throw;
                                }
                            }
                        }
                    }
                    else
                    {
                        sd = new SqlDecimal(Convert.ToDecimal(raw, CultureInfo.InvariantCulture));
                    }

                    // SSIS DT_DECIMAL has fixed precision 29 (not 28), DT_CY is (19,4), DT_NUMERIC is (1..38, 0..p).
                    var targetPrecision = (byte)Math.Clamp(
                        targetType.Kind == SsisDataTypeKind.Cy ? 19
                        : targetType.Kind == SsisDataTypeKind.Decimal ? 29
                        : (targetType.Precision ?? 18),
                        1,
                        38);
                    var targetScale = (byte)Math.Clamp(
                        targetType.Kind == SsisDataTypeKind.Cy ? 4 : (targetType.Scale ?? 0),
                        0,
                        targetPrecision);
                    if (sd.Precision != targetPrecision || sd.Scale != targetScale)
                    {
                        sd = SqlDecimal.ConvertToPrecScale(sd, targetPrecision, targetScale);
                    }
                    return ConversionOutcome.Ok(sd);
                }

                case SsisDataTypeKind.Str:
                {
                    var str = FormatAsString(raw);
                    var enc = ResolveEncodingFailClosed(targetType.CodePage ?? 1252);
                    var maxBytes = targetType.Length ?? 8000;
                    var (truncatedStr, _, _, truncated) = Varia.Ssis.Core.Expressions.SsisCodePages.TruncateToCodePageBytes(str, enc, maxBytes);
                    return ConversionOutcome.Ok(truncatedStr, truncated);
                }

                case SsisDataTypeKind.Text:
                {
                    var str = FormatAsString(raw);
                    var enc = ResolveEncodingFailClosed(targetType.CodePage ?? 1252);
                    var roundTrip = enc.GetString(enc.GetBytes(str));
                    return ConversionOutcome.Ok(roundTrip);
                }

                case SsisDataTypeKind.Wstr:
                {
                    var str = FormatAsString(raw);
                    var maxChars = targetType.Length ?? 4000;
                    if (maxChars > 0 && str.Length > maxChars)
                    {
                        return ConversionOutcome.Ok(str[..maxChars], truncated: true);
                    }
                    return ConversionOutcome.Ok(str);
                }

                case SsisDataTypeKind.NText:
                    return ConversionOutcome.Ok(FormatAsString(raw));

                case SsisDataTypeKind.Bytes:
                {
                    var bytes = raw switch
                    {
                        byte[] ba => ba,
                        string hex when hex.StartsWith("0x", StringComparison.OrdinalIgnoreCase) => Convert.FromHexString(hex.AsSpan(2)),
                        string s => Encoding.UTF8.GetBytes(s),
                        Guid g => g.ToByteArray(),
                        _ => Encoding.UTF8.GetBytes(FormatAsString(raw)),
                    };
                    var maxLen = targetType.Length ?? 8000;
                    if (maxLen > 0 && bytes.Length > maxLen)
                    {
                        var clipped = new byte[maxLen];
                        Buffer.BlockCopy(bytes, 0, clipped, 0, maxLen);
                        return ConversionOutcome.Ok(clipped, truncated: true);
                    }
                    return ConversionOutcome.Ok(bytes);
                }

                case SsisDataTypeKind.Image:
                {
                    var bytes = raw switch
                    {
                        byte[] ba => ba,
                        string s => Encoding.UTF8.GetBytes(s),
                        _ => Encoding.UTF8.GetBytes(FormatAsString(raw)),
                    };
                    return ConversionOutcome.Ok(bytes);
                }

                case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                    or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                {
                    DateTime dt;
                    if (raw is DateTime d) dt = d;
                    else if (raw is DateTimeOffset dto) dt = dto.DateTime;
                    else if (raw is DateOnly dOnly) dt = dOnly.ToDateTime(TimeOnly.MinValue);
                    else dt = DateTime.Parse(raw.ToString()!, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces);
                    if (targetType.Kind == SsisDataTypeKind.DbDate) dt = dt.Date;
                    return ConversionOutcome.Ok(dt);
                }

                case SsisDataTypeKind.DbTimestampOffset:
                {
                    if (raw is DateTimeOffset dto) return ConversionOutcome.Ok(dto);
                    if (raw is DateTime dt) return ConversionOutcome.Ok(new DateTimeOffset(DateTime.SpecifyKind(dt, DateTimeKind.Utc)));
                    return ConversionOutcome.Ok(DateTimeOffset.Parse(raw.ToString()!, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces));
                }

                case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                {
                    if (raw is TimeSpan ts) return ConversionOutcome.Ok(ts);
                    if (raw is DateTime dt) return ConversionOutcome.Ok(dt.TimeOfDay);
                    return ConversionOutcome.Ok(TimeSpan.Parse(raw.ToString()!, CultureInfo.InvariantCulture));
                }

                case SsisDataTypeKind.Guid:
                {
                    if (raw is Guid g) return ConversionOutcome.Ok(g);
                    if (raw is byte[] gb && gb.Length == 16) return ConversionOutcome.Ok(new Guid(gb));
                    return ConversionOutcome.Ok(Guid.Parse(raw.ToString()!.Trim()));
                }

                default:
                    return ConversionOutcome.Ok(raw);
            }
        }
        catch (SsisEngineException)
        {
            throw;
        }
        catch (Exception ex) when (ex is FormatException or OverflowException or InvalidCastException or ArgumentException or SqlTruncateException or SqlTypeException)
        {
            return ConversionOutcome.Fail(
                ErrorDispositionEngine.ConversionErrorCode,
                $"Conversion to {targetType.ToSsisString()} failed: {ex.Message}");
        }
    }

    private static string FormatAsString(object raw) => raw switch
    {
        string s => s,
        bool b => b ? "True" : "False",
        SqlDecimal sd => sd.ToString(),
        DateTime dt => dt.Ticks % TimeSpan.TicksPerSecond == 0
            ? dt.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture)
            : dt.ToString("yyyy-MM-dd HH:mm:ss.fffffff", CultureInfo.InvariantCulture),
        DateTimeOffset dto => dto.ToString("yyyy-MM-dd HH:mm:ss.fffffff zzz", CultureInfo.InvariantCulture),
        TimeSpan ts => ts.ToString("c", CultureInfo.InvariantCulture),
        Guid g => g.ToString("B").ToUpperInvariant(),
        byte[] bytes => "0x" + Convert.ToHexString(bytes),
        IFormattable fmt => fmt.ToString(null, CultureInfo.InvariantCulture),
        _ => raw.ToString() ?? string.Empty,
    };
}

/// <summary>
/// Typed columnar storage array for a single SSIS pipeline column with compact 1-bit-per-row NULL bitmap.
/// Eliminates per-cell <see cref="object"/> boxing in hot Data Flow paths.
/// </summary>
public sealed class PipelineColumnBuffer
{
    private readonly ulong[] _nullBitmap;

    private readonly bool[]? _bools;
    private readonly sbyte[]? _i1;
    private readonly short[]? _i2;
    private readonly int[]? _i4;
    private readonly long[]? _i8;
    private readonly byte[]? _ui1;
    private readonly ushort[]? _ui2;
    private readonly uint[]? _ui4;
    private readonly ulong[]? _ui8;
    private readonly float[]? _r4;
    private readonly double[]? _r8;
    private readonly SqlDecimal[]? _decimals;
    private readonly DateTime[]? _dateTimes;
    private readonly DateTimeOffset[]? _dateTimeOffsets;
    private readonly TimeSpan[]? _timeSpans;
    private readonly Guid[]? _guids;
    private readonly string?[]? _strings;
    private readonly byte[]?[]? _bytes;
    private readonly object?[]? _objects;

    public PipelineColumnBuffer(PipelineColumnDef column, int capacity)
    {
        Column = column ?? throw new ArgumentNullException(nameof(column));
        if (capacity < 1) throw new ArgumentOutOfRangeException(nameof(capacity));
        Capacity = capacity;
        _nullBitmap = new ulong[(capacity + 63) / 64];
        Array.Fill(_nullBitmap, ulong.MaxValue);

        switch (column.DataType.Kind)
        {
            case SsisDataTypeKind.Bool: _bools = new bool[capacity]; break;
            case SsisDataTypeKind.I1: _i1 = new sbyte[capacity]; break;
            case SsisDataTypeKind.I2: _i2 = new short[capacity]; break;
            case SsisDataTypeKind.I4: _i4 = new int[capacity]; break;
            case SsisDataTypeKind.I8: _i8 = new long[capacity]; break;
            case SsisDataTypeKind.UI1: _ui1 = new byte[capacity]; break;
            case SsisDataTypeKind.UI2: _ui2 = new ushort[capacity]; break;
            case SsisDataTypeKind.UI4: _ui4 = new uint[capacity]; break;
            case SsisDataTypeKind.UI8: _ui8 = new ulong[capacity]; break;
            case SsisDataTypeKind.R4: _r4 = new float[capacity]; break;
            case SsisDataTypeKind.R8: _r8 = new double[capacity]; break;
            case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                _decimals = new SqlDecimal[capacity];
                break;
            case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                _dateTimes = new DateTime[capacity];
                break;
            case SsisDataTypeKind.DbTimestampOffset:
                _dateTimeOffsets = new DateTimeOffset[capacity];
                break;
            case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                _timeSpans = new TimeSpan[capacity];
                break;
            case SsisDataTypeKind.Guid:
                _guids = new Guid[capacity];
                break;
            case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
                _strings = new string?[capacity];
                break;
            case SsisDataTypeKind.Bytes or SsisDataTypeKind.Image:
                _bytes = new byte[]?[capacity];
                break;
            default:
                _objects = new object?[capacity];
                break;
        }
    }

    private bool _isShared;

    public PipelineColumnDef Column { get; }
    public int Capacity { get; }

    private PipelineColumnBuffer(PipelineColumnDef column, PipelineColumnBuffer sharedBacking)
    {
        Column = column;
        Capacity = sharedBacking.Capacity;
        _isShared = true;
        sharedBacking._isShared = true;
        _nullBitmap = sharedBacking._nullBitmap;
        _bools = sharedBacking._bools;
        _i1 = sharedBacking._i1;
        _i2 = sharedBacking._i2;
        _i4 = sharedBacking._i4;
        _i8 = sharedBacking._i8;
        _ui1 = sharedBacking._ui1;
        _ui2 = sharedBacking._ui2;
        _ui4 = sharedBacking._ui4;
        _ui8 = sharedBacking._ui8;
        _r4 = sharedBacking._r4;
        _r8 = sharedBacking._r8;
        _decimals = sharedBacking._decimals;
        _dateTimes = sharedBacking._dateTimes;
        _dateTimeOffsets = sharedBacking._dateTimeOffsets;
        _timeSpans = sharedBacking._timeSpans;
        _guids = sharedBacking._guids;
        _strings = sharedBacking._strings;
        _bytes = sharedBacking._bytes;
        _objects = sharedBacking._objects;
    }

    /// <summary>Zero-copy metadata alias sharing this immutable column's backing array and NULL bitmap.</summary>
    internal PipelineColumnBuffer ShareAs(PipelineColumnDef column)
    {
        _isShared = true;
        return ReferenceEquals(column, Column) ? this : new PipelineColumnBuffer(column, this);
    }

    internal bool HasMatchingStorage(PipelineColumnBuffer other) =>
        Column.DataType.Kind == other.Column.DataType.Kind
        || (IsSameBackingFamily(Column.DataType.Kind, other.Column.DataType.Kind));

    private static bool IsSameBackingFamily(SsisDataTypeKind a, SsisDataTypeKind b) =>
        (a is SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric
            && b is SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric)
        || (a is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText
            && b is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText)
        || (a is SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime
            && b is SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime);

    internal ulong[] NullBitmap => _nullBitmap;
    internal bool[]? BoolArray => _bools;
    internal sbyte[]? I1Array => _i1;
    internal short[]? I2Array => _i2;
    internal int[]? I4Array => _i4;
    internal long[]? I8Array => _i8;
    internal byte[]? UI1Array => _ui1;
    internal ushort[]? UI2Array => _ui2;
    internal uint[]? UI4Array => _ui4;
    internal ulong[]? UI8Array => _ui8;
    internal float[]? R4Array => _r4;
    internal double[]? R8Array => _r8;
    internal SqlDecimal[]? DecimalArray => _decimals;
    internal DateTime[]? DateTimeArray => _dateTimes;
    internal DateTimeOffset[]? DateTimeOffsetArray => _dateTimeOffsets;
    internal TimeSpan[]? TimeSpanArray => _timeSpans;
    internal Guid[]? GuidArray => _guids;
    internal string?[]? StringArray => _strings;
    internal byte[]?[]? BytesArray => _bytes;

    /// <summary>Bulk column copy using <see cref="Array.Copy"/> when source and destination have the same storage type.</summary>
    internal void CopyRangeFrom(int dstStart, PipelineColumnBuffer source, int srcStart, int count)
    {
        if (count <= 0) return;
        if (Column.DataType.Kind == source.Column.DataType.Kind)
        {
            if (dstStart == 0 && srcStart == 0)
            {
                var fullWords = count >> 6;
                if (fullWords > 0)
                {
                    Array.Copy(source._nullBitmap, 0, _nullBitmap, 0, fullWords);
                }
                var remBits = count & 63;
                if (remBits > 0)
                {
                    var mask = (1UL << remBits) - 1UL;
                    _nullBitmap[fullWords] = (_nullBitmap[fullWords] & ~mask) | (source._nullBitmap[fullWords] & mask);
                }
            }
            else
            {
                for (var i = 0; i < count; i++)
                {
                    if (source.IsNull(srcStart + i)) _nullBitmap[(dstStart + i) >> 6] |= 1UL << ((dstStart + i) & 63);
                    else _nullBitmap[(dstStart + i) >> 6] &= ~(1UL << ((dstStart + i) & 63));
                }
            }

            if (_i4 is not null) Array.Copy(source._i4!, srcStart, _i4, dstStart, count);
            else if (_i8 is not null) Array.Copy(source._i8!, srcStart, _i8, dstStart, count);
            else if (_strings is not null) Array.Copy(source._strings!, srcStart, _strings, dstStart, count);
            else if (_decimals is not null) Array.Copy(source._decimals!, srcStart, _decimals, dstStart, count);
            else if (_r8 is not null) Array.Copy(source._r8!, srcStart, _r8, dstStart, count);
            else if (_dateTimes is not null) Array.Copy(source._dateTimes!, srcStart, _dateTimes, dstStart, count);
            else if (_bools is not null) Array.Copy(source._bools!, srcStart, _bools, dstStart, count);
            else if (_i2 is not null) Array.Copy(source._i2!, srcStart, _i2, dstStart, count);
            else if (_i1 is not null) Array.Copy(source._i1!, srcStart, _i1, dstStart, count);
            else if (_ui1 is not null) Array.Copy(source._ui1!, srcStart, _ui1, dstStart, count);
            else if (_ui2 is not null) Array.Copy(source._ui2!, srcStart, _ui2, dstStart, count);
            else if (_ui4 is not null) Array.Copy(source._ui4!, srcStart, _ui4, dstStart, count);
            else if (_ui8 is not null) Array.Copy(source._ui8!, srcStart, _ui8, dstStart, count);
            else if (_r4 is not null) Array.Copy(source._r4!, srcStart, _r4, dstStart, count);
            else if (_dateTimeOffsets is not null) Array.Copy(source._dateTimeOffsets!, srcStart, _dateTimeOffsets, dstStart, count);
            else if (_timeSpans is not null) Array.Copy(source._timeSpans!, srcStart, _timeSpans, dstStart, count);
            else if (_guids is not null) Array.Copy(source._guids!, srcStart, _guids, dstStart, count);
            else if (_bytes is not null) Array.Copy(source._bytes!, srcStart, _bytes, dstStart, count);
            else if (_objects is not null) Array.Copy(source._objects!, srcStart, _objects, dstStart, count);
            return;
        }

        for (var i = 0; i < count; i++)
        {
            CopyCellFrom(dstStart + i, source, srcStart + i);
        }
    }

    internal long EstimateTotalBytes(int rowCount)
    {
        if (rowCount <= 0) return 0;
        if (_strings is not null)
        {
            long sum = 0;
            for (var r = 0; r < rowCount; r++)
            {
                var s = _strings[r];
                sum += s is null ? 1 : 16 + s.Length * 2;
            }
            return sum;
        }
        if (_bytes is not null)
        {
            long sum = 0;
            for (var r = 0; r < rowCount; r++)
            {
                var b = _bytes[r];
                sum += b is null ? 1 : 16 + b.Length;
            }
            return sum;
        }
        return (long)rowCount * Column.EstimatedWidthBytes;
    }

    public bool IsNull(int row) => (_nullBitmap[row >> 6] & (1UL << (row & 63))) != 0;

    public void SetNull(int row)
    {
        _nullBitmap[row >> 6] |= 1UL << (row & 63);
        if (_strings is not null) _strings[row] = null;
        else if (_bytes is not null) _bytes[row] = null;
        else if (_objects is not null) _objects[row] = null;
    }

    private void ClearNullBit(int row) => _nullBitmap[row >> 6] &= ~(1UL << (row & 63));

    public bool GetBool(int row) => _bools![row];
    public void SetBool(int row, bool v) { ClearNullBit(row); _bools![row] = v; }

    public sbyte GetSByte(int row) => _i1![row];
    public void SetSByte(int row, sbyte v) { ClearNullBit(row); _i1![row] = v; }

    public short GetInt16(int row) => _i2![row];
    public void SetInt16(int row, short v) { ClearNullBit(row); _i2![row] = v; }

    public int GetInt32(int row) => _i4![row];
    public void SetInt32(int row, int v) { ClearNullBit(row); _i4![row] = v; }

    public long GetInt64(int row) => _i8![row];
    public void SetInt64(int row, long v) { ClearNullBit(row); _i8![row] = v; }

    public byte GetByte(int row) => _ui1![row];
    public void SetByte(int row, byte v) { ClearNullBit(row); _ui1![row] = v; }

    public ushort GetUInt16(int row) => _ui2![row];
    public void SetUInt16(int row, ushort v) { ClearNullBit(row); _ui2![row] = v; }

    public uint GetUInt32(int row) => _ui4![row];
    public void SetUInt32(int row, uint v) { ClearNullBit(row); _ui4![row] = v; }

    public ulong GetUInt64(int row) => _ui8![row];
    public void SetUInt64(int row, ulong v) { ClearNullBit(row); _ui8![row] = v; }

    public float GetSingle(int row) => _r4![row];
    public void SetSingle(int row, float v) { ClearNullBit(row); _r4![row] = v; }

    public double GetDouble(int row) => _r8![row];
    public void SetDouble(int row, double v) { ClearNullBit(row); _r8![row] = v; }

    public SqlDecimal GetSqlDecimal(int row) => _decimals![row];
    public void SetSqlDecimal(int row, SqlDecimal v) { ClearNullBit(row); _decimals![row] = v; }

    public DateTime GetDateTime(int row) => _dateTimes![row];
    public void SetDateTime(int row, DateTime v) { ClearNullBit(row); _dateTimes![row] = v; }

    public DateTimeOffset GetDateTimeOffset(int row) => _dateTimeOffsets![row];
    public void SetDateTimeOffset(int row, DateTimeOffset v) { ClearNullBit(row); _dateTimeOffsets![row] = v; }

    public TimeSpan GetTimeSpan(int row) => _timeSpans![row];
    public void SetTimeSpan(int row, TimeSpan v) { ClearNullBit(row); _timeSpans![row] = v; }

    public Guid GetGuid(int row) => _guids![row];
    public void SetGuid(int row, Guid v) { ClearNullBit(row); _guids![row] = v; }

    public string? GetString(int row) => IsNull(row) ? null : _strings![row];
    public void SetString(int row, string? v)
    {
        if (v is null) { SetNull(row); return; }
        ClearNullBit(row);
        _strings![row] = v;
    }

    public byte[]? GetBytes(int row) => IsNull(row) ? null : _bytes![row];
    public void SetBytes(int row, byte[]? v)
    {
        if (v is null) { SetNull(row); return; }
        ClearNullBit(row);
        _bytes![row] = v;
    }

    public object? GetValueAsObject(int row)
    {
        if (IsNull(row)) return null;
        return Column.DataType.Kind switch
        {
            SsisDataTypeKind.Bool => _bools![row],
            SsisDataTypeKind.I1 => _i1![row],
            SsisDataTypeKind.I2 => _i2![row],
            SsisDataTypeKind.I4 => _i4![row],
            SsisDataTypeKind.I8 => _i8![row],
            SsisDataTypeKind.UI1 => _ui1![row],
            SsisDataTypeKind.UI2 => _ui2![row],
            SsisDataTypeKind.UI4 => _ui4![row],
            SsisDataTypeKind.UI8 => _ui8![row],
            SsisDataTypeKind.R4 => _r4![row],
            SsisDataTypeKind.R8 => _r8![row],
            SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => _decimals![row],
            SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime => _dateTimes![row],
            SsisDataTypeKind.DbTimestampOffset => _dateTimeOffsets![row],
            SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2 => _timeSpans![row],
            SsisDataTypeKind.Guid => _guids![row],
            SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText => _strings![row],
            SsisDataTypeKind.Bytes or SsisDataTypeKind.Image => _bytes![row],
            _ => _objects![row],
        };
    }

    public SsisValue GetSsisValue(int row)
    {
        if (IsNull(row)) return SsisValue.Null(Column.DataType);
        return new SsisValue(Column.DataType, GetValueAsObject(row));
    }

    public void SetValueDirect(int row, object? value)
    {
        if (value is null || value == DBNull.Value || (value is SqlDecimal nullSd && nullSd.IsNull))
        {
            SetNull(row);
            return;
        }
        if (value is SsisValue sv)
        {
            if (sv.IsNull) { SetNull(row); return; }
            value = sv.RawValue!;
        }

        switch (Column.DataType.Kind)
        {
            case SsisDataTypeKind.Bool: SetBool(row, value is bool b ? b : Convert.ToBoolean(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.I1: SetSByte(row, value is sbyte v1 ? v1 : Convert.ToSByte(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.I2: SetInt16(row, value is short v2 ? v2 : Convert.ToInt16(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.I4: SetInt32(row, value is int v4 ? v4 : Convert.ToInt32(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.I8: SetInt64(row, value is long v8 ? v8 : Convert.ToInt64(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.UI1: SetByte(row, value is byte u1 ? u1 : Convert.ToByte(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.UI2: SetUInt16(row, value is ushort u2 ? u2 : Convert.ToUInt16(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.UI4: SetUInt32(row, value is uint u4 ? u4 : Convert.ToUInt32(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.UI8: SetUInt64(row, value is ulong u8 ? u8 : Convert.ToUInt64(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.R4: SetSingle(row, value is float f ? f : Convert.ToSingle(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.R8: SetDouble(row, value is double d ? d : Convert.ToDouble(value, CultureInfo.InvariantCulture)); break;
            case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                SetSqlDecimal(row, value is SqlDecimal sd ? sd : value is decimal dm ? new SqlDecimal(dm) : SqlDecimal.Parse(value.ToString()!));
                break;
            case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                SetDateTime(row, value is DateTime dt ? dt : value is DateTimeOffset dto ? dto.DateTime : DateTime.Parse(value.ToString()!, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.DbTimestampOffset:
                SetDateTimeOffset(row, value is DateTimeOffset dto2 ? dto2 : value is DateTime dt2 ? new DateTimeOffset(DateTime.SpecifyKind(dt2, DateTimeKind.Utc)) : DateTimeOffset.Parse(value.ToString()!, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                SetTimeSpan(row, value is TimeSpan ts ? ts : TimeSpan.Parse(value.ToString()!, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.Guid:
                SetGuid(row, value is Guid g ? g : Guid.Parse(value.ToString()!));
                break;
            case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
                SetString(row, value is string s ? s : Convert.ToString(value, CultureInfo.InvariantCulture));
                break;
            case SsisDataTypeKind.Bytes or SsisDataTypeKind.Image:
                SetBytes(row, value is byte[] ba ? ba : Encoding.UTF8.GetBytes(value.ToString() ?? string.Empty));
                break;
            default:
                ClearNullBit(row);
                _objects![row] = value;
                break;
        }
    }

    /// <summary>Zero-boxing typed copy of one cell from <paramref name="source"/> into this column buffer.</summary>
    public void CopyCellFrom(int dstRow, PipelineColumnBuffer source, int srcRow)
    {
        if (source.IsNull(srcRow))
        {
            SetNull(dstRow);
            return;
        }

        if (Column.DataType.Kind == source.Column.DataType.Kind)
        {
            ClearNullBit(dstRow);
            switch (Column.DataType.Kind)
            {
                case SsisDataTypeKind.Bool: _bools![dstRow] = source._bools![srcRow]; return;
                case SsisDataTypeKind.I1: _i1![dstRow] = source._i1![srcRow]; return;
                case SsisDataTypeKind.I2: _i2![dstRow] = source._i2![srcRow]; return;
                case SsisDataTypeKind.I4: _i4![dstRow] = source._i4![srcRow]; return;
                case SsisDataTypeKind.I8: _i8![dstRow] = source._i8![srcRow]; return;
                case SsisDataTypeKind.UI1: _ui1![dstRow] = source._ui1![srcRow]; return;
                case SsisDataTypeKind.UI2: _ui2![dstRow] = source._ui2![srcRow]; return;
                case SsisDataTypeKind.UI4: _ui4![dstRow] = source._ui4![srcRow]; return;
                case SsisDataTypeKind.UI8: _ui8![dstRow] = source._ui8![srcRow]; return;
                case SsisDataTypeKind.R4: _r4![dstRow] = source._r4![srcRow]; return;
                case SsisDataTypeKind.R8: _r8![dstRow] = source._r8![srcRow]; return;
                case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                    _decimals![dstRow] = source._decimals![srcRow]; return;
                case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                    or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                    _dateTimes![dstRow] = source._dateTimes![srcRow]; return;
                case SsisDataTypeKind.DbTimestampOffset:
                    _dateTimeOffsets![dstRow] = source._dateTimeOffsets![srcRow]; return;
                case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                    _timeSpans![dstRow] = source._timeSpans![srcRow]; return;
                case SsisDataTypeKind.Guid:
                    _guids![dstRow] = source._guids![srcRow]; return;
                case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
                    _strings![dstRow] = source._strings![srcRow]; return;
                case SsisDataTypeKind.Bytes or SsisDataTypeKind.Image:
                    _bytes![dstRow] = source._bytes![srcRow]; return;
                default:
                    _objects![dstRow] = source._objects![srcRow]; return;
            }
        }

        // Cross-type copy (e.g., Union All or schema coercion) — fail loudly instead of silently writing NULL.
        var converted = PipelineTypeConverter.ConvertValue(source.GetValueAsObject(srcRow), Column.DataType);
        if (converted.Succeeded)
        {
            SetValueDirect(dstRow, converted.Value);
        }
        else
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                converted.ErrorMessage ?? $"Failed to convert column '{source.Column.Name}' ({source.Column.DataType.ToSsisString()}) to '{Column.Name}' ({Column.DataType.ToSsisString()}).");
        }
    }

    internal bool HasAnyNulls(int rowCount)
    {
        var count = Math.Clamp(rowCount, 0, Capacity);
        if (count == 0) return false;
        var bm = _nullBitmap;
        var fullWords = count >> 6;
        for (var i = 0; i < fullWords; i++)
        {
            if (bm[i] != 0) return true;
        }
        var remBits = count & 63;
        if (remBits > 0)
        {
            var mask = (1UL << remBits) - 1UL;
            if ((bm[fullWords] & mask) != 0) return true;
        }
        return false;
    }

    /// <summary>Column-major gather of selected row indices from <paramref name="source"/> into contiguous slots starting at <paramref name="dstOffset"/>.</summary>
    internal void GatherFrom(int dstOffset, PipelineColumnBuffer source, ReadOnlySpan<int> srcRows, int sourceRowCount = -1)
    {
        var count = srcRows.Length;
        if (count == 0) return;

        if (Column.DataType.Kind != source.Column.DataType.Kind)
        {
            for (var i = 0; i < count; i++)
            {
                CopyCellFrom(dstOffset + i, source, srcRows[i]);
            }
            return;
        }

        if (source.HasAnyNulls(sourceRowCount >= 0 ? sourceRowCount : source.Capacity))
        {
            for (var i = 0; i < count; i++)
            {
                if (source.IsNull(srcRows[i])) SetNull(dstOffset + i);
                else ClearNullBit(dstOffset + i);
            }
        }
        else
        {
            for (var i = 0; i < count; i++)
            {
                ClearNullBit(dstOffset + i);
            }
        }

        switch (Column.DataType.Kind)
        {
            case SsisDataTypeKind.Bool: { var d = _bools!; var s = source._bools!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.I1: { var d = _i1!; var s = source._i1!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.I2: { var d = _i2!; var s = source._i2!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.I4: { var d = _i4!; var s = source._i4!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.I8: { var d = _i8!; var s = source._i8!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.UI1: { var d = _ui1!; var s = source._ui1!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.UI2: { var d = _ui2!; var s = source._ui2!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.UI4: { var d = _ui4!; var s = source._ui4!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.UI8: { var d = _ui8!; var s = source._ui8!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.R4: { var d = _r4!; var s = source._r4!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.R8: { var d = _r8!; var s = source._r8!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
            { var d = _decimals!; var s = source._decimals!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
            { var d = _dateTimes!; var s = source._dateTimes!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.DbTimestampOffset:
            { var d = _dateTimeOffsets!; var s = source._dateTimeOffsets!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
            { var d = _timeSpans!; var s = source._timeSpans!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.Guid:
            { var d = _guids!; var s = source._guids!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
            { var d = _strings!; var s = source._strings!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            case SsisDataTypeKind.Bytes or SsisDataTypeKind.Image:
            { var d = _bytes!; var s = source._bytes!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
            default:
            { var d = _objects!; var s = source._objects!; for (var i = 0; i < count; i++) d[dstOffset + i] = s[srcRows[i]]; return; }
        }
    }

    public int EstimateCellBytes(int row)
    {
        if (IsNull(row)) return 1;
        if (_strings is not null) return 16 + (_strings[row]?.Length ?? 0) * 2;
        if (_bytes is not null) return 16 + (_bytes[row]?.Length ?? 0);
        return Column.EstimatedWidthBytes;
    }

    internal void ResetNullsAndRefs(int priorRowCount)
    {
        var count = Math.Clamp(priorRowCount, 0, Capacity);
        if (count <= 0) return;
        var fullWords = count >> 6;
        for (var i = 0; i < fullWords; i++) _nullBitmap[i] = ulong.MaxValue;
        var remBits = count & 63;
        if (remBits > 0) _nullBitmap[fullWords] |= (1UL << remBits) - 1UL;
        if (_strings is not null) Array.Clear(_strings, 0, count);
        if (_bytes is not null) Array.Clear(_bytes, 0, count);
        if (_objects is not null) Array.Clear(_objects, 0, count);
    }

    public void ClearSensitive(int rowCount)
    {
        if (_isShared) return;
        var count = Math.Clamp(rowCount, 0, Capacity);
        if (_bytes is not null)
        {
            for (var i = 0; i < count; i++)
            {
                if (_bytes[i] is byte[] b) CryptographicOperations.ZeroMemory(b);
                _bytes[i] = null;
            }
        }
        if (_strings is not null) Array.Clear(_strings, 0, count);
        if (_objects is not null) Array.Clear(_objects, 0, count);
    }
}
