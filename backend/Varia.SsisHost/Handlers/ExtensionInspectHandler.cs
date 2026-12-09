using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Xml;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

/// <summary>
/// Tier 1 headless reflected custom extension property inspector (`ssisHost.extensions.inspect`).
/// Reflects CLR / ManagedDTS / XML properties without instantiating WinForms forms or Ace.CodeEditor controls,
/// redacts password/sensitive properties, detects code/query/script fields for Monaco, and computes layout hints.
/// </summary>
internal sealed class ExtensionInspectHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.extensions.inspect";
    public const int MaxInlineXmlBytes = 2 * 1024 * 1024;
    public const int MaxIdChars = 260;
    public const int MaxRefIdChars = 4096;
    public const int MaxPasswordChars = 1024;
    public const int MaxExtractedPackageBytes = 16 * 1024 * 1024;
    public const int MaxProperties = 512;

    private static readonly int MaxInlineBase64Chars = ((MaxInlineXmlBytes + 2) / 3) * 4 + 4;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader? runtimeLoader;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public ExtensionInspectHandler(
        StageStore stageStore,
        RuntimeAssemblyLoader? runtimeLoader = null,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader;
        this.remotePolicy = remotePolicy;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => true;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        // P1-55: Peek stageId at entry so ANY early validation/trust/policy error aborts and zeroes the stage.
        var earlyStageId = parameters.TryGetValue("stageId", out var earlyStageObj) && earlyStageObj is string earlyStageStr
            ? earlyStageStr.Trim()
            : null;
        try
        {
            ParamValidation.EnsureOnlyKeys(
                parameters,
                "trusted",
                "kind",
                "targetKind",
                "targetBand",
                "stageId",
                "packageXmlBase64",
                "packageEntryName",
                "packagePassword",
                "taskId",
                "taskRefId",
                "taskName",
                "componentId",
                "componentName",
                "allowUserKey");

            context.Token.ThrowIfCancellationRequested();
            ExtensionReflectionCore.RequireTrusted(parameters);

            var kind = ParamValidation.OptionalString(parameters, "kind", 1, 16) ?? "package";
            if (kind != "package" && kind != "project")
                throw new RequestException("INVALID_PARAMS", "Parameter 'kind' must be 'package' or 'project'.");

            var targetKind = ParamValidation.RequireString(parameters, "targetKind", 4, 16);
            if (targetKind != "task" && targetKind != "component")
                throw new RequestException("INVALID_PARAMS", "Parameter 'targetKind' must be 'task' or 'component'.");

            var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16) ?? WindowsManagedDtsLocator.ResolveDefaultBand();
            if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
                throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be '15.0', '16.0', or '17.0'.");

            var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64)?.Trim();
            var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
            var packageEntryName = ParamValidation.OptionalString(parameters, "packageEntryName", 1, 260)?.Trim();
            var packagePassword = ParamValidation.OptionalString(parameters, "packagePassword", 0, MaxPasswordChars);
            var taskId = ParamValidation.OptionalString(parameters, "taskId", 1, MaxIdChars)?.Trim();
            var taskRefId = ParamValidation.OptionalString(parameters, "taskRefId", 1, MaxRefIdChars)?.Trim();
            var taskName = ParamValidation.OptionalString(parameters, "taskName", 1, MaxIdChars)?.Trim();
            var componentId = ParamValidation.OptionalString(parameters, "componentId", 1, MaxIdChars)?.Trim();
            var componentName = ParamValidation.OptionalString(parameters, "componentName", 1, MaxIdChars)?.Trim();
            var requestedAllowUserKey = MetadataRefreshHandler.ParseOptionalAllowUserKey(parameters);

            if (taskId is null && taskRefId is null && taskName is null)
                throw new RequestException("INVALID_PARAMS", "At least one of 'taskId', 'taskRefId', or 'taskName' is required.");
            if (targetKind == "component" && componentId is null && componentName is null)
                throw new RequestException("INVALID_PARAMS", "Component targets require 'componentId' or 'componentName'.");

            var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
            var allowLocalUserKey = MetadataRefreshHandler.ResolveAllowLocalUserKey(requestedAllowUserKey, effectivePolicy);

            var packageXml = ExtensionReflectionCore.LoadPackageXml(
                stageStore,
                kind,
                stageId,
                packageXmlBase64,
                packageEntryName,
                MaxInlineXmlBytes,
                MaxExtractedPackageBytes,
                effectivePolicy);

            // Enforce fail-closed DPAPI UserKey (unless explicitly forwarded to local Windows DPAPI) and locked password-encrypted package policy before reflecting anything.
            MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                packageXml,
                packagePassword,
                allowLocalUserKey: allowLocalUserKey,
                operationLabel: "inspecting extension properties");

            // P0-06: Enforce remote-host AllowedRoots and AllowExecuteProcess policy before loading ManagedDTS or XML.
            RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(packageXml, effectivePolicy, allowEncryptedForPostLoadValidation: true);

            var outcome = ExtensionReflectionCore.Inspect(
                runtimeLoader,
                packageXml,
                packagePassword,
                targetBand,
                targetKind,
                taskId,
                taskRefId,
                taskName,
                componentId,
                componentName,
                effectivePolicy);

            return Task.FromResult<object>(outcome);
        }
        finally
        {
            if (!string.IsNullOrEmpty(earlyStageId))
                stageStore.Abort(earlyStageId!);
        }
    }
}

/// <summary>
/// Tier 1 headless reflected custom extension property applier & validator (`ssisHost.extensions.applyAndValidate`).
/// Writes validated property changes back into package XML (via ManagedDTS when installed or secure XML fallback)
/// with sensitive wire frames zeroed on both request and response.
/// </summary>
internal sealed class ExtensionApplyHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.extensions.applyAndValidate";
    public const int MaxUpdates = 256;
    public const int MaxPropertyValueChars = 1_000_000;

    private static readonly int MaxInlineBase64Chars = ((ExtensionInspectHandler.MaxInlineXmlBytes + 2) / 3) * 4 + 4;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader? runtimeLoader;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public ExtensionApplyHandler(
        StageStore stageStore,
        RuntimeAssemblyLoader? runtimeLoader = null,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader;
        this.remotePolicy = remotePolicy;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => true;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        // P1-55: Peek stageId at entry so ANY early validation/trust/policy error aborts and zeroes the stage.
        var earlyStageId = parameters.TryGetValue("stageId", out var earlyStageObj) && earlyStageObj is string earlyStageStr
            ? earlyStageStr.Trim()
            : null;
        try
        {
            ParamValidation.EnsureOnlyKeys(
                parameters,
                "trusted",
                "kind",
                "targetKind",
                "targetBand",
                "stageId",
                "packageXmlBase64",
                "packageEntryName",
                "packagePassword",
                "taskId",
                "taskRefId",
                "taskName",
                "componentId",
                "componentName",
                "updates",
                "allowUserKey");

            context.Token.ThrowIfCancellationRequested();
            ExtensionReflectionCore.RequireTrusted(parameters);

            var kind = ParamValidation.OptionalString(parameters, "kind", 1, 16) ?? "package";
            if (kind != "package" && kind != "project")
                throw new RequestException("INVALID_PARAMS", "Parameter 'kind' must be 'package' or 'project'.");

            var targetKind = ParamValidation.RequireString(parameters, "targetKind", 4, 16);
            if (targetKind != "task" && targetKind != "component")
                throw new RequestException("INVALID_PARAMS", "Parameter 'targetKind' must be 'task' or 'component'.");

            var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16) ?? WindowsManagedDtsLocator.ResolveDefaultBand();
            if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
                throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be '15.0', '16.0', or '17.0'.");

            var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64)?.Trim();
            var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
            var packageEntryName = ParamValidation.OptionalString(parameters, "packageEntryName", 1, 260)?.Trim();
            var packagePassword = ParamValidation.OptionalString(parameters, "packagePassword", 0, ExtensionInspectHandler.MaxPasswordChars);
            var taskId = ParamValidation.OptionalString(parameters, "taskId", 1, ExtensionInspectHandler.MaxIdChars)?.Trim();
            var taskRefId = ParamValidation.OptionalString(parameters, "taskRefId", 1, ExtensionInspectHandler.MaxRefIdChars)?.Trim();
            var taskName = ParamValidation.OptionalString(parameters, "taskName", 1, ExtensionInspectHandler.MaxIdChars)?.Trim();
            var componentId = ParamValidation.OptionalString(parameters, "componentId", 1, ExtensionInspectHandler.MaxIdChars)?.Trim();
            var componentName = ParamValidation.OptionalString(parameters, "componentName", 1, ExtensionInspectHandler.MaxIdChars)?.Trim();
            var requestedAllowUserKey = MetadataRefreshHandler.ParseOptionalAllowUserKey(parameters);

            if (taskId is null && taskRefId is null && taskName is null)
                throw new RequestException("INVALID_PARAMS", "At least one of 'taskId', 'taskRefId', or 'taskName' is required.");
            if (targetKind == "component" && componentId is null && componentName is null)
                throw new RequestException("INVALID_PARAMS", "Component targets require 'componentId' or 'componentName'.");

            var updates = ParseUpdates(parameters);
            var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
            var allowLocalUserKey = MetadataRefreshHandler.ResolveAllowLocalUserKey(requestedAllowUserKey, effectivePolicy);

            var packageXml = ExtensionReflectionCore.LoadPackageXml(
                stageStore,
                kind,
                stageId,
                packageXmlBase64,
                packageEntryName,
                ExtensionInspectHandler.MaxInlineXmlBytes,
                ExtensionInspectHandler.MaxExtractedPackageBytes,
                effectivePolicy);

            MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                packageXml,
                packagePassword,
                allowLocalUserKey: allowLocalUserKey,
                operationLabel: "applying extension properties");
            RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(packageXml, effectivePolicy, allowEncryptedForPostLoadValidation: true);

            var outcome = ExtensionReflectionCore.ApplyAndValidate(
                runtimeLoader,
                packageXml,
                packagePassword,
                targetBand,
                targetKind,
                taskId,
                taskRefId,
                taskName,
                componentId,
                componentName,
                updates,
                effectivePolicy);

            return Task.FromResult<object>(outcome);
        }
        finally
        {
            if (!string.IsNullOrEmpty(earlyStageId))
                stageStore.Abort(earlyStageId!);
        }
    }

    private static List<ExtensionPropertyUpdate> ParseUpdates(IReadOnlyDictionary<string, object?> parameters)
    {
        if (!parameters.TryGetValue("updates", out var rawUpdates) || rawUpdates is not IList list)
            throw new RequestException("INVALID_PARAMS", "Parameter 'updates' must be a list of property updates.");
        if (list.Count > MaxUpdates)
            throw new RequestException("INVALID_PARAMS", $"At most {MaxUpdates} property updates are allowed per request.");

        var result = new List<ExtensionPropertyUpdate>(list.Count);
        for (var i = 0; i < list.Count; i++)
        {
            if (list[i] is not IDictionary<string, object?> map)
                throw new RequestException("INVALID_PARAMS", $"updates[{i}] must be an object.");
            var readOnlyMap = map as IReadOnlyDictionary<string, object?> ?? new Dictionary<string, object?>(map, StringComparer.Ordinal);
            ParamValidation.EnsureOnlyKeys(readOnlyMap, "name", "value", "isSensitive");
            var name = ParamValidation.RequireString(readOnlyMap, "name", 1, 260).Trim();
            if (name.Length == 0)
                throw new RequestException("INVALID_PARAMS", $"updates[{i}].name cannot be empty.");
            readOnlyMap.TryGetValue("value", out var val);
            if (val is string s && s.Length > MaxPropertyValueChars)
                throw new RequestException("TOO_LARGE", $"Property '{name}' exceeds maximum value length.");
            if (val is not null && val is not string && val is not bool && val is not long && val is not int && val is not double && val is not float)
                throw new RequestException("INVALID_PARAMS", $"updates[{i}].value must be a string, number, boolean, or null.");
            var isSensitive = readOnlyMap.TryGetValue("isSensitive", out var sensObj) && sensObj is bool sb && sb;
            result.Add(new ExtensionPropertyUpdate(name, val, isSensitive));
        }
        return result;
    }
}

