using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

/// <summary>
/// Eliminates raw un-interpolated Win32/COM message-table placeholders (<c>%1</c>, <c>%2</c>, ...)
/// surfaced on <c>Microsoft.SqlServer.Dts.Runtime.DtsRuntimeException.Message</c> when
/// <c>Package.LoadFromXML</c> / <c>Project.OpenProject</c> fails. Prefers the actual interpolated
/// <c>IDTSEvents.OnError</c> diagnostics captured before the exception unwinds, and falls back to a
/// clean HRESULT-preserving summary when zero interpolated events were emitted.
/// </summary>
internal static class DtsLoadErrorFormatter
{
    private const int CorEException = unchecked((int)0x80131500);
    private const int CorETargetInvocation = unchecked((int)0x80131604);

    // Matches Win32 FormatMessage insert tokens (%1..%19, optional !spec!) while avoiding
    // escaped %%1, URL escapes (%20, %2F), and SQL LIKE wildcards ('%1%').
    private static readonly Regex UninterpolatedPlaceholderRegex = new(
        @"(?<![%\w])%(?:[1-9]|1[0-9])(?![0-9A-Fa-f%])",
        RegexOptions.Compiled);

    private static readonly Regex HResultHexRegex = new(
        @"0x[0-9A-Fa-f]{8}",
        RegexOptions.Compiled);

    private static readonly Dictionary<string, (string Reason, string Guidance)> KnownLoadHResults = new(StringComparer.OrdinalIgnoreCase)
    {
        ["0xC001001C"] = ("missing referenced object ID", "Check the package XML or Validate diagnostics for broken object references."),
        ["0xC001000E"] = ("connection manager not found", "Check the package XML or Validate diagnostics for missing connection manager references."),
        ["0xC0010014"] = ("package XML load error", "Check the package XML or Validate diagnostics for malformed or unsupported elements."),
        ["0xC001000A"] = ("unsupported package format or version", "Check the TargetServerVersion and package format version."),
        ["0xC0011007"] = ("failed to load package XML", "Check the package XML or Validate diagnostics for load errors."),
        ["0xC0016016"] = ("failed to decrypt protected package XML", "Verify the package protection level and unlock password."),
        ["0xC0010026"] = ("unable to create SSIS task or component", "Verify the required SSIS component or extension is installed for this target band."),
        ["0xC0014005"] = ("unable to create connection manager", "Verify the required SSIS connection manager provider is installed for this target band.")
    };

    public static bool ContainsUninterpolatedComPlaceholders(string? message) =>
        !string.IsNullOrEmpty(message) && UninterpolatedPlaceholderRegex.IsMatch(message!);

    public static string? TryExtractHResultHex(Exception? ex, string? fallbackMessage = null, long? explicitErrorCode = null)
    {
        if (explicitErrorCode.HasValue && explicitErrorCode.Value != 0)
            return FormatHResult(explicitErrorCode.Value);

        var current = ex;
        for (var depth = 0; current is not null && depth < 5; depth++, current = current.InnerException)
        {
            var errCode = TryReadDtsErrorCode(current);
            if (errCode.HasValue && errCode.Value != 0)
                return FormatHResult(errCode.Value);

            if (!string.IsNullOrEmpty(current.Message))
            {
                var match = HResultHexRegex.Match(current.Message);
                if (match.Success)
                    return NormalizeHResultHex(match.Value);
            }

            if (current.HResult != 0 && current.HResult != CorEException && current.HResult != CorETargetInvocation)
                return FormatHResult(current.HResult);
        }

        if (!string.IsNullOrEmpty(fallbackMessage))
        {
            var match = HResultHexRegex.Match(fallbackMessage!);
            if (match.Success)
                return NormalizeHResultHex(match.Value);
        }

        return null;
    }

    public static string SanitizeUninterpolatedComMessage(
        string? rawMessage,
        long? errorCode = null,
        Exception? ex = null,
        IReadOnlyList<string>? secretsToScrub = null)
    {
        var hresult = TryExtractHResultHex(ex, rawMessage, errorCode);
        string formatted;
        if (hresult is not null && KnownLoadHResults.TryGetValue(hresult, out var known))
        {
            formatted = $"SSIS failed to load the package (HRESULT {hresult}: {known.Reason}). {known.Guidance}";
        }
        else if (hresult is not null)
        {
            formatted = $"SSIS failed to load the package (HRESULT {hresult}). Check the package XML or Validate diagnostics for details.";
        }
        else
        {
            formatted = "SSIS failed to load the package due to a COM runtime error. Check the package XML or Validate diagnostics for details.";
        }

        return ConnectionTestHandler.ScrubDiagnostics(formatted, secretsToScrub ?? Array.Empty<string>());
    }

