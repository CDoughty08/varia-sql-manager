using System.Globalization;
using System.Text;

namespace Varia.Ssis.Core.Deployment;

public enum SsisEnvSyncOpKind
{
    CreateEnvironment,
    CreateEnvironmentReference,
    CreateVariable,
    SetVariableValue,
    BindParameterToEnvVar,
    SetParameterLiteral,
}

public sealed record SsisEnvSyncOperation(
    SsisEnvSyncOpKind Kind,
    string FolderName,
    string? EnvironmentName = null,
    string? EnvironmentDescription = null,
    string? VariableName = null,
    string? DataType = null,
    bool Sensitive = false,
    string? Value = null,
    string? Description = null,
    int? ObjectType = null,
    string? ProjectName = null,
    string? ObjectName = null,
    string? ParameterName = null,
    string? ReferencedVariableName = null,
    string? EnvironmentFolderName = null,
    string? ReferenceType = null,
    bool WriteOnly = false)
{
    // A masked server literal requires a fresh value even when the catalog parameter is public.
    public bool IsWriteOnly => Sensitive || WriteOnly;
}

public sealed record SsisEnvSyncRefusal(
    int OperationIndex,
    string Code,
    string Message);

public sealed record SsisEnvSyncScriptResult(
    string Script,
    int OperationCount,
    int SensitivePlaceholderCount,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<SsisEnvSyncRefusal> Refusals);

/// <summary>
/// Generates valid, real-<c>SSISDB</c>-compatible T-SQL sync scripts using exact <c>manifest.json</c>
/// procedure parameter names, <c>QUOTENAME</c> strictly for identifiers, <c>N'...'</c> for string arguments,
/// <c>DECLARE @v_N sql_variant = CAST(...);</c> local variables before every <c>EXEC</c> (avoiding Msg 156,
/// Error 206, and Error 27159), dynamic <c>decimal(p, s)</c> precision/scale, and <c>-- TODO</c> placeholders
/// for write-only values (never writing plaintext secrets).
/// </summary>
public static class SsisEnvSyncScriptGenerator
{
    public const int MaxStringVariantChars = 4_000;
    public const int MaxIdentifierChars = 128;
    public const int MaxObjectNameChars = 260;
    public const int MaxDescriptionChars = 1_024;
    public const int MaxDecimalPrecision = 38;
    public const int MaxOperations = 256;

    /// <summary>Quotes a SQL Server identifier using <c>QUOTENAME</c> bracket semantics. Use ONLY for DB/schema/proc identifiers.</summary>
    public static string QuoteIdentifier(string identifier)
    {
        if (string.IsNullOrEmpty(identifier) || identifier.Contains('\0'))
            throw new ArgumentException("Identifier must be non-empty and contain no NUL characters.", nameof(identifier));
        return "[" + identifier.Replace("]", "]]", StringComparison.Ordinal) + "]";
    }

    /// <summary>Formats a T-SQL <c>N'...'</c> string literal with single quotes doubled. Never uses <c>QUOTENAME</c>.</summary>
    public static string QuoteNString(string value)
    {
        ArgumentNullException.ThrowIfNull(value);
        if (value.Contains('\0'))
            throw new ArgumentException("String literal must not contain NUL characters.", nameof(value));
        return "N'" + value.Replace("'", "''", StringComparison.Ordinal) + "'";
    }

    /// <summary>Strips CR/LF and Unicode line separators so text interpolated into a single-line SQL comment cannot break out into executable SQL.</summary>
    public static string SanitizeCommentToken(string text) =>
        (text ?? string.Empty)
            .Replace("\r\n", " ", StringComparison.Ordinal)
            .Replace("\r", " ", StringComparison.Ordinal)
            .Replace("\n", " ", StringComparison.Ordinal)
            .Replace("\u0085", " ", StringComparison.Ordinal)
            .Replace("\u2028", " ", StringComparison.Ordinal)
            .Replace("\u2029", " ", StringComparison.Ordinal);

    private static bool ContainsLineBreak(string value)
    {
        foreach (var ch in value)
        {
            if (ch is '\r' or '\n' or '\u0085' or '\u2028' or '\u2029') return true;
        }
        return false;
    }

    private static string QuoteNStringForComment(string value) =>
        QuoteNString(SanitizeCommentToken(value));

