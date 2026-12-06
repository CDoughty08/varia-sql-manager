using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed record VariaNodeGeometry(
    double X,
    double Y,
    double Width,
    double Height,
    bool Collapsed = false);

public sealed record VariaCanvasAnnotation(
    string Id,
    string Text,
    double X,
    double Y,
    double Width,
    double Height);

public sealed record VariaViewport(double X, double Y, double Zoom);

/// <summary>
/// Phase-6-ready externalized script binding stored in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c>.
/// Stores a solution-relative <see cref="SourcePath"/> pointer (defaulting to <c>scripts/&lt;Package&gt;/&lt;Task&gt;/</c>
/// and forward-compatible with Phase 6 <c>shared-scripts/&lt;Name&gt;/</c> without schema migration).
/// </summary>
public sealed record VariaScriptBinding(
    string Kind,
    string TargetId,
    string ProjectName,
    string SourcePath,
    string Tier = "tierA",
    bool SyncBinaryToSourceDtsx = false,
    bool? IsLinked = null,
    SortedDictionary<string, string>? VariableBindings = null,
    SortedDictionary<string, string>? InputColumnBindings = null,
    SortedDictionary<string, string>? OutputColumnBindings = null);

/// <summary>
/// Optional additive record in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c> (<c>schemaVersion = 1</c>)
/// tracking an instantiated Control Flow or Data Flow Blueprint so expanded graphs remain pure standard
/// <c>.dtsx</c> XML while allowing template inspection or detachment.
/// </summary>
public sealed record VariaBlueprintInstanceRef(
    string BlueprintName,
    string BlueprintVersion,
    string Kind,
    SortedDictionary<string, string>? SlotBindings = null,
    List<string>? MemberIds = null,
    string? ContentHash = null,
    string? InstanceSnapshotHash = null,
    string? NamePrefix = null);

public sealed class VariaCanvasLayout
{
    public SortedDictionary<string, VariaNodeGeometry> Nodes { get; init; } = new(StringComparer.Ordinal);
    public List<VariaCanvasAnnotation> Annotations { get; init; } = [];
    public VariaViewport? Viewport { get; set; }
}

public sealed class VariaLayoutSidecar
{
    public const int CurrentSchemaVersion = 1;

    public int SchemaVersion { get; set; } = CurrentSchemaVersion;
    public required string PackageName { get; set; }
    public bool SeededFromDesignTime { get; set; }
    public VariaCanvasLayout ControlFlow { get; init; } = new();
    public SortedDictionary<string, VariaCanvasLayout> DataFlows { get; init; } = new(StringComparer.Ordinal);
    public SortedDictionary<string, VariaCanvasLayout> EventHandlers { get; init; } = new(StringComparer.Ordinal);
    public SortedDictionary<string, VariaScriptBinding> Scripts { get; init; } = new(StringComparer.Ordinal);
    public SortedDictionary<string, VariaBlueprintInstanceRef>? BlueprintInstances { get; set; }
}