    public static string FormatLoadFailureSummary(
        Exception ex,
        IReadOnlyList<ValidationEventsCollector.CollectedDiagnostic> collectedErrors,
        IReadOnlyList<string>? secretsToScrub = null)
    {
        if (ex is null) throw new ArgumentNullException(nameof(ex));

        var errorMessages = new List<string>();
        if (collectedErrors is not null)
        {
            for (var i = 0; i < collectedErrors.Count; i++)
            {
                var item = collectedErrors[i];
                if (string.Equals(item.Severity, "error", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(item.Message))
                {
                    errorMessages.Add(item.Message);
                }
            }
        }

        return FormatLoadFailureSummary(ex, errorMessages, secretsToScrub);
    }

    public static string? TryFormatDpapiFailure(
        Exception? ex,
        IReadOnlyList<string>? collectedErrorMessages = null,
        IReadOnlyList<string>? secretsToScrub = null)
    {
        var isDpapi = false;
        string? detectedHResult = null;

        var current = ex;
        for (var depth = 0; current is not null && depth < 5; depth++, current = current.InnerException)
        {
            if (IsDpapiMessage(current.Message))
            {
                isDpapi = true;
                detectedHResult ??= TryExtractHResultHex(null, current.Message) ?? TryExtractHResultHex(current, current.Message);
                break;
            }
            var hr = TryExtractHResultHex(current);
            if (string.Equals(hr, "0x8009000B", StringComparison.OrdinalIgnoreCase))
            {
                isDpapi = true;
                detectedHResult = hr;
                break;
            }
        }

        if (!isDpapi && collectedErrorMessages is not null)
        {
            for (var i = 0; i < collectedErrorMessages.Count; i++)
            {
                var msg = collectedErrorMessages[i];
                if (IsDpapiMessage(msg))
                {
                    isDpapi = true;
                    detectedHResult ??= TryExtractHResultHex(null, msg) ?? TryExtractHResultHex(ex, msg);
                    break;
                }
            }
        }

        if (!isDpapi)
            return null;

        var hrSuffix = string.IsNullOrEmpty(detectedHResult) ? string.Empty : $" (HRESULT {detectedHResult})";
        var formatted =
            $"SSIS could not decrypt this UserKey (DPAPI) protected package on this Windows account{hrSuffix}. " +
            "UserKey packages can only be opened under the same Windows user account and machine that created them, " +
            "or re-saved in SSDT with EncryptSensitiveWithPassword or DontSaveSensitive.";
        return ConnectionTestHandler.ScrubDiagnostics(formatted, secretsToScrub ?? Array.Empty<string>());
    }

    private static bool IsDpapiMessage(string? message)
    {
        if (string.IsNullOrWhiteSpace(message)) return false;
        var text = message!;
        if (text.IndexOf("Key not valid for use in specified state", StringComparison.OrdinalIgnoreCase) >= 0)
            return true;
        if (text.IndexOf("0x8009000B", StringComparison.OrdinalIgnoreCase) >= 0)
            return true;
        if (text.IndexOf("The data protection operation was unsuccessful", StringComparison.OrdinalIgnoreCase) >= 0)
            return true;
        if (text.IndexOf("Failed to decrypt protected XML node", StringComparison.OrdinalIgnoreCase) >= 0
            && (text.IndexOf("current user", StringComparison.OrdinalIgnoreCase) >= 0
                || text.IndexOf("user key", StringComparison.OrdinalIgnoreCase) >= 0
                || text.IndexOf("DPAPI", StringComparison.OrdinalIgnoreCase) >= 0))
            return true;
        return false;
    }

    public static string FormatLoadFailureSummary(
        Exception ex,
        IReadOnlyList<string> collectedErrorMessages,
        IReadOnlyList<string>? secretsToScrub = null)
    {
        if (ex is null) throw new ArgumentNullException(nameof(ex));

        var effectiveEx = ex is TargetInvocationException tie && tie.InnerException is not null
            ? tie.InnerException
            : ex;
        var secrets = secretsToScrub ?? Array.Empty<string>();

        var dpapiMessage = TryFormatDpapiFailure(effectiveEx, collectedErrorMessages, secrets);
        if (dpapiMessage is not null)
        {
            return dpapiMessage;
        }

        var interpolated = new List<string>();
        if (collectedErrorMessages is not null)
        {
            for (var i = 0; i < collectedErrorMessages.Count; i++)
            {
                var msg = collectedErrorMessages[i];
                if (string.IsNullOrWhiteSpace(msg)) continue;
                var normalized = NormalizeSingleLine(msg);
                if (normalized.Length == 0 || ContainsUninterpolatedComPlaceholders(normalized)) continue;
                interpolated.Add(normalized);
            }
        }

        if (interpolated.Count > 0)
        {
            var summary = interpolated.Count == 1
                ? interpolated[0]
                : $"{interpolated[0]} (+{interpolated.Count - 1} more {(interpolated.Count - 1 == 1 ? "error" : "errors")})";
            return ConnectionTestHandler.ScrubDiagnostics(summary, secrets);
        }

        var rawMessage = effectiveEx.Message ?? string.Empty;
        if (ContainsUninterpolatedComPlaceholders(rawMessage))
        {
            return SanitizeUninterpolatedComMessage(rawMessage, ex: effectiveEx, secretsToScrub: secrets);
        }

        var passthrough = string.IsNullOrWhiteSpace(rawMessage)
            ? "SSIS package operation failed."
            : NormalizeSingleLine(rawMessage);
        return ConnectionTestHandler.ScrubDiagnostics(passthrough, secrets);
    }

    private static long? TryReadDtsErrorCode(Exception ex)
    {
        try
        {
            var prop = ex.GetType().GetProperty("ErrorCode", BindingFlags.Public | BindingFlags.Instance);
            if (prop is null || !prop.CanRead) return null;
            var val = prop.GetValue(ex);
            if (val is long l) return l;
            if (val is int i) return i;
            if (val is uint u) return u;
            return null;
        }
        catch
        {
            return null;
        }
    }

    private static string FormatHResult(long code) =>
        code < 0
            ? "0x" + unchecked((uint)(int)code).ToString("X8", CultureInfo.InvariantCulture)
            : "0x" + unchecked((uint)code).ToString("X8", CultureInfo.InvariantCulture);

    private static string NormalizeHResultHex(string raw) =>
        "0x" + raw.Substring(2).ToUpperInvariant();

    private static string NormalizeSingleLine(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.IndexOf('\r') < 0 && trimmed.IndexOf('\n') < 0)
            return trimmed;
        var sb = new StringBuilder(trimmed.Length);
        var prevSpace = false;
        for (var i = 0; i < trimmed.Length; i++)
        {
            var ch = trimmed[i];
            if (ch == '\r' || ch == '\n')
            {
                if (!prevSpace && sb.Length > 0)
                {
                    sb.Append(' ');
                    prevSpace = true;
                }
            }
            else
            {
                sb.Append(ch);
                prevSpace = ch == ' ';
            }
        }
        return sb.ToString().Trim();
    }
}

/// <summary>
/// Dedicated non-droppable bounded collector for live <c>Executable.Validate(...)</c> diagnostics.
/// Unlike <see cref="Execution.ExecutionEventBatcher"/>, validation errors and warnings are never
/// throttled or silently dropped; collection caps cleanly at <see cref="MaxDiagnostics"/> (2,000)
/// with an explicit <see cref="Truncated"/> indicator, and always prioritizes errors and warnings
/// over informational events.
/// </summary>
internal sealed class ValidationEventsCollector : IDynamicMethodBridge
{
    public const int MaxDiagnostics = 2_000;
    private const int MaxMessageChars = 4096;
    private const int MaxNameChars = 260;

    internal sealed class CollectedDiagnostic
    {
        public CollectedDiagnostic(
            string code,
            string severity,
            string message,
            string? nodeId,
            string? refId,
            string? objectName,
            string? subComponent,
            long? errorCode,
            bool isUninterpolatedTemplate = false)
        {
            Code = code;
            Severity = severity;
            Message = message;
            NodeId = nodeId;
            RefId = refId;
            ObjectName = objectName;
            SubComponent = subComponent;
            ErrorCode = errorCode;
            IsUninterpolatedTemplate = isUninterpolatedTemplate;
        }

        public string Code { get; }
        public string Severity { get; }
        public string Message { get; }
        public string? NodeId { get; }
        public string? RefId { get; }
        public string? ObjectName { get; }
        public string? SubComponent { get; }
        public long? ErrorCode { get; }
        public bool IsUninterpolatedTemplate { get; }
    }

    internal sealed class NodeIdentity
    {
        public NodeIdentity(string? id, string? refId, string? name)
        {
            Id = id;
            RefId = refId;
            Name = name;
        }

        public string? Id { get; }
        public string? RefId { get; }
        public string? Name { get; }
    }

    private readonly object gate = new();
    private readonly List<CollectedDiagnostic> primaryItems = new();
    private readonly List<CollectedDiagnostic> infoItems = new();
    private readonly Func<bool> isCancelled;
    private readonly IReadOnlyList<string> secrets;
    private readonly Dictionary<string, NodeIdentity> nodeLookup = new(StringComparer.OrdinalIgnoreCase);
    private int errorCount;
    private int warningCount;
    private int infoCount;
    private bool truncated;

    public ValidationEventsCollector(Func<bool> isCancelled, IReadOnlyList<string>? secretsToScrub = null)
    {
        this.isCancelled = isCancelled ?? throw new ArgumentNullException(nameof(isCancelled));
        secrets = secretsToScrub ?? Array.Empty<string>();
    }