    private static string CommentBlock(params string[] lines)
    {
        var sb = new StringBuilder();
        var first = true;
        foreach (var line in lines)
        {
            var sanitized = SanitizeCommentToken(line);
            if (!first) sb.Append('\n');
            sb.Append("-- ");
            sb.Append(sanitized);
            first = false;
        }
        return sb.ToString();
    }

    /// <summary>
    /// Parses a decimal literal string and computes exact SQL Server <c>decimal(p, s)</c> precision and scale:
    /// <c>p = Math.Clamp(intDigits + scale, 1, 38)</c>, rejecting values exceeding 38 total digits.
    /// </summary>
    public static bool TryParseDecimalLiteral(
        string raw,
        out string canonicalLiteral,
        out int precision,
        out int scale,
        out string? error,
        bool sensitive = false)
    {
        canonicalLiteral = string.Empty;
        precision = 0;
        scale = 0;
        error = null;

        if (string.IsNullOrWhiteSpace(raw))
        {
            error = "Decimal value cannot be empty.";
            return false;
        }

        string InvalidDecimalError() =>
            sensitive ? "Invalid Decimal value (sensitive value redacted)." : $"Invalid Decimal literal '{raw}'.";

        var trimmed = raw.Trim();
        var isNegative = false;
        var idx = 0;
        if (trimmed[0] == '-')
        {
            isNegative = true;
            idx = 1;
        }
        else if (trimmed[0] == '+')
        {
            idx = 1;
        }

        var body = trimmed[idx..];
        if (body.Length == 0)
        {
            error = InvalidDecimalError();
            return false;
        }

        var dotIndex = body.IndexOf('.');
        string intPart;
        string fracPart;
        if (dotIndex >= 0)
        {
            if (body.IndexOf('.', dotIndex + 1) >= 0)
            {
                error = InvalidDecimalError();
                return false;
            }
            intPart = body[..dotIndex];
            fracPart = body[(dotIndex + 1)..];
        }
        else
        {
            intPart = body;
            fracPart = string.Empty;
        }

        if (intPart.Length == 0 && fracPart.Length == 0)
        {
            error = InvalidDecimalError();
            return false;
        }

        foreach (var ch in intPart)
        {
            if (ch is < '0' or > '9')
            {
                error = InvalidDecimalError();
                return false;
            }
        }
        foreach (var ch in fracPart)
        {
            if (ch is < '0' or > '9')
            {
                error = InvalidDecimalError();
                return false;
            }
        }

        var trimmedInt = intPart.TrimStart('0');
        var intDigits = trimmedInt.Length;
        var effectiveFrac = fracPart;

        // If excess trailing fractional zeros push precision past 38, trim only redundant trailing zeros.
        if (intDigits + effectiveFrac.Length > MaxDecimalPrecision)
        {
            effectiveFrac = effectiveFrac.TrimEnd('0');
        }

        scale = effectiveFrac.Length;
        var totalDigits = intDigits + scale;
        if (totalDigits > MaxDecimalPrecision)
        {
            error = sensitive
                ? "Sensitive Decimal value exceeds SQL Server decimal(38, s) precision."
                : $"Decimal literal '{raw}' requires {totalDigits.ToString(CultureInfo.InvariantCulture)} digits, exceeding SQL Server decimal(38, s).";
            return false;
        }

        precision = Math.Clamp(totalDigits, 1, MaxDecimalPrecision);
        var displayInt = trimmedInt.Length == 0 ? "0" : trimmedInt;
        var allZero = trimmedInt.Length == 0 && effectiveFrac.All(c => c == '0');
        var sign = isNegative && !allZero ? "-" : string.Empty;
        canonicalLiteral = scale > 0 ? $"{sign}{displayInt}.{effectiveFrac}" : $"{sign}{displayInt}";
        return true;
    }