internal sealed class ExtensionPropertyUpdate
{
    public ExtensionPropertyUpdate(string name, object? value, bool isSensitive)
    {
        Name = name;
        Value = value;
        IsSensitive = isSensitive;
    }

    public string Name { get; }
    public object? Value { get; }
    public bool IsSensitive { get; }
}

internal static class ExtensionReflectionCore
{
    private const string DtsNs = "www.microsoft.com/SqlServer/Dts";

    private static readonly Regex SensitiveNamePattern = new(
        @"(password|passwd|pwd|secret|token|apikey|api_key|privatekey|private_key|accesskey|access_key|passphrase|credential|clientsecret|connectionpassword)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex CodeNamePattern = new(
        @"(sql|query|command|script|expression|code|formula|filter|predicate|whereclause|body|payload|json|xml|template|sourcecode|statement|dax|mdx|kql|bigquery|googlesql|powershell)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex SqlKeywordPattern = new(
        @"\b(SELECT|INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|WITH|EXEC|EXECUTE|DECLARE|FROM|WHERE)\b",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex GoogleSqlPattern = new(
        @"(`[^`]+\.[^`]+`|STRUCT<|ARRAY<|SAFE_CAST|UNNEST\(|OPTIONS\()",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex CSharpPattern = new(
        @"\b(using\s+System|namespace\s+|public\s+class|public\s+void|var\s+\w+\s*=)",
        RegexOptions.Compiled);

    private static readonly Regex PowerShellPattern = new(
        @"(\$[A-Za-z_]\w*\s*=|Write-Host|Invoke-RestMethod|Get-ChildItem|param\s*\()",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly HashSet<string> SkippedClrProperties = new(StringComparer.OrdinalIgnoreCase)
    {
        "Parent", "Site", "Container", "DesignMode", "Events", "ComponentEvents",
        "ComponentMetaData", "VariableDispenser", "Transaction", "Connections", "Log"
    };

    public static void RequireTrusted(IReadOnlyDictionary<string, object?> parameters)
    {
        if (!parameters.TryGetValue("trusted", out var trustedObj) || trustedObj is not bool trusted || !trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Extension reflection and editing are blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }
    }

    public static string LoadPackageXml(
        StageStore stageStore,
        string kind,
        string? stageId,
        string? packageXmlBase64,
        string? packageEntryName,
        int maxInlineBytes,
        int maxExtractedBytes,
        RemoteHostPolicyOptions? policy = null)
    {
        var hasStage = !string.IsNullOrEmpty(stageId);
        var hasInline = !string.IsNullOrEmpty(packageXmlBase64);
        if (hasStage == hasInline)
            throw new RequestException("INVALID_PARAMS", "Provide exactly one of 'stageId' or 'packageXmlBase64'.");

        byte[]? rawBytes = null;
        try
        {
            if (hasStage)
            {
                using var stream = stageStore.OpenCommittedReadOnly(stageId!);
                using var ms = new MemoryStream();
                stream.CopyTo(ms);
                rawBytes = ms.ToArray();
            }
            else
            {
                rawBytes = ParamValidation.DecodeBoundedBase64(packageXmlBase64!, maxInlineBytes, "packageXmlBase64");
            }

            if (kind == "project")
            {
                if (string.IsNullOrWhiteSpace(packageEntryName))
                    throw new RequestException("INVALID_PARAMS", "Project inspection requires 'packageEntryName'.");
                if (policy is not null && policy.RemoteHostPolicyActive)
                    RemoteHostPolicyGuard.ValidateProjectArchiveForPolicy(rawBytes, rawBytes.Length, policy);
                return ExtractPackageFromIspac(rawBytes, packageEntryName!, maxExtractedBytes);
            }

            var xml = Encoding.UTF8.GetString(rawBytes);
            if (string.IsNullOrWhiteSpace(xml))
                throw new RequestException("INVALID_PARAMS", "Package XML payload must not be empty.");
            return xml;
        }
        finally
        {
            if (rawBytes is not null) SecureBuffer.Zero(rawBytes);
            if (hasStage) stageStore.Abort(stageId!);
        }
    }

    internal const int MaxXmlDepth = 128;
    internal const long MaxXmlCharacters = 32_000_000;

    private static readonly DynamicAdapterEmitter ValidationAdapterEmitter = new();

    internal static bool IsEncryptAllRootElement(XmlDocument doc) =>
        doc.DocumentElement is not null
        && string.Equals(doc.DocumentElement.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase);

    internal static bool IsEncryptedPackageXml(string xml)
    {
        if (string.IsNullOrEmpty(xml)) return false;
        if (xml.IndexOf("<EncryptedData", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        if (xml.IndexOf("DTS:Sensitive=\"1\"", StringComparison.OrdinalIgnoreCase) >= 0) return true;
        return Regex.IsMatch(
            xml,
            @"DTS:ProtectionLevel\s*=\s*""(?:2|3|4|5|EncryptSensitiveWithPassword|EncryptAllWithPassword|EncryptSensitiveWithUserKey|EncryptAllWithUserKey)""",
            RegexOptions.IgnoreCase);
    }

    internal static string ExtractPackageFromIspac(byte[] ispacBytes, string entryName, int maxExtractedBytes)
    {
        var targetName = entryName.Replace('\\', '/').TrimStart('/');
        try
        {
            using var ms = new MemoryStream(ispacBytes, writable: false);
            using var zip = new ZipArchive(ms, ZipArchiveMode.Read, leaveOpen: false);
            var entry = zip.Entries.FirstOrDefault(e =>
                string.Equals(e.FullName.Replace('\\', '/').TrimStart('/'), targetName, StringComparison.OrdinalIgnoreCase)
                || string.Equals(e.Name, Path.GetFileName(targetName), StringComparison.OrdinalIgnoreCase));
            if (entry is null)
                throw new RequestException("NOT_FOUND", $"Package entry '{entryName}' was not found in the staged .ispac archive.");
            if (entry.Length > maxExtractedBytes)
                throw new RequestException("TOO_LARGE", $"Package entry '{entryName}' exceeds the {maxExtractedBytes} byte limit.");

            using var entryStream = entry.Open();
            using var bounded = new MemoryStream();
            var buf = new byte[16384];
            byte[]? bytes = null;
            try
            {
                int read;
                while ((read = entryStream.Read(buf, 0, buf.Length)) > 0)
                {
                    if (bounded.Length + read > maxExtractedBytes)
                        throw new RequestException("TOO_LARGE", $"Package entry '{entryName}' exceeds the {maxExtractedBytes} byte limit.");
                    bounded.Write(buf, 0, read);
                }
                bytes = bounded.ToArray();
                return Encoding.UTF8.GetString(bytes);
            }
            finally
            {
                SecureBuffer.Zero(buf);
                if (bytes is not null) SecureBuffer.Zero(bytes);
                if (bounded.TryGetBuffer(out var seg) && seg.Array is not null)
                    Array.Clear(seg.Array, 0, seg.Array.Length);
            }
        }
        catch (RequestException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw new RequestException("INVALID_PARAMS", "Could not read staged .ispac archive: " + ex.Message);
        }
    }

    public static Dictionary<string, object?> Inspect(
        RuntimeAssemblyLoader? runtimeLoader,
        string packageXml,
        string? packagePassword,
        string targetBand,
        string targetKind,
        string? taskId,
        string? taskRefId,
        string? taskName,
        string? componentId,
        string? componentName,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
        var doc = LoadXmlSecure(packageXml);
        var warnings = new List<string>();

        // P1-55: EncryptAllWithPassword wraps the entire package in <EncryptedData>. Decrypt via ManagedDTS
        // BEFORE XML executable lookup so encrypted packages do not spuriously fail with NOT_FOUND.
        if (IsEncryptAllRootElement(doc))
        {
            if (runtimeLoader is not null)
            {
                var managed = TryInspectWithManagedDts(
                    runtimeLoader,
                    packageXml,
                    packagePassword,
                    targetBand,
                    targetKind,
                    taskId,
                    taskRefId,
                    taskName ?? taskId ?? taskRefId ?? "Task",
                    componentId,
                    componentName ?? componentId ?? "Component",
                    warnings,
                    effectivePolicy,
                    throwOnTargetNotFound: true);
                if (managed is not null)
                    return managed;
            }
            throw new RequestException(
                "SSIS_RUNTIME_MISSING",
                "ManagedDTS runtime is required to inspect an EncryptAllWithPassword SSIS package.");
        }

        var execNode = FindExecutableElement(doc, taskId, taskRefId, taskName);
        if (execNode is null)
            throw new RequestException("NOT_FOUND", $"Target task '{taskName ?? taskId ?? taskRefId}' was not found in package XML.");

        var resolvedTaskName = GetDtsAttr(execNode, "ObjectName") ?? taskName ?? taskId ?? "Task";
        var creationName = GetDtsAttr(execNode, "CreationName") ?? GetDtsAttr(execNode, "ExecutableType") ?? string.Empty;

        XmlElement? compNode = null;
        string resolvedTargetName = resolvedTaskName;
        string? targetCreationName = creationName;

        if (targetKind == "component")
        {
            compNode = FindComponentElement(execNode, componentId, componentName);
            if (compNode is null)
                throw new RequestException("NOT_FOUND", $"Target Data Flow component '{componentName ?? componentId}' was not found in task '{resolvedTaskName}'.");
            resolvedTargetName = compNode.GetAttribute("name");
            if (string.IsNullOrWhiteSpace(resolvedTargetName)) resolvedTargetName = componentName ?? componentId ?? "Component";
            targetCreationName = compNode.GetAttribute("componentClassID");
            if (string.IsNullOrWhiteSpace(targetCreationName)) targetCreationName = creationName;
        }

        // Try ManagedDTS runtime reflection first when available; gracefully fall back to XML reflection.
        if (runtimeLoader is not null)
        {
            var managed = TryInspectWithManagedDts(
                runtimeLoader,
                packageXml,
                packagePassword,
                targetBand,
                targetKind,
                taskId,
                taskRefId,
                resolvedTaskName,
                componentId,
                resolvedTargetName,
                warnings,
                effectivePolicy,
                throwOnTargetNotFound: false);
            if (managed is not null)
                return managed;
        }

        var properties = new List<Dictionary<string, object?>>();
        var usesAce = false;
        string? uiTypeName = null;
        string? typeName = targetCreationName;

        if (targetKind == "component" && compNode is not null)
        {
            uiTypeName = compNode.GetAttribute("UITypeName");
            if (string.IsNullOrWhiteSpace(uiTypeName)) uiTypeName = null;
            usesAce = DetectAceEditorHint(uiTypeName, targetCreationName, null);
            ExtractComponentXmlProperties(compNode, properties, ref usesAce);
        }
        else
        {
            usesAce = DetectAceEditorHint(null, targetCreationName, null);
            ExtractTaskXmlProperties(execNode, properties, ref usesAce);
        }

        var categories = CollectCategories(properties);
        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = true,
            ["status"] = "succeeded",
            ["targetKind"] = targetKind,
            ["targetName"] = resolvedTargetName,
            ["reflectionMode"] = "xmlFallback",
            ["categories"] = categories.Cast<object?>().ToList(),
            ["properties"] = properties.Cast<object?>().ToList()
        };
        if (!string.IsNullOrWhiteSpace(targetCreationName)) result["creationName"] = targetCreationName;
        if (!string.IsNullOrWhiteSpace(typeName)) result["typeName"] = typeName;
        if (!string.IsNullOrWhiteSpace(uiTypeName)) result["uiTypeName"] = uiTypeName;
        if (usesAce) result["usesAceCodeEditor"] = true;
        if (warnings.Count > 0) result["warnings"] = warnings.Cast<object?>().ToList();
        return result;
    }

    public static Dictionary<string, object?> ApplyAndValidate(
        RuntimeAssemblyLoader? runtimeLoader,
        string packageXml,
        string? packagePassword,
        string targetBand,
        string targetKind,
        string? taskId,
        string? taskRefId,
        string? taskName,
        string? componentId,
        string? componentName,
        IReadOnlyList<ExtensionPropertyUpdate> updates,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
        var doc = LoadXmlSecure(packageXml);

        // P1-55: EncryptAllWithPassword wraps the entire package in <EncryptedData>. Decrypt via ManagedDTS
        // BEFORE XML executable lookup so encrypted packages do not spuriously fail with NOT_FOUND.
        if (IsEncryptAllRootElement(doc))
        {
            if (runtimeLoader is not null)
            {
                var managed = TryApplyWithManagedDts(
                    runtimeLoader,
                    packageXml,
                    packagePassword,
                    targetBand,
                    targetKind,
                    taskId,
                    taskRefId,
                    taskName ?? taskId ?? taskRefId ?? "Task",
                    componentId,
                    componentName,
                    updates,
                    effectivePolicy);
                if (managed is not null)
                    return managed;
            }
            throw new RequestException(
                "SSIS_RUNTIME_MISSING",
                "ManagedDTS runtime is required to safely apply extension property updates to an encrypted SSIS package.");
        }

        var execNode = FindExecutableElement(doc, taskId, taskRefId, taskName);
        if (execNode is null)
            throw new RequestException("NOT_FOUND", $"Target task '{taskName ?? taskId ?? taskRefId}' was not found in package XML.");

        var resolvedTaskName = GetDtsAttr(execNode, "ObjectName") ?? taskName ?? taskId ?? "Task";
        XmlElement? compNode = null;
        if (targetKind == "component")
        {
            compNode = FindComponentElement(execNode, componentId, componentName);
            if (compNode is null)
                throw new RequestException("NOT_FOUND", $"Target Data Flow component '{componentName ?? componentId}' was not found in task '{resolvedTaskName}'.");
        }

        // Try ManagedDTS headless design-time API first when available.
        if (runtimeLoader is not null)
        {
            var managed = TryApplyWithManagedDts(
                runtimeLoader,
                packageXml,
                packagePassword,
                targetBand,
                targetKind,
                taskId,
                taskRefId,
                resolvedTaskName,
                componentId,
                componentName,
                updates,
                effectivePolicy);
            if (managed is not null)
                return managed;
        }

        // Fail closed on password-encrypted or sensitive-encrypted packages rather than performing
        // unencrypted raw XML mutation (which could write plaintext secrets or corrupt encrypted blobs).
        if (IsEncryptedPackageXml(packageXml))
        {
            throw new RequestException(
                "SSIS_RUNTIME_MISSING",
                "ManagedDTS runtime is required to safely apply extension property updates to an encrypted SSIS package.");
        }

        var diagnostics = new List<Dictionary<string, object?>>();
        var changedCount = 0;

        if (targetKind == "component" && compNode is not null)
        {
            ApplyComponentXmlUpdates(doc, compNode, updates, diagnostics, ref changedCount);
        }
        else
        {
            ApplyTaskXmlUpdates(doc, execNode, updates, diagnostics, ref changedCount);
        }

        var hasError = diagnostics.Any(d => string.Equals((string?)d["severity"], "error", StringComparison.Ordinal));
        string? updatedXml = null;
        if (!hasError && changedCount > 0)
        {
            using var sw = new Utf8StringWriter();
            var writerSettings = new XmlWriterSettings
            {
                Indent = true,
                OmitXmlDeclaration = !packageXml.TrimStart().StartsWith("<?xml", StringComparison.OrdinalIgnoreCase),
                Encoding = new UTF8Encoding(false)
            };
            using (var xw = XmlWriter.Create(sw, writerSettings))
            {
                doc.Save(xw);
            }
            updatedXml = sw.ToString();
        }

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = !hasError,
            ["status"] = hasError ? "failed" : "succeeded",
            ["changed"] = !hasError && changedCount > 0,
            ["changedCount"] = hasError ? 0L : (long)changedCount,
            ["validationOk"] = !hasError,
            ["diagnostics"] = diagnostics.Cast<object?>().ToList(),
            ["message"] = hasError
                ? "One or more property updates failed validation."
                : changedCount > 0
                    ? $"Applied {changedCount} property update{(changedCount == 1 ? "" : "s")} cleanly."
                    : "No properties changed."
        };
        if (updatedXml is not null) result["updatedXml"] = updatedXml;
        return result;
    }

    /// <summary>
    /// Reflects a CLR object's browsable properties (Category, DisplayName, Description, ReadOnly,
    /// PasswordPropertyText, Enum, TypeConverter.GetStandardValues, Ace.CodeEditor hints) for both
    /// live ManagedDTS TaskHost.InnerObject instances and deterministic offline unit tests.
    /// </summary>
    internal static (List<Dictionary<string, object?>> Properties, bool UsesAceCodeEditor) ReflectClrObject(
        object instance,
        string? uiTypeName = null)
    {
        var type = instance.GetType();
        var props = new List<Dictionary<string, object?>>();
        var usesAce = DetectAceEditorHint(uiTypeName, type.FullName, null);
        var order = 0;

        foreach (var pi in type.GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            if (props.Count >= ExtensionInspectHandler.MaxProperties) break;
            if (!pi.CanRead || pi.GetIndexParameters().Length > 0) continue;
            if (SkippedClrProperties.Contains(pi.Name)) continue;

            var browsable = pi.GetCustomAttribute<BrowsableAttribute>();
            if (browsable is not null && !browsable.Browsable) continue;

            var category = pi.GetCustomAttribute<CategoryAttribute>()?.Category;
            if (string.IsNullOrWhiteSpace(category)) category = "Misc";
            var displayName = pi.GetCustomAttribute<DisplayNameAttribute>()?.DisplayName;
            if (string.IsNullOrWhiteSpace(displayName)) displayName = HumanizePropertyName(pi.Name);
            var description = pi.GetCustomAttribute<DescriptionAttribute>()?.Description;
            var readOnlyAttr = pi.GetCustomAttribute<ReadOnlyAttribute>();
            var isReadOnly = !pi.CanWrite || (readOnlyAttr?.IsReadOnly ?? false);

            var pwdAttr = pi.GetCustomAttribute<PasswordPropertyTextAttribute>();
            var isSensitive = (pwdAttr?.Password ?? false) || SensitiveNamePattern.IsMatch(pi.Name);

            var editorAttr = pi.GetCustomAttribute<EditorAttribute>();
            var editorTypeName = editorAttr?.EditorTypeName;
            if (DetectAceEditorHint(editorTypeName, null, description))
                usesAce = true;

            object? rawValue = null;
            try
            {
                rawValue = pi.GetValue(instance);
            }
            catch
            {
                continue;
            }

            // Skip complex non-convertible object graphs unless they have a string TypeConverter.
            var propType = Nullable.GetUnderlyingType(pi.PropertyType) ?? pi.PropertyType;
            var converter = TypeDescriptor.GetConverter(pi.PropertyType);
            if (!IsScalarOrConvertibleType(propType, converter)) continue;

            List<string>? standardValues = null;
            bool? standardValuesExclusive = null;
            if (propType.IsEnum)
            {
                standardValues = Enum.GetNames(propType).Take(256).ToList();
                standardValuesExclusive = true;
            }
            else if (converter.GetStandardValuesSupported())
            {
                try
                {
                    var std = converter.GetStandardValues();
                    if (std is not null)
                    {
                        var vals = new List<string>();
                        foreach (var item in std)
                        {
                            var text = item is not null ? converter.ConvertToInvariantString(item) ?? item.ToString() : null;
                            if (!string.IsNullOrEmpty(text)) vals.Add(text!);
                            if (vals.Count >= 256) break;
                        }
                        if (vals.Count > 0)
                        {
                            standardValues = vals;
                            standardValuesExclusive = converter.GetStandardValuesExclusive();
                        }
                    }
                }
                catch { }
            }

            var hasSecretValue = isSensitive && rawValue is not null && !string.IsNullOrEmpty(Convert.ToString(rawValue));
            var serializedVal = isSensitive ? null : NormalizeValueForWire(rawValue, propType, converter);

            var (editorKind, codeLanguage, multiline, controlHint) = ClassifyEditor(
                pi.Name,
                description,
                propType,
                serializedVal,
                isReadOnly,
                isSensitive,
                standardValues,
                editorTypeName);

            var tab = ResolveTab(category!, editorKind);
            var descriptor = BuildDescriptor(
                name: pi.Name,
                displayName: displayName!,
                category: category!,
                description: description,
                clrType: propType.FullName ?? propType.Name,
                editorKind: editorKind,
                codeLanguage: codeLanguage,
                value: serializedVal,
                readOnly: isReadOnly,
                isSensitive: isSensitive,
                hasSecretValue: hasSecretValue,
                isCustomProperty: true,
                expressionSupported: !isReadOnly && (propType == typeof(string) || propType == typeof(int) || propType == typeof(long) || propType == typeof(bool)),
                standardValues: standardValues,
                standardValuesExclusive: standardValuesExclusive,
                multiline: multiline,
                tab: tab,
                section: category!,
                order: order++,
                rowSpan: editorKind == "code" ? 8 : (multiline ? 4 : 1),
                controlHint: controlHint);

            props.Add(descriptor);
        }

        return (props, usesAce);
    }

    /// <summary>
    /// Applies validated updates to a CLR object in memory, scrubbing any secret values from error diagnostics.
    /// </summary>
    internal static List<Dictionary<string, object?>> ApplyUpdatesToClrObject(
        object instance,
        IReadOnlyList<ExtensionPropertyUpdate> updates,
        out int changedCount)
    {
        var diagnostics = new List<Dictionary<string, object?>>();
        changedCount = 0;
        var type = instance.GetType();
        var secretValues = updates
            .Where(u => u.IsSensitive || SensitiveNamePattern.IsMatch(u.Name))
            .Select(u => u.Value?.ToString())
            .Where(s => !string.IsNullOrEmpty(s))
            .ToList();

        foreach (var upd in updates)
        {
            var pi = type.GetProperty(upd.Name, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (pi is null)
            {
                diagnostics.Add(MakeDiag("EXT_PROP_NOT_FOUND", "error", $"Property '{upd.Name}' was not found on '{type.Name}'.", upd.Name));
                continue;
            }
            var ro = pi.GetCustomAttribute<ReadOnlyAttribute>();
            if (!pi.CanWrite || (ro?.IsReadOnly ?? false))
            {
                diagnostics.Add(MakeDiag("EXT_PROP_READONLY", "error", $"Property '{pi.Name}' is read-only.", pi.Name));
                continue;
            }

            try
            {
                var targetType = Nullable.GetUnderlyingType(pi.PropertyType) ?? pi.PropertyType;
                object? converted;
                if (upd.Value is null)
                {
                    if (pi.PropertyType.IsValueType && Nullable.GetUnderlyingType(pi.PropertyType) is null)
                    {
                        diagnostics.Add(MakeDiag("EXT_PROP_INVALID_VALUE", "error", $"Property '{pi.Name}' cannot be null.", pi.Name));
                        continue;
                    }
                    converted = null;
                }
                else if (targetType.IsEnum)
                {
                    converted = Enum.Parse(targetType, Convert.ToString(upd.Value, CultureInfo.InvariantCulture) ?? string.Empty, ignoreCase: true);
                }
                else if (targetType == typeof(bool))
                {
                    if (upd.Value is bool b)
                    {
                        converted = b;
                    }
                    else
                    {
                        var rawBool = (Convert.ToString(upd.Value, CultureInfo.InvariantCulture) ?? "false").Trim();
                        converted = rawBool == "-1" || rawBool == "1"
                            ? true
                            : rawBool == "0"
                                ? false
                                : bool.Parse(rawBool);
                    }
                }
                else if (targetType == typeof(int))
                {
                    converted = Convert.ToInt32(upd.Value, CultureInfo.InvariantCulture);
                }
                else if (targetType == typeof(long))
                {
                    converted = Convert.ToInt64(upd.Value, CultureInfo.InvariantCulture);
                }
                else if (targetType == typeof(double))
                {
                    converted = Convert.ToDouble(upd.Value, CultureInfo.InvariantCulture);
                }
                else if (targetType == typeof(string))
                {
                    converted = Convert.ToString(upd.Value, CultureInfo.InvariantCulture);
                }
                else
                {
                    var converter = TypeDescriptor.GetConverter(pi.PropertyType);
                    converted = converter.ConvertFromInvariantString(Convert.ToString(upd.Value, CultureInfo.InvariantCulture) ?? string.Empty);
                }

                pi.SetValue(instance, converted);
                changedCount++;
            }
            catch (Exception ex)
            {
                var safeMsg = ScrubSecrets(ex.Message, secretValues);
                diagnostics.Add(MakeDiag("EXT_PROP_INVALID_VALUE", "error", $"Could not set '{pi.Name}': {safeMsg}", pi.Name));
            }
        }

        return diagnostics;
    }

    internal static string ScrubSecrets(string text, IEnumerable<string?> secrets)
    {
        if (string.IsNullOrEmpty(text)) return text;
        var result = text;
        foreach (var secret in secrets)
        {
            if (!string.IsNullOrEmpty(secret))
                result = result.Replace(secret!, "[REDACTED]");
        }
        return result;
    }

    private static Dictionary<string, object?>? TryInspectWithManagedDts(
        RuntimeAssemblyLoader runtimeLoader,
        string packageXml,
        string? packagePassword,
        string targetBand,
        string targetKind,
        string? taskId,
        string? taskRefId,
        string taskName,
        string? componentId,
        string componentName,
        List<string> warnings,
        RemoteHostPolicyOptions remotePolicy,
        bool throwOnTargetNotFound)
    {
        Assembly managedDts;
        try
        {
            managedDts = runtimeLoader.LoadBand(targetBand);
        }
        catch
        {
            return null;
        }

        object? pkg = null;
        try
        {
            var app = runtimeLoader.CreateInstance(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
            using var appDisposable = app as IDisposable;

            // H-46: Route XML package loading through ManagedDtsPackageLoader.TryLoadFromXml so
            // Application.TaskInfos/ConnectionInfos cache warming runs before Package.LoadFromXML.
            pkg = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, packageXml, packagePassword, eventsProxy: null);
            if (pkg is null) return null;

            // P0-06: Enforce remote host policy on decrypted ManagedDTS package before reflecting tasks/components.
            RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(pkg, remotePolicy);

            var taskHost = FindManagedTaskHost(pkg, taskId, taskRefId, taskName);
            if (taskHost is null)
            {
                if (throwOnTargetNotFound)
                    throw new RequestException("NOT_FOUND", $"Target task '{taskName ?? taskId ?? taskRefId}' was not found in ManagedDTS package.");
                return null;
            }

            var resolvedManagedTaskName = taskHost.GetType().GetProperty("Name")?.GetValue(taskHost)?.ToString()
                ?? taskName;

            var innerObj = taskHost.GetType().GetProperty("InnerObject")?.GetValue(taskHost);
            if (innerObj is null) return null;

            var creationName = taskHost.GetType().GetProperty("CreationName")?.GetValue(taskHost)?.ToString();
            var dtsTaskAttr = innerObj.GetType().GetCustomAttributes(true)
                .FirstOrDefault(a => a.GetType().Name.Contains("DtsTask"));
            var uiTypeName = dtsTaskAttr?.GetType().GetProperty("UITypeName")?.GetValue(dtsTaskAttr)?.ToString();

            if (targetKind == "task")
            {
                var (props, usesAce) = ReflectClrObject(innerObj, uiTypeName);
                var categories = CollectCategories(props);
                var result = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = true,
                    ["status"] = "succeeded",
                    ["targetKind"] = "task",
                    ["targetName"] = resolvedManagedTaskName,
                    ["reflectionMode"] = "managedDts",
                    ["categories"] = categories.Cast<object?>().ToList(),
                    ["properties"] = props.Cast<object?>().ToList()
                };
                if (!string.IsNullOrWhiteSpace(creationName)) result["creationName"] = creationName;
                result["typeName"] = innerObj.GetType().FullName ?? innerObj.GetType().Name;
                if (!string.IsNullOrWhiteSpace(uiTypeName)) result["uiTypeName"] = uiTypeName;
                if (usesAce) result["usesAceCodeEditor"] = true;
                if (warnings.Count > 0) result["warnings"] = warnings.Cast<object?>().ToList();
                return result;
            }

            // H-46: Data Flow component reflection via DtsPipelineComReflector for real SSIS COM RCWs (System.__ComObject).
            var wrap = DtsPipelineComReflector.TryLoadPipelineWrap(targetBand);
            var compMeta = FindManagedComponentMeta(innerObj, componentId, componentName, wrap);
            if (compMeta is null)
            {
                if (throwOnTargetNotFound)
                    throw new RequestException("NOT_FOUND", $"Target Data Flow component '{componentName ?? componentId}' was not found in ManagedDTS task '{resolvedManagedTaskName}'.");
                return null;
            }

            var compProps = new List<Dictionary<string, object?>>();
            var compUsesAce = false;
            var compUiType = DtsPipelineComReflector.ReadProperty(compMeta, "UITypeName", wrap.ComponentMetaData)?.ToString();
            if (DetectAceEditorHint(compUiType, null, null)) compUsesAce = true;
            var customCollection = DtsPipelineComReflector.ReadProperty(compMeta, "CustomPropertyCollection", wrap.ComponentMetaData) as IEnumerable;
            var order = 0;
            if (customCollection is not null)
            {
                foreach (var cp in customCollection)
                {
                    if (cp is null) continue;
                    if (compProps.Count >= ExtensionInspectHandler.MaxProperties) break;
                    var cpName = DtsPipelineComReflector.ReadProperty(cp, "Name", wrap.CustomProperty)?.ToString();
                    if (string.IsNullOrWhiteSpace(cpName)) continue;
                    var cpDesc = DtsPipelineComReflector.ReadProperty(cp, "Description", wrap.CustomProperty)?.ToString();
                    var encReq = DtsPipelineComReflector.ReadProperty(cp, "EncryptionRequired", wrap.CustomProperty) is bool er && er;
                    var exprType = DtsPipelineComReflector.ReadProperty(cp, "ExpressionType", wrap.CustomProperty)?.ToString() ?? string.Empty;
                    var typeConverterName = DtsPipelineComReflector.ReadProperty(cp, "TypeConverter", wrap.CustomProperty)?.ToString();
                    var uiEditorName = DtsPipelineComReflector.ReadProperty(cp, "UITypeEditor", wrap.CustomProperty)?.ToString();
                    var rawVal = DtsPipelineComReflector.ReadProperty(cp, "Value", wrap.CustomProperty);
                    var isSensitive = encReq || SensitiveNamePattern.IsMatch(cpName!);
                    if (DetectAceEditorHint(uiEditorName, typeConverterName, cpDesc)) compUsesAce = true;

                    var valType = rawVal?.GetType() ?? typeof(string);
                    var hasSecret = isSensitive && rawVal is not null && !string.IsNullOrEmpty(Convert.ToString(rawVal));
                    var wireVal = isSensitive ? null : NormalizeValueForWire(rawVal, valType, TypeDescriptor.GetConverter(valType));
                    var (editorKind, codeLanguage, multiline, controlHint) = ClassifyEditor(
                        cpName!, cpDesc, valType, wireVal, false, isSensitive, null, uiEditorName);

                    var category = editorKind == "code" ? "Query & Script" : (isSensitive ? "Security" : "Custom Properties");
                    compProps.Add(BuildDescriptor(
                        name: cpName!,
                        displayName: HumanizePropertyName(cpName!),
                        category: category,
                        description: cpDesc,
                        clrType: valType.FullName ?? valType.Name,
                        editorKind: editorKind,
                        codeLanguage: codeLanguage,
                        value: wireVal,
                        readOnly: false,
                        isSensitive: isSensitive,
                        hasSecretValue: hasSecret,
                        isCustomProperty: true,
                        expressionSupported: exprType.IndexOf("Notify", StringComparison.OrdinalIgnoreCase) >= 0,
                        standardValues: null,
                        standardValuesExclusive: null,
                        multiline: multiline,
                        tab: ResolveTab(category, editorKind),
                        section: category,
                        order: order++,
                        rowSpan: editorKind == "code" ? 8 : (multiline ? 4 : 1),
                        controlHint: controlHint));
                }
            }

            var compCats = CollectCategories(compProps);
            var compResult = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["status"] = "succeeded",
                ["targetKind"] = "component",
                ["targetName"] = componentName,
                ["reflectionMode"] = "managedDts",
                ["categories"] = compCats.Cast<object?>().ToList(),
                ["properties"] = compProps.Cast<object?>().ToList()
            };
            var classId = DtsPipelineComReflector.ReadProperty(compMeta, "ComponentClassID", wrap.ComponentMetaData)?.ToString();
            if (!string.IsNullOrWhiteSpace(classId)) compResult["creationName"] = classId;
            if (!string.IsNullOrWhiteSpace(compUiType)) compResult["uiTypeName"] = compUiType;
            if (compUsesAce) compResult["usesAceCodeEditor"] = true;
            return compResult;
        }
        catch (RequestException)
        {
            throw;
        }
        catch (Exception ex)
        {
            warnings.Add("ManagedDTS runtime reflection unavailable for this extension; fell back to XML reflection (" + ex.GetType().Name + ").");
            return null;
        }
        finally
        {
            ManagedDtsPackageLoader.ReleasePackageResources(pkg);
        }
    }

    private static Dictionary<string, object?>? TryApplyWithManagedDts(
        RuntimeAssemblyLoader runtimeLoader,
        string packageXml,
        string? packagePassword,
        string targetBand,
        string targetKind,
        string? taskId,
        string? taskRefId,
        string taskName,
        string? componentId,
        string? componentName,
        IReadOnlyList<ExtensionPropertyUpdate> updates,
        RemoteHostPolicyOptions remotePolicy)
    {
        Assembly managedDts;
        try
        {
            managedDts = runtimeLoader.LoadBand(targetBand);
        }
        catch
        {
            return null;
        }

        var packageLoaded = false;
        var allSecrets = updates
            .Where(u => u.IsSensitive || SensitiveNamePattern.IsMatch(u.Name))
            .Select(u => u.Value?.ToString())
            .Where(s => !string.IsNullOrEmpty(s))
            .Select(s => s!)
            .ToList();
        if (!string.IsNullOrEmpty(packagePassword)) allSecrets.Add(packagePassword!);

        object? pkg = null;
        try
        {
            var app = runtimeLoader.CreateInstance(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
            using var appDisposable = app as IDisposable;

            var eventsInterface = managedDts.GetType("Microsoft.SqlServer.Dts.Runtime.IDTSEvents", throwOnError: false, ignoreCase: false)
                ?? managedDts.GetType("MockDts.IDTSEvents", throwOnError: false, ignoreCase: false);
            var collector = new ValidationEventsCollector(isCancelled: () => false, secretsToScrub: allSecrets);
            var eventsProxy = eventsInterface is not null && eventsInterface.IsInterface
                ? ValidationAdapterEmitter.CreateProxy(eventsInterface, collector)
                : null;

            // H-46: Route XML package loading through ManagedDtsPackageLoader.TryLoadFromXml so
            // Application.TaskInfos/ConnectionInfos cache warming runs before Package.LoadFromXML.
            pkg = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, packageXml, packagePassword, eventsProxy);
            if (pkg is null) return null;
            packageLoaded = true;

            // P0-06: Enforce remote host policy on decrypted ManagedDTS package before mutating or validating tasks/components.
            RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(pkg, remotePolicy);

            var taskHost = FindManagedTaskHost(pkg, taskId, taskRefId, taskName);
            if (taskHost is null)
            {
                return MakeManagedApplyFailure(
                    new List<Dictionary<string, object?>> { MakeDiag("NOT_FOUND", "error", $"Target task '{taskName}' was not found in ManagedDTS package.") },
                    "Target task was not found in ManagedDTS package.");
            }

            var innerObj = taskHost.GetType().GetProperty("InnerObject")?.GetValue(taskHost);
            if (innerObj is null)
            {
                return MakeManagedApplyFailure(
                    new List<Dictionary<string, object?>> { MakeDiag("SSIS_RUNTIME_ERROR", "error", $"Target task '{taskName}' has no ManagedDTS InnerObject.") },
                    "Target task has no ManagedDTS InnerObject.");
            }

            List<Dictionary<string, object?>> diagnostics;
            int changedCount;

            if (targetKind == "task")
            {
                diagnostics = ApplyUpdatesToClrObject(innerObj, updates, out changedCount);
                // P0-06: Re-validate the mutated package against remote host policy BEFORE calling Validate() / SaveToXML().
                RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(pkg, remotePolicy);
                if (!diagnostics.Any(d => string.Equals((string?)d["severity"], "error", StringComparison.Ordinal)))
                {
                    ValidateManagedTaskHost(pkg, taskHost, eventsProxy, collector, diagnostics, allSecrets);
                }
            }
            else
            {
                // H-46: Use DtsPipelineComReflector for real SSIS COM RCWs (System.__ComObject).
                var wrap = DtsPipelineComReflector.TryLoadPipelineWrap(targetBand);
                var compMeta = FindManagedComponentMeta(innerObj, componentId, componentName ?? string.Empty, wrap);
                if (compMeta is null)
                {
                    return MakeManagedApplyFailure(
                        new List<Dictionary<string, object?>> { MakeDiag("NOT_FOUND", "error", $"Target Data Flow component '{componentName ?? componentId}' was not found in ManagedDTS pipeline.") },
                        "Target Data Flow component was not found in ManagedDTS pipeline.");
                }
                object? designTime;
                try
                {
                    designTime = DtsPipelineComReflector.InvokeMethod(compMeta, "Instantiate", Type.EmptyTypes, null, wrap.ComponentMetaData);
                }
                catch
                {
                    designTime = null;
                }
                if (designTime is null)
                {
                    return MakeManagedApplyFailure(
                        new List<Dictionary<string, object?>> { MakeDiag("SSIS_RUNTIME_ERROR", "error", "Could not instantiate ManagedDTS design-time component wrapper.") },
                        "Could not instantiate ManagedDTS design-time component wrapper.");
                }
                var isComWrapper = designTime.GetType().IsCOMObject;
                if (!isComWrapper
                    && DtsPipelineComReflector.FindMethod(designTime, "SetComponentProperty", new[] { typeof(string), typeof(object) }, wrap.ManagedComponentWrapper) is null)
                {
                    return MakeManagedApplyFailure(
                        new List<Dictionary<string, object?>> { MakeDiag("SSIS_RUNTIME_ERROR", "error", "Design-time component wrapper does not expose SetComponentProperty.") },
                        "Design-time component wrapper does not expose SetComponentProperty.");
                }

                // Include values for any EncryptionRequired component properties in the scrub list.
                var encryptedPropNames = CollectEncryptionRequiredPropertyNames(compMeta, wrap);
                var componentSecrets = new List<string>(allSecrets);
                foreach (var upd in updates)
                {
                    if ((upd.IsSensitive || SensitiveNamePattern.IsMatch(upd.Name) || encryptedPropNames.Contains(upd.Name))
                        && upd.Value is not null)
                    {
                        var text = Convert.ToString(upd.Value, CultureInfo.InvariantCulture);
                        if (!string.IsNullOrEmpty(text)) componentSecrets.Add(text!);
                    }
                }

                diagnostics = new List<Dictionary<string, object?>>();
                changedCount = 0;
                foreach (var upd in updates)
                {
                    try
                    {
                        DtsPipelineComReflector.InvokeMethod(
                            designTime,
                            "SetComponentProperty",
                            new[] { typeof(string), typeof(object) },
                            new object?[] { upd.Name, upd.Value },
                            wrap.ManagedComponentWrapper);
                        changedCount++;
                    }
                    catch (Exception ex)
                    {
                        var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
                        diagnostics.Add(MakeDiag("EXT_COMPONENT_SET_FAILED", "error", ScrubSecrets(inner.Message, componentSecrets), upd.Name));
                    }
                }

                // P0-06: Re-validate the mutated package against remote host policy BEFORE calling Validate() / SaveToXML().
                RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(pkg, remotePolicy);

                if (!diagnostics.Any(d => string.Equals((string?)d["severity"], "error", StringComparison.Ordinal)))
                {
                    ValidateManagedComponent(designTime, diagnostics, componentSecrets, wrap);
                }
            }

            AppendCollectedEvents(collector, diagnostics);

            var hasError = diagnostics.Any(d => string.Equals((string?)d["severity"], "error", StringComparison.Ordinal));
            string? updatedXml = null;
            if (!hasError && changedCount > 0)
            {
                var saveMethod = eventsInterface is not null
                    ? pkg.GetType().GetMethod("SaveToXML", new[] { typeof(string).MakeByRefType(), eventsInterface })
                    : null;
                if (saveMethod is not null)
                {
                    var saveArgs = new object?[] { string.Empty, eventsProxy };
                    saveMethod.Invoke(pkg, saveArgs);
                    updatedXml = saveArgs[0] as string;
                }
            }

            var res = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = !hasError,
                ["status"] = hasError ? "failed" : "succeeded",
                ["changed"] = !hasError && changedCount > 0,
                ["changedCount"] = hasError ? 0L : (long)changedCount,
                ["validationOk"] = !hasError,
                ["diagnostics"] = diagnostics.Cast<object?>().ToList(),
                ["message"] = hasError
                    ? "One or more property updates failed validation in ManagedDTS."
                    : $"Applied {changedCount} property update{(changedCount == 1 ? "" : "s")} via ManagedDTS."
            };
            if (!string.IsNullOrEmpty(updatedXml)) res["updatedXml"] = updatedXml;
            return res;
        }
        catch (RequestException)
        {
            throw;
        }
        catch (Exception ex)
        {
            // Never silently fall back to raw XML mutation after ManagedDTS loaded the package
            // or when the package is encrypted (prevents plaintext secret fallback).
            if (packageLoaded || IsEncryptedPackageXml(packageXml))
            {
                var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
                var scrubbed = ScrubSecrets(inner.Message, allSecrets);
                return MakeManagedApplyFailure(
                    new List<Dictionary<string, object?>> { MakeDiag("EXT_MANAGED_APPLY_FAILED", "error", scrubbed) },
                    "ManagedDTS apply failed: " + scrubbed);
            }
            return null;
        }
        finally
        {
            ManagedDtsPackageLoader.ReleasePackageResources(pkg);
        }
    }

    private static Dictionary<string, object?> MakeManagedApplyFailure(
        List<Dictionary<string, object?>> diagnostics,
        string message)
    {
        return new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = false,
            ["status"] = "failed",
            ["changed"] = false,
            ["changedCount"] = 0L,
            ["validationOk"] = false,
            ["diagnostics"] = diagnostics.Cast<object?>().ToList(),
            ["message"] = message
        };
    }

