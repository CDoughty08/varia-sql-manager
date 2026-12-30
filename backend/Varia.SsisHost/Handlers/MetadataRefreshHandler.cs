using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

internal sealed class HostRefreshedColumn
{
    public HostRefreshedColumn(
        string name,
        string? lineageId,
        string? dataType,
        int? length,
        int? precision,
        int? scale,
        int? codePage)
    {
        Name = name;
        LineageId = lineageId;
        DataType = dataType;
        Length = length;
        Precision = precision;
        Scale = scale;
        CodePage = codePage;
    }

    public string Name { get; }
    public string? LineageId { get; }
    public string? DataType { get; }
    public int? Length { get; }
    public int? Precision { get; }
    public int? Scale { get; }
    public int? CodePage { get; }
}

internal sealed class HostMetadataRefreshOutcome
{
    public HostMetadataRefreshOutcome(
        bool ok,
        string status,
        long elapsedMs,
        string message,
        string? componentId = null,
        string? componentName = null,
        IReadOnlyList<HostRefreshedColumn>? columns = null,
        string? code = null)
    {
        Ok = ok;
        Status = status;
        ElapsedMs = elapsedMs;
        Message = message;
        ComponentId = componentId;
        ComponentName = componentName;
        Columns = columns ?? Array.Empty<HostRefreshedColumn>();
        Code = code;
    }

    public bool Ok { get; }
    public string Status { get; }
    public long ElapsedMs { get; }
    public string Message { get; }
    public string? ComponentId { get; }
    public string? ComponentName { get; }
    public IReadOnlyList<HostRefreshedColumn> Columns { get; }
    public string? Code { get; }
}