    /// <summary>
    /// Formats a <c>CAST(... AS &lt;sqlType&gt;)</c> expression for a <c>sql_variant</c> local variable covering all
    /// 13 legal <c>SSISDB</c> types. Rejects unsupported types, strings &gt; 4,000 chars, <c>UInt64 &gt; Int64.MaxValue</c>,
    /// non-finite floats, and decimals exceeding <c>decimal(38, s)</c>.
    /// </summary>
    public static bool TryFormatSqlVariantCast(
        string dataType,
        string? rawValue,
        out string castExpression,
        out string? errorCode,
        out string? errorMessage,
        bool sensitive = false)
    {
        castExpression = string.Empty;
        errorCode = null;
        errorMessage = null;

        if (!SsisEnvDataTypes.TryNormalizeSsisdbType(dataType, out var canonical))
        {
            errorCode = "UNSUPPORTED_DATA_TYPE";
            errorMessage = $"Unsupported SSISDB data type '{dataType}'. Only the 13 catalog types are supported.";
            return false;
        }

        if (rawValue is null)
        {
            errorCode = "MISSING_VALUE";
            errorMessage = $"A value is required for '{canonical}'.";
            return false;
        }
        var value = rawValue;
        if (value.Contains('\0'))
        {
            errorCode = "INVALID_VALUE";
            errorMessage = $"Value for '{canonical}' must not contain NUL characters.";
            return false;
        }

        switch (canonical)
        {
            case "String":
                if (value.Length > MaxStringVariantChars)
                {
                    errorCode = "STRING_TOO_LONG";
                    errorMessage = sensitive
                        ? "Sensitive String value exceeds the 4,000-character sql_variant nvarchar(4000) limit."
                        : $"String value length ({value.Length.ToString(CultureInfo.InvariantCulture)}) exceeds the 4,000-character sql_variant nvarchar(4000) limit.";
                    return false;
                }
                castExpression = $"CAST({QuoteNString(value)} AS nvarchar(4000))";
                return true;

            case "Boolean":
            {
                var trimmed = value.Trim();
                if (bool.TryParse(trimmed, out var b))
                {
                    castExpression = b ? "CAST(1 AS bit)" : "CAST(0 AS bit)";
                    return true;
                }
                if (trimmed is "1" or "-1") { castExpression = "CAST(1 AS bit)"; return true; }
                if (trimmed == "0") { castExpression = "CAST(0 AS bit)"; return true; }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Boolean value (sensitive value redacted)." : $"Invalid Boolean value '{value}'.";
                return false;
            }

            case "Byte":
                if (byte.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var u8))
                {
                    castExpression = $"CAST({u8.ToString(CultureInfo.InvariantCulture)} AS tinyint)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Byte value (sensitive value redacted; expected 0..255)." : $"Invalid Byte value '{value}' (expected 0..255).";
                return false;

            case "SByte":
                if (sbyte.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i8))
                {
                    castExpression = $"CAST({((short)i8).ToString(CultureInfo.InvariantCulture)} AS smallint)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid SByte value (sensitive value redacted; expected -128..127)." : $"Invalid SByte value '{value}' (expected -128..127).";
                return false;

            case "Int16":
                if (short.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i16))
                {
                    castExpression = $"CAST({i16.ToString(CultureInfo.InvariantCulture)} AS smallint)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Int16 value (sensitive value redacted)." : $"Invalid Int16 value '{value}'.";
                return false;

            case "Int32":
                if (int.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i32))
                {
                    castExpression = $"CAST({i32.ToString(CultureInfo.InvariantCulture)} AS int)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Int32 value (sensitive value redacted)." : $"Invalid Int32 value '{value}'.";
                return false;

            case "Int64":
                if (long.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i64))
                {
                    castExpression = $"CAST({i64.ToString(CultureInfo.InvariantCulture)} AS bigint)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Int64 value (sensitive value redacted)." : $"Invalid Int64 value '{value}'.";
                return false;

            case "UInt32":
                if (uint.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var u32))
                {
                    castExpression = $"CAST({((long)u32).ToString(CultureInfo.InvariantCulture)} AS bigint)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid UInt32 value (sensitive value redacted)." : $"Invalid UInt32 value '{value}'.";
                return false;

            case "UInt64":
                if (ulong.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var u64))
                {
                    if (u64 > long.MaxValue)
                    {
                        errorCode = "UINT64_OVERFLOW";
                        errorMessage = sensitive
                            ? "Sensitive UInt64 value exceeds Int64.MaxValue (9223372036854775807), which SSISDB sql_variant bigint cannot represent."
                            : $"UInt64 value '{value}' exceeds Int64.MaxValue (9223372036854775807), which SSISDB sql_variant bigint cannot represent.";
                        return false;
                    }
                    castExpression = $"CAST({((long)u64).ToString(CultureInfo.InvariantCulture)} AS bigint)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid UInt64 value (sensitive value redacted)." : $"Invalid UInt64 value '{value}'.";
                return false;

            case "Single":
                if (float.TryParse(value.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var f32) && float.IsFinite(f32))
                {
                    castExpression = $"CAST({f32.ToString("R", CultureInfo.InvariantCulture)} AS real)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Single value (sensitive value redacted)." : $"Invalid Single value '{value}'.";
                return false;

            case "Double":
                if (double.TryParse(value.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var f64) && double.IsFinite(f64))
                {
                    castExpression = $"CAST({f64.ToString("R", CultureInfo.InvariantCulture)} AS float)";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid Double value (sensitive value redacted)." : $"Invalid Double value '{value}'.";
                return false;

            case "Decimal":
                if (!TryParseDecimalLiteral(value, out var decLiteral, out var p, out var s, out var decError, sensitive))
                {
                    errorCode = "DECIMAL_OVERFLOW";
                    errorMessage = decError;
                    return false;
                }
                castExpression = $"CAST({decLiteral} AS decimal({p.ToString(CultureInfo.InvariantCulture)}, {s.ToString(CultureInfo.InvariantCulture)}))";
                return true;

            case "DateTime":
                if (DateTime.TryParse(value.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dt))
                {
                    var formatted = dt.ToString("yyyy-MM-ddTHH:mm:ss.fffffff", CultureInfo.InvariantCulture);
                    castExpression = $"CAST({QuoteNString(formatted)} AS datetime2(7))";
                    return true;
                }
                errorCode = "INVALID_VALUE";
                errorMessage = sensitive ? "Invalid DateTime value (sensitive value redacted)." : $"Invalid DateTime value '{value}'.";
                return false;

            default:
                errorCode = "UNSUPPORTED_DATA_TYPE";
                errorMessage = $"Unsupported SSISDB data type '{canonical}'.";
                return false;
        }
    }

    public static SsisEnvSyncScriptResult Generate(
        IReadOnlyList<SsisEnvSyncOperation> operations,
        string catalogDatabase = "SSISDB")
    {
        ArgumentNullException.ThrowIfNull(operations);

        var db = string.IsNullOrWhiteSpace(catalogDatabase) ? "SSISDB" : catalogDatabase.Trim();
        if (db.Length > MaxIdentifierChars || db.Contains('\0') || ContainsLineBreak(db))
            throw new ArgumentException("Invalid catalog database name.", nameof(catalogDatabase));

        var warnings = new List<string>();
        var refusals = new List<SsisEnvSyncRefusal>();
        var statements = new List<string>();
        var variantIndex = 0;
        var sensitivePlaceholders = 0;

        if (operations.Count > MaxOperations)
        {
            refusals.Add(new SsisEnvSyncRefusal(-1, "TOO_MANY_OPERATIONS", $"At most {MaxOperations.ToString(CultureInfo.InvariantCulture)} sync operations may be generated at once."));
            return new SsisEnvSyncScriptResult(string.Empty, 0, 0, warnings, refusals);
        }

        // Bindings are project-wide. Every selected environment's Create for that name must
        // precede the Bind and be executable, including when multiple packages share a variable.
        var pendingCreates = operations.Select((operation, index) => (operation, index))
            .Where(pair => pair.operation.Kind == SsisEnvSyncOpKind.CreateVariable)
            .ToDictionary(pair => pair.index, pair => pair.operation.VariableName);
        for (var i = 0; i < operations.Count; i++)
        {
            var op = operations[i];
            if (!ValidateIdentifier(op.FolderName, MaxIdentifierChars))
            {
                refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_FOLDER", "Folder name is required and must be 1..128 characters with no NUL."));
                continue;
            }

            switch (op.Kind)
            {
                case SsisEnvSyncOpKind.CreateEnvironment:
                {
                    if (!ValidateIdentifier(op.EnvironmentName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_ENVIRONMENT", "Environment name is required and must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (!ValidateOptionalString(op.EnvironmentDescription, MaxDescriptionChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_DESCRIPTION", "Environment description exceeds 1,024 characters or contains NUL."));
                        continue;
                    }
                    var descArg = op.EnvironmentDescription is null ? "NULL" : QuoteNString(op.EnvironmentDescription);
                    statements.Add(
                        $"EXEC [catalog].[create_environment] @folder_name = {QuoteNString(op.FolderName)}, "
                        + $"@environment_name = {QuoteNString(op.EnvironmentName!)}, "
                        + $"@environment_description = {descArg};");
                    break;
                }

                case SsisEnvSyncOpKind.CreateEnvironmentReference:
                {
                    if (!ValidateIdentifier(op.ProjectName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_PROJECT", "Project name is required and must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (!ValidateIdentifier(op.EnvironmentName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_ENVIRONMENT", "Environment name is required and must be 1..128 characters with no NUL."));
                        continue;
                    }

                    var envFolderTrimmed = op.EnvironmentFolderName?.Trim();
                    string refType;
                    if (!string.IsNullOrWhiteSpace(op.ReferenceType))
                    {
                        var trimmedType = op.ReferenceType.Trim().ToUpperInvariant();
                        if (trimmedType is not ("R" or "A"))
                        {
                            refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_REFERENCE_TYPE", "Reference type must be 'R' (Relative) or 'A' (Absolute)."));
                            continue;
                        }
                        refType = trimmedType;
                    }
                    else
                    {
                        refType = !string.IsNullOrWhiteSpace(envFolderTrimmed)
                            && !string.Equals(envFolderTrimmed, op.FolderName.Trim(), StringComparison.OrdinalIgnoreCase)
                            ? "A"
                            : "R";
                    }

                    string envFolderArg;
                    if (refType == "A")
                    {
                        if (!ValidateIdentifier(envFolderTrimmed, MaxIdentifierChars))
                        {
                            refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_ENVIRONMENT_FOLDER", "Absolute environment references require a valid environment folder name (1..128 characters)."));
                            continue;
                        }
                        envFolderArg = QuoteNString(envFolderTrimmed!);
                    }
                    else
                    {
                        if (!string.IsNullOrWhiteSpace(envFolderTrimmed))
                        {
                            if (!ValidateIdentifier(envFolderTrimmed, MaxIdentifierChars))
                            {
                                refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_ENVIRONMENT_FOLDER", "Environment folder name must be 1..128 characters with no NUL."));
                                continue;
                            }
                            if (!string.Equals(envFolderTrimmed, op.FolderName.Trim(), StringComparison.OrdinalIgnoreCase))
                            {
                                refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_REFERENCE_TYPE", $"Relative environment reference cannot target a different folder '{envFolderTrimmed}'; use referenceType 'A'."));
                                continue;
                            }
                        }
                        envFolderArg = "NULL";
                    }

                    variantIndex++;
                    var refIdVar = $"@ref_{variantIndex.ToString(CultureInfo.InvariantCulture)}";
                    statements.Add(
                        $"DECLARE {refIdVar} bigint;\n"
                        + $"EXEC [catalog].[create_environment_reference] @folder_name = {QuoteNString(op.FolderName)}, "
                        + $"@project_name = {QuoteNString(op.ProjectName!)}, "
                        + $"@environment_name = {QuoteNString(op.EnvironmentName!)}, "
                        + $"@reference_type = '{refType}', "
                        + $"@environment_folder_name = {envFolderArg}, "
                        + $"@reference_id = {refIdVar} OUTPUT;");
                    break;
                }

                case SsisEnvSyncOpKind.CreateVariable:
                {
                    if (!ValidateIdentifier(op.EnvironmentName, MaxIdentifierChars)
                        || !ValidateIdentifier(op.VariableName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_VARIABLE", "Environment and variable names must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (!SsisEnvDataTypes.TryNormalizeSsisdbType(op.DataType, out var canonicalType))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "UNSUPPORTED_DATA_TYPE", $"Unsupported SSISDB data type '{op.DataType}' for variable '{op.VariableName}'."));
                        continue;
                    }
                    if (!ValidateOptionalString(op.Description, MaxDescriptionChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_DESCRIPTION", "Variable description exceeds 1,024 characters or contains NUL."));
                        continue;
                    }

                    variantIndex++;
                    var varToken = $"@v_{variantIndex.ToString(CultureInfo.InvariantCulture)}";
                    var descArg = op.Description is null ? "NULL" : QuoteNString(op.Description);

                    if (op.IsWriteOnly)
                    {
                        sensitivePlaceholders++;
                        var placeholderCast = PlaceholderCastFor(canonicalType, op.Sensitive);
                        var safeDescArg = op.Description is null ? "NULL" : QuoteNStringForComment(op.Description);
                        statements.Add(CommentBlock(
                            PlaceholderInstruction(op.VariableName!, op.Sensitive),
                            $"DECLARE {varToken} sql_variant = {placeholderCast};",
                            $"EXEC [catalog].[create_environment_variable] @folder_name = {QuoteNStringForComment(op.FolderName)}, "
                            + $"@environment_name = {QuoteNStringForComment(op.EnvironmentName!)}, "
                            + $"@variable_name = {QuoteNStringForComment(op.VariableName!)}, "
                            + $"@data_type = {QuoteNStringForComment(canonicalType)}, "
                            + $"@sensitive = {(op.Sensitive ? 1 : 0)}, "
                            + $"@value = {varToken}, "
                            + $"@description = {safeDescArg};"));
                        continue;
                    }

                    if (!TryFormatSqlVariantCast(canonicalType, op.Value, out var castExpr, out var errCode, out var errMsg))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, errCode!, $"{op.VariableName}: {errMsg}"));
                        continue;
                    }

                    statements.Add(
                        $"DECLARE {varToken} sql_variant = {castExpr};\n"
                        + $"EXEC [catalog].[create_environment_variable] @folder_name = {QuoteNString(op.FolderName)}, "
                        + $"@environment_name = {QuoteNString(op.EnvironmentName!)}, "
                        + $"@variable_name = {QuoteNString(op.VariableName!)}, "
                        + $"@data_type = {QuoteNString(canonicalType)}, "
                        + $"@sensitive = 0, "
                        + $"@value = {varToken}, "
                        + $"@description = {descArg};");
                    pendingCreates.Remove(i);
                    break;
                }

                case SsisEnvSyncOpKind.SetVariableValue:
                {
                    if (!ValidateIdentifier(op.EnvironmentName, MaxIdentifierChars)
                        || !ValidateIdentifier(op.VariableName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_VARIABLE", "Environment and variable names must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (!SsisEnvDataTypes.TryNormalizeSsisdbType(op.DataType, out var canonicalType))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "UNSUPPORTED_DATA_TYPE", $"Unsupported SSISDB data type '{op.DataType}' for variable '{op.VariableName}'."));
                        continue;
                    }

                    variantIndex++;
                    var varToken = $"@v_{variantIndex.ToString(CultureInfo.InvariantCulture)}";

                    if (op.IsWriteOnly)
                    {
                        sensitivePlaceholders++;
                        var placeholderCast = PlaceholderCastFor(canonicalType, op.Sensitive);
                        statements.Add(CommentBlock(
                            PlaceholderInstruction(op.VariableName!, op.Sensitive),
                            $"DECLARE {varToken} sql_variant = {placeholderCast};",
                            $"EXEC [catalog].[set_environment_variable_value] @folder_name = {QuoteNStringForComment(op.FolderName)}, "
                            + $"@environment_name = {QuoteNStringForComment(op.EnvironmentName!)}, "
                            + $"@variable_name = {QuoteNStringForComment(op.VariableName!)}, "
                            + $"@value = {varToken};"));
                        continue;
                    }

                    if (!TryFormatSqlVariantCast(canonicalType, op.Value, out var castExpr, out var errCode, out var errMsg))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, errCode!, $"{op.VariableName}: {errMsg}"));
                        continue;
                    }

                    statements.Add(
                        $"DECLARE {varToken} sql_variant = {castExpr};\n"
                        + $"EXEC [catalog].[set_environment_variable_value] @folder_name = {QuoteNString(op.FolderName)}, "
                        + $"@environment_name = {QuoteNString(op.EnvironmentName!)}, "
                        + $"@variable_name = {QuoteNString(op.VariableName!)}, "
                        + $"@value = {varToken};");
                    break;
                }

                case SsisEnvSyncOpKind.BindParameterToEnvVar:
                {
                    if (op.ObjectType is not (20 or 30))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_OBJECT_TYPE", "Object type must be 20 (Project) or 30 (Package)."));
                        continue;
                    }
                    if (!ValidateIdentifier(op.ProjectName, MaxIdentifierChars)
                        || !ValidateIdentifier(op.ParameterName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_PARAMETER", "Project and parameter names must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (op.ObjectType == 30 && !ValidateIdentifier(op.ObjectName, MaxObjectNameChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_OBJECT_NAME", "Package object name is required for object_type = 30."));
                        continue;
                    }
                    var refVar = op.ReferencedVariableName ?? op.VariableName;
                    if (!ValidateIdentifier(refVar, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_VARIABLE", "Referenced environment variable name must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (pendingCreates.Values.Contains(refVar, StringComparer.OrdinalIgnoreCase))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "CREATE_REQUIRED",
                            $"{op.ObjectName ?? op.ProjectName}.{op.ParameterName} cannot bind to '{refVar}' because its Create was omitted or is still pending."));
                        continue;
                    }

                    variantIndex++;
                    var varToken = $"@v_{variantIndex.ToString(CultureInfo.InvariantCulture)}";
                    var objArg = op.ObjectType == 20 ? "NULL" : QuoteNString(op.ObjectName!);
                    statements.Add(
                        $"DECLARE {varToken} sql_variant = CAST({QuoteNString(refVar!)} AS nvarchar(128));\n"
                        + $"EXEC [catalog].[set_object_parameter_value] @object_type = {op.ObjectType.Value.ToString(CultureInfo.InvariantCulture)}, "
                        + $"@folder_name = {QuoteNString(op.FolderName)}, "
                        + $"@project_name = {QuoteNString(op.ProjectName!)}, "
                        + $"@parameter_name = {QuoteNString(op.ParameterName!)}, "
                        + $"@parameter_value = {varToken}, "
                        + $"@object_name = {objArg}, "
                        + "@value_type = 'R';");
                    break;
                }

                case SsisEnvSyncOpKind.SetParameterLiteral:
                {
                    if (op.ObjectType is not (20 or 30))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_OBJECT_TYPE", "Object type must be 20 (Project) or 30 (Package)."));
                        continue;
                    }
                    if (!ValidateIdentifier(op.ProjectName, MaxIdentifierChars)
                        || !ValidateIdentifier(op.ParameterName, MaxIdentifierChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_PARAMETER", "Project and parameter names must be 1..128 characters with no NUL."));
                        continue;
                    }
                    if (op.ObjectType == 30 && !ValidateIdentifier(op.ObjectName, MaxObjectNameChars))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "INVALID_OBJECT_NAME", "Package object name is required for object_type = 30."));
                        continue;
                    }
                    if (!SsisEnvDataTypes.TryNormalizeSsisdbType(op.DataType, out var canonicalType))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, "UNSUPPORTED_DATA_TYPE", $"Unsupported SSISDB data type '{op.DataType}' for parameter '{op.ParameterName}'."));
                        continue;
                    }

