using System.Data.SqlTypes;
using System.Globalization;

namespace Varia.Ssis.Core.Expressions;

public enum SsisDataTypeKind
{
    Unknown = 0,
    Bool,
    I1,
    I2,
    I4,
    I8,
    UI1,
    UI2,
    UI4,
    UI8,
    R4,
    R8,
    Cy,
    Decimal,
    Numeric,
    Str,
    Wstr,
    Date,
    DbDate,
    DbTime,
    DbTime2,
    DbTimestamp,
    DbTimestamp2,
    DbTimestampOffset,
    FileTime,
    Guid,
    Bytes,
    Text,
    NText,
    Image,
}

public readonly record struct SsisDataType(
    SsisDataTypeKind Kind,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null)
{
    public static SsisDataType Unknown => new(SsisDataTypeKind.Unknown);
    public static SsisDataType Bool => new(SsisDataTypeKind.Bool);
    public static SsisDataType I1 => new(SsisDataTypeKind.I1);
    public static SsisDataType I2 => new(SsisDataTypeKind.I2);
    public static SsisDataType I4 => new(SsisDataTypeKind.I4);
    public static SsisDataType I8 => new(SsisDataTypeKind.I8);
    public static SsisDataType UI1 => new(SsisDataTypeKind.UI1);
    public static SsisDataType UI2 => new(SsisDataTypeKind.UI2);
    public static SsisDataType UI4 => new(SsisDataTypeKind.UI4);
    public static SsisDataType UI8 => new(SsisDataTypeKind.UI8);
    public static SsisDataType R4 => new(SsisDataTypeKind.R4);
    public static SsisDataType R8 => new(SsisDataTypeKind.R8);
    public static SsisDataType Cy => new(SsisDataTypeKind.Cy);
    public static SsisDataType Decimal(int scale = 4) => new(SsisDataTypeKind.Decimal, Scale: scale);
    public static SsisDataType Numeric(int precision = 18, int scale = 2) => new(SsisDataTypeKind.Numeric, Precision: precision, Scale: scale);
    public static SsisDataType Str(int length = 255, int codePage = 1252) => new(SsisDataTypeKind.Str, Length: length, CodePage: codePage);
    public static SsisDataType Wstr(int length = 4000) => new(SsisDataTypeKind.Wstr, Length: length);
    public static SsisDataType Date => new(SsisDataTypeKind.Date);
    public static SsisDataType DbDate => new(SsisDataTypeKind.DbDate);
    public static SsisDataType DbTime => new(SsisDataTypeKind.DbTime);
    public static SsisDataType DbTime2(int scale = 7) => new(SsisDataTypeKind.DbTime2, Scale: scale);
    public static SsisDataType DbTimestamp => new(SsisDataTypeKind.DbTimestamp);
    public static SsisDataType DbTimestamp2(int scale = 7) => new(SsisDataTypeKind.DbTimestamp2, Scale: scale);
    public static SsisDataType DbTimestampOffset(int scale = 7) => new(SsisDataTypeKind.DbTimestampOffset, Scale: scale);
    public static SsisDataType FileTime => new(SsisDataTypeKind.FileTime);
    public static SsisDataType Guid => new(SsisDataTypeKind.Guid);
    public static SsisDataType Bytes(int length = 256) => new(SsisDataTypeKind.Bytes, Length: length);
    public static SsisDataType Text(int codePage = 1252) => new(SsisDataTypeKind.Text, CodePage: codePage);
    public static SsisDataType NText => new(SsisDataTypeKind.NText);
    public static SsisDataType Image => new(SsisDataTypeKind.Image);

    public bool IsSignedIntegral => Kind is SsisDataTypeKind.I1 or SsisDataTypeKind.I2 or SsisDataTypeKind.I4 or SsisDataTypeKind.I8;
    public bool IsUnsignedIntegral => Kind is SsisDataTypeKind.UI1 or SsisDataTypeKind.UI2 or SsisDataTypeKind.UI4 or SsisDataTypeKind.UI8;
    public bool IsIntegral => IsSignedIntegral || IsUnsignedIntegral;
    public bool IsFloatingPoint => Kind is SsisDataTypeKind.R4 or SsisDataTypeKind.R8;
    public bool IsDecimalLike => Kind is SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric or SsisDataTypeKind.Cy;
    public bool IsNumeric => IsIntegral || IsFloatingPoint || IsDecimalLike;
    public bool IsString => Kind is SsisDataTypeKind.Wstr or SsisDataTypeKind.Str or SsisDataTypeKind.NText or SsisDataTypeKind.Text;
    public bool IsDateTime => Kind is SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
        or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset or SsisDataTypeKind.FileTime;
    public bool IsTime => Kind is SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2;
    public bool IsBoolean => Kind == SsisDataTypeKind.Bool;

    public string ToSsisString() => Kind switch
    {
        SsisDataTypeKind.Bool => "DT_BOOL",
        SsisDataTypeKind.I1 => "DT_I1",
        SsisDataTypeKind.I2 => "DT_I2",
        SsisDataTypeKind.I4 => "DT_I4",
        SsisDataTypeKind.I8 => "DT_I8",
        SsisDataTypeKind.UI1 => "DT_UI1",
        SsisDataTypeKind.UI2 => "DT_UI2",
        SsisDataTypeKind.UI4 => "DT_UI4",
        SsisDataTypeKind.UI8 => "DT_UI8",
        SsisDataTypeKind.R4 => "DT_R4",
        SsisDataTypeKind.R8 => "DT_R8",
        SsisDataTypeKind.Cy => "DT_CY",
        SsisDataTypeKind.Decimal => Scale is int ds ? $"DT_DECIMAL({ds})" : "DT_DECIMAL",
        SsisDataTypeKind.Numeric => (Precision, Scale) is (int p, int s) ? $"DT_NUMERIC({p}, {s})" : "DT_NUMERIC",
        SsisDataTypeKind.Str => (Length, CodePage) switch
        {
            (int l, int cp) => $"DT_STR({l}, {cp})",
            (int l, null) => $"DT_STR({l})",
            _ => "DT_STR"
        },
        SsisDataTypeKind.Wstr => Length is int wl ? $"DT_WSTR({wl})" : "DT_WSTR",
        SsisDataTypeKind.Date => "DT_DATE",
        SsisDataTypeKind.DbDate => "DT_DBDATE",
        SsisDataTypeKind.DbTime => "DT_DBTIME",
        SsisDataTypeKind.DbTime2 => Scale is int t2s ? $"DT_DBTIME2({t2s})" : "DT_DBTIME2",
        SsisDataTypeKind.DbTimestamp => "DT_DBTIMESTAMP",
        SsisDataTypeKind.DbTimestamp2 => Scale is int ts2s ? $"DT_DBTIMESTAMP2({ts2s})" : "DT_DBTIMESTAMP2",
        SsisDataTypeKind.DbTimestampOffset => Scale is int tso ? $"DT_DBTIMESTAMPOFFSET({tso})" : "DT_DBTIMESTAMPOFFSET",
        SsisDataTypeKind.FileTime => "DT_FILETIME",
        SsisDataTypeKind.Guid => "DT_GUID",
        SsisDataTypeKind.Bytes => Length is int bl ? $"DT_BYTES({bl})" : "DT_BYTES",
        SsisDataTypeKind.Text => CodePage is int tcp ? $"DT_TEXT({tcp})" : "DT_TEXT",
        SsisDataTypeKind.NText => "DT_NTEXT",
        SsisDataTypeKind.Image => "DT_IMAGE",
        _ => "DT_UNKNOWN"
    };

    public string ToFriendlyName() => Kind switch
    {
        SsisDataTypeKind.Bool => "Boolean",
        SsisDataTypeKind.I1 => "SByte",
        SsisDataTypeKind.I2 => "Int16",
        SsisDataTypeKind.I4 => "Int32",
        SsisDataTypeKind.I8 => "Int64",
        SsisDataTypeKind.UI1 => "Byte",
        SsisDataTypeKind.UI2 => "UInt16",
        SsisDataTypeKind.UI4 => "UInt32",
        SsisDataTypeKind.UI8 => "UInt64",
        SsisDataTypeKind.R4 => "Single",
        SsisDataTypeKind.R8 => "Double",
        SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => "Decimal",
        SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText => "String",
        SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
            or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset or SsisDataTypeKind.FileTime => "DateTime",
        SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2 => "TimeSpan",
        SsisDataTypeKind.Guid => "Guid",
        SsisDataTypeKind.Bytes or SsisDataTypeKind.Image => "Bytes",
        _ => "Object"
    };

    /// <summary>Returns true when <paramref name="typeCode"/> is a known SSIS Project.params System.TypeCode.</summary>
    public static bool IsValidProjectParamTypeCode(int typeCode) => typeCode is 1 or 3 or 4 or 5 or 6 or 7 or 8 or 9 or 10 or 11 or 12 or 13 or 14 or 15 or 16 or 18;

    /// <summary>Maps an SSIS Project.params TypeCode integer (System.TypeCode) to an SsisDataType.</summary>
    public static SsisDataType FromProjectParamTypeCode(int typeCode) => typeCode switch
    {
        3 => Bool,
        5 => I1,
        6 => UI1,
        7 => I2,
        8 => UI2,
        9 => I4,
        10 => UI4,
        11 => I8,
        12 => UI8,
        13 => R4,
        14 => R8,
        15 => Decimal(4),
        16 => Date,
        18 => Wstr(4000),
        _ => Wstr(4000)
    };

    /// <summary>Maps an SsisDataType to an SSIS Project.params TypeCode integer.</summary>
    public int ToProjectParamTypeCode() => Kind switch
    {
        SsisDataTypeKind.Bool => 3,
        SsisDataTypeKind.I1 => 5,
        SsisDataTypeKind.UI1 => 6,
        SsisDataTypeKind.I2 => 7,
        SsisDataTypeKind.UI2 => 8,
        SsisDataTypeKind.I4 => 9,
        SsisDataTypeKind.UI4 => 10,
        SsisDataTypeKind.I8 => 11,
        SsisDataTypeKind.UI8 => 12,
        SsisDataTypeKind.R4 => 13,
        SsisDataTypeKind.R8 => 14,
        SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => 15,
        SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
            or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset or SsisDataTypeKind.FileTime => 16,
        _ => 18
    };

    /// <summary>Returns true when <paramref name="vtCode"/> is a known SSIS .dtsx OLE Automation VARENUM code.</summary>
    public static bool IsValidDtsxVariableTypeCode(int vtCode) => vtCode is 2 or 3 or 4 or 5 or 6 or 7 or 8 or 11 or 13 or 14 or 16 or 17 or 18 or 19 or 20 or 21 or 72;

    /// <summary>Maps an SSIS .dtsx DTS:Variable DataType (OLE Automation VARENUM) to an SsisDataType.</summary>
    public static SsisDataType FromDtsxVariableTypeCode(int vtCode) => vtCode switch
    {
        2 => I2,
        3 => I4,
        4 => R4,
        5 => R8,
        6 => Cy,
        7 => Date,
        8 => Wstr(4000),
        11 => Bool,
        13 => Unknown, // Object
        14 => Decimal(4),
        16 => I1,
        17 => UI1,
        18 => UI2,
        19 => UI4,
        20 => I8,
        21 => UI8,
        72 => Guid,
        _ => Wstr(4000)
    };

    /// <summary>Maps an SsisDataType to an SSIS .dtsx DTS:Variable DataType (OLE Automation VARENUM).</summary>
    public int ToDtsxVariableTypeCode() => Kind switch
    {
        SsisDataTypeKind.I2 => 2,
        SsisDataTypeKind.I4 => 3,
        SsisDataTypeKind.R4 => 4,
        SsisDataTypeKind.R8 => 5,
        SsisDataTypeKind.Cy => 6,
        SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
            or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset or SsisDataTypeKind.FileTime => 7,
        SsisDataTypeKind.Bool => 11,
        SsisDataTypeKind.Unknown => 13,
        SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric => 14,
        SsisDataTypeKind.I1 => 16,
        SsisDataTypeKind.UI1 => 17,
        SsisDataTypeKind.UI2 => 18,
        SsisDataTypeKind.UI4 => 19,
        SsisDataTypeKind.I8 => 20,
        SsisDataTypeKind.UI8 => 21,
        SsisDataTypeKind.Guid => 72,
        _ => 8
    };

    public static bool TryParseKind(string typeName, out SsisDataTypeKind kind)
    {
        switch (typeName.Trim().ToUpperInvariant())
        {
            case "DT_BOOL" or "BOOLEAN" or "BOOL": kind = SsisDataTypeKind.Bool; return true;
            case "DT_I1" or "SBYTE": kind = SsisDataTypeKind.I1; return true;
            case "DT_I2" or "INT16": kind = SsisDataTypeKind.I2; return true;
            case "DT_I4" or "INT32" or "INT": kind = SsisDataTypeKind.I4; return true;
            case "DT_I8" or "INT64": kind = SsisDataTypeKind.I8; return true;
            case "DT_UI1" or "BYTE": kind = SsisDataTypeKind.UI1; return true;
            case "DT_UI2" or "UINT16": kind = SsisDataTypeKind.UI2; return true;
            case "DT_UI4" or "UINT32": kind = SsisDataTypeKind.UI4; return true;
            case "DT_UI8" or "UINT64": kind = SsisDataTypeKind.UI8; return true;
            case "DT_R4" or "SINGLE" or "FLOAT": kind = SsisDataTypeKind.R4; return true;
            case "DT_R8" or "DOUBLE": kind = SsisDataTypeKind.R8; return true;
            case "DT_CY" or "CURRENCY": kind = SsisDataTypeKind.Cy; return true;
            case "DT_DECIMAL" or "DECIMAL": kind = SsisDataTypeKind.Decimal; return true;
            case "DT_NUMERIC" or "NUMERIC": kind = SsisDataTypeKind.Numeric; return true;
            case "DT_STR": kind = SsisDataTypeKind.Str; return true;
            case "DT_WSTR" or "STRING": kind = SsisDataTypeKind.Wstr; return true;
            case "DT_DATE" or "DATETIME": kind = SsisDataTypeKind.Date; return true;
            case "DT_DBDATE": kind = SsisDataTypeKind.DbDate; return true;
            case "DT_DBTIME": kind = SsisDataTypeKind.DbTime; return true;
            case "DT_DBTIME2": kind = SsisDataTypeKind.DbTime2; return true;
            case "DT_DBTIMESTAMP": kind = SsisDataTypeKind.DbTimestamp; return true;
            case "DT_DBTIMESTAMP2": kind = SsisDataTypeKind.DbTimestamp2; return true;
            case "DT_DBTIMESTAMPOFFSET": kind = SsisDataTypeKind.DbTimestampOffset; return true;
            case "DT_FILETIME": kind = SsisDataTypeKind.FileTime; return true;
            case "DT_GUID" or "GUID": kind = SsisDataTypeKind.Guid; return true;
            case "DT_BYTES" or "BYTES": kind = SsisDataTypeKind.Bytes; return true;
            case "DT_TEXT": kind = SsisDataTypeKind.Text; return true;
            case "DT_NTEXT": kind = SsisDataTypeKind.NText; return true;
            case "DT_IMAGE": kind = SsisDataTypeKind.Image; return true;
            case "OBJECT": kind = SsisDataTypeKind.Unknown; return true;
            default: kind = SsisDataTypeKind.Unknown; return false;
        }
    }

    public static bool TryParse(string? text, out SsisDataType dataType)
    {
        dataType = Unknown;
        if (string.IsNullOrWhiteSpace(text)) return false;

        var trimmed = text.Trim();
        var open = trimmed.IndexOf('(');
        if (open < 0)
        {
            if (!TryParseKind(trimmed, out var kind)) return false;
            dataType = DefaultForKind(kind);
            return true;
        }

        if (!trimmed.EndsWith(')')) return false;
        var namePart = trimmed[..open].Trim();
        if (!TryParseKind(namePart, out var parsedKind)) return false;

        var argParts = trimmed[(open + 1)..^1]
            .Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        var args = new int[argParts.Length];
        for (var i = 0; i < argParts.Length; i++)
        {
            if (!int.TryParse(argParts[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out args[i]))
                return false;
        }

        dataType = parsedKind switch
        {
            SsisDataTypeKind.Wstr when args.Length == 1 => Wstr(args[0]),
            SsisDataTypeKind.Str when args.Length == 2 => Str(args[0], args[1]),
            SsisDataTypeKind.Str when args.Length == 1 => Str(args[0]),
            SsisDataTypeKind.Numeric when args.Length == 2 => Numeric(args[0], args[1]),
            SsisDataTypeKind.Decimal when args.Length == 1 => Decimal(args[0]),
            SsisDataTypeKind.Bytes when args.Length == 1 => Bytes(args[0]),
            SsisDataTypeKind.DbTime2 when args.Length == 1 => DbTime2(args[0]),
            SsisDataTypeKind.DbTimestamp2 when args.Length == 1 => DbTimestamp2(args[0]),
            SsisDataTypeKind.DbTimestampOffset when args.Length == 1 => DbTimestampOffset(args[0]),
            SsisDataTypeKind.Text when args.Length == 1 => Text(args[0]),
            _ when args.Length == 0 => DefaultForKind(parsedKind),
            _ => Unknown
        };
        return dataType.Kind != SsisDataTypeKind.Unknown || parsedKind == SsisDataTypeKind.Unknown;
    }

    public static SsisDataType DefaultForKind(SsisDataTypeKind kind) => kind switch
    {
        SsisDataTypeKind.Decimal => Decimal(4),
        SsisDataTypeKind.Numeric => Numeric(18, 2),
        SsisDataTypeKind.Str => Str(255, 1252),
        SsisDataTypeKind.Wstr => Wstr(4000),
        SsisDataTypeKind.DbTime2 => DbTime2(7),
        SsisDataTypeKind.DbTimestamp2 => DbTimestamp2(7),
        SsisDataTypeKind.DbTimestampOffset => DbTimestampOffset(7),
        SsisDataTypeKind.Bytes => Bytes(256),
        SsisDataTypeKind.Text => Text(1252),
        _ => new SsisDataType(kind)
    };
}

public readonly record struct SsisValue(SsisDataType DataType, object? RawValue)
{
    public bool IsNull => RawValue is null;

    public static SsisValue Null(SsisDataType dataType) => new(dataType, null);
    public static SsisValue FromBool(bool v) => new(SsisDataType.Bool, v);
    public static SsisValue FromI4(int v) => new(SsisDataType.I4, v);
    public static SsisValue FromI8(long v) => new(SsisDataType.I8, v);
    public static SsisValue FromR8(double v) => new(SsisDataType.R8, v);
    public static SsisValue FromDecimal(decimal v, int scale = 4) => new(SsisDataType.Decimal(scale), v);
    public static SsisValue FromNumeric(decimal v, int precision = 18, int scale = 2) => new(SsisDataType.Numeric(precision, scale), v);
    public static SsisValue FromSqlDecimal(SqlDecimal v, int? precision = null, int? scale = null) =>
        new(SsisDataType.Numeric(precision ?? v.Precision, scale ?? v.Scale), v);
    public static SsisValue FromString(string v, int? length = null) =>
        new(SsisDataType.Wstr(length ?? Math.Max(1, Math.Min(4000, v.Length))), v);
    public static SsisValue FromDateTime(DateTime v, SsisDataType? type = null) =>
        new(type ?? SsisDataType.DbTimestamp, v);

    /// <summary>Shared by DT_STR and DT_WSTR casts in the evaluator and compiled Data Flow expressions.</summary>
    public static string FormatFloatingPoint(double value, bool single) =>
        SsisExpressionConversion.FormatFloat(value, single ? 8 : 17);

    public string FormatDisplay()
    {
        if (RawValue is null) return "NULL";
        var display = RawValue switch
        {
            bool b => b ? "True" : "False",
            string s => s,
            DateTime dt when DataType.Kind == SsisDataTypeKind.DbDate => dt.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            DateTime dt => dt.Millisecond == 0
                ? dt.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture)
                : dt.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture),
            DateTimeOffset dto => dto.ToString("yyyy-MM-dd HH:mm:ss zzz", CultureInfo.InvariantCulture),
            TimeSpan ts => ts.ToString("c", CultureInfo.InvariantCulture),
            Guid g => g.ToString("B").ToUpperInvariant(),
            byte[] bytes => "0x" + Convert.ToHexString(bytes),
            decimal d => DataType.Scale is int scale && scale >= 0 && scale <= 28
                ? d.ToString("F" + scale, CultureInfo.InvariantCulture)
                : d.ToString(CultureInfo.InvariantCulture),
            SqlDecimal sd => FormatSqlDecimal(sd, DataType.Scale),
            IFormattable fmt => fmt.ToString(null, CultureInfo.InvariantCulture),
            _ => RawValue.ToString() ?? string.Empty
        };
        // Native DT_NUMERIC keeps every fractional digit and omits the leading zero.
        if (DataType.Kind == SsisDataTypeKind.Numeric)
        {
            if (display.StartsWith("0.", StringComparison.Ordinal)) return display[1..];
            if (display.StartsWith("-0.", StringComparison.Ordinal)) return "-" + display[2..];
        }
        if (DataType.Kind is SsisDataTypeKind.Decimal or SsisDataTypeKind.Cy && display.Contains('.'))
            return display.TrimEnd('0').TrimEnd('.');
        return display;
    }

    public static bool TryParseDesignValue(string? raw, SsisDataType dataType, out SsisValue result)
    {
        if (raw is null)
        {
            result = Null(dataType);
            return true;
        }

        var trimmed = raw.Trim();
        switch (dataType.Kind)
        {
            case SsisDataTypeKind.Wstr or SsisDataTypeKind.Str or SsisDataTypeKind.NText or SsisDataTypeKind.Text:
                result = new SsisValue(dataType, raw);
                return true;
            case SsisDataTypeKind.Bool:
                if (trimmed.Length == 0) { result = FromBool(false); return true; }
                if (bool.TryParse(trimmed, out var b)) { result = FromBool(b); return true; }
                if (trimmed is "1" or "-1") { result = FromBool(true); return true; }
                if (trimmed == "0") { result = FromBool(false); return true; }
                result = Null(dataType);
                return false;
            case SsisDataTypeKind.I1:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, (sbyte)0); return true; }
                if (sbyte.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i1)) { result = new SsisValue(dataType, i1); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.I2:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, (short)0); return true; }
                if (short.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i2)) { result = new SsisValue(dataType, i2); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.I4:
                if (trimmed.Length == 0) { result = FromI4(0); return true; }
                if (int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i4)) { result = FromI4(i4); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.I8:
                if (trimmed.Length == 0) { result = FromI8(0); return true; }
                if (long.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i8)) { result = FromI8(i8); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.UI1:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, (byte)0); return true; }
                if (byte.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ui1)) { result = new SsisValue(dataType, ui1); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.UI2:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, (ushort)0); return true; }
                if (ushort.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ui2)) { result = new SsisValue(dataType, ui2); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.UI4:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, 0u); return true; }
                if (uint.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ui4)) { result = new SsisValue(dataType, ui4); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.UI8:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, 0ul); return true; }
                if (ulong.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ui8)) { result = new SsisValue(dataType, ui8); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.R4:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, 0f); return true; }
                if (float.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var r4) && float.IsFinite(r4)) { result = new SsisValue(dataType, r4); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.R8:
                if (trimmed.Length == 0) { result = FromR8(0d); return true; }
                if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var r8) && double.IsFinite(r8)) { result = FromR8(r8); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, 0m); return true; }
                if (trimmed.Length > 28 && TryParseSqlDecimal(trimmed, out var exact)) { result = new SsisValue(dataType, exact); return true; }
                if (decimal.TryParse(trimmed, NumberStyles.Number, CultureInfo.InvariantCulture, out var dec)) { result = new SsisValue(dataType, dec); return true; }
                if (TryParseSqlDecimal(trimmed, out var sd)) { result = new SsisValue(dataType, sd); return true; }
                result = Null(dataType); return false;
            case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, new DateTime(1899, 12, 30)); return true; }
                if (SsisExpressionConversion.TryParseDate(trimmed, out var dt))
                {
                    result = new SsisValue(dataType, dt);
                    return true;
                }
                result = Null(dataType); return false;
            case SsisDataTypeKind.DbTimestampOffset:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, DateTimeOffset.UnixEpoch); return true; }
                if (DateTimeOffset.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces | DateTimeStyles.AssumeUniversal, out var dto))
                {
                    result = new SsisValue(dataType, dto);
                    return true;
                }
                result = Null(dataType); return false;
            case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, TimeSpan.Zero); return true; }
                if (TimeSpan.TryParse(trimmed, CultureInfo.InvariantCulture, out var ts))
                {
                    result = new SsisValue(dataType, ts);
                    return true;
                }
                result = Null(dataType); return false;
            case SsisDataTypeKind.Guid:
                if (trimmed.Length == 0) { result = new SsisValue(dataType, System.Guid.Empty); return true; }
                if (System.Guid.TryParse(trimmed, out var guid)) { result = new SsisValue(dataType, guid); return true; }
                result = Null(dataType); return false;
            default:
                result = new SsisValue(dataType, raw);
                return true;
        }
    }

    internal static bool TryParseSqlDecimal(string text, out SqlDecimal value)
    {
        value = default;
        if (string.IsNullOrWhiteSpace(text)) return false;
        try
        {
            var trimmed = text.Trim();
            // Reject thousands separators / scientific notation not valid for SqlDecimal.Parse
            var parsed = SqlDecimal.Parse(trimmed);
            if (parsed.IsNull) return false;
            value = parsed;
            return true;
        }
        catch (Exception ex) when (ex is FormatException or OverflowException or SqlTypeException)
        {
            return false;
        }
    }

    private static string FormatSqlDecimal(SqlDecimal sd, int? targetScale)
    {
        if (sd.IsNull) return "NULL";
        if (targetScale is int scale && scale >= 0 && scale <= 38 && sd.Scale != scale)
        {
            try
            {
                var intDigits = sd.Precision - sd.Scale;
                var targetPrec = (byte)Math.Clamp(intDigits + scale, Math.Max(1, scale), 38);
                sd = SqlDecimal.ConvertToPrecScale(sd, targetPrec, (byte)scale);
            }
            catch (SqlTruncateException)
            {
                // Keep original representation if rescaling would overflow precision 38.
            }
        }
        return sd.ToString();
    }
}
