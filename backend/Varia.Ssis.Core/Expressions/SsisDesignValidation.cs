using System.Text;

namespace Varia.Ssis.Core.Expressions;

/// <summary>
/// Shared SSIS variable and project parameter design-time validation rules.
/// Reuses <see cref="SsisValue.TryParseDesignValue"/> so save-time validation matches
/// <see cref="SsisExpressionDiagnosticCodes.InvalidDesignValue"/> in the expression evaluator.
/// </summary>
public static class SsisDesignValidation
{
    public const int MaxIdentifierChars = 256;

    /// <summary>
    /// Returns true when <paramref name="value"/> (after trimming) is a valid SSIS identifier
    /// that can safely appear in <c>@[Namespace::Name]</c> and <c>@[$Project::Name]</c> syntax:
    /// starts with a Unicode letter or underscore, followed only by letters, decimal digits, or underscores.
    /// </summary>
    public static bool IsValidIdentifier(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var trimmed = value.Trim();
        if (trimmed.Length == 0 || trimmed.Length > MaxIdentifierChars) return false;

        var first = true;
        foreach (var rune in trimmed.EnumerateRunes())
        {
            if (first)
            {
                if (!Rune.IsLetter(rune) && rune.Value != '_') return false;
                first = false;
            }
            else if (!Rune.IsLetter(rune) && !Rune.IsDigit(rune) && rune.Value != '_')
            {
                return false;
            }
        }
        return !first;
    }

    public static string? ValidateIdentifier(string? value, string label)
    {
        var trimmed = value?.Trim() ?? string.Empty;
        if (trimmed.Length == 0)
            return $"{label} is required.";
        if (trimmed.Length > MaxIdentifierChars)
            return $"{label} exceeds maximum length of {MaxIdentifierChars} characters.";
        if (!IsValidIdentifier(trimmed))
            return $"{label} must start with a letter or '_' and contain only letters, digits, or '_'.";
        return null;
    }

    public static string? ValidateDesignValue(string? value, SsisDataType dataType)
    {
        if (SsisValue.TryParseDesignValue(value ?? string.Empty, dataType, out _))
            return null;
        return $"Value is not a valid {dataType.ToFriendlyName()} ({dataType.ToSsisString()}).";
    }

    public static string? ValidateVariableDesignValue(
        string? value,
        int dataTypeCode,
        bool sensitive,
        bool evaluateAsExpression,
        string? expression)
    {
        if (sensitive || (evaluateAsExpression && !string.IsNullOrWhiteSpace(expression)))
            return null;
        var dt = SsisDataType.FromDtsxVariableTypeCode(dataTypeCode);
        return ValidateDesignValue(value, dt);
    }

    public static string? ValidateProjectParamDesignValue(string? value, int dataTypeCode, bool sensitive)
    {
        if (sensitive) return null;
        var dt = SsisDataType.FromProjectParamTypeCode(dataTypeCode);
        return ValidateDesignValue(value, dt);
    }
}