                    variantIndex++;
                    var varToken = $"@v_{variantIndex.ToString(CultureInfo.InvariantCulture)}";
                    var objArg = op.ObjectType == 20 ? "NULL" : QuoteNString(op.ObjectName!);

                    if (op.IsWriteOnly)
                    {
                        sensitivePlaceholders++;
                        var placeholderCast = PlaceholderCastFor(canonicalType, op.Sensitive);
                        var safeObjArg = op.ObjectType == 20 ? "NULL" : QuoteNStringForComment(op.ObjectName!);
                        statements.Add(CommentBlock(
                            PlaceholderInstruction(op.ParameterName!, op.Sensitive),
                            $"DECLARE {varToken} sql_variant = {placeholderCast};",
                            $"EXEC [catalog].[set_object_parameter_value] @object_type = {op.ObjectType.Value.ToString(CultureInfo.InvariantCulture)}, "
                            + $"@folder_name = {QuoteNStringForComment(op.FolderName)}, "
                            + $"@project_name = {QuoteNStringForComment(op.ProjectName!)}, "
                            + $"@parameter_name = {QuoteNStringForComment(op.ParameterName!)}, "
                            + $"@parameter_value = {varToken}, "
                            + $"@object_name = {safeObjArg}, "
                            + "@value_type = 'V';"));
                        continue;
                    }

