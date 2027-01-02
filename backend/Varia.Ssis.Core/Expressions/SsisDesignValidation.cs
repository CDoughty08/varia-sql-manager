using System.Text;

namespace Varia.Ssis.Core.Expressions;

/// <summary>
/// Shared SSIS variable and project parameter design-time validation rules.
/// Reuses <see cref="SsisValue.TryParseDesignValue"/> so save-time validation matches
/// <see cref="SsisExpressionDiagnosticCodes.InvalidDesignValue"/> in the expression evaluator.
/// </summary>
public static class SsisDesignValidation
{
    public const int MaxNameChars = 256;

    /// <summary>
    /// What is wrong with a name that <c>@[User::Name]</c> or <c>@[$Project::Name]</c> has to hold; null when nothing is.
    /// SSIS takes any other name there, such as <c>Order Count</c>. validateSsisName in variable-validation.ts has the same rule.
    /// </summary>
    public static string? ValidateName(string? value, string label)
    {
        var trimmed = value?.Trim() ?? string.Empty;
        if (trimmed.Length == 0)
            return $"{label} is required.";
        if (trimmed.Length > MaxNameChars)
            return $"{label} exceeds maximum length of {MaxNameChars} characters.";
        return BreaksReference(trimmed) ? $"{label} cannot contain [ ] :: or control characters." : null;
    }

    /// <summary>A namespace is followed by <c>::</c>, so it cannot end with a colon either.</summary>
    public static string? ValidateNamespace(string? value) =>
        ValidateName(value, "Variable namespace")
        ?? (value!.TrimEnd().EndsWith(':') ? "Variable namespace cannot end with ':'." : null);

    private static bool BreaksReference(string name)
    {
        if (name.Contains("::", StringComparison.Ordinal)) return true;
        for (var i = 0; i < name.Length; i++)
        {
            var ch = name[i];
            if (char.IsSurrogatePair(name, i)) i++;
            // The last three are characters no XML file can hold.
            else if (ch is '[' or ']' || char.IsControl(ch) || char.IsSurrogate(ch) || ch is '\uFFFE' or '\uFFFF') return true;
        }
        return false;
    }

    public static string? ValidateDesignValue(string? value, SsisDataType dataType)
    {
        // The Variables grid can initialize an Object, but a text cell cannot supply an SSIS serialized object.
        if (dataType.Kind == SsisDataTypeKind.Unknown && !string.IsNullOrEmpty(value))
            return "Leave Design Value empty for an Object variable. Assign its value in a task.";
        if (SsisValue.TryParseDesignValue(value ?? string.Empty, dataType, out _))
            return null;
        return $"Value is not a valid {dataType.ToFriendlyName()} ({dataType.ToSsisString()}).";
    }
}