    private static HashSet<string> CollectEncryptionRequiredPropertyNames(
        object compMeta,
        DtsPipelineComReflector.PipelineWrapInterfaces? wrap = null)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var customProps = DtsPipelineComReflector.ReadProperty(compMeta, "CustomPropertyCollection", wrap?.ComponentMetaData) as IEnumerable;
        if (customProps is null) return names;
        foreach (var cp in customProps)
        {
            if (cp is null) continue;
            var encrypted = (DtsPipelineComReflector.ReadProperty(cp, "EncryptionRequired", wrap?.CustomProperty) as bool?) ?? false;
            var name = DtsPipelineComReflector.ReadProperty(cp, "Name", wrap?.CustomProperty)?.ToString();
            if (encrypted && !string.IsNullOrEmpty(name)) names.Add(name!);
        }
        return names;
    }

    private static void ValidateManagedTaskHost(
        object pkg,
        object taskHost,
        object? eventsProxy,
        ValidationEventsCollector collector,
        List<Dictionary<string, object?>> diagnostics,
        IReadOnlyList<string> secrets)
    {
        try
        {
            var connections = pkg.GetType().GetProperty("Connections")?.GetValue(pkg);
            var variables = pkg.GetType().GetProperty("Variables")?.GetValue(pkg);
            var taskType = taskHost.GetType();

            MethodInfo? validateMethod = taskType.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                .FirstOrDefault(m => m.Name == "Validate" && m.GetParameters().Length == 4);
            object? statusObj = null;
            if (validateMethod is not null)
            {
                statusObj = validateMethod.Invoke(taskHost, new[] { connections, variables, eventsProxy, null });
            }
            else
            {
                var oneArg = taskType.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                    .FirstOrDefault(m => m.Name == "Validate" && m.GetParameters().Length == 1);
                if (oneArg is not null)
                {
                    statusObj = oneArg.Invoke(taskHost, new[] { eventsProxy });
                }
                else
                {
                    var zeroArg = taskType.GetMethod("Validate", Type.EmptyTypes);
                    if (zeroArg is not null) statusObj = zeroArg.Invoke(taskHost, null);
                }
            }

            var statusText = statusObj?.ToString() ?? string.Empty;
            var failed = string.Equals(statusText, "Failure", StringComparison.OrdinalIgnoreCase)
                || string.Equals(statusText, "1", StringComparison.Ordinal);
            if (failed && collector.Snapshot().ErrorCount == 0)
            {
                diagnostics.Add(MakeDiag("EXT_TASK_VALIDATION_FAILED", "error", "TaskHost.Validate() reported validation failure."));
            }
        }
        catch (Exception ex)
        {
            var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
            diagnostics.Add(MakeDiag("EXT_TASK_VALIDATION_FAILED", "error", ScrubSecrets(inner.Message, secrets)));
        }
    }

    private static void ValidateManagedComponent(
        object designTime,
        List<Dictionary<string, object?>> diagnostics,
        IReadOnlyList<string> secrets,
        DtsPipelineComReflector.PipelineWrapInterfaces? wrap = null)
    {
        var wrapperIf = wrap?.ManagedComponentWrapper;
        var isCom = designTime.GetType().IsCOMObject;
        var acquired = false;
        try
        {
            if (isCom || DtsPipelineComReflector.FindMethod(designTime, "AcquireConnections", new[] { typeof(object) }, wrapperIf) is not null)
            {
                DtsPipelineComReflector.InvokeMethod(designTime, "AcquireConnections", new[] { typeof(object) }, new object?[] { null }, wrapperIf);
                acquired = true;
            }
            if (isCom || DtsPipelineComReflector.FindMethod(designTime, "ReinitializeMetaData", Type.EmptyTypes, wrapperIf) is not null)
            {
                DtsPipelineComReflector.InvokeMethod(designTime, "ReinitializeMetaData", Type.EmptyTypes, null, wrapperIf);
            }
            if (isCom || DtsPipelineComReflector.FindMethod(designTime, "Validate", Type.EmptyTypes, wrapperIf) is not null)
            {
                var statusObj = DtsPipelineComReflector.InvokeMethod(designTime, "Validate", Type.EmptyTypes, null, wrapperIf);
                var statusText = statusObj?.ToString() ?? string.Empty;
                var isValid = statusObj is null
                    || string.Equals(statusText, "VS_ISVALID", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(statusText, "0", StringComparison.Ordinal);
                if (!isValid)
                {
                    diagnostics.Add(MakeDiag(
                        "EXT_COMPONENT_VALIDATION_FAILED",
                        "error",
                        $"Component Validate() returned {statusText}."));
                }
            }
        }
        catch (Exception ex)
        {
            var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
            diagnostics.Add(MakeDiag("EXT_COMPONENT_VALIDATION_FAILED", "error", ScrubSecrets(inner.Message, secrets)));
        }
        finally
        {
            if (acquired && (isCom || DtsPipelineComReflector.FindMethod(designTime, "ReleaseConnections", Type.EmptyTypes, wrapperIf) is not null))
            {
                try { DtsPipelineComReflector.InvokeMethod(designTime, "ReleaseConnections", Type.EmptyTypes, null, wrapperIf); } catch { /* ignore release cleanup errors */ }
            }
        }
    }

    private static void AppendCollectedEvents(
        ValidationEventsCollector collector,
        List<Dictionary<string, object?>> diagnostics)
    {
        var snap = collector.Snapshot();
        foreach (var item in snap.Items)
        {
            diagnostics.Add(MakeDiag(item.Code, item.Severity, item.Message));
        }
    }

    private static object? FindManagedTaskHost(object container, string? taskId, string? taskRefId, string? taskName)
    {
        var executables = container.GetType().GetProperty("Executables")?.GetValue(container) as IEnumerable;
        if (executables is null) return null;
        foreach (var exec in executables)
        {
            var t = exec.GetType();
            var id = t.GetProperty("ID")?.GetValue(exec)?.ToString();
            var name = t.GetProperty("Name")?.GetValue(exec)?.ToString();
            var refId = t.GetProperty("RefId")?.GetValue(exec)?.ToString()
                ?? t.GetProperty("refId")?.GetValue(exec)?.ToString()
                ?? t.GetMethod("GetPackagePath", Type.EmptyTypes)?.Invoke(exec, null)?.ToString();
            var matched = (!string.IsNullOrEmpty(taskId) && string.Equals(id, taskId, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrEmpty(taskRefId) && string.Equals(refId, taskRefId, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrEmpty(taskName) && string.Equals(name, taskName, StringComparison.OrdinalIgnoreCase));
            if (matched && t.GetProperty("InnerObject") is not null)
                return exec;
            var nested = FindManagedTaskHost(exec, taskId, taskRefId, taskName);
            if (nested is not null) return nested;
        }
        return null;
    }

    private static object? FindManagedComponentMeta(
        object mainPipe,
        string? componentId,
        string componentName,
        DtsPipelineComReflector.PipelineWrapInterfaces? wrap = null)
    {
        var collection = DtsPipelineComReflector.ReadProperty(mainPipe, "ComponentMetaDataCollection", wrap?.MainPipe) as IEnumerable;
        if (collection is null) return null;
        foreach (var comp in collection)
        {
            if (comp is null) continue;
            var id = DtsPipelineComReflector.ReadProperty(comp, "IdentificationString", wrap?.ComponentMetaData)?.ToString();
            var numId = DtsPipelineComReflector.ReadProperty(comp, "ID", wrap?.ComponentMetaData)?.ToString();
            var name = DtsPipelineComReflector.ReadProperty(comp, "Name", wrap?.ComponentMetaData)?.ToString();
            if ((!string.IsNullOrEmpty(componentId) && (string.Equals(id, componentId, StringComparison.OrdinalIgnoreCase) || string.Equals(numId, componentId, StringComparison.OrdinalIgnoreCase)))
                || (!string.IsNullOrEmpty(componentName) && string.Equals(name, componentName, StringComparison.OrdinalIgnoreCase)))
            {
                return comp;
            }
        }
        return null;
    }

    private static void ExtractTaskXmlProperties(XmlElement execNode, List<Dictionary<string, object?>> properties, ref bool usesAce)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var order = 0;

        // 1. Standard executable attributes (ObjectName, Description, Disabled, DelayValidation, IsolationLevel).
        AddTaskAttrProperty(execNode, "ObjectName", "General", "Display name of the task.", typeof(string), false, properties, seen, ref order);
        AddTaskAttrProperty(execNode, "Description", "General", "Task description.", typeof(string), false, properties, seen, ref order);
        AddTaskAttrProperty(execNode, "Disabled", "Execution", "Disables execution of this task when true.", typeof(bool), false, properties, seen, ref order);
        AddTaskAttrProperty(execNode, "DelayValidation", "Execution", "Delays validation until runtime.", typeof(bool), false, properties, seen, ref order);

        // 2. Reflect custom XML inside <DTS:ObjectData> (custom tasks serialize their payload element + attributes/child nodes here).
        foreach (XmlNode child in execNode.ChildNodes)
        {
            if (child is not XmlElement el || !string.Equals(el.LocalName, "ObjectData", StringComparison.OrdinalIgnoreCase)) continue;
            foreach (XmlNode payload in el.ChildNodes)
            {
                if (payload is not XmlElement payloadEl) continue;
                // Attributes on the custom task root element (e.g., <CustomTaskData QueryText="..." ConnectionName="..." />).
                foreach (XmlAttribute attr in payloadEl.Attributes)
                {
                    if (properties.Count >= ExtensionInspectHandler.MaxProperties) break;
                    if (attr.Prefix == "xmlns" || attr.Name == "xmlns") continue;
                    var propName = attr.LocalName;
                    if (!seen.Add(propName)) continue;
                    AddXmlReflectedProperty(propName, attr.Value, "Custom Properties", null, false, properties, ref order, ref usesAce);
                }

                // Direct child leaf elements inside ObjectData payload (e.g., <Query>SELECT ...</Query>, <TimeoutSeconds>60</TimeoutSeconds>).
                foreach (XmlNode sub in payloadEl.ChildNodes)
                {
                    if (properties.Count >= ExtensionInspectHandler.MaxProperties) break;
                    if (sub is not XmlElement subEl) continue;
                    if (subEl.ChildNodes.OfType<XmlElement>().Any()) continue;
                    var propName = subEl.LocalName;
                    if (!seen.Add(propName)) continue;
                    var desc = subEl.GetAttribute("description");
                    var sensitiveAttr = string.Equals(subEl.GetAttribute("sensitive"), "true", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(subEl.GetAttribute("sensitive"), "1", StringComparison.OrdinalIgnoreCase);
                    AddXmlReflectedProperty(propName, subEl.InnerText, "Custom Properties", string.IsNullOrWhiteSpace(desc) ? null : desc, sensitiveAttr, properties, ref order, ref usesAce);
                }
            }
        }
    }

    private static void ExtractComponentXmlProperties(XmlElement compNode, List<Dictionary<string, object?>> properties, ref bool usesAce)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var order = 0;

        var compName = compNode.GetAttribute("name");
        if (!string.IsNullOrEmpty(compName) && seen.Add("Name"))
        {
            properties.Add(BuildDescriptor(
                name: "Name", displayName: "Name", category: "General", description: "Component display name.",
                clrType: "System.String", editorKind: "text", codeLanguage: null, value: compName,
                readOnly: false, isSensitive: false, hasSecretValue: false, isCustomProperty: false,
                expressionSupported: false, standardValues: null, standardValuesExclusive: null, multiline: false,
                tab: "General", section: "General", order: order++, rowSpan: 1, controlHint: null));
        }

        foreach (XmlNode child in compNode.ChildNodes)
        {
            if (child is not XmlElement el || !string.Equals(el.LocalName, "properties", StringComparison.OrdinalIgnoreCase)) continue;
            foreach (XmlNode propNode in el.ChildNodes)
            {
                if (properties.Count >= ExtensionInspectHandler.MaxProperties) break;
                if (propNode is not XmlElement propEl || !string.Equals(propEl.LocalName, "property", StringComparison.OrdinalIgnoreCase)) continue;
                var propName = propEl.GetAttribute("name");
                if (string.IsNullOrWhiteSpace(propName) || !seen.Add(propName)) continue;
                var desc = propEl.GetAttribute("description");
                var dataType = propEl.GetAttribute("dataType");
                var uiEditor = propEl.GetAttribute("UITypeEditor");
                var typeConv = propEl.GetAttribute("typeConverter");
                var exprType = propEl.GetAttribute("expressionType");
                var encReq = string.Equals(propEl.GetAttribute("encryptionRequired"), "true", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(propEl.GetAttribute("state"), "CDATA", StringComparison.OrdinalIgnoreCase) && SensitiveNamePattern.IsMatch(propName);

                if (DetectAceEditorHint(uiEditor, typeConv, desc)) usesAce = true;
                var clrType = MapXmlDataType(dataType);
                var rawText = propEl.InnerText;
                var isSensitive = encReq || SensitiveNamePattern.IsMatch(propName);
                var parsedValue = isSensitive ? null : ParseScalarValue(rawText, clrType);
                var (editorKind, codeLanguage, multiline, controlHint) = ClassifyEditor(
                    propName, desc, clrType, parsedValue, false, isSensitive, null, uiEditor);

                var category = editorKind == "code" ? "Query & Script" : (isSensitive ? "Security" : "Custom Properties");
                properties.Add(BuildDescriptor(
                    name: propName,
                    displayName: HumanizePropertyName(propName),
                    category: category,
                    description: string.IsNullOrWhiteSpace(desc) ? null : desc,
                    clrType: clrType.FullName ?? clrType.Name,
                    editorKind: editorKind,
                    codeLanguage: codeLanguage,
                    value: parsedValue,
                    readOnly: false,
                    isSensitive: isSensitive,
                    hasSecretValue: isSensitive && !string.IsNullOrEmpty(rawText),
                    isCustomProperty: true,
                    expressionSupported: string.Equals(exprType, "Notify", StringComparison.OrdinalIgnoreCase),
                    standardValues: null,
                    standardValuesExclusive: null,
                    multiline: multiline,
                    tab: ResolveTab(category, editorKind),
                    section: category,
                    order: order++,
                    rowSpan: editorKind == "code" ? 8 : (multiline ? 4 : 1),
                    controlHint: controlHint));
            }
        }
    }

    private static void ApplyTaskXmlUpdates(
        XmlDocument doc,
        XmlElement execNode,
        IReadOnlyList<ExtensionPropertyUpdate> updates,
        List<Dictionary<string, object?>> diagnostics,
        ref int changedCount)
    {
        var standardAttrs = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "ObjectName", "Description", "Disabled", "DelayValidation"
        };

        foreach (var upd in updates)
        {
            if (standardAttrs.Contains(upd.Name))
            {
                var strVal = FormatValueForXml(upd.Value);
                SetDtsAttr(doc, execNode, upd.Name, strVal);
                changedCount++;
                continue;
            }

            var applied = false;
            foreach (XmlNode child in execNode.ChildNodes)
            {
                if (child is not XmlElement el || !string.Equals(el.LocalName, "ObjectData", StringComparison.OrdinalIgnoreCase)) continue;
                foreach (XmlNode payload in el.ChildNodes)
                {
                    if (payload is not XmlElement payloadEl) continue;
                    var existingAttr = payloadEl.Attributes.Cast<XmlAttribute>()
                        .FirstOrDefault(a => string.Equals(a.LocalName, upd.Name, StringComparison.OrdinalIgnoreCase));
                    if (existingAttr is not null)
                    {
                        existingAttr.Value = FormatValueForXml(upd.Value);
                        applied = true;
                        changedCount++;
                        break;
                    }
                    var existingChild = payloadEl.ChildNodes.OfType<XmlElement>()
                        .FirstOrDefault(e => string.Equals(e.LocalName, upd.Name, StringComparison.OrdinalIgnoreCase));
                    if (existingChild is not null)
                    {
                        if (existingChild.ChildNodes.OfType<XmlElement>().Any())
                        {
                            diagnostics.Add(MakeDiag(
                                "EXT_PROP_COMPLEX_ELEMENT",
                                "error",
                                $"Property '{upd.Name}' contains nested XML elements and cannot be overwritten as scalar text.",
                                upd.Name));
                            applied = true;
                            break;
                        }
                        existingChild.InnerText = FormatValueForXml(upd.Value);
                        applied = true;
                        changedCount++;
                        break;
                    }
                }
                if (applied) break;
            }

            if (!applied)
            {
                diagnostics.Add(MakeDiag("EXT_PROP_NOT_FOUND", "error", $"Property '{upd.Name}' was not found on target task.", upd.Name));
            }
        }
    }

    private static void ApplyComponentXmlUpdates(
        XmlDocument doc,
        XmlElement compNode,
        IReadOnlyList<ExtensionPropertyUpdate> updates,
        List<Dictionary<string, object?>> diagnostics,
        ref int changedCount)
    {
        foreach (var upd in updates)
        {
            if (string.Equals(upd.Name, "Name", StringComparison.OrdinalIgnoreCase))
            {
                compNode.SetAttribute("name", FormatValueForXml(upd.Value));
                changedCount++;
                continue;
            }

            var applied = false;
            foreach (XmlNode child in compNode.ChildNodes)
            {
                if (child is not XmlElement el || !string.Equals(el.LocalName, "properties", StringComparison.OrdinalIgnoreCase)) continue;
                var propEl = el.ChildNodes.OfType<XmlElement>()
                    .FirstOrDefault(p => string.Equals(p.LocalName, "property", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(p.GetAttribute("name"), upd.Name, StringComparison.OrdinalIgnoreCase));
                if (propEl is not null)
                {
                    propEl.InnerText = FormatValueForXml(upd.Value);
                    applied = true;
                    changedCount++;
                    break;
                }
            }

            if (!applied)
            {
                diagnostics.Add(MakeDiag("EXT_PROP_NOT_FOUND", "error", $"Property '{upd.Name}' was not found on target component.", upd.Name));
            }
        }
    }

    private static void AddTaskAttrProperty(
        XmlElement execNode,
        string attrName,
        string category,
        string description,
        Type clrType,
        bool isReadOnly,
        List<Dictionary<string, object?>> properties,
        HashSet<string> seen,
        ref int order)
    {
        var raw = GetDtsAttr(execNode, attrName);
        if (raw is null && attrName != "Description") return;
        if (!seen.Add(attrName)) return;
        var parsed = ParseScalarValue(raw ?? string.Empty, clrType);
        var (editorKind, codeLanguage, multiline, controlHint) = ClassifyEditor(attrName, description, clrType, parsed, isReadOnly, false, null, null);
        properties.Add(BuildDescriptor(
            name: attrName,
            displayName: HumanizePropertyName(attrName),
            category: category,
            description: description,
            clrType: clrType.FullName ?? clrType.Name,
            editorKind: editorKind,
            codeLanguage: codeLanguage,
            value: parsed,
            readOnly: isReadOnly,
            isSensitive: false,
            hasSecretValue: false,
            isCustomProperty: false,
            expressionSupported: !isReadOnly,
            standardValues: null,
            standardValuesExclusive: null,
            multiline: multiline,
            tab: ResolveTab(category, editorKind),
            section: category,
            order: order++,
            rowSpan: 1,
            controlHint: controlHint));
    }

    private static void AddXmlReflectedProperty(
        string propName,
        string rawValue,
        string defaultCategory,
        string? description,
        bool explicitSensitive,
        List<Dictionary<string, object?>> properties,
        ref int order,
        ref bool usesAce)
    {
        var isSensitive = explicitSensitive || SensitiveNamePattern.IsMatch(propName);
        var clrType = InferClrTypeFromValue(rawValue, propName);
        var parsed = isSensitive ? null : ParseScalarValue(rawValue, clrType);
        var (editorKind, codeLanguage, multiline, controlHint) = ClassifyEditor(propName, description, clrType, parsed, false, isSensitive, null, null);
        if (editorKind == "code" && (rawValue.Contains("\n") || propName.IndexOf("Query", StringComparison.OrdinalIgnoreCase) >= 0 || propName.IndexOf("Script", StringComparison.OrdinalIgnoreCase) >= 0))
            usesAce = usesAce || DetectAceEditorHint(null, propName, description);
        var category = editorKind == "code" ? "Query & Script" : (isSensitive ? "Security" : defaultCategory);
        properties.Add(BuildDescriptor(
            name: propName,
            displayName: HumanizePropertyName(propName),
            category: category,
            description: description,
            clrType: clrType.FullName ?? clrType.Name,
            editorKind: editorKind,
            codeLanguage: codeLanguage,
            value: parsed,
            readOnly: false,
            isSensitive: isSensitive,
            hasSecretValue: isSensitive && !string.IsNullOrEmpty(rawValue),
            isCustomProperty: true,
            expressionSupported: true,
            standardValues: null,
            standardValuesExclusive: null,
            multiline: multiline,
            tab: ResolveTab(category, editorKind),
            section: category,
            order: order++,
            rowSpan: editorKind == "code" ? 8 : (multiline ? 4 : 1),
            controlHint: controlHint));
    }

    private static (string EditorKind, string? CodeLanguage, bool Multiline, string? ControlHint) ClassifyEditor(
        string name,
        string? description,
        Type clrType,
        object? value,
        bool isReadOnly,
        bool isSensitive,
        IReadOnlyList<string>? standardValues,
        string? uiEditorTypeName)
    {
        if (isSensitive) return ("password", null, false, "PasswordBox");
        if (isReadOnly) return ("readonly", null, false, "Label");
        if (clrType == typeof(bool)) return ("boolean", null, false, "CheckBox");
        if (standardValues is not null && standardValues.Count > 0) return ("enum", null, false, "ComboBox");
        if (clrType == typeof(int) || clrType == typeof(long) || clrType == typeof(short) || clrType == typeof(double) || clrType == typeof(float) || clrType == typeof(decimal))
            return ("number", null, false, "NumericUpDown");

        var textVal = value as string ?? string.Empty;
        var hasNewlines = textVal.IndexOf('\n') >= 0 || textVal.IndexOf('\r') >= 0;
        var isAce = DetectAceEditorHint(uiEditorTypeName, name, description);
        var isCodeName = CodeNamePattern.IsMatch(name) || (!string.IsNullOrEmpty(description) && CodeNamePattern.IsMatch(description));

        if (isAce || isCodeName || (hasNewlines && (SqlKeywordPattern.IsMatch(textVal) || CSharpPattern.IsMatch(textVal) || PowerShellPattern.IsMatch(textVal))))
        {
            var lang = DetectCodeLanguage(name, description, textVal);
            return ("code", lang, true, isAce ? "Ace.CodeEditor" : "MonacoCodeEditor");
        }

        if (hasNewlines || textVal.Length > 180)
            return ("multiline", null, true, "MultilineTextBox");

        return ("text", null, false, "TextBox");
    }

    internal static string DetectCodeLanguage(string propName, string? description, string value)
    {
        var combinedMeta = propName + " " + (description ?? string.Empty);
        if (combinedMeta.IndexOf("googlesql", StringComparison.OrdinalIgnoreCase) >= 0
            || combinedMeta.IndexOf("bigquery", StringComparison.OrdinalIgnoreCase) >= 0
            || GoogleSqlPattern.IsMatch(value))
            return "googlesql";
        if (combinedMeta.IndexOf("csharp", StringComparison.OrdinalIgnoreCase) >= 0
            || combinedMeta.IndexOf("c#", StringComparison.OrdinalIgnoreCase) >= 0
            || CSharpPattern.IsMatch(value))
            return "csharp";
        if (combinedMeta.IndexOf("powershell", StringComparison.OrdinalIgnoreCase) >= 0
            || PowerShellPattern.IsMatch(value))
            return "powershell";
        if (combinedMeta.IndexOf("json", StringComparison.OrdinalIgnoreCase) >= 0
            || (value.TrimStart().StartsWith("{", StringComparison.Ordinal) && value.TrimEnd().EndsWith("}", StringComparison.Ordinal)))
            return "json";
        if (combinedMeta.IndexOf("xml", StringComparison.OrdinalIgnoreCase) >= 0
            || (value.TrimStart().StartsWith("<", StringComparison.Ordinal) && value.TrimEnd().EndsWith(">", StringComparison.Ordinal)))
            return "xml";
        if (combinedMeta.IndexOf("expression", StringComparison.OrdinalIgnoreCase) >= 0
            || combinedMeta.IndexOf("formula", StringComparison.OrdinalIgnoreCase) >= 0)
            return "expression";
        if (combinedMeta.IndexOf("sql", StringComparison.OrdinalIgnoreCase) >= 0
            || combinedMeta.IndexOf("query", StringComparison.OrdinalIgnoreCase) >= 0
            || combinedMeta.IndexOf("command", StringComparison.OrdinalIgnoreCase) >= 0
            || SqlKeywordPattern.IsMatch(value))
            return "sql";
        return "plaintext";
    }

    private static bool DetectAceEditorHint(string? editorTypeName, string? typeOrName, string? description)
    {
        var blob = (editorTypeName ?? string.Empty) + " " + (typeOrName ?? string.Empty) + " " + (description ?? string.Empty);
        return blob.IndexOf("Ace.CodeEditor", StringComparison.OrdinalIgnoreCase) >= 0
            || blob.IndexOf("CodeEditor", StringComparison.OrdinalIgnoreCase) >= 0
            || blob.IndexOf("Scintilla", StringComparison.OrdinalIgnoreCase) >= 0
            || blob.IndexOf("MultilineStringEditor", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static string ResolveTab(string category, string editorKind)
    {
        if (editorKind == "code") return "Query & Script";
        if (string.Equals(category, "Security", StringComparison.OrdinalIgnoreCase)) return "Security";
        if (string.Equals(category, "Connection", StringComparison.OrdinalIgnoreCase)
            || string.Equals(category, "Connections", StringComparison.OrdinalIgnoreCase)) return "Connection";
        return "Properties";
    }

    private static Dictionary<string, object?> BuildDescriptor(
        string name,
        string displayName,
        string category,
        string? description,
        string clrType,
        string editorKind,
        string? codeLanguage,
        object? value,
        bool readOnly,
        bool isSensitive,
        bool hasSecretValue,
        bool isCustomProperty,
        bool expressionSupported,
        IReadOnlyList<string>? standardValues,
        bool? standardValuesExclusive,
        bool multiline,
        string tab,
        string section,
        int order,
        int rowSpan,
        string? controlHint)
    {
        var layout = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["tab"] = tab,
            ["section"] = section,
            ["order"] = (long)order,
            ["rowSpan"] = (long)rowSpan
        };
        if (!string.IsNullOrWhiteSpace(controlHint)) layout["controlHint"] = controlHint;

        var d = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["name"] = name,
            ["displayName"] = displayName,
            ["category"] = category,
            ["clrType"] = clrType,
            ["editorKind"] = editorKind,
            ["value"] = value,
            ["readOnly"] = readOnly,
            ["isSensitive"] = isSensitive,
            ["isCustomProperty"] = isCustomProperty,
            ["expressionSupported"] = expressionSupported,
            ["multiline"] = multiline,
            ["layoutHint"] = layout
        };
        if (!string.IsNullOrWhiteSpace(description)) d["description"] = description;
        if (!string.IsNullOrWhiteSpace(codeLanguage)) d["codeLanguage"] = codeLanguage;
        if (isSensitive) d["hasSecretValue"] = hasSecretValue;
        if (standardValues is not null && standardValues.Count > 0)
        {
            d["standardValues"] = standardValues.Cast<object?>().ToList();
            if (standardValuesExclusive.HasValue) d["standardValuesExclusive"] = standardValuesExclusive.Value;
        }
        return d;
    }

    private static List<string> CollectCategories(List<Dictionary<string, object?>> properties)
    {
        var cats = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var prop in properties)
        {
            var cat = prop.TryGetValue("category", out var c) ? c as string : null;
            if (!string.IsNullOrWhiteSpace(cat) && seen.Add(cat!))
                cats.Add(cat!);
        }
        return cats;
    }

    private static XmlDocument LoadXmlSecure(string xml)
    {
        try
        {
            var settings = new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                MaxCharactersInDocument = MaxXmlCharacters
            };

            // Pre-scan with a streaming XmlReader to enforce bounded XML nesting depth (prevents StackOverflowException DoS).
            using (var depthSr = new StringReader(xml))
            using (var depthReader = XmlReader.Create(depthSr, settings))
            {
                while (depthReader.Read())
                {
                    if (depthReader.Depth > MaxXmlDepth)
                        throw new RequestException("SSIS_INVALID_PACKAGE", $"Package XML exceeds maximum nesting depth ({MaxXmlDepth}).");
                }
            }

            var doc = new XmlDocument { XmlResolver = null };
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            doc.Load(reader);
            return doc;
        }
        catch (RequestException)
        {
            throw;
        }
        catch (XmlException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Package XML is malformed: " + ex.Message);
        }
    }

    private static XmlElement? FindExecutableElement(XmlDocument doc, string? taskId, string? taskRefId, string? taskName)
    {
        var nodes = doc.GetElementsByTagName("Executable", DtsNs);
        var list = nodes.Count > 0 ? nodes.Cast<XmlElement>() : doc.GetElementsByTagName("DTS:Executable").Cast<XmlElement>();
        foreach (var el in list)
        {
            var id = GetDtsAttr(el, "DTSID");
            var refId = GetDtsAttr(el, "refId");
            var name = GetDtsAttr(el, "ObjectName");
            if (!string.IsNullOrEmpty(taskId) && string.Equals(id, taskId, StringComparison.OrdinalIgnoreCase)) return el;
            if (!string.IsNullOrEmpty(taskRefId) && string.Equals(refId, taskRefId, StringComparison.OrdinalIgnoreCase)) return el;
            if (!string.IsNullOrEmpty(taskName) && string.Equals(name, taskName, StringComparison.OrdinalIgnoreCase)) return el;
        }
        return null;
    }

    private static XmlElement? FindComponentElement(XmlElement execNode, string? componentId, string? componentName)
    {
        foreach (var el in execNode.GetElementsByTagName("component").Cast<XmlElement>())
        {
            var id = el.GetAttribute("id");
            var refId = el.GetAttribute("refId");
            var name = el.GetAttribute("name");
            if (!string.IsNullOrEmpty(componentId)
                && (string.Equals(id, componentId, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(refId, componentId, StringComparison.OrdinalIgnoreCase)))
                return el;
            if (!string.IsNullOrEmpty(componentName) && string.Equals(name, componentName, StringComparison.OrdinalIgnoreCase))
                return el;
        }
        return null;
    }

    private static string? GetDtsAttr(XmlElement el, string localName)
    {
        if (el.HasAttribute(localName, DtsNs)) return el.GetAttribute(localName, DtsNs);
        if (el.HasAttribute("DTS:" + localName)) return el.GetAttribute("DTS:" + localName);
        if (el.HasAttribute(localName)) return el.GetAttribute(localName);
        return null;
    }

    private static void SetDtsAttr(XmlDocument doc, XmlElement el, string localName, string value)
    {
        if (el.HasAttribute(localName, DtsNs))
        {
            el.SetAttribute(localName, DtsNs, value);
            return;
        }
        var existingPrefix = el.GetPrefixOfNamespace(DtsNs);
        if (!string.IsNullOrEmpty(existingPrefix))
        {
            var attr = doc.CreateAttribute(existingPrefix, localName, DtsNs);
            attr.Value = value;
            el.Attributes.Append(attr);
            return;
        }
        el.SetAttribute("DTS:" + localName, DtsNs, value);
    }

    private static bool IsScalarOrConvertibleType(Type t, TypeConverter converter)
    {
        if (t == typeof(string) || t == typeof(bool) || t == typeof(int) || t == typeof(long)
            || t == typeof(short) || t == typeof(byte) || t == typeof(double) || t == typeof(float)
            || t == typeof(decimal) || t == typeof(Guid) || t == typeof(TimeSpan) || t.IsEnum)
            return true;
        return converter.CanConvertTo(typeof(string)) && converter.CanConvertFrom(typeof(string)) && t.IsValueType;
    }

    private static object? NormalizeValueForWire(object? rawValue, Type propType, TypeConverter converter)
    {
        if (rawValue is null) return null;
        if (rawValue is bool b) return b;
        if (rawValue is int i) return (long)i;
        if (rawValue is long l) return l;
        if (rawValue is short s) return (long)s;
        if (rawValue is byte by) return (long)by;
        if (rawValue is double d) return d;
        if (rawValue is float f) return (double)f;
        if (rawValue is decimal dec) return (double)dec;
        if (rawValue is string str) return str;
        if (propType.IsEnum) return rawValue.ToString();
        return converter.ConvertToInvariantString(rawValue) ?? rawValue.ToString();
    }

    private static Type MapXmlDataType(string? xmlDataType)
    {
        if (string.IsNullOrWhiteSpace(xmlDataType)) return typeof(string);
        return xmlDataType!.Trim() switch
        {
            "System.Boolean" => typeof(bool),
            "System.Int32" => typeof(int),
            "System.Int64" => typeof(long),
            "System.Double" => typeof(double),
            _ => typeof(string)
        };
    }

    private static Type InferClrTypeFromValue(string raw, string propName)
    {
        if (string.Equals(raw, "true", StringComparison.OrdinalIgnoreCase)
            || string.Equals(raw, "false", StringComparison.OrdinalIgnoreCase))
            return typeof(bool);
        if (!CodeNamePattern.IsMatch(propName) && long.TryParse(raw, out _))
            return typeof(long);
        return typeof(string);
    }

    private static object? ParseScalarValue(string raw, Type clrType)
    {
        if (clrType == typeof(bool))
            return string.Equals(raw, "true", StringComparison.OrdinalIgnoreCase) || raw == "1";
        if (clrType == typeof(int) || clrType == typeof(long))
            return long.TryParse(raw, out var lv) ? lv : 0L;
        if (clrType == typeof(double))
            return double.TryParse(raw, out var dv) ? dv : 0d;
        return raw;
    }

    private static string FormatValueForXml(object? value)
    {
        if (value is null) return string.Empty;
        if (value is bool b) return b ? "True" : "False";
        return Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture) ?? string.Empty;
    }

    private static string HumanizePropertyName(string name)
    {
        if (string.IsNullOrEmpty(name)) return name;
        var sb = new StringBuilder(name.Length + 8);
        for (var i = 0; i < name.Length; i++)
        {
            var ch = name[i];
            if (i > 0 && char.IsUpper(ch) && (char.IsLower(name[i - 1]) || (i + 1 < name.Length && char.IsLower(name[i + 1]))))
                sb.Append(' ');
            sb.Append(ch);
        }
        return sb.ToString().Replace('_', ' ');
    }

    private static Dictionary<string, object?> MakeDiag(string code, string severity, string message, string? propertyName = null)
    {
        var d = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["code"] = code,
            ["severity"] = severity,
            ["message"] = message
        };
        if (!string.IsNullOrWhiteSpace(propertyName)) d["propertyName"] = propertyName;
        return d;
    }
}