    public int ErrorCount => Volatile.Read(ref errorCount);
    public int WarningCount => Volatile.Read(ref warningCount);
    public int InfoCount => Volatile.Read(ref infoCount);

    public void IndexLoadedPackage(object loadedPackage)
    {
        if (loadedPackage is null) return;
        lock (gate)
        {
            IndexExecutableRecursive(loadedPackage, 0);
        }
    }

    public IReadOnlyList<CollectedDiagnostic> GetErrorDiagnostics()
    {
        lock (gate)
        {
            var errors = new List<CollectedDiagnostic>();
            for (var i = 0; i < primaryItems.Count; i++)
            {
                if (string.Equals(primaryItems[i].Severity, "error", StringComparison.OrdinalIgnoreCase))
                    errors.Add(primaryItems[i]);
            }
            return errors;
        }
    }

    public (IReadOnlyList<CollectedDiagnostic> Items, bool Truncated, int ErrorCount, int WarningCount, int InfoCount) Snapshot()
    {
        lock (gate)
        {
            var hasInterpolatedError = false;
            for (var i = 0; i < primaryItems.Count; i++)
            {
                if (primaryItems[i].Severity == "error" && !primaryItems[i].IsUninterpolatedTemplate)
                {
                    hasInterpolatedError = true;
                    break;
                }
            }

            var result = new List<CollectedDiagnostic>(Math.Min(MaxDiagnostics, primaryItems.Count + infoItems.Count));
            var droppedRawTemplateErrors = 0;
            for (var i = 0; i < primaryItems.Count; i++)
            {
                var item = primaryItems[i];
                if (item.IsUninterpolatedTemplate)
                {
                    if (hasInterpolatedError)
                    {
                        droppedRawTemplateErrors++;
                        continue;
                    }

                    result.Add(new CollectedDiagnostic(
                        code: item.Code,
                        severity: item.Severity,
                        message: DtsLoadErrorFormatter.SanitizeUninterpolatedComMessage(item.Message, item.ErrorCode, secretsToScrub: secrets),
                        nodeId: item.NodeId,
                        refId: item.RefId,
                        objectName: item.ObjectName,
                        subComponent: item.SubComponent,
                        errorCode: item.ErrorCode,
                        isUninterpolatedTemplate: false));
                    continue;
                }
                result.Add(item);
            }

            var remaining = MaxDiagnostics - result.Count;
            if (remaining > 0 && infoItems.Count > 0)
            {
                var toTake = Math.Min(remaining, infoItems.Count);
                for (var i = 0; i < toTake; i++)
                    result.Add(infoItems[i]);
                if (infoItems.Count > toTake)
                    truncated = true;
            }
            else if (infoItems.Count > 0)
            {
                truncated = true;
            }

            var effectiveErrorCount = Math.Max(0, errorCount - droppedRawTemplateErrors);
            return (result, truncated, effectiveErrorCount, warningCount, infoCount);
        }
    }

    public object? Invoke(string methodName, object?[] args)
    {
        switch (methodName)
        {
            case "OnQueryCancel":
                return isCancelled();

            case "OnError":
                RecordError(args);
                return isCancelled();

            case "OnWarning":
                RecordWarning(args);
                return null;

            case "OnInformation":
                RecordInformation(args);
                return null;

            case "OnPreValidate":
            case "OnPostValidate":
            case "OnPreExecute":
            case "OnPostExecute":
            case "OnProgress":
            case "OnCustomEvent":
            case "OnExecStatusChanged":
            case "OnVariableValueChanged":
            case "OnBreakpointHit":
                PreserveFireAgain(args);
                return null;

            default:
                return null;
        }
    }

    private void RecordError(object?[] args)
    {
        var (id, refId, name, subComponent, code, description) = ExtractEventDetails(args, defaultMessage: "Validation error.");
        AddDiagnostic("error", id, refId, name, subComponent, code, description);
    }

    private void RecordWarning(object?[] args)
    {
        var (id, refId, name, subComponent, code, description) = ExtractEventDetails(args, defaultMessage: "Validation warning.");
        AddDiagnostic("warning", id, refId, name, subComponent, code, description);
    }

    private void RecordInformation(object?[] args)
    {
        PreserveFireAgain(args);
        var (id, refId, name, subComponent, code, description) = ExtractEventDetails(args, defaultMessage: string.Empty);
        if (string.IsNullOrWhiteSpace(description)) return;
        AddDiagnostic("info", id, refId, name, subComponent, code, description);
    }

    private void AddDiagnostic(
        string severity,
        string? id,
        string? refId,
        string? name,
        string? subComponent,
        long? errorCode,
        string description)
    {
        var scrubbed = Truncate(ConnectionTestHandler.ScrubDiagnostics(description, secrets), MaxMessageChars);
        var cleanSub = string.IsNullOrWhiteSpace(subComponent)
            ? null
            : Truncate(ConnectionTestHandler.ScrubDiagnostics(subComponent!, secrets), MaxNameChars);
        var cleanName = string.IsNullOrWhiteSpace(name)
            ? null
            : Truncate(ConnectionTestHandler.ScrubDiagnostics(name!, secrets), MaxNameChars);
        // ManagedDTS assigns an ephemeral GUID as Package.Name before LoadFromXML completes;
        // omit bare-GUID names so ProblemsPanel falls back to the real package name instead of a random GUID.
        if (cleanName is not null && Guid.TryParse(cleanName.Trim('{', '}'), out _))
            cleanName = null;

        lock (gate)
        {
            var resolved = ResolveIdentityLocked(id, refId, cleanName, cleanSub);
            var codeStr = errorCode.HasValue
                ? FormatHResultCode(errorCode.Value)
                : severity == "error"
                    ? "DTS_VALIDATE_ERROR"
                    : severity == "warning"
                        ? "DTS_VALIDATE_WARNING"
                        : "DTS_VALIDATE_INFO";

            var isUninterpolatedTemplate = severity == "error"
                && DtsLoadErrorFormatter.ContainsUninterpolatedComPlaceholders(scrubbed);

            var item = new CollectedDiagnostic(
                code: codeStr,
                severity: severity,
                message: scrubbed,
                nodeId: resolved.Id ?? resolved.RefId,
                refId: resolved.RefId,
                objectName: resolved.Name ?? cleanName ?? cleanSub,
                subComponent: cleanSub,
                errorCode: errorCode,
                isUninterpolatedTemplate: isUninterpolatedTemplate);

            if (severity == "error")
            {
                errorCount++;
                if (primaryItems.Count < MaxDiagnostics) primaryItems.Add(item);
                else truncated = true;
            }
            else if (severity == "warning")
            {
                warningCount++;
                if (primaryItems.Count < MaxDiagnostics) primaryItems.Add(item);
                else truncated = true;
            }
            else
            {
                infoCount++;
                if (primaryItems.Count + infoItems.Count < MaxDiagnostics) infoItems.Add(item);
                else truncated = true;
            }
        }
    }

