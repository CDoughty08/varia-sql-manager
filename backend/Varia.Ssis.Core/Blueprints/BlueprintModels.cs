using System.Text.Json.Serialization;

namespace Varia.Ssis.Core.Blueprints;

public static class BlueprintKinds
{
    public const string ControlFlow = "controlFlow";
    public const string DataFlow = "dataFlow";

    public static bool IsValid(string? kind) =>
        string.Equals(kind, ControlFlow, StringComparison.Ordinal)
        || string.Equals(kind, DataFlow, StringComparison.Ordinal);
}

public static class BlueprintLimits
{
    public const int CurrentSchemaVersion = 1;
    public const int MaxBlueprints = 256;
    public const long MaxManifestBytes = 256L * 1024;
    public const long MaxFragmentBytes = 8L * 1024 * 1024;
    public const long MaxLayoutBytes = 2L * 1024 * 1024;
    public const long MaxEmbeddedScriptFileBytes = 512L * 1024;
    public const int MaxEmbeddedScriptFiles = 64;
    public const int MaxJsonDepth = 16;
    public const int MaxNameChars = 128;
    public const int MaxDescriptionChars = 2048;
    public const int MaxVersionChars = 64;
    public const int MaxSlotNameChars = 256;
    public const int MaxSlotsPerCategory = 128;
    public const int MaxBindings = 256;
    public const int MaxMemberIds = 512;
    public const int MaxLayoutNodes = 1024;
    public const int MaxHashChars = 128;
    public const int MaxPackagesPerUpdateCheck = 512;
    public const int MaxInstancesPerUpdateCheck = 2048;
}

public sealed record BlueprintConnectionSlot(
    string Name,
    string? OriginalId = null,
    string? OriginalRefId = null,
    string? CreationName = null,
    bool Required = true,
    string? Description = null);

public sealed record BlueprintParameterSlot(
    string Name,
    string? OriginalRef = null,
    string? DataType = null,
    bool Required = true,
    string? DefaultValue = null,
    string? Description = null);

public sealed record BlueprintVariableSlot(
    string Name,
    string? OriginalRef = null,
    string? DataType = null,
    bool Required = false,
    string? DefaultValue = null,
    string? Description = null);

public sealed record BlueprintInputColumnSlot(
    string Name,
    string? OriginalLineageId = null,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null,
    bool Required = true,
    string? Description = null);

public sealed class BlueprintSlots
{
    public List<BlueprintConnectionSlot> Connections { get; init; } = [];
    public List<BlueprintParameterSlot> Parameters { get; init; } = [];
    public List<BlueprintVariableSlot> Variables { get; init; } = [];
    public List<BlueprintInputColumnSlot> InputColumns { get; init; } = [];

    [JsonIgnore]
    public int TotalCount => Connections.Count + Parameters.Count + Variables.Count + InputColumns.Count;
}

public sealed record BlueprintScriptRef(
    string TargetKey,
    string Kind,
    string? SharedSourcePath = null,
    string? EmbeddedFolder = null,
    string? OriginalVstaProjectName = null,
    string Tier = "tierA",
    SortedDictionary<string, string>? VariableBindings = null,
    SortedDictionary<string, string>? InputColumnBindings = null,
    SortedDictionary<string, string>? OutputColumnBindings = null);

public sealed class BlueprintManifest
{
    public const string ManifestFileName = "blueprint.json";
    public const string DefaultGraphFileName = "fragment.dtsx.xml";
    public const string DefaultLayoutFileName = "layout.json";

    public int SchemaVersion { get; set; } = BlueprintLimits.CurrentSchemaVersion;
    public required string Name { get; set; }
    public string Description { get; set; } = string.Empty;
    public required string Kind { get; set; }
    public string Version { get; set; } = "1.0.0";
    public string? ContentHash { get; set; }
    public BlueprintSlots Slots { get; init; } = new();
    public string GraphFile { get; set; } = DefaultGraphFileName;
    public string LayoutFile { get; set; } = DefaultLayoutFileName;
    public List<BlueprintScriptRef>? Scripts { get; set; }
    public int NodeCount { get; set; }
    public int EdgeCount { get; set; }
}

public sealed class BlueprintLayoutDocument
{
    public SortedDictionary<string, VariaNodeGeometry> Nodes { get; init; } = new(StringComparer.Ordinal);
    public List<VariaCanvasAnnotation> Annotations { get; init; } = [];
}

public sealed record BlueprintSummary(
    string Name,
    string RelativePath,
    string Description,
    string Kind,
    string Version,
    int NodeCount,
    int EdgeCount,
    BlueprintSlots Slots,
    IReadOnlyList<BlueprintScriptRef> Scripts,
    string? ContentHash = null);

public sealed record BlueprintPackage(
    BlueprintManifest Manifest,
    string RelativePath,
    string FragmentXml,
    BlueprintLayoutDocument Layout,
    IReadOnlyDictionary<string, string> EmbeddedScriptFiles);

public sealed record BlueprintConnectionBinding(
    string ConnectionManagerId,
    string ConnectionManagerRefId);

public sealed record BlueprintInputColumnBinding(
    string UpstreamComponentId,
    string UpstreamOutputId,
    string LineageId,
    string ColumnName,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null);

public sealed class BlueprintInstantiationOptions
{
    public double DropX { get; init; }
    public double DropY { get; init; }
    public string? TargetPrefix { get; init; }
    public string? NamePrefix { get; init; }
    public Dictionary<string, BlueprintConnectionBinding> ConnectionBindings { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, string> ParameterBindings { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, string> VariableBindings { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, BlueprintInputColumnBinding> InputColumnBindings { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public SsisTargetServerVersion TargetServerVersion { get; init; } = SsisTargetServerVersion.SqlServer2022;
    /// <summary>Optional deterministic GUID source for tests; defaults to <see cref="Guid.NewGuid"/>.</summary>
    public Func<Guid>? GuidFactory { get; init; }
}

public sealed record BlueprintControlFlowInstantiationResult(
    string InstanceId,
    VariaBlueprintInstanceRef InstanceRef,
    IReadOnlyList<DtsxExecutable> AddedExecutables,
    IReadOnlyList<DtsxPrecedenceConstraint> AddedConstraints,
    IReadOnlyDictionary<string, VariaNodeGeometry> AddedLayoutNodes,
    IReadOnlyDictionary<string, VariaScriptBinding> AddedScriptBindings);

public sealed record BlueprintDataFlowInstantiationResult(
    string InstanceId,
    VariaBlueprintInstanceRef InstanceRef,
    IReadOnlyList<DtsxPipelineComponent> AddedComponents,
    IReadOnlyList<DtsxPipelinePath> AddedPaths,
    IReadOnlyDictionary<string, VariaNodeGeometry> AddedLayoutNodes,
    IReadOnlyDictionary<string, VariaScriptBinding> AddedScriptBindings);