                    if (!TryFormatSqlVariantCast(canonicalType, op.Value, out var castExpr, out var errCode, out var errMsg))
                    {
                        refusals.Add(new SsisEnvSyncRefusal(i, errCode!, $"{op.ParameterName}: {errMsg}"));
                        continue;
                    }

                    statements.Add(
                        $"DECLARE {varToken} sql_variant = {castExpr};\n"
                        + $"EXEC [catalog].[set_object_parameter_value] @object_type = {op.ObjectType.Value.ToString(CultureInfo.InvariantCulture)}, "
                        + $"@folder_name = {QuoteNString(op.FolderName)}, "
                        + $"@project_name = {QuoteNString(op.ProjectName!)}, "
                        + $"@parameter_name = {QuoteNString(op.ParameterName!)}, "
                        + $"@parameter_value = {varToken}, "
                        + $"@object_name = {objArg}, "
                        + "@value_type = 'V';");
                    break;
                }

                default:
                    refusals.Add(new SsisEnvSyncRefusal(i, "UNKNOWN_OPERATION", $"Unknown sync operation kind '{op.Kind}'."));
                    break;
            }
        }

        if (sensitivePlaceholders > 0)
        {
            warnings.Add(
                $"{sensitivePlaceholders.ToString(CultureInfo.InvariantCulture)} write-only "
                + (sensitivePlaceholders == 1 ? "item was" : "items were")
                + " emitted as commented -- TODO placeholders. Supply the requested values before executing.");
        }

        var sb = new StringBuilder();
        sb.Append("-- Varia SSIS Studio — SSISDB Environment Matrix Sync Script\n");
        sb.Append("-- Requires Windows / Integrated Authentication on box SQL Server (SSISDB rejects SQL Auth with Error 27123).\n");
        sb.Append($"USE {QuoteIdentifier(db)};\n");
        sb.Append("GO\n");
        sb.Append("SET NOCOUNT ON;\n");
        foreach (var refusal in refusals)
        {
            var op = operations[refusal.OperationIndex];
            var target = op.ParameterName is not null
                ? $"{op.ObjectName ?? op.ProjectName}.{op.ParameterName}"
                : $"{op.FolderName}/{op.EnvironmentName}/{op.VariableName}";
            sb.Append(CommentBlock($"Skipped {op.Kind} for {target} ({refusal.Code}).")).Append('\n');
        }
        foreach (var stmt in statements)
        {
            sb.Append('\n');
            sb.Append(stmt);
            sb.Append('\n');
        }

        return new SsisEnvSyncScriptResult(
            Script: sb.ToString(),
            OperationCount: statements.Count,
            SensitivePlaceholderCount: sensitivePlaceholders,
            Warnings: warnings,
            Refusals: refusals);
    }

    private static bool ValidateIdentifier(string? value, int maxLen) =>
        !string.IsNullOrWhiteSpace(value) && value.Length <= maxLen && !value.Contains('\0') && !ContainsLineBreak(value);

    private static bool ValidateOptionalString(string? value, int maxLen) =>
        value is null || (value.Length <= maxLen && !value.Contains('\0'));

    private static string PlaceholderInstruction(string name, bool sensitive) => sensitive
        ? $"TODO: supply sensitive value for {SanitizeCommentToken(name)}"
        : $"TODO: supply a public replacement value for {SanitizeCommentToken(name)}";

    private static string PlaceholderCastFor(string canonicalType, bool sensitive) => canonicalType switch
    {
        "Boolean" => "CAST(0 AS bit)",
        "Byte" => "CAST(0 AS tinyint)",
        "SByte" or "Int16" => "CAST(0 AS smallint)",
        "Int32" => "CAST(0 AS int)",
        "Int64" or "UInt32" or "UInt64" => "CAST(0 AS bigint)",
        "Single" => "CAST(0 AS real)",
        "Double" => "CAST(0 AS float)",
        "Decimal" => "CAST(0 AS decimal(1, 0))",
        "DateTime" => "CAST(N'2000-01-01T00:00:00.0000000' AS datetime2(7))",
        _ => sensitive ? "CAST(N'<SUPPLY_SENSITIVE_VALUE>' AS nvarchar(4000))" : "CAST(N'<SUPPLY_PUBLIC_VALUE>' AS nvarchar(4000))",
    };
}