    private NodeIdentity ResolveIdentityLocked(string? id, string? refId, string? name, string? subComponent)
    {
        if (!string.IsNullOrWhiteSpace(id) && nodeLookup.TryGetValue(NormalizeKey(id!), out var byId))
            return byId;
        if (!string.IsNullOrWhiteSpace(refId) && nodeLookup.TryGetValue(refId!.Trim(), out var byRef))
            return byRef;
        if (!string.IsNullOrWhiteSpace(name) && nodeLookup.TryGetValue(name!.Trim(), out var byName))
            return byName;
        if (!string.IsNullOrWhiteSpace(subComponent) && nodeLookup.TryGetValue(subComponent!.Trim(), out var bySub))
            return bySub;
        return new NodeIdentity(id, refId, name);
    }

    private void IndexExecutableRecursive(object container, int depth)
    {
        if (depth > 32 || container is null) return;
        var (id, refId, name) = ExtractExecutableIdentity(container);
        var identity = new NodeIdentity(id, refId, name);
        if (!string.IsNullOrWhiteSpace(id)) nodeLookup[NormalizeKey(id!)] = identity;
        if (!string.IsNullOrWhiteSpace(refId)) nodeLookup[refId!.Trim()] = identity;
        if (!string.IsNullOrWhiteSpace(name))
        {
            if (!nodeLookup.ContainsKey(name!.Trim()))
                nodeLookup[name!.Trim()] = identity;
        }

        if (container.GetType().GetProperty("Executables")?.GetValue(container) is IEnumerable executables)
        {
            foreach (var child in executables)
            {
                if (child is not null) IndexExecutableRecursive(child, depth + 1);
            }
        }
    }

    private static (string? Id, string? RefId, string? Name, string? SubComponent, long? Code, string Description) ExtractEventDetails(
        object?[] args,
        string defaultMessage)
    {
        if (args.Length >= 4)
        {
            var (id, refId, name) = ExtractExecutableIdentity(args[0]);
            var sourceName = name ?? FormatSourceFallback(args[0]);
            var code = TryToInt64(args[1]);
            var subComp = args[2]?.ToString();
            var desc = args[3]?.ToString();
            return (id, refId, sourceName, subComp, code, string.IsNullOrWhiteSpace(desc) ? defaultMessage : desc!);
        }

        if (args.Length == 3)
        {
            var (id, refId, name) = ExtractExecutableIdentity(args[0]);
            var sourceName = name ?? FormatSourceFallback(args[0]);
            var code = TryToInt64(args[1]);
            var desc = args[2]?.ToString();
            return (id, refId, sourceName, null, code, string.IsNullOrWhiteSpace(desc) ? defaultMessage : desc!);
        }

        if (args.Length == 2)
        {
            var (id, refId, name) = ExtractExecutableIdentity(args[0]);
            var sourceName = name ?? FormatSourceFallback(args[0]);
            var desc = args[1]?.ToString();
            return (id, refId, sourceName, null, null, string.IsNullOrWhiteSpace(desc) ? defaultMessage : desc!);
        }

        return (null, null, null, null, null, defaultMessage);
    }

    private static string? FormatSourceFallback(object? source)
    {
        if (source is null) return null;
        if (source is string s) return string.IsNullOrWhiteSpace(s) ? null : s.Trim();
        try
        {
            var text = source.ToString();
            if (string.IsNullOrWhiteSpace(text)) return null;
            var t = source.GetType();
            if (string.Equals(text, t.FullName, StringComparison.Ordinal))
                return t.Name;
            return text!.Trim();
        }
        catch
        {
            return source.GetType().Name;
        }
    }

    private static (string? Id, string? RefId, string? Name) ExtractExecutableIdentity(object? source)
    {
        if (source is null) return (null, null, null);
        if (source is string s) return (null, null, string.IsNullOrWhiteSpace(s) ? null : s.Trim());
        var t = source.GetType();
        var id = TryGetStringProperty(source, t, "ID")
            ?? TryGetStringProperty(source, t, "DTSID");
        var refId = TryGetStringProperty(source, t, "RefId")
            ?? TryGetStringProperty(source, t, "PackagePath");
        var name = TryGetStringProperty(source, t, "Name")
            ?? TryGetStringProperty(source, t, "ObjectName");
        return (
            string.IsNullOrWhiteSpace(id) ? null : id!.Trim(),
            string.IsNullOrWhiteSpace(refId) ? null : refId!.Trim(),
            string.IsNullOrWhiteSpace(name) ? null : name!.Trim());
    }

    private static string? TryGetStringProperty(object source, Type type, string propertyName)
    {
        try
        {
            return type.GetProperty(propertyName)?.GetValue(source)?.ToString();
        }
        catch
        {
            return null;
        }
    }

    private static string NormalizeKey(string raw) => raw.Trim().Trim('{', '}');

    private static string FormatHResultCode(long code) =>
        code < 0
            ? "0x" + unchecked((uint)(int)code).ToString("X8", CultureInfo.InvariantCulture)
            : "0x" + code.ToString("X8", CultureInfo.InvariantCulture);

    private static string Truncate(string value, int maxChars) =>
        value.Length <= maxChars ? value : value.Substring(0, maxChars - 1) + "…";

    private static void PreserveFireAgain(object?[] args)
    {
        if (args.Length > 0 && args[args.Length - 1] is null)
            args[args.Length - 1] = true;
    }

    private static long? TryToInt64(object? value)
    {
        if (value is null) return null;
        if (value is long l) return l;
        if (value is int i) return i;
        if (value is uint u) return u;
        if (value is short s) return s;
        return long.TryParse(value.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
    }
}

/// <summary>
/// Explicit on-demand live SSIS package validation handler (<c>ssisHost.exec.validate</c>) with zero compile-time
/// <c>Microsoft.SqlServer.*</c> references.
/// - Workspace-Trust-gated (<c>trusted: true</c>).
/// - Supports <c>kind: 'package' | 'project'</c>: project packages load via <c>Project.OpenProject(MemoryStream, AccessMode.Read, ...)</c>
///   and <c>ResolvePackageFromProject</c> (preserving full <c>$Project::*</c> parameters and project <c>.conmgr</c> context);
///   standalone packages load via <see cref="ManagedDtsPackageLoader.TryLoadFromXml"/>.
/// - Fails closed on DPAPI UserKey (<c>1</c>/<c>4</c>) protection levels on BOTH standalone <c>.dtsx</c> AND
///   <c>.ispac</c> <c>@Project.manifest</c> / target <c>.dtsx</c> entries before calling ManagedDTS.
/// - Calls <c>Executable.Validate(Connections, Variables, IDTSEvents, IDTSLogging)</c> via reflection without executing tasks,
///   capturing diagnostics into a non-droppable bounded <see cref="ValidationEventsCollector"/> (max 2,000 items).
/// </summary>
internal sealed class ValidateHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.exec.validate";
    public const int MaxInlineBytes = 2 * 1024 * 1024;
    public const int MaxStagePayloadBytes = 64 * 1024 * 1024;
    public const int MaxIdChars = 1024;
    public const int MaxPasswordChars = 1024;
    private const int MaxArchiveEntries = 1024;
    private const long MaxSingleArchiveEntryBytes = 64L * 1024 * 1024;
    internal const long MaxCumulativeArchiveBytes = 128L * 1024 * 1024;

