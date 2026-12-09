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
    double Height,
    string? ParentId = null);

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
        MaxDepth = 64,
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
            ValidateAnnotations(sidecar);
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
        ValidateAnnotations(sidecar);
        var normalized = JsonSerializer.Serialize(sidecar, JsonOptions).Replace("\r\n", "\n");
        return normalized.EndsWith('\n') ? normalized : normalized + "\n";
    }

    public static void SaveFile(string rootPath, string packagePath, VariaLayoutSidecar sidecar)
    {
        ArgumentNullException.ThrowIfNull(sidecar);
        ValidateScriptBindings(sidecar);
        ValidateBlueprintInstances(sidecar);
        ValidateAnnotations(sidecar);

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
                    if (string.IsNullOrWhiteSpace(memberId) || memberId.Length > 4096 || memberId.Contains('\0'))
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint instance contains an invalid memberId.");
                    }
                }
            }
        }
    }

    private static void ValidateAnnotations(VariaLayoutSidecar sidecar)
    {
        ValidateCanvasAnnotations(sidecar.ControlFlow);
        foreach (var df in sidecar.DataFlows.Values)
        {
            ValidateCanvasAnnotations(df);
        }
        foreach (var eh in sidecar.EventHandlers.Values)
        {
            ValidateCanvasAnnotations(eh);
        }
    }

    private static void ValidateCanvasAnnotations(VariaCanvasLayout canvas)
    {
        foreach (var ann in canvas.Annotations)
        {
            if (ann.ParentId is not null && (ann.ParentId.Length > 4096 || ann.ParentId.Contains('\0')))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Canvas annotation 'parentId' is invalid.");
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

        XElement? root = null;
        if (package.RawDesignTimeProperties.HasElements)
        {
            // Non-CDATA direct child XML (<DTS:DesignTimeProperties><Objects>...</Objects></DTS:DesignTimeProperties>
            // or <DTS:DesignTimeProperties><LayoutInfo>...</LayoutInfo></DTS:DesignTimeProperties>).
            root = package.RawDesignTimeProperties.Elements()
                .FirstOrDefault(e => e.Name.LocalName is "Objects" or "LayoutInfo")
                ?? package.RawDesignTimeProperties;
        }
        else
        {
            var innerXml = package.RawDesignTimeProperties.Value;
            if (string.IsNullOrWhiteSpace(innerXml))
            {
                return sidecar;
            }

            // Parse inner CDATA XML with the same strict XXE/DTD/depth/character hardening.
            var designDoc = SsisXml.Parse(innerXml, limits);
            root = designDoc.Root;
        }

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

    private const double DefaultContainerHeaderHeight = 43.0;
    private const double DefaultGroupHeaderHeight = 30.0;

    private sealed record RawDesignNode(
        string Id,
        string? ExplicitParentId,
        double X,
        double Y,
        double Width,
        double Height,
        double HeaderHeight,
        bool IsContainer,
        bool Collapsed);

    private sealed record RawDesignAnnotation(
        string Id,
        string? ParentId,
        string Text,
        double X,
        double Y,
        double Width,
        double Height);

    private static bool PopulateCanvasFromSection(XElement section, VariaCanvasLayout canvas)
    {
        // Pass 1: Collect all raw NodeLayout / ContainerLayout / GroupLayout / AnnotationLayout entries.
        // SSDT often serializes child <NodeLayout> and nested <ContainerLayout> elements BEFORE their
        // parent <ContainerLayout>, with TopLeft coordinates relative to (parent.X, parent.Y + parent.HeaderHeight).
        var rawNodes = new List<RawDesignNode>();
        var containersById = new Dictionary<string, RawDesignNode>(StringComparer.OrdinalIgnoreCase);
        var rawAnnotations = new List<RawDesignAnnotation>();

        foreach (var element in section.Descendants())
        {
            var localName = element.Name.LocalName;
            if (localName is "NodeLayout" or "ContainerLayout" or "GroupLayout")
            {
                var id = element.Attribute("Id")?.Value;
                if (string.IsNullOrWhiteSpace(id))
                {
                    continue;
                }

                var isContainer = localName is "ContainerLayout" or "GroupLayout";
                var (x, y) = ParsePair(element.Attribute("TopLeft")?.Value);
                var (w, h) = ParsePair(element.Attribute("Size")?.Value);
                var collapsed = isContainer
                    && string.Equals(element.Attribute("IsExpanded")?.Value, "False", StringComparison.OrdinalIgnoreCase);

                var headerHeight = 0.0;
                if (isContainer)
                {
                    var headerAttr = element.Attribute("HeaderHeight")?.Value;
                    if (!string.IsNullOrWhiteSpace(headerAttr)
                        && double.TryParse(headerAttr, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedHeader)
                        && double.IsFinite(parsedHeader)
                        && parsedHeader >= 0)
                    {
                        headerHeight = parsedHeader;
                    }
                    else
                    {
                        headerHeight = localName == "GroupLayout"
                            ? DefaultGroupHeaderHeight
                            : DefaultContainerHeaderHeight;
                    }
                }

                if (collapsed)
                {
                    var (pw, ph) = ParsePair(element.Attribute("PanelSize")?.Value);
                    if (pw > 0 && ph > 0)
                    {
                        w = Math.Max(w, pw);
                        // In SSDT design-time XML, PanelSize is the inner body height excluding HeaderHeight.
                        h = Math.Max(h, ph + headerHeight);
                    }
                }

                var parentId = ResolveExplicitOrXmlParentId(element, id);
                var raw = new RawDesignNode(id, parentId, x, y, w, h, headerHeight, isContainer, collapsed);
                rawNodes.Add(raw);
                if (isContainer)
                {
                    containersById[id] = raw;
                }
            }
            else if (localName == "AnnotationLayout")
            {
                var id = element.Attribute("Id")?.Value ?? $"annotation-{canvas.Annotations.Count + rawAnnotations.Count + 1}";
                var parentId = ResolveExplicitOrXmlParentId(element, id);
                var text = element.Attribute("Text")?.Value ?? element.Value ?? string.Empty;
                var (x, y) = ParsePair(element.Attribute("TopLeft")?.Value);
                var (w, h) = ParsePair(element.Attribute("Size")?.Value);

                rawAnnotations.Add(new RawDesignAnnotation(id, parentId, text, x, y, w, h));
            }
        }

        if (rawNodes.Count == 0 && rawAnnotations.Count == 0)
        {
            return false;
        }

        // Pass 2: Resolve world-absolute coordinates by accumulating ancestor container (X, Y + HeaderHeight) offsets.
        var resolvedContainerOrigins = new Dictionary<string, (double X, double Y)>(StringComparer.OrdinalIgnoreCase);
        var visiting = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        (double X, double Y) ResolveContainerOrigin(string containerId)
        {
            if (resolvedContainerOrigins.TryGetValue(containerId, out var cached))
            {
                return cached;
            }
            if (!containersById.TryGetValue(containerId, out var container))
            {
                return (0, 0);
            }
            if (!visiting.Add(containerId))
            {
                // Cycle guard on malformed design-time XML.
                return (container.X, container.Y);
            }

            try
            {
                var parentId = FindParentContainerId(container.Id, container.ExplicitParentId, containersById);
                if (parentId is not null && containersById.TryGetValue(parentId, out var parentContainer))
                {
                    var (px, py) = ResolveContainerOrigin(parentId);
                    var world = (px + container.X, py + parentContainer.HeaderHeight + container.Y);
                    resolvedContainerOrigins[containerId] = world;
                    return world;
                }

                var rootWorld = (container.X, container.Y);
                resolvedContainerOrigins[containerId] = rootWorld;
                return rootWorld;
            }
            finally
            {
                visiting.Remove(containerId);
            }
        }

        foreach (var raw in rawNodes)
        {
            double absX;
            double absY;
            if (raw.IsContainer)
            {
                (absX, absY) = ResolveContainerOrigin(raw.Id);
            }
            else
            {
                var parentId = FindParentContainerId(raw.Id, raw.ExplicitParentId, containersById);
                if (parentId is not null && containersById.TryGetValue(parentId, out var parentContainer))
                {
                    var (px, py) = ResolveContainerOrigin(parentId);
                    absX = px + raw.X;
                    absY = py + parentContainer.HeaderHeight + raw.Y;
                }
                else
                {
                    absX = raw.X;
                    absY = raw.Y;
                }
            }

            canvas.Nodes[raw.Id] = new VariaNodeGeometry(absX, absY, raw.Width, raw.Height, raw.Collapsed);
        }

        foreach (var ann in rawAnnotations)
        {
            var absX = ann.X;
            var absY = ann.Y;
            var parentId = FindParentContainerId(ann.Id, ann.ParentId, containersById);
            if (parentId is not null && containersById.TryGetValue(parentId, out var parentContainer))
            {
                var (px, py) = ResolveContainerOrigin(parentId);
                absX = px + ann.X;
                absY = py + parentContainer.HeaderHeight + ann.Y;
            }

            canvas.Annotations.Add(new VariaCanvasAnnotation(ann.Id, ann.Text, absX, absY, ann.Width, ann.Height, parentId));
        }

        return true;
    }

    private static string? ResolveExplicitOrXmlParentId(XElement element, string nodeId)
    {
        var attrParent = element.Attribute("ParentId")?.Value;
        if (!string.IsNullOrWhiteSpace(attrParent))
        {
            return attrParent;
        }

        // Visual-only <GroupLayout> (and nested XML <ContainerLayout>) children do not include the group name
        // in their DTS:refId, so fall back to the nearest enclosing XML container/group ancestor's Id attribute.
        foreach (var ancestor in element.Ancestors())
        {
            if (ancestor.Name.LocalName is "ContainerLayout" or "GroupLayout")
            {
                var ancestorId = ancestor.Attribute("Id")?.Value;
                if (!string.IsNullOrWhiteSpace(ancestorId)
                    && !ancestorId.Equals(nodeId, StringComparison.OrdinalIgnoreCase))
                {
                    return ancestorId;
                }
            }
        }

        return null;
    }

    private static string? FindParentContainerId(
        string nodeId,
        string? explicitParentId,
        Dictionary<string, RawDesignNode> containersById)
    {
        if (!string.IsNullOrWhiteSpace(explicitParentId))
        {
            var trimmedParent = explicitParentId.Trim();
            if (!trimmedParent.Equals(nodeId, StringComparison.OrdinalIgnoreCase)
                && containersById.ContainsKey(trimmedParent))
            {
                return trimmedParent;
            }
        }

        var cursor = nodeId;
        while (true)
        {
            var sep = cursor.LastIndexOf('\\');
            if (sep <= 0)
            {
                return null;
            }
            cursor = cursor.Substring(0, sep);
            if (!cursor.Equals(nodeId, StringComparison.OrdinalIgnoreCase)
                && containersById.ContainsKey(cursor))
            {
                return cursor;
            }
        }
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