public static class VariaLayoutSerializer
{
    public const long MaxSidecarBytes = 16L * 1024 * 1024;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = true,
        NewLine = "\n",
        MaxDepth = 32,
    };

    /// <summary>
    /// Computes the canonical relative sidecar path <c>.varia/&lt;Package&gt;.dtsx.varia.json</c> beside the package.
    /// </summary>
    public static string GetSidecarRelativePath(string packageRelativePath)
    {
        var normalized = SsisPathGuard.NormalizeRelativeSsisPath(packageRelativePath);
        var lastSlash = normalized.LastIndexOf('/');
        var fileName = lastSlash >= 0 ? normalized[(lastSlash + 1)..] : normalized;
        var directory = lastSlash >= 0 ? normalized[..lastSlash] : string.Empty;
        return string.IsNullOrEmpty(directory)
            ? $".varia/{fileName}.varia.json"
            : $"{directory}/.varia/{fileName}.varia.json";
    }

    public static string GetSidecarContainedPath(string rootPath, string packagePath)
    {
        var resolvedPackage = SsisPathGuard.ResolveContainedPath(rootPath, packagePath);
        var packageDir = Path.GetDirectoryName(resolvedPackage)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Could not determine package directory.");
        var packageName = Path.GetFileName(resolvedPackage);
        var candidate = Path.Combine(packageDir, ".varia", packageName + ".varia.json");
        return SsisPathGuard.ResolveContainedPath(rootPath, candidate);
    }

    public static VariaLayoutSidecar ParseJson(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        try
        {
            var sidecar = JsonSerializer.Deserialize<VariaLayoutSidecar>(json, JsonOptions);
            if (sidecar is null)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Layout sidecar JSON is empty.");
            }
            if (sidecar.SchemaVersion != VariaLayoutSidecar.CurrentSchemaVersion)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Unsupported layout sidecar schemaVersion '{sidecar.SchemaVersion}'.");
            }
            ValidateScriptBindings(sidecar);
            ValidateBlueprintInstances(sidecar);
            return sidecar;
        }
        catch (JsonException error)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Layout sidecar JSON is malformed: " + error.Message, error);
        }
    }

    public static string WriteJson(VariaLayoutSidecar sidecar)
    {
        ArgumentNullException.ThrowIfNull(sidecar);
        ValidateScriptBindings(sidecar);
        ValidateBlueprintInstances(sidecar);
        var normalized = JsonSerializer.Serialize(sidecar, JsonOptions).Replace("\r\n", "\n");
        return normalized.EndsWith('\n') ? normalized : normalized + "\n";
    }

    public static void SaveFile(string rootPath, string packagePath, VariaLayoutSidecar sidecar)
    {
        ArgumentNullException.ThrowIfNull(sidecar);
        ValidateScriptBindings(sidecar);
        ValidateBlueprintInstances(sidecar);

        var sidecarPath = GetSidecarContainedPath(rootPath, packagePath);
        if (Directory.Exists(sidecarPath))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Layout sidecar target is a directory.");
        }

        var dir = Path.GetDirectoryName(sidecarPath);
        if (!string.IsNullOrEmpty(dir))
        {
            var safeDir = SsisPathGuard.ResolveContainedPath(rootPath, dir);
            Directory.CreateDirectory(safeDir);
        }

        var tempPath = sidecarPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(tempPath, WriteJson(sidecar), new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            File.Move(tempPath, sidecarPath, overwrite: true);
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch (IOException) { }
            }
        }
    }

    public const int MaxBindingEntriesPerMap = 512;
    public const int MaxBindingNameChars = 256;

    /// <summary>
    /// Returns <see langword="true"/> when a normalized solution-relative script path points into a shared script
    /// library folder (<c>shared-scripts/&lt;Name&gt;/</c> or <c>scripts/_shared/&lt;Name&gt;/</c>).
    /// </summary>
    public static bool IsSharedScriptPath(string? sourcePath)
    {
        if (string.IsNullOrWhiteSpace(sourcePath))
        {
            return false;
        }
        try
        {
            var normalized = SsisPathGuard.NormalizeRelativeSsisPath(sourcePath);
            return normalized.StartsWith("shared-scripts/", StringComparison.OrdinalIgnoreCase)
                || normalized.Equals("shared-scripts", StringComparison.OrdinalIgnoreCase)
                || normalized.StartsWith("scripts/_shared/", StringComparison.OrdinalIgnoreCase)
                || normalized.Equals("scripts/_shared", StringComparison.OrdinalIgnoreCase);
        }
        catch (SsisCoreException)
        {
            return false;
        }
    }

    private static void ValidateScriptBindings(VariaLayoutSidecar sidecar)
    {
        foreach (var (key, binding) in sidecar.Scripts)
        {
            if (string.IsNullOrWhiteSpace(key) || binding is null)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Script binding entry in layout sidecar is invalid.");
            }
            _ = SsisPathGuard.NormalizeRelativeSsisPath(binding.SourcePath);
            ValidateBindingMap(binding.VariableBindings, "variableBindings");
            ValidateBindingMap(binding.InputColumnBindings, "inputColumnBindings");
            ValidateBindingMap(binding.OutputColumnBindings, "outputColumnBindings");
        }
    }

    private static void ValidateBindingMap(SortedDictionary<string, string>? map, string fieldName)
    {
        if (map is null)
        {
            return;
        }
        if (map.Count > MaxBindingEntriesPerMap)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Script binding '{fieldName}' exceeds maximum of {MaxBindingEntriesPerMap} entries.");
        }
        foreach (var (slot, target) in map)
        {
            if (string.IsNullOrWhiteSpace(slot) || slot.Length > MaxBindingNameChars || slot.Contains('\0'))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Script binding '{fieldName}' contains an invalid slot key.");
            }
            if (target is null || target.Length > MaxBindingNameChars || target.Contains('\0'))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Script binding '{fieldName}' contains an invalid bound target value.");
            }
        }
    }

    public const int MaxBlueprintInstances = 256;
    public const int MaxBlueprintMemberIds = 512;

    private static void ValidateBlueprintInstances(VariaLayoutSidecar sidecar)
    {
        if (sidecar.BlueprintInstances is null)
        {
            return;
        }
        if (sidecar.BlueprintInstances.Count > MaxBlueprintInstances)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Layout sidecar 'blueprintInstances' exceeds maximum of {MaxBlueprintInstances} entries.");
        }
        foreach (var (instanceId, instance) in sidecar.BlueprintInstances)
        {
            if (string.IsNullOrWhiteSpace(instanceId) || instanceId.Length > MaxBindingNameChars || instanceId.Contains('\0') || instance is null)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance entry in layout sidecar is invalid.");
            }
            if (string.IsNullOrWhiteSpace(instance.BlueprintName) || instance.BlueprintName.Length > MaxBindingNameChars || instance.BlueprintName.Contains('\0'))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance 'blueprintName' is invalid.");
            }
            if (string.IsNullOrWhiteSpace(instance.BlueprintVersion) || instance.BlueprintVersion.Length > 64 || instance.BlueprintVersion.Contains('\0'))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance 'blueprintVersion' is invalid.");
            }
            if (instance.Kind is not ("controlFlow" or "dataFlow"))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint instance 'kind' must be 'controlFlow' or 'dataFlow'.");
            }
            if (instance.ContentHash is not null && (instance.ContentHash.Length > 128 || instance.ContentHash.Contains('\0')))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance 'contentHash' is invalid.");
            }
            if (instance.InstanceSnapshotHash is not null && (instance.InstanceSnapshotHash.Length > 128 || instance.InstanceSnapshotHash.Contains('\0')))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance 'instanceSnapshotHash' is invalid.");
            }
            if (instance.NamePrefix is not null && (instance.NamePrefix.Length > 64 || instance.NamePrefix.Contains('\0')))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance 'namePrefix' is invalid.");
            }
            ValidateBindingMap(instance.SlotBindings, "slotBindings");
            if (instance.MemberIds is not null)
            {
                if (instance.MemberIds.Count > MaxBlueprintMemberIds)
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint instance 'memberIds' exceeds maximum of {MaxBlueprintMemberIds} entries.");
                }
                foreach (var memberId in instance.MemberIds)
                {
                    if (string.IsNullOrWhiteSpace(memberId) || memberId.Length > 1024 || memberId.Contains('\0'))
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance contains an invalid memberId.");
                    }
                }
            }
        }
    }

    /// <summary>
    /// Seeds initial canvas geometry once from a package's <c>&lt;DTS:DesignTimeProperties&gt;</c> using hardened XML parsing.
    /// </summary>
    public static VariaLayoutSidecar SeedFromDesignTimeProperties(DtsxPackage package, SsisXmlLimits? limits = null)
    {
        ArgumentNullException.ThrowIfNull(package);

        var sidecar = new VariaLayoutSidecar
        {
            PackageName = package.ObjectName,
            SeededFromDesignTime = false,
        };

        if (package.RawDesignTimeProperties is null)
        {
            return sidecar;
        }

        var innerXml = package.RawDesignTimeProperties.Value;
        if (string.IsNullOrWhiteSpace(innerXml))
        {
            return sidecar;
        }

        // Parse inner CDATA XML with the same strict XXE/DTD/depth/character hardening.
        var designDoc = SsisXml.Parse(innerXml, limits);
        var root = designDoc.Root;
        if (root is null)
        {
            return sidecar;
        }

        var seededAny = false;

        foreach (var section in root.Elements())
        {
            if (section.Name.LocalName == "Package")
            {
                if (PopulateCanvasFromSection(section, sidecar.ControlFlow))
                {
                    seededAny = true;
                }
            }
            else if (section.Name.LocalName is "TaskHost" or "Pipeline")
            {
                var hostId = FindHostDesignId(section);
                if (!string.IsNullOrWhiteSpace(hostId))
                {
                    if (!sidecar.DataFlows.TryGetValue(hostId, out var dfCanvas))
                    {
                        dfCanvas = new VariaCanvasLayout();
                    }
                    if (PopulateCanvasFromSection(section, dfCanvas))
                    {
                        sidecar.DataFlows[hostId] = dfCanvas;
                        seededAny = true;
                    }
                }
            }
            else if (section.Name.LocalName == "DtsEventHandler" || section.Name.LocalName == "EventHandler")
            {
                var handlerId = FindHostDesignId(section);
                if (!string.IsNullOrWhiteSpace(handlerId))
                {
                    if (!sidecar.EventHandlers.TryGetValue(handlerId, out var ehCanvas))
                    {
                        ehCanvas = new VariaCanvasLayout();
                    }
                    if (PopulateCanvasFromSection(section, ehCanvas))
                    {
                        sidecar.EventHandlers[handlerId] = ehCanvas;
                        seededAny = true;
                    }
                }
            }
        }

        sidecar.SeededFromDesignTime = seededAny;
        return sidecar;
    }

    /// <summary>
    /// Loads an existing <c>.varia/&lt;Package&gt;.dtsx.varia.json</c> sidecar if present (never overwriting it),
    /// or seeds one once from <c>&lt;DTS:DesignTimeProperties&gt;</c> when missing.
    /// </summary>
    public static VariaLayoutSidecar LoadOrSeedFile(
        string rootPath,
        string packagePath,
        DtsxPackage package,
        bool persistIfSeeded = false,
        SsisXmlLimits? limits = null)
    {
        ArgumentNullException.ThrowIfNull(package);

        var sidecarPath = GetSidecarContainedPath(rootPath, packagePath);
        if (File.Exists(sidecarPath) || Directory.Exists(sidecarPath))
        {
            var info = new FileInfo(sidecarPath);
            if (!info.Exists || (info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0)
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "Layout sidecar target is not a regular file.");
            }
            if (info.Length > MaxSidecarBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Layout sidecar exceeds the maximum size of {MaxSidecarBytes} bytes.");
            }
            var existingJson = File.ReadAllText(sidecarPath, Encoding.UTF8);
            return ParseJson(existingJson);
        }

        var seeded = SeedFromDesignTimeProperties(package, limits);
        if (persistIfSeeded)
        {
            var dir = Path.GetDirectoryName(sidecarPath);
            if (!string.IsNullOrEmpty(dir))
            {
                var safeDir = SsisPathGuard.ResolveContainedPath(rootPath, dir);
                Directory.CreateDirectory(safeDir);
            }
            var tempPath = sidecarPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(tempPath, WriteJson(seeded), new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                File.Move(tempPath, sidecarPath, overwrite: true);
            }
            finally
            {
                if (File.Exists(tempPath))
                {
                    try { File.Delete(tempPath); } catch (IOException) { }
                }
            }
        }

        return seeded;
    }

    private static string? FindHostDesignId(XElement section)
    {
        var attrId = section.Attribute("design-time-name")?.Value
            ?? section.Attribute("Id")?.Value
            ?? section.Attribute("RefId")?.Value;
        if (!string.IsNullOrWhiteSpace(attrId))
        {
            return attrId;
        }

        var header = section.Descendants().FirstOrDefault(e => e.Name.LocalName == "LayoutInfo")
            ?? section.Descendants().FirstOrDefault(e => e.Name.LocalName == "GraphLayout");
        if (header is not null)
        {
            var refAttr = header.Attribute("Id")?.Value ?? header.Attribute("RefId")?.Value;
            if (!string.IsNullOrWhiteSpace(refAttr))
            {
                return refAttr;
            }
        }

        // Standard SSDT format stores the TaskHost refId inside a <DesignTimeProperties> XML comment or <Package> header;
        // also check <Properties><Property Name="Id"> or <Header>.
        var idProp = section.Descendants()
            .FirstOrDefault(e => e.Name.LocalName == "Property" && e.Attribute("Name")?.Value == "Id");
        if (idProp is not null && !string.IsNullOrWhiteSpace(idProp.Value))
        {
            return idProp.Value.Trim();
        }

        return null;
    }

    private static bool PopulateCanvasFromSection(XElement section, VariaCanvasLayout canvas)
    {
        var added = false;

        foreach (var element in section.Descendants())
        {
            var localName = element.Name.LocalName;
            if (localName is "NodeLayout" or "ContainerLayout")
            {
                var id = element.Attribute("Id")?.Value;
                if (string.IsNullOrWhiteSpace(id))
                {
                    continue;
                }

                var (x, y) = ParsePair(element.Attribute("TopLeft")?.Value);
                var (w, h) = ParsePair(element.Attribute("Size")?.Value);
                var collapsed = localName == "ContainerLayout"
                    && string.Equals(element.Attribute("IsExpanded")?.Value, "False", StringComparison.OrdinalIgnoreCase);

                canvas.Nodes[id] = new VariaNodeGeometry(x, y, w, h, collapsed);
                added = true;
            }
            else if (localName == "AnnotationLayout")
            {
                var id = element.Attribute("Id")?.Value ?? $"annotation-{canvas.Annotations.Count + 1}";
                var text = element.Attribute("Text")?.Value ?? element.Value ?? string.Empty;
                var (x, y) = ParsePair(element.Attribute("TopLeft")?.Value);
                var (w, h) = ParsePair(element.Attribute("Size")?.Value);

                canvas.Annotations.Add(new VariaCanvasAnnotation(id, text, x, y, w, h));
                added = true;
            }
        }

        return added;
    }

    private static (double First, double Second) ParsePair(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return (0, 0);
        }

        var parts = value.Split(',', StringSplitOptions.TrimEntries);
        if (parts.Length != 2)
        {
            return (0, 0);
        }

        var ok1 = double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out var a);
        var ok2 = double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out var b);
        return (ok1 && double.IsFinite(a) ? a : 0, ok2 && double.IsFinite(b) ? b : 0);
    }
}
