using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

/// <summary>
/// Dynamically discovers installed 3rd-party / Feature Pack / extended SSIS Control Flow tasks,
/// Data Flow pipeline components, and Connection Managers by loading <c>Microsoft.SqlServer.ManagedDTS</c>
/// strictly at runtime (zero compile-time <c>Microsoft.SqlServer.*</c> references).
/// </summary>
internal sealed class ExtensionDiscoveryHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.extensions.list";
    public const int MaxEntriesPerCategory = 500;
    private const int MaxNameChars = 260;
    private const int MaxTypeChars = 512;
    private const int MaxDescriptionChars = 1024;

    private const string ManagedDtsApplicationTypeName = "Microsoft.SqlServer.Dts.Runtime.Application";
    private const string CoreSqlPublicKeyToken = "publickeytoken=89845dcd8080cc91";

    // Built-in Control Flow tasks already present in Varia's Control Flow Toolbox (plus internal collector/system tasks).
    private static readonly string[] BuiltInTaskTokens =
    {
        "ssis.pipeline",
        "microsoft.pipeline",
        "executesqltask",
        "scripttask",
        "expressiontask",
        "executepackagetask",
        "filesystemtask",
        "ftptask",
        "executeprocess",
        "sendmailtask",
        "replacementtask",
        "resetrowcountstask",
        "tracestartscripttask",
        "updaterowcountstask",
        "fileaccesstask",
        "cachewindowmaintainancetask",
        "generatetsqlpackagetask",
        "transferobjectstask"
    };

    // Built-in Data Flow components already present in Varia's Data Flow Toolbox (plus internal collector transforms).
    private static readonly string[] BuiltInComponentTokens =
    {
        "oledbsource",
        "flatfilesource",
        "datareadersourceadapter",
        "adonetsource",
        "derivedcolumn",
        "dtstransform.lookup",
        "microsoft.lookup",
        "conditionalsplit",
        "dataconvert",
        "dtstransform.aggregate",
        "microsoft.aggregate",
        "mergejoin",
        "dtstransform.sort",
        "microsoft.sort",
        "unionall",
        "multicast",
        "scriptcomponenthost",
        "scriptcomponent",
        "oledbdestination",
        "flatfiledestination",
        "adonetdestination",
        "datacollectortransform."
    };

    // Built-in Connection Manager types already handled natively in Varia's Connection Manager editor.
    private static readonly HashSet<string> BuiltInConnectionTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "OLEDB",
        "ADO.NET",
        "ADO",
        "FLATFILE",
        "MULTIFLATFILE",
        "FILE",
        "MULTIFILE",
        "HTTP",
        "FTP",
        "SMTP",
        "EXCEL",
        "ODBC",
        "CACHE",
        "MSOLAP100",
        "MSOLAP"
    };

    private static readonly string[] StockComPrefixes =
    {
        "SSIS.",
        "DTS.",
        "DTSAdapter.",
        "DTSTransform.",
        "TxFile",
        "MSMDPP.",
        "DataCollectorTransform."
    };

    private readonly IManagedDtsLocator locator;
    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly int maxTotalIconPayloadBytes;

    public ExtensionDiscoveryHandler(
        IManagedDtsLocator locator,
        RuntimeAssemblyLoader runtimeLoader,
        int maxTotalIconPayloadBytes = ComponentIconExtractor.MaxTotalIconPayloadBytes)
    {
        this.locator = locator ?? throw new ArgumentNullException(nameof(locator));
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.maxTotalIconPayloadBytes = Math.Max(0, maxTotalIconPayloadBytes);
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "targetBand", "includeBuiltIn");
        context.Token.ThrowIfCancellationRequested();

        var requestedBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16);
        if (requestedBand is not null && requestedBand != "15.0" && requestedBand != "16.0" && requestedBand != "17.0")
            throw new RequestException("INVALID_PARAMS", $"Unsupported SSIS target band '{requestedBand}'. Expected 15.0, 16.0, or 17.0.");

        var includeBuiltIn = false;
        if (parameters.TryGetValue("includeBuiltIn", out var rawInclude) && rawInclude is not null)
        {
            if (rawInclude is not bool b)
                throw new RequestException("INVALID_PARAMS", "Parameter 'includeBuiltIn' must be a boolean.");
            includeBuiltIn = b;
        }

        var resolvedBand = requestedBand ?? WindowsManagedDtsLocator.TryGetConfiguredDefaultBand() ?? ResolveHighestInstalledBand();
        if (resolvedBand is null)
        {
            return Task.FromResult<object>(EmptyResult(
                band: null,
                sqlVersion: null,
                installed: false,
                message: "No local SQL Server Integration Services (ManagedDTS 15.0/16.0/17.0) runtime was detected."));
        }

        Assembly managedDts;
        try
        {
            managedDts = runtimeLoader.LoadBand(resolvedBand);
        }
        catch (FileNotFoundException)
        {
            return Task.FromResult<object>(EmptyResult(
                band: resolvedBand,
                sqlVersion: SqlVersionForBand(resolvedBand),
                installed: false,
                message: $"SQL Server {SqlVersionForBand(resolvedBand)} Integration Services runtime (ManagedDTS {resolvedBand}) is not installed."));
        }
        catch (BadImageFormatException)
        {
            return Task.FromResult<object>(EmptyResult(
                band: resolvedBand,
                sqlVersion: SqlVersionForBand(resolvedBand),
                installed: false,
                message: $"ManagedDTS {resolvedBand} architecture mismatch (expected 64-bit x64)."));
        }

        context.Token.ThrowIfCancellationRequested();

        var appType = managedDts.GetType(ManagedDtsApplicationTypeName, throwOnError: false);
        if (appType is null)
            throw new RequestException("HOST_UNAVAILABLE", "Loaded ManagedDTS assembly does not expose Microsoft.SqlServer.Dts.Runtime.Application.");

        object app;
        try
        {
            app = Activator.CreateInstance(appType)
                ?? throw new RequestException("BACKEND_ERROR", "Could not instantiate ManagedDTS Application.");
        }
        catch (TargetInvocationException tie) when (tie.InnerException is not null)
        {
            throw new RequestException("BACKEND_ERROR", $"ManagedDTS Application initialization failed ({tie.InnerException.GetType().Name}).");
        }

        var truncated = false;
        var taskItems = EnumerateTasks(app, includeBuiltIn, ref truncated);
        var componentItems = EnumerateComponents(app, includeBuiltIn, ref truncated);
        var connectionItems = EnumerateConnections(app, includeBuiltIn, ref truncated);

        PopulateIcons(taskItems, componentItems, connectionItems, context.Token);

        var tasks = ToOutputList(taskItems);
        var components = ToOutputList(componentItems);
        var connections = ToOutputList(connectionItems);

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["supported"] = true,
            ["installed"] = true,
            ["band"] = resolvedBand,
            ["sqlVersion"] = SqlVersionForBand(resolvedBand),
            ["tasks"] = tasks,
            ["components"] = components,
            ["connections"] = connections,
            ["truncated"] = truncated
        };
        return Task.FromResult<object>(result);
    }

    private string? ResolveHighestInstalledBand()
    {
        var bands = locator.ProbeBands();
        // Prefer highest SQL Server version (17.0 -> 16.0 -> 15.0).
        for (var i = bands.Count - 1; i >= 0; i--)
        {
            if (bands[i].Installed) return bands[i].Band;
        }
        return null;
    }

    private readonly struct DiscoveredItem
    {
        public DiscoveredItem(bool isThirdParty, string name, object sourceInfo, Dictionary<string, object?> entry)
        {
            IsThirdParty = isThirdParty;
            Name = name;
            SourceInfo = sourceInfo;
            Entry = entry;
        }

        public bool IsThirdParty { get; }
        public string Name { get; }
        public object SourceInfo { get; }
        public Dictionary<string, object?> Entry { get; }
    }

    private void PopulateIcons(
        List<DiscoveredItem> tasks,
        List<DiscoveredItem> components,
        List<DiscoveredItem> connections,
        System.Threading.CancellationToken token)
    {
        if (maxTotalIconPayloadBytes <= 0) return;

        using var extractor = new ComponentIconExtractor();
        var budget = new IconPayloadBudget(maxTotalIconPayloadBytes);

        // Pass 1: Prioritize 3rd-party / Feature Pack extensions across all categories so they never starve behind stock items.
        ExtractPass(tasks, thirdPartyOnly: true, extractor, budget, token);
        ExtractPass(components, thirdPartyOnly: true, extractor, budget, token);
        ExtractPass(connections, thirdPartyOnly: true, extractor, budget, token);

        // Pass 2: Extract icons for remaining discovered stock/extended items within remaining response budget.
        ExtractPass(tasks, thirdPartyOnly: false, extractor, budget, token);
        ExtractPass(components, thirdPartyOnly: false, extractor, budget, token);
        ExtractPass(connections, thirdPartyOnly: false, extractor, budget, token);
    }

    private static void ExtractPass(
        List<DiscoveredItem> items,
        bool thirdPartyOnly,
        ComponentIconExtractor extractor,
        IconPayloadBudget budget,
        System.Threading.CancellationToken token)
    {
        foreach (var item in items)
        {
            token.ThrowIfCancellationRequested();
            if (item.IsThirdParty != thirdPartyOnly) continue;
            if (budget.RemainingBytes <= 0) return;

            var iconDataUrl = extractor.TryExtractDataUrl(item.SourceInfo, budget);
            if (!string.IsNullOrEmpty(iconDataUrl))
                item.Entry["iconDataUrl"] = iconDataUrl;
        }
    }

    private static List<object?> ToOutputList(List<DiscoveredItem> items)
    {
        var output = new List<object?>(items.Count);
        for (var i = 0; i < items.Count; i++)
            output.Add(items[i].Entry);
        return output;
    }

    private static List<DiscoveredItem> EnumerateTasks(object app, bool includeBuiltIn, ref bool truncated)
    {
        var items = new List<DiscoveredItem>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (ReadProperty(app, "TaskInfos") is IEnumerable infos)
        {
            foreach (var info in infos)
            {
                if (info is null) continue;
                var creationName = Truncate(ReadStringProperty(info, "CreationName"), MaxTypeChars);
                if (string.IsNullOrWhiteSpace(creationName)) continue;

                var name = Truncate(ReadStringProperty(info, "Name") ?? ReadStringProperty(info, "TaskName"), MaxNameChars);
                if (string.IsNullOrWhiteSpace(name))
                {
                    if (!includeBuiltIn) continue;
                    name = DeriveDisplayNameFromCreationName(creationName!);
                }

                if (!includeBuiltIn && IsBuiltInTask(creationName!, name!))
                    continue;

                if (!seen.Add(creationName!)) continue;

                var id = Truncate(ReadStringProperty(info, "ID"), MaxTypeChars) ?? creationName!;
                var description = Truncate(ReadStringProperty(info, "Description"), MaxDescriptionChars);
                var uiTypeName = Truncate(ReadStringProperty(info, "UITypeName"), MaxTypeChars);
                var taskContact = Truncate(ReadStringProperty(info, "TaskContact"), MaxDescriptionChars);
                var isThirdParty = IsThirdPartyExtension(creationName!);
                var vendor = DeriveVendor(creationName!, taskContact, isThirdParty);

                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["id"] = id,
                    ["name"] = name!,
                    ["creationName"] = creationName!,
                    ["isThirdParty"] = isThirdParty
                };
                if (!string.IsNullOrWhiteSpace(description)) entry["description"] = description;
                if (!string.IsNullOrWhiteSpace(uiTypeName)) entry["uiTypeName"] = uiTypeName;
                if (!string.IsNullOrWhiteSpace(taskContact)) entry["taskContact"] = taskContact;
                if (!string.IsNullOrWhiteSpace(vendor)) entry["vendor"] = vendor;

                items.Add(new DiscoveredItem(isThirdParty, name!, info, entry));
            }
        }

        return SortAndCap(items, ref truncated);
    }

    private static List<DiscoveredItem> EnumerateComponents(object app, bool includeBuiltIn, ref bool truncated)
    {
        var items = new List<DiscoveredItem>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (ReadProperty(app, "PipelineComponentInfos") is IEnumerable infos)
        {
            foreach (var info in infos)
            {
                if (info is null) continue;
                var creationName = Truncate(ReadStringProperty(info, "CreationName"), MaxTypeChars);
                if (string.IsNullOrWhiteSpace(creationName)) continue;

                var name = Truncate(ReadStringProperty(info, "Name"), MaxNameChars);
                if (string.IsNullOrWhiteSpace(name))
                {
                    if (!includeBuiltIn) continue;
                    name = DeriveDisplayNameFromCreationName(creationName!);
                }

                if (!includeBuiltIn && IsBuiltInComponent(creationName!, name!))
                    continue;

                if (!seen.Add(creationName!)) continue;

                var id = Truncate(ReadStringProperty(info, "ID"), MaxTypeChars) ?? creationName!;
                var description = Truncate(ReadStringProperty(info, "Description"), MaxDescriptionChars);
                var uiTypeName = Truncate(ReadStringProperty(info, "UITypeName"), MaxTypeChars);
                var rawComponentType = ReadProperty(info, "ComponentType")?.ToString();
                var role = MapComponentRole(rawComponentType, creationName!, name!);
                var isThirdParty = IsThirdPartyExtension(creationName!);
                var vendor = DeriveVendor(creationName!, null, isThirdParty);

                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["id"] = id,
                    ["name"] = name!,
                    ["creationName"] = creationName!,
                    ["role"] = role,
                    ["isThirdParty"] = isThirdParty
                };
                if (!string.IsNullOrWhiteSpace(description)) entry["description"] = description;
                if (!string.IsNullOrWhiteSpace(uiTypeName)) entry["uiTypeName"] = uiTypeName;
                if (!string.IsNullOrWhiteSpace(vendor)) entry["vendor"] = vendor;

                items.Add(new DiscoveredItem(isThirdParty, name!, info, entry));
            }
        }

        return SortAndCap(items, ref truncated);
    }

    private static List<DiscoveredItem> EnumerateConnections(object app, bool includeBuiltIn, ref bool truncated)
    {
        var items = new List<DiscoveredItem>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (ReadProperty(app, "ConnectionInfos") is IEnumerable infos)
        {
            foreach (var info in infos)
            {
                if (info is null) continue;
                var creationName = Truncate(ReadStringProperty(info, "CreationName"), MaxTypeChars);
                if (string.IsNullOrWhiteSpace(creationName)) continue;

                var name = Truncate(ReadStringProperty(info, "Name"), MaxNameChars);
                if (string.IsNullOrWhiteSpace(name))
                {
                    if (!includeBuiltIn) continue;
                    name = DeriveDisplayNameFromCreationName(creationName!);
                }

                var connectionType = Truncate(ReadStringProperty(info, "ConnectionType"), MaxNameChars);
                if (!includeBuiltIn && IsBuiltInConnection(creationName!, connectionType))
                    continue;

                if (!seen.Add(creationName!)) continue;

                var id = Truncate(ReadStringProperty(info, "ID"), MaxTypeChars) ?? creationName!;
                var description = Truncate(ReadStringProperty(info, "Description"), MaxDescriptionChars);
                var uiTypeName = Truncate(ReadStringProperty(info, "UITypeName"), MaxTypeChars);
                var isThirdParty = IsThirdPartyExtension(creationName!);
                var vendor = DeriveVendor(creationName!, null, isThirdParty);

                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["id"] = id,
                    ["name"] = name!,
                    ["creationName"] = creationName!,
                    ["isThirdParty"] = isThirdParty
                };
                if (!string.IsNullOrWhiteSpace(connectionType)) entry["connectionType"] = connectionType;
                if (!string.IsNullOrWhiteSpace(description)) entry["description"] = description;
                if (!string.IsNullOrWhiteSpace(uiTypeName)) entry["uiTypeName"] = uiTypeName;
                if (!string.IsNullOrWhiteSpace(vendor)) entry["vendor"] = vendor;

                items.Add(new DiscoveredItem(isThirdParty, name!, info, entry));
            }
        }

        return SortAndCap(items, ref truncated);
    }

    private static List<DiscoveredItem> SortAndCap(List<DiscoveredItem> items, ref bool truncated)
    {
        items.Sort((a, b) =>
        {
            // Surface 3rd-party / Feature Pack extensions first, then alphabetical by display name.
            var partyCmp = b.IsThirdParty.CompareTo(a.IsThirdParty);
            if (partyCmp != 0) return partyCmp;
            return StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name);
        });

        var count = items.Count;
        if (count > MaxEntriesPerCategory)
        {
            truncated = true;
            items.RemoveRange(MaxEntriesPerCategory, count - MaxEntriesPerCategory);
        }

        return items;
    }

    private static bool IsBuiltInTask(string creationName, string name)
    {
        var lower = creationName.ToLowerInvariant();
        foreach (var token in BuiltInTaskTokens)
        {
            if (lower.Contains(token)) return true;
        }
        return string.Equals(name, "Data Flow Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Execute SQL Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Script Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Expression Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Execute Package Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "File System Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "FTP Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Execute Process Task", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Send Mail Task", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsBuiltInComponent(string creationName, string name)
    {
        var lower = creationName.ToLowerInvariant();
        foreach (var token in BuiltInComponentTokens)
        {
            if (lower.Contains(token)) return true;
        }
        return string.Equals(name, "OLE DB Source", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Flat File Source", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ADO NET Source", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Derived Column", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Lookup", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Conditional Split", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Data Conversion", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Aggregate", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Merge Join", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Sort", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Union All", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Multicast", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Script Component", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "OLE DB Destination", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Flat File Destination", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ADO NET Destination", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsBuiltInConnection(string creationName, string? connectionType)
    {
        if (!string.IsNullOrWhiteSpace(connectionType) && BuiltInConnectionTypes.Contains(connectionType!))
            return true;
        var lower = creationName.ToLowerInvariant();
        return lower.StartsWith("dts.connectionmanager", StringComparison.Ordinal)
            && !lower.Contains("azure");
    }

    internal static bool IsThirdPartyExtension(string creationName)
    {
        var trimmed = creationName.Trim();
        var lower = trimmed.ToLowerInvariant();

        // Core SQL Server SSIS assemblies are signed with SQL Server's PublicKeyToken (89845dcd8080cc91).
        if (lower.Contains(CoreSqlPublicKeyToken))
            return false;

        foreach (var prefix in StockComPrefixes)
        {
            if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return false;
        }

        // Everything else (Azure Feature Pack signed with 31bf3856ad364e35, KingswaySoft, COZYROC, Task Factory, custom ISVs) is 3rd-party / Feature Pack!
        return true;
    }

    private static string DeriveVendor(string creationName, string? contact, bool isThirdParty)
    {
        var lower = creationName.ToLowerInvariant();
        if (lower.Contains("integrationservice.cloud") || lower.Contains("integrationservice.extensiblefile") || lower.Contains("azure"))
            return "Azure Feature Pack";

        if (!isThirdParty)
            return "SQL Server SSIS";

        if (!string.IsNullOrWhiteSpace(contact))
        {
            var segments = contact!.Split(';');
            if (segments.Length >= 2 && !string.IsNullOrWhiteSpace(segments[1]))
            {
                var candidate = segments[1].Trim();
                if (candidate.Length <= 80 && !candidate.Contains(":\\") && !candidate.StartsWith("http", StringComparison.OrdinalIgnoreCase))
                    return candidate;
            }
        }

        var parts = creationName.Split(',');
        if (parts.Length >= 2)
        {
            var asmName = parts[1].Trim();
            var dot = asmName.IndexOf('.');
            var root = dot > 0 ? asmName.Substring(0, dot) : asmName;
            if (!string.IsNullOrWhiteSpace(root)) return root;
        }
        return "Third-Party";
    }

    internal static string MapComponentRole(string? rawComponentType, string creationName, string name)
    {
        if (!string.IsNullOrWhiteSpace(rawComponentType))
        {
            var ct = rawComponentType!.Trim();
            if (ct.Equals("SourceAdapter", StringComparison.OrdinalIgnoreCase)
                || ct.Equals("Source", StringComparison.OrdinalIgnoreCase)
                || ct == "1")
                return "source";
            if (ct.Equals("DestinationAdapter", StringComparison.OrdinalIgnoreCase)
                || ct.Equals("Destination", StringComparison.OrdinalIgnoreCase)
                || ct == "2")
                return "destination";
            if (ct.Equals("Transform", StringComparison.OrdinalIgnoreCase)
                || ct == "4")
                return "transform";
        }

        var combined = (creationName + " " + name).ToLowerInvariant();
        if (combined.Contains("source") || combined.Contains(".src") || combined.Contains("src,")) return "source";
        if (combined.Contains("destination") || combined.Contains("dest")) return "destination";
        return "transform";
    }

    private static string DeriveDisplayNameFromCreationName(string creationName)
    {
        var first = creationName.Split(',')[0].Trim();
        var lastDot = first.LastIndexOf('.');
        return lastDot >= 0 && lastDot < first.Length - 1 ? first.Substring(lastDot + 1) : first;
    }

    private static Dictionary<string, object?> EmptyResult(string? band, string? sqlVersion, bool installed, string message)
    {
        var map = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["supported"] = true,
            ["installed"] = installed,
            ["tasks"] = new List<object?>(),
            ["components"] = new List<object?>(),
            ["connections"] = new List<object?>(),
            ["truncated"] = false,
            ["message"] = message
        };
        if (band is not null) map["band"] = band;
        if (sqlVersion is not null) map["sqlVersion"] = sqlVersion;
        return map;
    }

    private static string SqlVersionForBand(string band) => band switch
    {
        "15.0" => "2019",
        "16.0" => "2022",
        "17.0" => "2025",
        _ => band
    };

    private static object? ReadProperty(object target, string propertyName) =>
        target.GetType().GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance)?.GetValue(target);

    private static string? ReadStringProperty(object target, string propertyName) =>
        ReadProperty(target, propertyName) as string;

    private static string? Truncate(string? value, int maxChars)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value!.Trim();
        return trimmed.Length <= maxChars ? trimmed : trimmed.Substring(0, maxChars);
    }
}
