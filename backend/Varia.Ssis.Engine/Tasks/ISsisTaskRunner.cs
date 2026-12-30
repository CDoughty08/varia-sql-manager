using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine.ControlFlow;

namespace Varia.Ssis.Engine.Tasks;

public sealed record SsisTaskExecutionOutcome(
    bool Succeeded,
    string? ErrorMessage = null,
    int? ErrorCode = null,
    long? RowsProcessed = null)
{
    /// <summary>Set when the failure is in the log as an error already, so that it is not counted as another one.</summary>
    public bool ErrorLogged { get; init; }

    public static SsisTaskExecutionOutcome Success(long? rowsProcessed = null) =>
        new(Succeeded: true, RowsProcessed: rowsProcessed);

    public static SsisTaskExecutionOutcome Failure(string message, int? errorCode = null) =>
        new(Succeeded: false, ErrorMessage: message, ErrorCode: errorCode);
}

public sealed record SsisTaskExecutionContext(
    DtsxExecutable Executable,
    string NodeId,
    SsisVariableScope Scope,
    IReadOnlyDictionary<string, SsisValue> PropertyOverrides,
    SsisExecutionRuntimeState RuntimeState,
    int RecursionDepth,
    Func<int, string, Task> OnWarningAsync,
    Func<int, string, Task> OnProgressAsync)
{
    /// <summary>Where a task that runs here runs, named only in a Hybrid Split, whose log mixes two hosts.</summary>
    public string? LocalHostOrigin => RuntimeState.Options.HybridRemoteProxy is null ? null : HybridTaskProxyExecutor.LocalHostOrigin;
}

public interface ISsisTaskRunner
{
    bool CanHandle(DtsxExecutable executable);
    Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken);
}

internal static class TaskXmlHelper
{
    public static bool MatchesCreationName(DtsxExecutable exec, params string[] names)
    {
        foreach (var candidate in names)
        {
            if (string.Equals(exec.CreationName, candidate, StringComparison.OrdinalIgnoreCase)
                || string.Equals(exec.ExecutableType, candidate, StringComparison.OrdinalIgnoreCase)
                || exec.CreationName.StartsWith(candidate + ",", StringComparison.OrdinalIgnoreCase)
                || (exec.ExecutableType?.StartsWith(candidate + ",", StringComparison.OrdinalIgnoreCase) ?? false))
            {
                return true;
            }
        }
        return false;
    }

    public static string? GetAttr(System.Xml.Linq.XElement? element, string localName)
    {
        if (element is null) return null;
        foreach (var attr in element.Attributes())
        {
            if (attr.Name.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))
            {
                return attr.Value;
            }
        }
        return null;
    }

    public static string? GetOverrideOrAttr(
        IReadOnlyDictionary<string, SsisValue> overrides,
        System.Xml.Linq.XElement? element,
        string propertyName,
        string? attrName = null) =>
        GetOverride(overrides, propertyName) ?? GetAttr(element, attrName ?? propertyName);

    public static string? GetOverride(IReadOnlyDictionary<string, SsisValue> overrides, string propertyName) =>
        overrides.TryGetValue(propertyName, out var ov) && !ov.IsNull ? ov.FormatDisplay() : null;

    public static bool ParseBool(string? value, bool defaultValue = false)
    {
        if (string.IsNullOrWhiteSpace(value)) return defaultValue;
        if (bool.TryParse(value.Trim(), out var b)) return b;
        if (value.Trim() is "1" or "-1") return true;
        if (value.Trim() == "0") return false;
        return defaultValue;
    }

    public static int ParseInt(string? value, int defaultValue = 0) =>
        int.TryParse(value?.Trim(), System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : defaultValue;
}
