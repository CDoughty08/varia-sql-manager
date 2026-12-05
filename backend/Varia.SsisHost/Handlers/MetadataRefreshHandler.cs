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
    public const int MaxIdChars = 1024;
    public const int MaxPasswordChars = 1024;
    public const int MaxInlineXmlBytes = 2 * 1024 * 1024;
    public const int MinTimeoutSeconds = 1;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultTimeoutSeconds = 20;

    private static readonly int MaxInlineBase64Chars = ((MaxInlineXmlBytes + 2) / 3) * 4 + 4;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader? runtimeLoader;

    public MetadataRefreshHandler(StageStore stageStore, RuntimeAssemblyLoader? runtimeLoader = null)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public async Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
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
            "timeoutSeconds");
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
        var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16) ?? "16.0";
        if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");

        var timeoutSeconds = parameters.ContainsKey("timeoutSeconds") && parameters["timeoutSeconds"] is not null
            ? (int)ParamValidation.RequireInt64(parameters, "timeoutSeconds", MinTimeoutSeconds, MaxTimeoutSeconds)
            : DefaultTimeoutSeconds;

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

            // Fail closed on UserKey or locked password-encrypted packages before invoking ManagedDTS.
            ValidatePackageEncryptionFailClosed(packageXml, packagePassword);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(context.Token);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
            var outcome = await RunBoundedRefreshAsync(
                packageXml,
                taskId,
                componentId,
                packagePassword,
                targetBand,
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
            if (hasStage) stageStore.Abort(stageId!);
        }
    }

    internal static void ValidatePackageEncryptionFailClosed(string packageXml, string? packagePassword)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = 64L * 1024 * 1024,
            IgnoreComments = true,
            IgnoreProcessingInstructions = true
        };

        string? protectionLevelRaw = null;
        var hasEncryptedData = false;
        var hasSensitiveNode = false;
        try
        {
            using var sr = new StringReader(packageXml);
            using var reader = XmlReader.Create(sr, settings);
            var rootDepth = -1;
            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element) continue;
                if (rootDepth < 0 && reader.LocalName == "Executable")
                {
                    rootDepth = reader.Depth;
                    protectionLevelRaw = reader.GetAttribute("ProtectionLevel", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:ProtectionLevel")
                        ?? reader.GetAttribute("ProtectionLevel");
                }
                else if (protectionLevelRaw is null
                    && rootDepth >= 0
                    && reader.Depth == rootDepth + 1
                    && reader.LocalName == "Property")
                {
                    var propName = reader.GetAttribute("Name", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:Name")
                        ?? reader.GetAttribute("Name");
                    if (string.Equals(propName, "ProtectionLevel", StringComparison.OrdinalIgnoreCase))
                    {
                        protectionLevelRaw = reader.ReadElementContentAsString()?.Trim();
                    }
                }

                if (reader.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
                {
                    hasEncryptedData = true;
                }
                if (reader.GetAttribute("Sensitive", "www.microsoft.com/SqlServer/Dts") == "1"
                    || reader.GetAttribute("DTS:Sensitive") == "1")
                {
                    hasSensitiveNode = true;
                }
            }
        }
        catch (XmlException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Package XML is malformed: " + ex.Message);
        }

        var prot = (protectionLevelRaw ?? string.Empty).Trim();
        // Fail closed UNCONDITIONALLY on UserKey (DPAPI) packages (1 = EncryptSensitiveWithUserKey, 4 = EncryptAllWithUserKey)
        // regardless of whether EncryptedData / Salt is present.
        if (prot == "1" || prot == "4"
            || prot.Equals("EncryptSensitiveWithUserKey", StringComparison.OrdinalIgnoreCase)
            || prot.Equals("EncryptAllWithUserKey", StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException(
                "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                "Metadata Refresh fails closed on UserKey (DPAPI) encrypted packages; never strips encryption.");
        }

        // Password-protected packages (2 = EncryptSensitiveWithPassword, 3 = EncryptAllWithPassword) OR any
        // EncryptedData / DTS:Sensitive="1" element require an unlocked password before calling ManagedDTS.
        var isPasswordProtected = prot == "2" || prot == "3"
            || prot.Equals("EncryptSensitiveWithPassword", StringComparison.OrdinalIgnoreCase)
            || prot.Equals("EncryptAllWithPassword", StringComparison.OrdinalIgnoreCase);

        if ((isPasswordProtected || hasEncryptedData || hasSensitiveNode) && string.IsNullOrEmpty(packagePassword))
        {
            throw new RequestException(
                "INVALID_PASSWORD",
                "Encrypted or sensitive package requires an unlocked password before refreshing metadata.");
        }
    }

    private async Task<HostMetadataRefreshOutcome> RunBoundedRefreshAsync(
        string packageXml,
        string taskId,
        string? componentId,
        string? packagePassword,
        string targetBand,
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

        var workTask = Task.Run(() => ExecuteReflectionRefresh(packageXml, taskId, componentId, packagePassword, targetBand, sw));
        var cancelTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var reg = token.Register(() => cancelTcs.TrySetResult(true));
        var completed = await Task.WhenAny(workTask, cancelTcs.Task).ConfigureAwait(false);
        if (completed != workTask)
        {
            _ = workTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
            throw new OperationCanceledException("Metadata refresh timed out or was cancelled.", token);
        }

        return await workTask.ConfigureAwait(false);
    }

    private HostMetadataRefreshOutcome ExecuteReflectionRefresh(
        string packageXml,
        string taskId,
        string? componentId,
        string? packagePassword,
        string targetBand,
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
        catch (BadImageFormatException ex)
        {
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "unsupported",
                elapsedMs: sw.ElapsedMilliseconds,
                message: "ManagedDTS assembly architecture mismatch: " + ex.Message,
                code: "SSIS_RUNTIME_MISSING");
        }

        try
        {
            var appType = runtimeLoader.ResolveRequiredType(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
            var app = Activator.CreateInstance(appType);
            if (app is null)
                return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "Could not instantiate ManagedDTS Application.", code: "SSIS_RUNTIME_ERROR");

            if (!string.IsNullOrEmpty(packagePassword))
            {
                appType.GetProperty("PackagePassword")?.SetValue(app, packagePassword);
            }

            // Invoke Application.LoadFromXml(string packageXml, IDTSEvents events)
            var loadMethod = FindLoadFromXmlMethod(appType);
            if (loadMethod is null)
                return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "Application.LoadFromXml was not found on runtime assembly.", code: "SSIS_RUNTIME_ERROR");

            var loadArgs = loadMethod.GetParameters().Length == 2
                ? new object?[] { packageXml, null }
                : new object?[] { packageXml };
            var package = loadMethod.Invoke(app, loadArgs);
            if (package is null)
                return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "LoadFromXml returned null package.", code: "SSIS_RUNTIME_ERROR");

            try
            {
                var taskHost = FindTaskHostRecursive(package, taskId);
                if (taskHost is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Data Flow task '{taskId}' was not found in loaded package.", code: "NOT_FOUND");

                var mainPipe = taskHost.GetType().GetProperty("InnerObject")?.GetValue(taskHost);
                if (mainPipe is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Task '{taskId}' does not expose a Data Flow MainPipe.", code: "INVALID_PARAMS");

                var compCollection = mainPipe.GetType().GetProperty("ComponentMetaDataCollection")?.GetValue(mainPipe) as IEnumerable;
                if (compCollection is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "MainPipe does not expose ComponentMetaDataCollection.", code: "SSIS_RUNTIME_ERROR");

                var targetComp = FindTargetComponent(compCollection, componentId);
                if (targetComp is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, "Target Data Flow component was not found.", code: "NOT_FOUND");

                var compName = targetComp.GetType().GetProperty("Name")?.GetValue(targetComp)?.ToString() ?? string.Empty;
                var compId = targetComp.GetType().GetProperty("IdentificationString")?.GetValue(targetComp)?.ToString()
                    ?? targetComp.GetType().GetProperty("ID")?.GetValue(targetComp)?.ToString()
                    ?? compName;

                // Instantiate -> AcquireConnections(null) -> ReinitializeMetaData() -> ReleaseConnections()
                var instantiate = targetComp.GetType().GetMethod("Instantiate", Type.EmptyTypes);
                var instance = instantiate?.Invoke(targetComp, null);
                if (instance is null)
                    return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Component '{compName}' could not be instantiated.", code: "SSIS_RUNTIME_ERROR");

                var acquired = false;
                try
                {
                    var acquireMethod = instance.GetType().GetMethod("AcquireConnections", new[] { typeof(object) });
                    if (acquireMethod is not null)
                    {
                        acquireMethod.Invoke(instance, new object?[] { null });
                        acquired = true;
                    }

                    var reinitMethod = instance.GetType().GetMethod("ReinitializeMetaData", Type.EmptyTypes);
                    if (reinitMethod is null)
                        return new HostMetadataRefreshOutcome(false, "failed", sw.ElapsedMilliseconds, $"Component '{compName}' does not expose ReinitializeMetaData().", code: "SSIS_RUNTIME_ERROR");
                    reinitMethod.Invoke(instance, null);
                }
                finally
                {
                    if (acquired)
                    {
                        var releaseMethod = instance.GetType().GetMethod("ReleaseConnections", Type.EmptyTypes);
                        try { releaseMethod?.Invoke(instance, null); } catch { }
                    }
                }

                var refreshedCols = ReadRefreshedOutputColumns(targetComp);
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
        catch (TargetInvocationException tie)
        {
            var inner = tie.InnerException ?? tie;
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "failed",
                elapsedMs: sw.ElapsedMilliseconds,
                message: inner.Message,
                code: "METADATA_REFRESH_FAILED");
        }
        catch (Exception ex)
        {
            return new HostMetadataRefreshOutcome(
                ok: false,
                status: "failed",
                elapsedMs: sw.ElapsedMilliseconds,
                message: ex.Message,
                code: "METADATA_REFRESH_FAILED");
        }
    }

    private static MethodInfo? FindLoadFromXmlMethod(Type appType)
    {
        foreach (var method in appType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (method.Name != "LoadFromXml") continue;
            var ps = method.GetParameters();
            if (ps.Length >= 1 && ps.Length <= 2 && ps[0].ParameterType == typeof(string))
                return method;
        }
        return null;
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

    private static object? FindTargetComponent(IEnumerable components, string? componentId)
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
                var inputs = comp.GetType().GetProperty("InputCollection")?.GetValue(comp) as ICollection;
                if (inputs is null || inputs.Count == 0) return comp;
            }
            return list[0];
        }

        // Strict priority passes: Pass 1 exact ID -> Pass 2 exact IdentificationString/RefId -> Pass 3 exact Name.
        foreach (var comp in list)
        {
            if (Matches(comp.GetType().GetProperty("ID")?.GetValue(comp)?.ToString(), componentId))
                return comp;
        }
        foreach (var comp in list)
        {
            var t = comp.GetType();
            var ident = t.GetProperty("IdentificationString")?.GetValue(comp)?.ToString()
                ?? t.GetProperty("RefId")?.GetValue(comp)?.ToString();
            if (Matches(ident, componentId))
                return comp;
        }
        foreach (var comp in list)
        {
            if (Matches(comp.GetType().GetProperty("Name")?.GetValue(comp)?.ToString(), componentId))
                return comp;
        }
        return null;
    }

    private static List<HostRefreshedColumn> ReadRefreshedOutputColumns(object componentMetaData)
    {
        var list = new List<HostRefreshedColumn>();
        var outputs = componentMetaData.GetType().GetProperty("OutputCollection")?.GetValue(componentMetaData) as IEnumerable;
        if (outputs is null) return list;

        foreach (var output in outputs)
        {
            if (output is null) continue;
            var isErr = output.GetType().GetProperty("IsErrorOut")?.GetValue(output) as bool? ?? false;
            if (isErr) continue;
            var cols = output.GetType().GetProperty("OutputColumnCollection")?.GetValue(output) as IEnumerable;
            if (cols is null) continue;

            foreach (var col in cols)
            {
                if (col is null) continue;
                var ct = col.GetType();
                var name = ct.GetProperty("Name")?.GetValue(col)?.ToString();
                if (string.IsNullOrWhiteSpace(name)) continue;
                var lineageId = ct.GetProperty("LineageID")?.GetValue(col)?.ToString();
                var rawDt = ct.GetProperty("DataType")?.GetValue(col)?.ToString();
                var length = TryToNullableInt(ct.GetProperty("Length")?.GetValue(col));
                var precision = TryToNullableInt(ct.GetProperty("Precision")?.GetValue(col));
                var scale = TryToNullableInt(ct.GetProperty("Scale")?.GetValue(col));
                var codePage = TryToNullableInt(ct.GetProperty("CodePage")?.GetValue(col));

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