/// <summary>
/// Windows native host handler for in-memory SSIS Data Flow <c>ReinitializeMetaData</c> via runtime reflection
/// (zero compile-time <c>Microsoft.SqlServer.*</c> references, zero plaintext temp files).
/// Enforces Workspace Trust, fails closed on UserKey or locked password-encrypted packages,
/// and supports both inline base64 (≤ 2 MiB) and chunked <see cref="StageStore"/> snapshots (&gt; 2 MiB).
/// </summary>
internal sealed class MetadataRefreshHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.metadata.refresh";
    public const int MaxIdChars = 4096;
    public const int MaxPasswordChars = 1024;
    public const int MaxInlineXmlBytes = 2 * 1024 * 1024;
    public const int MinTimeoutSeconds = 1;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultTimeoutSeconds = 20;

    private static readonly int MaxInlineBase64Chars = ((MaxInlineXmlBytes + 2) / 3) * 4 + 4;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader? runtimeLoader;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public MetadataRefreshHandler(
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
            "taskId",
            "componentId",
            "stageId",
            "packageXmlBase64",
            "packagePassword",
            "targetBand",
            "timeoutSeconds",
            "allowUserKey");
        context.Token.ThrowIfCancellationRequested();

        // Defense-in-depth Workspace Trust gate inside Varia.SsisHost.
        if (!parameters.TryGetValue("trusted", out var trustedObj) || trustedObj is not bool trusted || !trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Metadata Refresh is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        var taskId = ParamValidation.RequireString(parameters, "taskId", 1, MaxIdChars).Trim();
        var componentId = ParamValidation.OptionalString(parameters, "componentId", 1, MaxIdChars)?.Trim();
        var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64)?.Trim();
        var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
        var packagePassword = ParamValidation.OptionalString(parameters, "packagePassword", 0, MaxPasswordChars);
        var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16) ?? WindowsManagedDtsLocator.ResolveDefaultBand();
        if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");

        var timeoutSeconds = parameters.ContainsKey("timeoutSeconds") && parameters["timeoutSeconds"] is not null
            ? (int)ParamValidation.RequireInt64(parameters, "timeoutSeconds", MinTimeoutSeconds, MaxTimeoutSeconds)
            : DefaultTimeoutSeconds;
        var requestedAllowUserKey = ParseOptionalAllowUserKey(parameters);

        var hasStage = !string.IsNullOrEmpty(stageId);
        var hasInline = !string.IsNullOrEmpty(packageXmlBase64);
        if (hasStage == hasInline)
            throw new RequestException("INVALID_PARAMS", "Exactly one of 'stageId' or 'packageXmlBase64' must be provided.");

        var sw = Stopwatch.StartNew();
        byte[]? inlineBytes = null;
        string packageXml;
        try
        {
            if (hasStage)
            {
                using var stream = stageStore.OpenCommittedReadOnly(stageId!);
                using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, bufferSize: 8192, leaveOpen: true);
                packageXml = reader.ReadToEnd();
            }
            else
            {
                try
                {
                    inlineBytes = Convert.FromBase64String(packageXmlBase64!);
                }
                catch (FormatException)
                {
                    throw new RequestException("INVALID_PARAMS", "Parameter 'packageXmlBase64' is not valid base64.");
                }
                if (inlineBytes.Length == 0 || inlineBytes.Length > MaxInlineXmlBytes)
                    throw new RequestException("TOO_LARGE", "Inline package XML must be between 1 byte and 2 MiB; use stage upload for larger packages.");
                packageXml = Encoding.UTF8.GetString(inlineBytes);
                if (packageXml.Length > 0 && packageXml[0] == '\uFEFF')
                    packageXml = packageXml.Substring(1);
            }

            // H3: Enforce remote-host AllowedRoots & AllowExecuteProcess before invoking ManagedDTS.
            var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
            var allowLocalUserKey = ResolveAllowLocalUserKey(requestedAllowUserKey, effectivePolicy);

            // Fail closed on UserKey (unless explicitly forwarded to local Windows host) or locked password-encrypted packages.
            ValidatePackageEncryptionFailClosed(packageXml, packagePassword, allowLocalUserKey, "refreshing metadata");
            RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(packageXml, effectivePolicy, allowEncryptedForPostLoadValidation: true);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(context.Token);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
            var outcome = await RunBoundedRefreshAsync(
                packageXml,
                taskId,
                componentId,
                packagePassword,
                targetBand,
                effectivePolicy,
                sw,
                timeoutCts.Token).ConfigureAwait(false);

            var scrubbedMessage = ScrubPassword(outcome.Message, packagePassword);
            var colList = new List<object?>(outcome.Columns.Count);
            foreach (var col in outcome.Columns)
            {
                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["name"] = col.Name
                };
                if (!string.IsNullOrEmpty(col.LineageId)) entry["lineageId"] = col.LineageId;
                if (!string.IsNullOrEmpty(col.DataType)) entry["dataType"] = col.DataType;
                if (col.Length.HasValue) entry["length"] = (long)col.Length.Value;
                if (col.Precision.HasValue) entry["precision"] = (long)col.Precision.Value;
                if (col.Scale.HasValue) entry["scale"] = (long)col.Scale.Value;
                if (col.CodePage.HasValue) entry["codePage"] = (long)col.CodePage.Value;
                colList.Add(entry);
            }

            var response = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = outcome.Ok,
                ["status"] = outcome.Status,
                ["elapsedMs"] = outcome.ElapsedMs > 0 ? outcome.ElapsedMs : sw.ElapsedMilliseconds,
                ["message"] = scrubbedMessage,
                ["columns"] = colList
            };
            if (!string.IsNullOrEmpty(outcome.ComponentId)) response["componentId"] = outcome.ComponentId;
            if (!string.IsNullOrEmpty(outcome.ComponentName)) response["componentName"] = outcome.ComponentName;
            if (!string.IsNullOrEmpty(outcome.Code)) response["code"] = outcome.Code;
            return response;
        }
        finally
        {
            if (inlineBytes is not null) SecureBuffer.Zero(inlineBytes);
            if (hasStage)
            {
                stageStore.Abort(stageId!);
                markStageAborted();
            }
        }
    }

    internal static bool ParseOptionalAllowUserKey(IReadOnlyDictionary<string, object?> parameters)
    {
        if (!parameters.TryGetValue("allowUserKey", out var raw) || raw is null)
            return false;
        if (raw is bool flag)
            return flag;
        throw new RequestException("INVALID_PARAMS", "Parameter 'allowUserKey' must be a boolean.");
    }

    internal static bool ResolveAllowLocalUserKey(bool requestedAllowUserKey, RemoteHostPolicyOptions? effectivePolicy)
    {
        if (!requestedAllowUserKey)
            return false;
        var underRemotePolicy = (effectivePolicy?.RemoteHostPolicyActive == true)
            || RemoteHostPolicyOptions.IsRemotePolicyEnvActive();
        return !underRemotePolicy;
    }

    /// <summary>
    /// Permits UserKey (DPAPI) forwarding strictly for an explicit Tier 2B RDS RemoteApp
    /// (<c>--remote-winforms-session</c>) payload delivered over a server-SID-verified Named Pipe
    /// inside the authenticated Windows AD user's own RDS session.
    /// Never callable from Tier 2A embedded stream or generic <c>RemoteHostPolicyActive</c> RPCs.
    /// </summary>
    internal static bool ResolveAllowRemoteAppUserKey(bool isRemoteAppPipeSession, bool requestedAllowUserKey) =>
        isRemoteAppPipeSession && requestedAllowUserKey;

    internal readonly struct PackageEncryptionScanResult
    {
        public PackageEncryptionScanResult(
            bool hasDeclaredProtectionLevel,
            bool anyUserKeyProtectionLevel,
            bool anyPasswordProtectionLevel,
            bool anyUnknownProtectionLevel,
            bool rootIsEncryptedData,
            bool rootIsExecutable,
            bool rootHasSalt,
            bool hasDpapiEncryptedData,
            bool hasPasswordEncryptedData,
            bool hasInlineSaltIv)
        {
            HasDeclaredProtectionLevel = hasDeclaredProtectionLevel;
            AnyUserKeyProtectionLevel = anyUserKeyProtectionLevel;
            AnyPasswordProtectionLevel = anyPasswordProtectionLevel;
            AnyUnknownProtectionLevel = anyUnknownProtectionLevel;
            RootIsEncryptedData = rootIsEncryptedData;
            RootIsExecutable = rootIsExecutable;
            RootHasSalt = rootHasSalt;
            HasDpapiEncryptedData = hasDpapiEncryptedData;
            HasPasswordEncryptedData = hasPasswordEncryptedData;
            HasInlineSaltIv = hasInlineSaltIv;
        }

        public bool HasDeclaredProtectionLevel { get; }
        public bool AnyUserKeyProtectionLevel { get; }
        public bool AnyPasswordProtectionLevel { get; }
        public bool AnyUnknownProtectionLevel { get; }
        public bool RootIsEncryptedData { get; }
        public bool RootIsExecutable { get; }
        public bool RootHasSalt { get; }
        public bool HasDpapiEncryptedData { get; }
        public bool HasPasswordEncryptedData { get; }
        public bool HasInlineSaltIv { get; }

        public bool IsPasswordProtected => AnyPasswordProtectionLevel || (RootIsEncryptedData && RootHasSalt);

        // ManagedDTS defaults an omitted ProtectionLevel on <DTS:Executable> to EncryptSensitiveWithUserKey (1).
        public bool IsDefaultOmittedUserKey =>
            !HasDeclaredProtectionLevel
            && RootIsExecutable
            && !RootIsEncryptedData
            && !HasPasswordEncryptedData
            && !HasInlineSaltIv;

        public bool IsUserKeyProtected =>
            AnyUserKeyProtectionLevel
            || (RootIsEncryptedData && !RootHasSalt)
            || IsDefaultOmittedUserKey;

        public bool IsEncryptedPackage =>
            RootIsEncryptedData
            || IsUserKeyProtected
            || IsPasswordProtected
            || AnyUnknownProtectionLevel
            || HasDpapiEncryptedData
            || HasPasswordEncryptedData
            || HasInlineSaltIv;
    }

    internal static PackageEncryptionScanResult ScanPackageEncryption(string packageXml, int maxDepth = 0)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = 64L * 1024 * 1024,
            IgnoreComments = true,
            IgnoreProcessingInstructions = true
        };

        var hasDeclaredProt = false;
        var anyUserKeyProt = false;
        var anyPasswordProt = false;
        var anyUnknownProt = false;
        var rootIsEncryptedData = false;
        var rootIsExecutable = false;
        var rootHasSalt = false;
        var hasDpapiEncryptedData = false;
        var hasPasswordEncryptedData = false;
        var hasInlineSaltIv = false;

        static void ClassifyProtectionLevel(string? raw, ref bool hasDeclared, ref bool anyUserKey, ref bool anyPassword, ref bool anyUnknown)
        {
            var t = (raw ?? string.Empty).Trim();
            if (t.Length == 0) return;
            hasDeclared = true;
            if (t == "0" || t.Equals("DontSaveSensitive", StringComparison.OrdinalIgnoreCase)
                || t == "5" || t.Equals("ServerStorage", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            if (t == "1" || t == "4"
                || t.Equals("EncryptSensitiveWithUserKey", StringComparison.OrdinalIgnoreCase)
                || t.Equals("EncryptAllWithUserKey", StringComparison.OrdinalIgnoreCase))
            {
                anyUserKey = true;
                return;
            }
            if (t == "2" || t == "3"
                || t.Equals("EncryptSensitiveWithPassword", StringComparison.OrdinalIgnoreCase)
                || t.Equals("EncryptAllWithPassword", StringComparison.OrdinalIgnoreCase))
            {
                anyPassword = true;
                return;
            }
            anyUnknown = true;
        }

        using var sr = new StringReader(packageXml);
        using var reader = XmlReader.Create(sr, settings);
        var rootSeen = false;
        var rootDepth = -1;
        var needRead = true;
        while (!reader.EOF && (!needRead || reader.Read()))
        {
            needRead = true;
            if (maxDepth > 0 && reader.Depth > maxDepth)
            {
                throw new XmlException($"Package XML exceeds maximum nesting depth ({maxDepth}).");
            }
            if (reader.NodeType != XmlNodeType.Element) continue;
            var currentDepth = reader.Depth;
            var localName = reader.LocalName;

            if (!rootSeen)
            {
                rootSeen = true;
                rootDepth = currentDepth;
                if (localName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
                {
                    rootIsEncryptedData = true;
                    var saltAttr = ReadOptionalSalt(reader);
                    rootHasSalt = !string.IsNullOrWhiteSpace(saltAttr);
                    if (rootHasSalt) hasPasswordEncryptedData = true;
                    else hasDpapiEncryptedData = true;
                }
                else if (localName == "Executable")
                {
                    rootIsExecutable = true;
                    var attrProt = (reader.GetAttribute("ProtectionLevel", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:ProtectionLevel")
                        ?? reader.GetAttribute("ProtectionLevel", "www.microsoft.com/SqlServer/SSIS")
                        ?? reader.GetAttribute("SSIS:ProtectionLevel")
                        ?? reader.GetAttribute("ProtectionLevel"))?.Trim();
                    ClassifyProtectionLevel(attrProt, ref hasDeclaredProt, ref anyUserKeyProt, ref anyPasswordProt, ref anyUnknownProt);
                }
            }
            else if (!rootIsEncryptedData
                && rootDepth >= 0
                && currentDepth == rootDepth + 1
                && localName == "Property")
            {
                var propName = reader.GetAttribute("Name", "www.microsoft.com/SqlServer/Dts")
                    ?? reader.GetAttribute("DTS:Name")
                    ?? reader.GetAttribute("Name");
                if (string.Equals(propName, "ProtectionLevel", StringComparison.OrdinalIgnoreCase))
                {
                    var propSalt = ReadOptionalSalt(reader);
                    var propIv = ReadOptionalIv(reader);
                    if (!string.IsNullOrWhiteSpace(propSalt) && !string.IsNullOrWhiteSpace(propIv))
                    {
                        hasInlineSaltIv = true;
                    }
                    var propProt = reader.ReadElementContentAsString()?.Trim();
                    ClassifyProtectionLevel(propProt, ref hasDeclaredProt, ref anyUserKeyProt, ref anyPasswordProt, ref anyUnknownProt);
                    // ReadElementContentAsString leaves the reader positioned on the next sibling node;
                    // do not skip over an immediately following <EncryptedData> element in compact XML!
                    needRead = false;
                    continue;
                }
            }

            if (localName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
            {
                var salt = ReadOptionalSalt(reader);
                if (string.IsNullOrWhiteSpace(salt))
                    hasDpapiEncryptedData = true;
                else
                    hasPasswordEncryptedData = true;
            }

            var elemSalt = ReadOptionalSalt(reader);
            var elemIv = ReadOptionalIv(reader);
            if (!string.IsNullOrWhiteSpace(elemSalt) && !string.IsNullOrWhiteSpace(elemIv))
            {
                hasInlineSaltIv = true;
            }
        }

        return new PackageEncryptionScanResult(
            hasDeclaredProtectionLevel: hasDeclaredProt,
            anyUserKeyProtectionLevel: anyUserKeyProt,
            anyPasswordProtectionLevel: anyPasswordProt,
            anyUnknownProtectionLevel: anyUnknownProt,
            rootIsEncryptedData: rootIsEncryptedData,
            rootIsExecutable: rootIsExecutable,
            rootHasSalt: rootHasSalt,
            hasDpapiEncryptedData: hasDpapiEncryptedData,
            hasPasswordEncryptedData: hasPasswordEncryptedData,
            hasInlineSaltIv: hasInlineSaltIv);
    }

    internal static void ValidatePackageEncryptionFailClosed(
        string packageXml,
        string? packagePassword,
        bool allowLocalUserKey = false,
        string operationLabel = "refreshing metadata")
    {
        PackageEncryptionScanResult scan;
        try
        {
            scan = ScanPackageEncryption(packageXml);
        }
        catch (XmlException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Package XML is malformed: " + ex.Message);
        }

        // UserKey (DPAPI) packages (1 = EncryptSensitiveWithUserKey, 4 = EncryptAllWithUserKey, omitted default,
        // or any saltless DPAPI <EncryptedData> even if ProtectionLevel claims password mode):
        // Forward natively only on local Windows Varia.SsisHost or an explicit Tier 2B RDS RemoteApp
        // Windows user session; fail closed on Tier 2A and service-hosted remote RPCs so DPAPI encryption is never stripped.
        if (scan.IsUserKeyProtected || scan.HasDpapiEncryptedData)
        {
            if (!allowLocalUserKey)
            {
                throw new RequestException(
                    "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                    $"Cannot complete {operationLabel}: UserKey (DPAPI) encrypted packages require local Windows SSIS or Tier 2B RDS RemoteApp (Windows AD user session) on the same Windows user account; never strips encryption.");
            }
            if (!scan.IsPasswordProtected && !scan.HasPasswordEncryptedData && !scan.HasInlineSaltIv)
                return;
        }

        // Password-protected packages (2 = EncryptSensitiveWithPassword, 3 = EncryptAllWithPassword) OR any
        // actual encrypted payload (<EncryptedData> with Salt, or inline Salt+IV) require an unlocked password.
        // Bare DTS:Sensitive="1" metadata flags on unencrypted DontSaveSensitive (0) / ServerStorage (5) packages
        // without encrypted payloads do NOT require a password.
        var requiresPassword = scan.IsPasswordProtected
            || scan.HasPasswordEncryptedData
            || scan.HasInlineSaltIv;

        if (requiresPassword && string.IsNullOrEmpty(packagePassword))
        {
            throw new RequestException(
                "INVALID_PASSWORD",
                $"Encrypted or password-protected package requires an unlocked password before {operationLabel}.");
        }
    }

    private static string? ReadOptionalSalt(XmlReader reader) =>
        reader.GetAttribute("Salt", "www.microsoft.com/SqlServer/Dts")
        ?? reader.GetAttribute("DTS:Salt")
        ?? reader.GetAttribute("Salt", "www.microsoft.com/SqlServer/SSIS")
        ?? reader.GetAttribute("SSIS:Salt")
        ?? reader.GetAttribute("Salt");

    private static string? ReadOptionalIv(XmlReader reader) =>
        reader.GetAttribute("IV", "www.microsoft.com/SqlServer/Dts")
        ?? reader.GetAttribute("DTS:IV")
        ?? reader.GetAttribute("IV", "www.microsoft.com/SqlServer/SSIS")
        ?? reader.GetAttribute("SSIS:IV")
        ?? reader.GetAttribute("IV");

    private async Task<HostMetadataRefreshOutcome> RunBoundedRefreshAsync(
        string packageXml,
        string taskId,
        string? componentId,
        string? packagePassword,
        string targetBand,
        RemoteHostPolicyOptions effectivePolicy,
        Stopwatch sw,
        CancellationToken token)
    {
        if (runtimeLoader is null)
        {
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "unsupported",
                elapsedMs: sw.ElapsedMilliseconds,
                message: $"Local SSIS runtime (ManagedDTS band {targetBand}) is unavailable.",
                code: "SSIS_RUNTIME_MISSING");
        }

        var workTask = Task.Run(() => ExecuteReflectionRefresh(packageXml, taskId, componentId, packagePassword, targetBand, effectivePolicy, sw));
        var cancelTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var reg = token.Register(() => cancelTcs.TrySetResult(true));
        var completed = await Task.WhenAny(workTask, cancelTcs.Task).ConfigureAwait(false);
        if (completed != workTask)
        {
            _ = workTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
            throw new OperationCanceledException("Metadata refresh timed out or was canceled.", token);
        }

        return await workTask.ConfigureAwait(false);
    }

    private HostMetadataRefreshOutcome ExecuteReflectionRefresh(
        string packageXml,
        string taskId,
        string? componentId,
        string? packagePassword,
        string targetBand,
        RemoteHostPolicyOptions effectivePolicy,
        Stopwatch sw)
    {
        Assembly managedDts;
        try
        {
            managedDts = runtimeLoader!.LoadBand(targetBand);
        }
        catch (FileNotFoundException)
        {
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "unsupported",
                elapsedMs: sw.ElapsedMilliseconds,
                message: $"SQL Server Integration Services runtime (ManagedDTS {targetBand}) is not installed on this machine.",
                code: "SSIS_RUNTIME_MISSING");
        }
        catch (BadImageFormatException)
        {
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "unsupported",
                elapsedMs: sw.ElapsedMilliseconds,
                message: $"ManagedDTS {targetBand} architecture mismatch (expected 64-bit x64).",
                code: "SSIS_RUNTIME_MISSING");
        }

        try
        {
            var appType = runtimeLoader.ResolveRequiredType(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
            var app = Activator.CreateInstance(appType);
            if (app is null)
                return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "Could not instantiate ManagedDTS Application.", code: "SSIS_RUNTIME_ERROR");

            // Invoke Application.LoadFromXml (mocks) or Package.LoadFromXML (real ManagedDTS 15.0/16.0/17.0).
            var package = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, packageXml, packagePassword, eventsProxy: null);
            if (package is null)
                return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "ManagedDTS could not load package XML in memory.", code: "SSIS_RUNTIME_ERROR");

            // H3: Post-load / post-decrypt runtime inspection before AcquireConnections / ReinitializeMetaData!
            RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(package, effectivePolicy);

            var pipelineWrap = DtsPipelineComReflector.TryLoadPipelineWrap(targetBand);
            try
            {
                var taskHost = FindTaskHostRecursive(package, taskId);
                if (taskHost is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Data Flow task '{taskId}' was not found in loaded package.", code: "NOT_FOUND");

                var mainPipe = taskHost.GetType().GetProperty("InnerObject")?.GetValue(taskHost);
                if (mainPipe is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Task '{taskId}' does not expose a Data Flow MainPipe.", code: "INVALID_PARAMS");

                var compCollection = DtsPipelineComReflector.ReadProperty(mainPipe, "ComponentMetaDataCollection", pipelineWrap.MainPipe) as IEnumerable;
                if (compCollection is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "MainPipe does not expose ComponentMetaDataCollection.", code: "SSIS_RUNTIME_ERROR");

                var targetComp = FindTargetComponent(compCollection, componentId, pipelineWrap);
                if (targetComp is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "Target Data Flow component was not found.", code: "NOT_FOUND");

                var compName = DtsPipelineComReflector.ReadProperty(targetComp, "Name", pipelineWrap.ComponentMetaData)?.ToString() ?? string.Empty;
                var compId = DtsPipelineComReflector.ReadProperty(targetComp, "IdentificationString", pipelineWrap.ComponentMetaData)?.ToString()
                    ?? DtsPipelineComReflector.ReadProperty(targetComp, "ID", pipelineWrap.ComponentMetaData)?.ToString()
                    ?? compName;

                // Instantiate -> AcquireConnections(null) -> ReinitializeMetaData() -> ReleaseConnections()
                var instantiate = DtsPipelineComReflector.FindMethod(targetComp, "Instantiate", Type.EmptyTypes, pipelineWrap.ComponentMetaData);
                var instance = instantiate is not null
                    ? instantiate.Invoke(targetComp, null)
                    : TryInvokeComMethod(targetComp, "Instantiate", null);
                if (instance is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Component '{compName}' could not be instantiated.", code: "SSIS_RUNTIME_ERROR");

                var acquired = false;
                try
                {
                    var acquireMethod = DtsPipelineComReflector.FindMethod(instance, "AcquireConnections", new[] { typeof(object) }, pipelineWrap.ManagedComponentWrapper);
                    if (acquireMethod is not null)
                    {
                        acquireMethod.Invoke(instance, new object?[] { null });
                        acquired = true;
                    }

                    var reinitMethod = DtsPipelineComReflector.FindMethod(instance, "ReinitializeMetaData", Type.EmptyTypes, pipelineWrap.ManagedComponentWrapper);
                    if (reinitMethod is null)
                        return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Component '{compName}' does not expose ReinitializeMetaData().", code: "SSIS_RUNTIME_ERROR");
                    reinitMethod.Invoke(instance, null);
                }
                finally
                {
                    if (acquired)
                    {
                        var releaseMethod = DtsPipelineComReflector.FindMethod(instance, "ReleaseConnections", Type.EmptyTypes, pipelineWrap.ManagedComponentWrapper);
                        try { releaseMethod?.Invoke(instance, null); } catch { }
                    }
                }

                var refreshedCols = ReadRefreshedOutputColumns(targetComp, pipelineWrap);
                return new HostMetadataRefreshOutcome(
                    ok: true,
                    status: "succeeded",
                    elapsedMs: sw.ElapsedMilliseconds,
                    message: $"ReinitializeMetaData refreshed {refreshedCols.Count} column(s) on '{compName}' via ManagedDTS {targetBand}.",
                    componentId: compId,
                    componentName: compName,
                    columns: refreshedCols);
            }
            finally
            {
                if (package is IDisposable disp)
                {
                    try { disp.Dispose(); } catch { }
                }
            }
        }
        catch (RequestException)
        {
            throw;
        }
        catch (TargetInvocationException tie)
        {
            var inner = tie.InnerException ?? tie;
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "failed",
                elapsedMs: sw.ElapsedMilliseconds,
                message: DtsLoadErrorFormatter.FormatLoadFailureSummary(inner, Array.Empty<string>(), string.IsNullOrEmpty(packagePassword) ? null : new[] { packagePassword! }),
                code: "METADATA_REFRESH_FAILED");
        }
        catch (Exception ex)
        {
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "failed",
                elapsedMs: sw.ElapsedMilliseconds,
                message: DtsLoadErrorFormatter.FormatLoadFailureSummary(ex, Array.Empty<string>(), string.IsNullOrEmpty(packagePassword) ? null : new[] { packagePassword! }),
                code: "METADATA_REFRESH_FAILED");
        }
    }

    private const int MaxTraversalDepth = 32;

    private static object? FindTaskHostRecursive(object container, string taskId)
    {
        var candidates = new List<object>();
        CollectTaskHosts(container, candidates, depth: 0);

        // Strict priority passes across the entire tree so colliding names can never hijack an explicit ID or RefId:
        // Pass 1: exact ID match -> Pass 2: exact RefId/PackagePath match -> Pass 3: exact Name match.
        foreach (var candidate in candidates)
        {
            if (Matches(candidate.GetType().GetProperty("ID")?.GetValue(candidate)?.ToString(), taskId))
                return candidate;
        }
        foreach (var candidate in candidates)
        {
            var t = candidate.GetType();
            var refId = t.GetProperty("RefId")?.GetValue(candidate)?.ToString()
                ?? t.GetProperty("PackagePath")?.GetValue(candidate)?.ToString();
            if (Matches(refId, taskId))
                return candidate;
        }
        foreach (var candidate in candidates)
        {
            if (Matches(candidate.GetType().GetProperty("Name")?.GetValue(candidate)?.ToString(), taskId))
                return candidate;
        }
        return null;
    }

    private static void CollectTaskHosts(object container, List<object> results, int depth)
    {
        if (depth > MaxTraversalDepth) return;
        var containerType = container.GetType();

        if (containerType.GetProperty("Executables")?.GetValue(container) is IEnumerable executables)
        {
            foreach (var exec in executables)
            {
                if (exec is null) continue;
                if (exec.GetType().GetProperty("InnerObject") is not null)
                    results.Add(exec);
                CollectTaskHosts(exec, results, depth + 1);
            }
        }

        if (containerType.GetProperty("EventHandlers")?.GetValue(container) is IEnumerable eventHandlers)
        {
            foreach (var eh in eventHandlers)
            {
                if (eh is null) continue;
                CollectTaskHosts(eh, results, depth + 1);
            }
        }
    }

    private static object? TryInvokeComMethod(object target, string methodName, object?[]? args)
    {
        try
        {
            return target.GetType().InvokeMember(
                methodName,
                BindingFlags.InvokeMethod | BindingFlags.Public | BindingFlags.Instance,
                null,
                target,
                args);
        }
        catch
        {
            return null;
        }
    }

    private static object? FindTargetComponent(IEnumerable components, string? componentId, DtsPipelineComReflector.PipelineWrapInterfaces pipelineWrap)
    {
        var list = new List<object>();
        foreach (var comp in components)
        {
            if (comp is not null) list.Add(comp);
        }
        if (list.Count == 0) return null;

        if (string.IsNullOrEmpty(componentId))
        {
            foreach (var comp in list)
            {
                var inputs = DtsPipelineComReflector.ReadProperty(comp, "InputCollection", pipelineWrap.ComponentMetaData) as ICollection;
                if (inputs is null || inputs.Count == 0) return comp;
            }
            return list[0];
        }

        // Strict priority passes: Pass 1 exact ID -> Pass 2 exact IdentificationString/RefId -> Pass 3 exact Name.
        foreach (var comp in list)
        {
            if (Matches(DtsPipelineComReflector.ReadProperty(comp, "ID", pipelineWrap.ComponentMetaData)?.ToString(), componentId))
                return comp;
        }
        foreach (var comp in list)
        {
            var ident = DtsPipelineComReflector.ReadProperty(comp, "IdentificationString", pipelineWrap.ComponentMetaData)?.ToString()
                ?? DtsPipelineComReflector.ReadProperty(comp, "RefId", pipelineWrap.ComponentMetaData)?.ToString();
            if (Matches(ident, componentId))
                return comp;
        }
        foreach (var comp in list)
        {
            if (Matches(DtsPipelineComReflector.ReadProperty(comp, "Name", pipelineWrap.ComponentMetaData)?.ToString(), componentId))
                return comp;
        }
        return null;
    }

    private static List<HostRefreshedColumn> ReadRefreshedOutputColumns(object componentMetaData, DtsPipelineComReflector.PipelineWrapInterfaces pipelineWrap)
    {
        var list = new List<HostRefreshedColumn>();
        var outputs = DtsPipelineComReflector.ReadProperty(componentMetaData, "OutputCollection", pipelineWrap.ComponentMetaData) as IEnumerable;
        if (outputs is null) return list;

        foreach (var output in outputs)
        {
            if (output is null) continue;
            var isErr = DtsPipelineComReflector.ReadProperty(output, "IsErrorOut", pipelineWrap.Output) as bool? ?? false;
            if (isErr) continue;
            var cols = DtsPipelineComReflector.ReadProperty(output, "OutputColumnCollection", pipelineWrap.Output) as IEnumerable;
            if (cols is null) continue;

            foreach (var col in cols)
            {
                if (col is null) continue;
                var name = DtsPipelineComReflector.ReadProperty(col, "Name", pipelineWrap.OutputColumn)?.ToString();
                if (string.IsNullOrWhiteSpace(name)) continue;
                var lineageId = DtsPipelineComReflector.ReadProperty(col, "LineageID", pipelineWrap.OutputColumn)?.ToString();
                var rawDt = DtsPipelineComReflector.ReadProperty(col, "DataType", pipelineWrap.OutputColumn)?.ToString();
                var length = TryToNullableInt(DtsPipelineComReflector.ReadProperty(col, "Length", pipelineWrap.OutputColumn));
                var precision = TryToNullableInt(DtsPipelineComReflector.ReadProperty(col, "Precision", pipelineWrap.OutputColumn));
                var scale = TryToNullableInt(DtsPipelineComReflector.ReadProperty(col, "Scale", pipelineWrap.OutputColumn));
                var codePage = TryToNullableInt(DtsPipelineComReflector.ReadProperty(col, "CodePage", pipelineWrap.OutputColumn));

                list.Add(new HostRefreshedColumn(
                    name: name!,
                    lineageId: lineageId,
                    dataType: NormalizeDtsDataType(rawDt),
                    length: length > 0 ? length : null,
                    precision: precision > 0 ? precision : null,
                    scale: scale >= 0 && precision > 0 ? scale : null,
                    codePage: codePage > 0 ? codePage : null));
            }
            break;
        }
        return list;
    }

    private static string? NormalizeDtsDataType(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var s = raw!.Trim();
        if (s.StartsWith("DT_", StringComparison.OrdinalIgnoreCase))
        {
            s = s.Substring(3);
            return s.ToUpperInvariant() switch
            {
                "I2" => "i2",
                "I4" => "i4",
                "I8" => "i8",
                "UI1" => "ui1",
                "R4" => "r4",
                "R8" => "r8",
                "CY" => "cy",
                "BOOL" => "bool",
                "GUID" => "guid",
                "STR" => "str",
                "WSTR" => "wstr",
                "TEXT" => "text",
                "NTEXT" => "nText",
                "BYTES" => "bytes",
                "IMAGE" => "image",
                "NUMERIC" or "DECIMAL" => "numeric",
                "DBDATE" => "dbDate",
                "DBTIME2" => "dbTime2",
                "DBTIMESTAMP" => "dbTimeStamp",
                "DBTIMESTAMP2" => "dbTimeStamp2",
                "DBTIMESTAMPOFFSET" => "dbTimeStampOffset",
                _ => s.ToLowerInvariant()
            };
        }
        return s;
    }

    private static int? TryToNullableInt(object? value)
    {
        if (value is null) return null;
        if (value is int i) return i;
        if (value is long l && l >= int.MinValue && l <= int.MaxValue) return (int)l;
        return int.TryParse(value.ToString(), out var parsed) ? parsed : null;
    }

    private static bool Matches(string? candidate, string? target) =>
        !string.IsNullOrEmpty(candidate) && !string.IsNullOrEmpty(target)
        && string.Equals(candidate!.Trim(), target!.Trim(), StringComparison.OrdinalIgnoreCase);

    private static string ScrubPassword(string message, string? password)
    {
        var scrubbed = ConnectionTestHandler.ScrubDiagnostics(
            message,
            string.IsNullOrEmpty(password) ? Array.Empty<string>() : new[] { password! });
        return scrubbed;
    }
}