    private static readonly int MaxInlineBase64Chars = ((MaxInlineBytes + 2) / 3) * 4 + 4;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly DynamicAdapterEmitter adapterEmitter;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public ValidateHandler(
        StageStore stageStore,
        RuntimeAssemblyLoader runtimeLoader,
        DynamicAdapterEmitter adapterEmitter,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.adapterEmitter = adapterEmitter ?? throw new ArgumentNullException(nameof(adapterEmitter));
        this.remotePolicy = remotePolicy;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public async Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        // P1-55: Peek stageId up front so ANY early validation/trust failure aborts and zeroes the stage.
        var earlyStageId = parameters.TryGetValue("stageId", out var earlyStageObj) && earlyStageObj is string earlyStageStr
            ? earlyStageStr.Trim()
            : null;
        var stageAborted = false;
        try
        {
            return await HandleCoreAsync(parameters, context, () => stageAborted = true).ConfigureAwait(false);
        }
        finally
        {
            if (!stageAborted && !string.IsNullOrEmpty(earlyStageId))
                stageStore.Abort(earlyStageId!);
        }
    }

    private async Task<object> HandleCoreAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context, Action markStageAborted)
    {
        ParamValidation.EnsureOnlyKeys(
            parameters,
            "trusted",
            "kind",
            "stageId",
            "packageXmlBase64",
            "packageEntryName",
            "packagePassword",
            "targetBand",
            "allowUserKey");
        context.Token.ThrowIfCancellationRequested();

        // Defense-in-depth Workspace Trust gate inside Varia.SsisHost.
        if (!parameters.TryGetValue("trusted", out var trustedObj) || trustedObj is not bool trusted || !trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "On-demand SSIS package validation is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        var kind = ParamValidation.OptionalString(parameters, "kind", 1, 16) ?? "package";
        if (kind != "package" && kind != "project")
            throw new RequestException("INVALID_PARAMS", "Parameter 'kind' must be 'package' or 'project'.");

        var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64)?.Trim();
        var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
        var packageEntryName = ParamValidation.OptionalString(parameters, "packageEntryName", 1, MaxIdChars)?.Trim();
        var packagePassword = ParamValidation.OptionalString(parameters, "packagePassword", 0, MaxPasswordChars);
        var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16) ?? WindowsManagedDtsLocator.ResolveDefaultBand();
        if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");
        var requestedAllowUserKey = MetadataRefreshHandler.ParseOptionalAllowUserKey(parameters);

        if (kind == "project" && string.IsNullOrEmpty(packageEntryName))
            throw new RequestException("INVALID_PARAMS", "Project validation requires 'packageEntryName'.");

        var hasStage = !string.IsNullOrEmpty(stageId);
        var hasInline = !string.IsNullOrEmpty(packageXmlBase64);
        if (hasStage == hasInline)
            throw new RequestException("INVALID_PARAMS", "Exactly one of 'stageId' or 'packageXmlBase64' must be provided.");

        var sw = Stopwatch.StartNew();
        byte[]? ownedBytes = null;
        var secrets = string.IsNullOrEmpty(packagePassword) ? Array.Empty<string>() : new[] { packagePassword! };

        try
        {
            int ownedLength;
            if (hasStage)
            {
                using var stream = stageStore.OpenCommittedReadOnly(stageId!);
                if (stream.Length <= 0 || stream.Length > MaxStagePayloadBytes)
                    throw new RequestException("TOO_LARGE", $"Staged SSIS payload exceeds the {MaxStagePayloadBytes / (1024 * 1024)} MiB in-memory limit.");
                ownedBytes = new byte[(int)stream.Length];
                var read = 0;
                while (read < ownedBytes.Length)
                {
                    var n = stream.Read(ownedBytes, read, ownedBytes.Length - read);
                    if (n == 0) break;
                    read += n;
                }
                ownedLength = read;
            }
            else
            {
                ownedBytes = ParamValidation.DecodeBoundedBase64(packageXmlBase64!, MaxInlineBytes, "packageXmlBase64");
                ownedLength = ownedBytes.Length;
            }

            context.Token.ThrowIfCancellationRequested();

            var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
            var allowLocalUserKey = MetadataRefreshHandler.ResolveAllowLocalUserKey(requestedAllowUserKey, effectivePolicy);

            string? standaloneXml = null;
            if (kind == "package")
            {
                standaloneXml = Encoding.UTF8.GetString(ownedBytes, 0, ownedLength);
                if (standaloneXml.Length > 0 && standaloneXml[0] == '\uFEFF')
                    standaloneXml = standaloneXml.Substring(1);

                // Fail closed on UserKey (1/4) when not explicitly forwarded to local Windows DPAPI, or on locked password-protected standalone packages.
                MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                    standaloneXml,
                    packagePassword,
                    allowLocalUserKey: allowLocalUserKey,
                    operationLabel: "validating package");

                // H3: Enforce remote-host AllowedRoots & AllowExecuteProcess before loading ManagedDTS.
                RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(standaloneXml, effectivePolicy, allowEncryptedForPostLoadValidation: true);
            }
            else
            {
                // Defense-in-depth fail-closed DPAPI UserKey (1/4) validation on .ispac @Project.manifest & target .dtsx.
                ValidateProjectArchiveEncryptionFailClosed(
                    ownedBytes,
                    ownedLength,
                    packageEntryName!,
                    packagePassword,
                    allowLocalUserKey: allowLocalUserKey,
                    operationLabel: "validating package");

                if (effectivePolicy.RemoteHostPolicyActive)
                {
                    RemoteHostPolicyGuard.ValidateProjectArchiveForPolicy(ownedBytes, ownedLength, effectivePolicy, allowEncryptedForPostLoadValidation: true);
                }
            }

            // Load ManagedDTS runtime assembly for targetBand (zero compile-time Microsoft.SqlServer.* refs).
            Assembly managedDts;
            try
            {
                managedDts = runtimeLoader.LoadBand(targetBand);
            }
            catch (FileNotFoundException)
            {
                return BuildOutcome(
                    ok: false,
                    status: "unsupported",
                    mode: kind,
                    elapsedMs: sw.ElapsedMilliseconds,
                    collectorSnapshot: (Array.Empty<ValidationEventsCollector.CollectedDiagnostic>(), false, 0, 0, 0),
                    message: $"SQL Server Integration Services runtime (ManagedDTS {targetBand}) is not installed on this machine.",
                    code: "SSIS_RUNTIME_MISSING");
            }
            catch (BadImageFormatException ex)
            {
                return BuildOutcome(
                    ok: false,
                    status: "unsupported",
                    mode: kind,
                    elapsedMs: sw.ElapsedMilliseconds,
                    collectorSnapshot: (Array.Empty<ValidationEventsCollector.CollectedDiagnostic>(), false, 0, 0, 0),
                    message: "ManagedDTS assembly architecture mismatch: " + ex.Message,
                    code: "SSIS_RUNTIME_MISSING");
            }

            var collector = new ValidationEventsCollector(
                isCancelled: () => context.Token.IsCancellationRequested,
                secretsToScrub: secrets);

            var eventsInterface = managedDts.GetType("Microsoft.SqlServer.Dts.Runtime.IDTSEvents", throwOnError: false, ignoreCase: false)
                ?? managedDts.GetType("MockDts.IDTSEvents", throwOnError: false, ignoreCase: false);
            var eventsProxy = eventsInterface is not null && eventsInterface.IsInterface
                ? adapterEmitter.CreateProxy(eventsInterface, collector)
                : null;

            var validateResult = await Task.Run(() => ValidateInMemory(
                managedDts,
                kind,
                standaloneXml,
                ownedBytes,
                ownedLength,
                packageEntryName,
                packagePassword,
                eventsProxy,
                collector,
                secrets,
                effectivePolicy,
                context.Token)).ConfigureAwait(false);

            var snapshot = collector.Snapshot();
            var finalStatus = context.Token.IsCancellationRequested
                ? "cancelled"
                : validateResult.Status;

            // If ManagedDTS returned Success but OnError fired, treat as failed.
            if (finalStatus == "succeeded" && snapshot.ErrorCount > 0)
            {
                finalStatus = "failed";
            }

            return BuildOutcome(
                ok: finalStatus == "succeeded",
                status: finalStatus,
                mode: kind,
                elapsedMs: sw.ElapsedMilliseconds,
                collectorSnapshot: snapshot,
                message: ConnectionTestHandler.ScrubDiagnostics(validateResult.Message, secrets),
                code: validateResult.Code);
        }
        finally
        {
            if (ownedBytes is not null) SecureBuffer.Zero(ownedBytes);
            if (hasStage)
            {
                stageStore.Abort(stageId!);
                markStageAborted();
            }
        }
    }

    /// <summary>
    /// Validates an in-memory <c>.ispac</c> zip archive before calling <c>Project.OpenProject</c>:
    /// fails closed on DPAPI UserKey (<c>1</c>/<c>4</c>) protection levels in <c>@Project.manifest</c>,
    /// the target <c>.dtsx</c> entry, <c>Project.params</c>, or <c>*.conmgr</c> entries, and verifies
    /// the target package entry exists within bounded archive limits.
    /// </summary>
    internal static void ValidateProjectArchiveEncryptionFailClosed(
        byte[] rawBytes,
        int rawLength,
        string packageEntryName,
        string? packagePassword,
        long cumulativeByteLimit = MaxCumulativeArchiveBytes,
        bool allowLocalUserKey = false,
        string operationLabel = "validating package")
    {
        try
        {
            using var ms = new MemoryStream(rawBytes, 0, rawLength, writable: false);
            using var archive = new ZipArchive(ms, ZipArchiveMode.Read, leaveOpen: false);

            if (archive.Entries.Count > MaxArchiveEntries)
            {
                throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds maximum of {MaxArchiveEntries} entries.");
            }

            var foundTargetPackage = false;
            long cumulativeUncompressedBytes = 0;
            foreach (var entry in archive.Entries)
            {
                var fullName = entry.FullName.Replace('\\', '/').TrimStart('/');
                var entryName = Path.GetFileName(fullName);

                var isManifest = string.Equals(fullName, "@Project.manifest", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(entryName, "@Project.manifest", StringComparison.OrdinalIgnoreCase);
                var isTargetPkg = string.Equals(fullName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(entryName, packageEntryName, StringComparison.OrdinalIgnoreCase);
                var isParams = string.Equals(entryName, "Project.params", StringComparison.OrdinalIgnoreCase);
                var isConmgr = entryName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase);

                if (!isManifest && !isTargetPkg && !isParams && !isConmgr)
                    continue;

                if (entry.Length > MaxSingleArchiveEntryBytes)
                {
                    throw new RequestException("TOO_LARGE", $"Archive entry '{entryName}' exceeds the {MaxSingleArchiveEntryBytes / (1024 * 1024)} MiB in-memory limit.");
                }

                var remainingBudget = cumulativeByteLimit - cumulativeUncompressedBytes;
                if (remainingBudget <= 0 || entry.Length > remainingBudget)
                {
                    throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds cumulative uncompressed limit ({cumulativeByteLimit / (1024 * 1024)} MiB).");
                }

                var xml = ReadBoundedArchiveEntryUtf8(entry, remainingBudget, out var entryBytesRead);
                cumulativeUncompressedBytes += entryBytesRead;

                if (isTargetPkg)
                {
                    foundTargetPackage = true;
                    MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                        xml,
                        packagePassword,
                        allowLocalUserKey: allowLocalUserKey,
                        operationLabel: operationLabel);
                }
                else
                {
                    ValidateXmlEntryNoUserKeyFailClosed(
                        xml,
                        entryName,
                        packagePassword,
                        allowLocalUserKey: allowLocalUserKey,
                        operationLabel: operationLabel);
                }
            }

            if (!foundTargetPackage)
            {
                throw new RequestException("NOT_FOUND", $"Package '{packageEntryName}' was not found inside the staged project archive.");
            }
        }
        catch (RequestException)
        {
            throw;
        }
        catch (InvalidDataException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Staged .ispac project archive is invalid: " + ex.Message);
        }
    }

    private static string ReadBoundedArchiveEntryUtf8(ZipArchiveEntry entry, long remainingCumulativeBudget, out long bytesRead)
    {
        var maxForEntry = Math.Min(MaxSingleArchiveEntryBytes, remainingCumulativeBudget);
        using var stream = entry.Open();
        using var ms = new MemoryStream();
        var buffer = new byte[64 * 1024];
        try
        {
            long total = 0;
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                total += read;
                if (total > maxForEntry)
                {
                    throw new RequestException("TOO_LARGE", $"Archive entry '{entry.Name}' exceeds the uncompressed in-memory validation limit.");
                }
                ms.Write(buffer, 0, read);
            }
            bytesRead = total;
            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            return text.Length > 0 && text[0] == '\uFEFF' ? text.Substring(1) : text;
        }
        finally
        {
            SecureBuffer.Zero(buffer);
            if (ms.TryGetBuffer(out var seg) && seg.Array is not null)
            {
                SecureBuffer.Zero(seg.Array);
            }
        }
    }

    private static void ValidateXmlEntryNoUserKeyFailClosed(
        string xml,
        string entryName,
        string? packagePassword,
        bool allowLocalUserKey = false,
        string operationLabel = "validating package")
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxSingleArchiveEntryBytes,
            IgnoreComments = true,
            IgnoreProcessingInstructions = true
        };

        string? protectionLevelRaw = null;
        var rootIsExecutable = false;
        var rootIsEncryptedData = false;
        var hasEncryptedDataWithoutSalt = false;
        var hasPasswordEncryptedData = false;
        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            var rootSeen = false;
            var needRead = true;
            while (!reader.EOF && (!needRead || reader.Read()))
            {
                needRead = true;
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (!rootSeen)
                {
                    rootSeen = true;
                    if (reader.LocalName.Equals("Executable", StringComparison.Ordinal))
                        rootIsExecutable = true;
                    else if (reader.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
                        rootIsEncryptedData = true;
                    protectionLevelRaw = reader.GetAttribute("ProtectionLevel", "www.microsoft.com/SqlServer/SSIS")
                        ?? reader.GetAttribute("SSIS:ProtectionLevel")
                        ?? reader.GetAttribute("ProtectionLevel", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:ProtectionLevel")
                        ?? reader.GetAttribute("ProtectionLevel");
                }

                if (reader.LocalName.Equals("Property", StringComparison.Ordinal))
                {
                    var propName = reader.GetAttribute("Name", "www.microsoft.com/SqlServer/SSIS")
                        ?? reader.GetAttribute("SSIS:Name")
                        ?? reader.GetAttribute("Name", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:Name")
                        ?? reader.GetAttribute("Name");
                    if (string.Equals(propName, "ProtectionLevel", StringComparison.OrdinalIgnoreCase))
                    {
                        var val = reader.ReadElementContentAsString()?.Trim();
                        if (protectionLevelRaw is null || IsUserKeyToken(val))
                            protectionLevelRaw = val;
                        // ReadElementContentAsString advances onto the next sibling node; inspect it before calling Read().
                        needRead = false;
                        continue;
                    }
                }
                else if (reader.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
                {
                    var salt = reader.GetAttribute("Salt", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:Salt")
                        ?? reader.GetAttribute("Salt", "www.microsoft.com/SqlServer/SSIS")
                        ?? reader.GetAttribute("SSIS:Salt")
                        ?? reader.GetAttribute("Salt");
                    if (string.IsNullOrWhiteSpace(salt))
                        hasEncryptedDataWithoutSalt = true;
                    else
                        hasPasswordEncryptedData = true;
                }
            }
        }
        catch (XmlException ex)
        {
            throw new RequestException("INVALID_PARAMS", $"Project archive entry '{entryName}' XML is malformed: " + ex.Message);
        }

        var prot = (protectionLevelRaw ?? string.Empty).Trim();
        var isPasswordProtected = prot == "2" || prot == "3"
            || prot.Equals("EncryptSensitiveWithPassword", StringComparison.OrdinalIgnoreCase)
            || prot.Equals("EncryptAllWithPassword", StringComparison.OrdinalIgnoreCase);

        var isDefaultOmittedUserKey = prot.Length == 0 && rootIsExecutable && !rootIsEncryptedData && !hasPasswordEncryptedData;
        if (!allowLocalUserKey && (IsUserKeyToken(protectionLevelRaw) || isDefaultOmittedUserKey || hasEncryptedDataWithoutSalt))
        {
            throw new RequestException(
                "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Operation fails closed on UserKey (DPAPI) encrypted project entry '{entryName}' while {operationLabel}.");
        }

        if ((isPasswordProtected || hasPasswordEncryptedData) && string.IsNullOrEmpty(packagePassword))
        {
            throw new RequestException(
                "SSIS_INVALID_PASSWORD",
                $"Password-protected project entry '{entryName}' requires an unlocked session password before {operationLabel}.");
        }
    }

    private static bool IsUserKeyToken(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var v = raw!.Trim();
        return v == "1" || v == "4"
            || v.Equals("EncryptSensitiveWithUserKey", StringComparison.OrdinalIgnoreCase)
            || v.Equals("EncryptAllWithUserKey", StringComparison.OrdinalIgnoreCase);
    }

    private (string Status, string Message, string? Code) ValidateInMemory(
        Assembly managedDts,
        string kind,
        string? standaloneXml,
        byte[] rawBytes,
        int rawLength,
        string? packageEntryName,
        string? packagePassword,
        object? eventsProxy,
        ValidationEventsCollector collector,
        IReadOnlyList<string> secrets,
        RemoteHostPolicyOptions effectivePolicy,
        CancellationToken token)
    {
        object? loadedProject = null;
        object? loadedPackage = null;

        try
        {
            token.ThrowIfCancellationRequested();

            if (kind == "project")
            {
                ManagedDtsPackageLoader.WarmExtensionRegistries(managedDts);
                loadedProject = OpenProjectInMemory(managedDts, rawBytes, rawLength, packagePassword, eventsProxy);
                if (loadedProject is null)
                    return ("failed", "Project.OpenProject(MemoryStream, AccessMode.Read) returned null.", "SSIS_RUNTIME_ERROR");
                loadedPackage = ResolvePackageFromProject(loadedProject, packageEntryName!, eventsProxy);
                if (loadedPackage is null)
                    return ("failed", $"Package '{packageEntryName}' was not found inside the staged project stream.", "NOT_FOUND");
            }
            else
            {
                var appType = runtimeLoader.ResolveRequiredType(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
                var app = Activator.CreateInstance(appType);
                if (app is null)
                    return ("failed", "Could not instantiate ManagedDTS Application.", "SSIS_RUNTIME_ERROR");
                loadedPackage = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, standaloneXml!, packagePassword, eventsProxy);
                if (loadedPackage is null)
                    return ("failed", "ManagedDTS could not load package XML in memory.", "SSIS_RUNTIME_ERROR");
            }

            // H3 + C-15: Post-load / post-decrypt runtime inspection across entry package and ALL sibling project packages before Validate() opens connections.
            if (loadedProject is not null)
                RemoteHostPolicyGuard.ValidateLoadedManagedDtsProject(loadedProject, loadedPackage, effectivePolicy, eventsProxy);
            else
                RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(loadedPackage, effectivePolicy);

            if (token.IsCancellationRequested)
                return ("cancelled", "SSIS package validation was cancelled before starting.", null);

            collector.IndexLoadedPackage(loadedPackage);

            var dtsResult = InvokeValidate(loadedPackage, eventsProxy);
            if (token.IsCancellationRequested)
                return ("cancelled", "SSIS package validation was cancelled.", null);

            var outcome = InterpretDtsExecResult(dtsResult);
            return outcome switch
            {
                "succeeded" => ("succeeded", "Package validation succeeded with no errors.", null),
                "cancelled" => ("cancelled", "SSIS package validation was cancelled.", null),
                _ => ("failed", "Package validation reported errors. Review the Problems panel.", "VALIDATION_FAILED")
            };
        }
        catch (TargetInvocationException tie)
        {
            var inner = tie.InnerException ?? tie;
            if (inner is OperationCanceledException || token.IsCancellationRequested)
                return ("cancelled", "SSIS package validation was cancelled.", null);
            return ("failed", DtsLoadErrorFormatter.FormatLoadFailureSummary(inner, collector.GetErrorDiagnostics(), secrets), "VALIDATION_FAILED");
        }
        catch (RequestException)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return ("cancelled", "SSIS package validation was cancelled.", null);
        }
        catch (Exception ex)
        {
            return ("failed", DtsLoadErrorFormatter.FormatLoadFailureSummary(ex, collector.GetErrorDiagnostics(), secrets), "VALIDATION_FAILED");
        }
        finally
        {
            if (loadedPackage is IDisposable pkgDisp) { try { pkgDisp.Dispose(); } catch { } }
            if (loadedProject is IDisposable projDisp) { try { projDisp.Dispose(); } catch { } }
        }
    }

    private static object? OpenProjectInMemory(Assembly managedDts, byte[] rawBytes, int rawLength, string? password, object? eventsProxy)
    {
        var projType = managedDts.GetType("Microsoft.SqlServer.Dts.Runtime.Project", throwOnError: false, ignoreCase: false);
        if (projType is null)
            throw new RequestException("SSIS_RUNTIME_ERROR", "Microsoft.SqlServer.Dts.Runtime.Project type was not found.");

        MethodInfo? accessModeOverload = null;
        MethodInfo? fallbackOverload = null;
        foreach (var method in projType.GetMethods(BindingFlags.Public | BindingFlags.Static))
        {
            if (method.Name != "OpenProject") continue;
            var ps = method.GetParameters();
            if (ps.Length == 0 || !typeof(Stream).IsAssignableFrom(ps[0].ParameterType)) continue;

            if (ps.Length >= 2 && ps[1].ParameterType.IsEnum)
            {
                if (accessModeOverload is null || ps.Length > accessModeOverload.GetParameters().Length)
                    accessModeOverload = method;
            }
            else if (fallbackOverload is null || ps.Length < fallbackOverload.GetParameters().Length)
            {
                fallbackOverload = method;
            }
        }

        var best = accessModeOverload ?? fallbackOverload;
        if (best is null)
            throw new RequestException("SSIS_RUNTIME_ERROR", "Project.OpenProject(Stream, ...) was not found on runtime assembly.");

        var stream = new MemoryStream(rawBytes, 0, rawLength, writable: false);
        try
        {
            var parameters = best.GetParameters();
            var args = new object?[parameters.Length];
            args[0] = stream;
            for (var i = 1; i < parameters.Length; i++)
            {
                var pt = parameters[i].ParameterType;
                if (pt.IsEnum)
                {
                    string? readEnumName = null;
                    foreach (var enumName in Enum.GetNames(pt))
                    {
                        if (string.Equals(enumName, "Read", StringComparison.OrdinalIgnoreCase))
                        {
                            readEnumName = enumName;
                            break;
                        }
                    }
                    args[i] = readEnumName is not null
                        ? Enum.Parse(pt, readEnumName, ignoreCase: false)
                        : Enum.ToObject(pt, 0);
                }
                else if (pt == typeof(string))
                {
                    args[i] = password;
                }
                else if (eventsProxy is not null && pt.IsInstanceOfType(eventsProxy))
                {
                    args[i] = eventsProxy;
                }
                else
                {
                    args[i] = null;
                }
            }

            return best.Invoke(null, args);
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    private static object? ResolvePackageFromProject(object project, string packageEntryName, object? eventsProxy)
    {
        var items = project.GetType().GetProperty("PackageItems")?.GetValue(project) as IEnumerable;
        if (items is null) return null;
        foreach (var item in items)
        {
            if (item is null) continue;
            var itemType = item.GetType();
            var streamName = itemType.GetProperty("StreamName")?.GetValue(item)?.ToString();
            var name = itemType.GetProperty("Name")?.GetValue(item)?.ToString();
            if (string.Equals(streamName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, packageEntryName, StringComparison.OrdinalIgnoreCase))
            {
                // Prefer PackageItem.LoadPackage(IDTSEvents) so load-time OnError/OnWarning
                // diagnostics are captured with interpolated object names before any exception unwinds.
                if (eventsProxy is not null)
                {
                    foreach (var method in itemType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                    {
                        if (!string.Equals(method.Name, "LoadPackage", StringComparison.Ordinal)) continue;
                        var ps = method.GetParameters();
                        if (ps.Length == 1 && ps[0].ParameterType.IsInstanceOfType(eventsProxy))
                        {
                            var loaded = method.Invoke(item, new[] { eventsProxy });
                            if (loaded is not null) return loaded;
                        }
                    }
                }

                return itemType.GetProperty("Package")?.GetValue(item);
            }
        }
        return null;
    }

    private static object? InvokeValidate(object package, object? eventsProxy)
    {
        var type = package.GetType();
        var connections = type.GetProperty("Connections")?.GetValue(package);
        var variables = type.GetProperty("Variables")?.GetValue(package);

        // Verified live 4-arg ManagedDTS signature: Executable.Validate(Connections, Variables, IDTSEvents, IDTSLogging)
        foreach (var method in type.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (method.Name != "Validate") continue;
            var ps = method.GetParameters();
            if (ps.Length == 4)
            {
                return method.Invoke(package, new[] { connections, variables, eventsProxy, null });
            }
        }

        // Fallback: Validate(IDTSEvents)
        foreach (var method in type.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (method.Name != "Validate") continue;
            var ps = method.GetParameters();
            if (ps.Length == 1 && (eventsProxy is null || ps[0].ParameterType.IsInstanceOfType(eventsProxy)))
            {
                return method.Invoke(package, new[] { eventsProxy });
            }
        }

        // Fallback: Validate()
        var zeroArg = type.GetMethod("Validate", Type.EmptyTypes);
        if (zeroArg is not null)
            return zeroArg.Invoke(package, null);

        throw new MissingMethodException(type.FullName, "Validate");
    }

    private static string InterpretDtsExecResult(object? result)
    {
        if (result is null) return "succeeded";
        var text = result.ToString() ?? string.Empty;
        if (string.Equals(text, "Success", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "Completion", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "0", StringComparison.Ordinal))
            return "succeeded";
        if (string.Equals(text, "Canceled", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "Cancelled", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "3", StringComparison.Ordinal))
            return "cancelled";
        return "failed";
    }

    private static Dictionary<string, object?> BuildOutcome(
        bool ok,
        string status,
        string mode,
        long elapsedMs,
        (IReadOnlyList<ValidationEventsCollector.CollectedDiagnostic> Items, bool Truncated, int ErrorCount, int WarningCount, int InfoCount) collectorSnapshot,
        string message,
        string? code = null)
    {
        var diagnostics = new List<object?>(collectorSnapshot.Items.Count);
        foreach (var item in collectorSnapshot.Items)
        {
            var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["code"] = item.Code,
                ["severity"] = item.Severity,
                ["source"] = "validate",
                ["message"] = item.Message
            };
            if (!string.IsNullOrEmpty(item.NodeId)) entry["nodeId"] = item.NodeId;
            if (!string.IsNullOrEmpty(item.RefId)) entry["refId"] = item.RefId;
            if (!string.IsNullOrEmpty(item.ObjectName)) entry["objectName"] = item.ObjectName;
            if (!string.IsNullOrEmpty(item.SubComponent)) entry["subComponent"] = item.SubComponent;
            if (item.ErrorCode.HasValue) entry["errorCode"] = item.ErrorCode.Value;
            diagnostics.Add(entry);
        }

        var dict = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = ok,
            ["status"] = status,
            ["mode"] = mode,
            ["elapsedMs"] = elapsedMs,
            ["errorCount"] = (long)collectorSnapshot.ErrorCount,
            ["warningCount"] = (long)collectorSnapshot.WarningCount,
            ["infoCount"] = (long)collectorSnapshot.InfoCount,
            ["truncated"] = collectorSnapshot.Truncated,
            ["diagnostics"] = diagnostics,
            ["message"] = message
        };
        if (!string.IsNullOrEmpty(code)) dict["code"] = code;
        return dict;
    }
}
