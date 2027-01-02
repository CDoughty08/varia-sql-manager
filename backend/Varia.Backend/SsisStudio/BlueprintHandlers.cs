using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Blueprints;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Diff;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

internal static class BlueprintDtoMapper
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static SsisStudioBlueprintSlotsDto ToSlotsDto(BlueprintSlots slots) => new(
        Connections: slots.Connections.Select(static s => new SsisStudioBlueprintConnectionSlotDto(
            s.Name, s.OriginalId, s.OriginalRefId, s.CreationName, s.Required, s.Description)).ToList(),
        Parameters: slots.Parameters.Select(static s => new SsisStudioBlueprintParameterSlotDto(
            s.Name, s.OriginalRef, s.DataType, s.Required, s.DefaultValue, s.Description)).ToList(),
        Variables: slots.Variables.Select(static s => new SsisStudioBlueprintVariableSlotDto(
            s.Name, s.OriginalRef, s.DataType, s.Required, s.DefaultValue, s.Description)).ToList(),
        InputColumns: slots.InputColumns.Select(static s => new SsisStudioBlueprintInputColumnSlotDto(
            s.Name, s.OriginalLineageId, s.DataType, s.Length, s.Precision, s.Scale, s.CodePage, s.Required, s.Description)).ToList());

    public static SsisStudioBlueprintScriptRefDto ToScriptRefDto(BlueprintScriptRef s) => new(
        s.TargetKey, s.Kind, s.SharedSourcePath, s.EmbeddedFolder, s.OriginalVstaProjectName, s.Tier);

    public static SsisStudioBlueprintSummaryDto ToSummaryDto(BlueprintSummary summary) => new(
        Name: summary.Name,
        RelativePath: summary.RelativePath,
        Description: summary.Description,
        Kind: summary.Kind,
        Version: summary.Version,
        NodeCount: summary.NodeCount,
        EdgeCount: summary.EdgeCount,
        Slots: ToSlotsDto(summary.Slots),
        Scripts: summary.Scripts.Select(ToScriptRefDto).ToList(),
        ContentHash: summary.ContentHash);

    public static SsisStudioBlueprintInstanceRefDto ToInstanceRefDto(VariaBlueprintInstanceRef instanceRef) => new(
        BlueprintName: instanceRef.BlueprintName,
        BlueprintVersion: instanceRef.BlueprintVersion,
        Kind: instanceRef.Kind,
        SlotBindings: instanceRef.SlotBindings is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(instanceRef.SlotBindings, StringComparer.Ordinal),
        MemberIds: instanceRef.MemberIds?.ToList() ?? [],
        ContentHash: instanceRef.ContentHash,
        InstanceSnapshotHash: instanceRef.InstanceSnapshotHash,
        NamePrefix: instanceRef.NamePrefix);

    public static SsisStudioSemanticDiffResult ToSemanticDiffDto(SemanticDiffResult diff) => new(
        FileKind: diff.FileKind,
        FileStatus: diff.FileStatus,
        HintsLoaded: diff.HintsLoaded,
        WasEncrypted: diff.WasEncrypted,
        Locked: false,
        LockedCode: null,
        LockedMessage: null,
        AddedCount: diff.AddedCount,
        ModifiedCount: diff.ModifiedCount,
        RemovedCount: diff.RemovedCount,
        Items: diff.Items.Select(static item => new SsisStudioSemanticDiffItemDto(
            item.Id,
            item.Category,
            item.Name,
            item.ChangeKind,
            item.ObjectType,
            item.ParentId,
            item.CanvasNodeId,
            item.DataFlowTaskId,
            item.Summary,
            item.Properties.Select(static prop => new SsisStudioSemanticDiffPropertyDto(
                prop.Path,
                prop.Label,
                prop.ChangeKind,
                prop.BeforeValue,
                prop.AfterValue,
                prop.Language,
                prop.IsSensitive,
                prop.IsCodeLike)).ToList())).ToList(),
        ControlFlowCanvas: diff.ControlFlowCanvas is null
            ? null
            : new SsisStudioDiffControlFlowCanvasDto(
                diff.ControlFlowCanvas.Nodes.Select(static n => new SsisStudioDiffCanvasNodeDto(
                    n.Id, n.Name, n.Kind, n.CreationName, n.IsContainer, n.ParentId, n.Disabled, n.DiffStatus)).ToList(),
                diff.ControlFlowCanvas.Edges.Select(static e => new SsisStudioDiffCanvasEdgeDto(
                    e.Id, e.FromId, e.ToId, e.Value, e.EvalOp, e.Expression, e.LogicalAnd, e.DiffStatus)).ToList(),
                new Dictionary<string, string>(diff.ControlFlowCanvas.Overlays, StringComparer.Ordinal)),
        DataFlowCanvases: diff.DataFlowCanvases.Select(static df => new SsisStudioDiffDataFlowCanvasDto(
            df.TaskId,
            df.TaskName,
            df.Components.Select(static c => new SsisStudioDiffDataFlowNodeDto(
                c.Id, c.Name, c.ComponentClassId, c.Role, c.Kind, c.DisplayLabel, c.ColumnCount, c.DiffStatus)).ToList(),
            df.Paths.Select(static p => new SsisStudioDiffDataFlowEdgeDto(
                p.Id, p.SourceComponentId, p.TargetComponentId, p.Name, p.IsErrorOutput, p.DiffStatus)).ToList(),
            new Dictionary<string, string>(df.Overlays, StringComparer.Ordinal))).ToList(),
        CodeDocument: diff.CodeDocument is null
            ? null
            : new SsisStudioDiffCodeDocumentDto(
                diff.CodeDocument.BeforeText,
                diff.CodeDocument.AfterText,
                diff.CodeDocument.Language,
                diff.CodeDocument.AddedLines,
                diff.CodeDocument.RemovedLines));

    public static BlueprintReapplyOptions BuildReapplyOptions(
        string canonicalRoot,
        string? projectPath,
        string? targetServerVersion,
        string? namePrefixOverride,
        Dictionary<string, SsisStudioBlueprintConnectionBindingDto>? connectionOverrides,
        Dictionary<string, string>? parameterOverrides,
        Dictionary<string, string>? variableOverrides,
        Dictionary<string, SsisStudioBlueprintInputColumnBindingDto>? inputColumnOverrides)
    {
        var connMap = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase);
        if (connectionOverrides is not null)
        {
            if (connectionOverrides.Count > BlueprintLimits.MaxBindings)
                throw new RequestException("INVALID_PARAMS", "Too many connection binding overrides.");
            foreach (var (slot, b) in connectionOverrides)
            {
                SsisStudioLimits.RequireBounded(slot, "connectionSlot", BlueprintLimits.MaxSlotNameChars);
                SsisStudioLimits.RequireBounded(b.ConnectionManagerId, "connectionManagerId", SsisGraphLimits.MaxRefIdChars);
                SsisStudioLimits.RequireBounded(b.ConnectionManagerRefId, "connectionManagerRefId", SsisGraphLimits.MaxRefIdChars);
                connMap[slot] = new BlueprintConnectionBinding(b.ConnectionManagerId, b.ConnectionManagerRefId);
            }
        }

        var paramMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (parameterOverrides is not null)
        {
            if (parameterOverrides.Count > BlueprintLimits.MaxBindings)
                throw new RequestException("INVALID_PARAMS", "Too many parameter binding overrides.");
            foreach (var (slot, val) in parameterOverrides)
            {
                SsisStudioLimits.RequireBounded(slot, "parameterSlot", BlueprintLimits.MaxSlotNameChars);
                SsisStudioLimits.RequireBounded(val ?? string.Empty, "parameterBinding", SsisGraphLimits.MaxRefIdChars, allowEmpty: true);
                if (!string.IsNullOrWhiteSpace(val)) paramMap[slot] = val.Trim();
            }
        }

        var varMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (variableOverrides is not null)
        {
            if (variableOverrides.Count > BlueprintLimits.MaxBindings)
                throw new RequestException("INVALID_PARAMS", "Too many variable binding overrides.");
            foreach (var (slot, val) in variableOverrides)
            {
                SsisStudioLimits.RequireBounded(slot, "variableSlot", BlueprintLimits.MaxSlotNameChars);
                SsisStudioLimits.RequireBounded(val ?? string.Empty, "variableBinding", SsisGraphLimits.MaxRefIdChars, allowEmpty: true);
                if (!string.IsNullOrWhiteSpace(val)) varMap[slot] = val.Trim();
            }
        }

        var colMap = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase);
        if (inputColumnOverrides is not null)
        {
            if (inputColumnOverrides.Count > BlueprintLimits.MaxBindings)
                throw new RequestException("INVALID_PARAMS", "Too many input column binding overrides.");
            foreach (var (slot, b) in inputColumnOverrides)
            {
                SsisStudioLimits.RequireBounded(slot, "inputColumnSlot", BlueprintLimits.MaxSlotNameChars);
                SsisStudioLimits.RequireBounded(b.UpstreamComponentId, "upstreamComponentId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                SsisStudioLimits.RequireBounded(b.UpstreamOutputId, "upstreamOutputId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                SsisStudioLimits.RequireBounded(b.LineageId, "lineageId", SsisDataFlowLimits.MaxRefIdChars);
                SsisStudioLimits.RequireBounded(b.ColumnName, "columnName", SsisDataFlowLimits.MaxNameChars);
                colMap[slot] = new BlueprintInputColumnBinding(
                    b.UpstreamComponentId,
                    b.UpstreamOutputId,
                    b.LineageId,
                    b.ColumnName,
                    b.DataType,
                    b.Length,
                    b.Precision,
                    b.Scale,
                    b.CodePage);
            }
        }

        var projectConns = LoadProjectConnections(canonicalRoot, projectPath);
        return new BlueprintReapplyOptions
        {
            ConnectionBindingOverrides = connMap,
            ParameterBindingOverrides = paramMap,
            VariableBindingOverrides = varMap,
            InputColumnBindingOverrides = colMap,
            NamePrefixOverride = string.IsNullOrWhiteSpace(namePrefixOverride) ? null : namePrefixOverride,
            TargetServerVersion = ParseTargetServerVersion(targetServerVersion),
            ProjectConnectionManagers = projectConns,
        };
    }

    public static Dictionary<string, SsisStudioNodeGeometryDto> ToLayoutNodesDto(
        IReadOnlyDictionary<string, VariaNodeGeometry> nodes)
    {
        var map = new Dictionary<string, SsisStudioNodeGeometryDto>(StringComparer.Ordinal);
        foreach (var (key, geom) in nodes)
        {
            map[key] = new SsisStudioNodeGeometryDto(geom.X, geom.Y, geom.Width, geom.Height, geom.Collapsed ? true : null);
        }
        return map;
    }

    public static List<ConnectionManagerDocument> LoadProjectConnections(
        string canonicalRoot,
        string? projectPath)
    {
        if (string.IsNullOrWhiteSpace(projectPath))
        {
            return [];
        }

        try
        {
            var resolvedProj = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
            var projDir = Path.GetDirectoryName(resolvedProj);
            if (string.IsNullOrEmpty(projDir) || !Directory.Exists(projDir))
            {
                return [];
            }

            var conns = new List<ConnectionManagerDocument>();
            foreach (var file in Directory.EnumerateFiles(projDir, "*.conmgr", SearchOption.TopDirectoryOnly).Take(128))
            {
                if (!SsisPathGuard.TryResolveContainedPath(canonicalRoot, file, out var safeFile, out _))
                {
                    continue;
                }
                try
                {
                    conns.Add(ConnectionManagerSerializer.LoadFile(canonicalRoot, safeFile));
                }
                catch (SsisCoreException)
                {
                    // Skip unreadable connection manager file.
                }
            }
            return conns;
        }
        catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
        {
            return [];
        }
    }

    public static SsisTargetServerVersion ParseTargetServerVersion(string? raw)
    {
        if (!string.IsNullOrWhiteSpace(raw)
            && Enum.TryParse<SsisTargetServerVersion>(raw.Trim(), ignoreCase: true, out var parsed))
        {
            return parsed;
        }
        return SsisTargetServerVersion.SqlServer2022;
    }

    public static void WriteTextAtomic(string containmentRoot, string targetPath, string content) =>
        SsisAtomicFile.WriteUtf8ContainedAtomic(containmentRoot, targetPath, content, createDirectory: true);
}

internal sealed class ListBlueprintsHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.list";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsListArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);

        var list = BlueprintStore.ListBlueprints(args.RootPath);
        return Task.FromResult<object>(new SsisStudioBlueprintsListResult(
            Blueprints: list.Select(BlueprintDtoMapper.ToSummaryDto).ToList()));
    }
}

internal sealed class GetBlueprintHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.get";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsGetArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.Name, "name", BlueprintLimits.MaxNameChars);

        var loaded = BlueprintStore.LoadBlueprint(args.RootPath, args.Name);
        var summary = BlueprintStore.ToSummary(loaded.Manifest, loaded.RelativePath);
        return Task.FromResult<object>(new SsisStudioBlueprintsGetResult(
            Blueprint: BlueprintDtoMapper.ToSummaryDto(summary),
            LayoutNodes: BlueprintDtoMapper.ToLayoutNodesDto(loaded.Layout.Nodes)));
    }
}

internal sealed class SaveBlueprintHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.save";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsSaveArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.Name, "name", BlueprintLimits.MaxNameChars);
        if (args.Description is not null)
            SsisStudioLimits.RequireBounded(args.Description, "description", BlueprintLimits.MaxDescriptionChars, allowEmpty: true);
        if (args.Version is not null)
            SsisStudioLimits.RequireBounded(args.Version, "version", BlueprintLimits.MaxVersionChars, allowEmpty: true);
        if (args.ProjectPath is not null)
            SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars, allowEmpty: true);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);

        if (!BlueprintKinds.IsValid(args.Kind))
            throw new RequestException("INVALID_PARAMS", $"Unsupported blueprint kind '{args.Kind}'.");
        if (args.SelectedIds is null || args.SelectedIds.Count == 0 || args.SelectedIds.Count > 512)
            throw new RequestException("INVALID_PARAMS", "selectedIds must contain between 1 and 512 entries.");
        foreach (var id in args.SelectedIds)
        {
            SsisStudioLimits.RequireBounded(id, "selectedId", SsisGraphLimits.MaxRefIdChars);
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");
        var safeBlueprintName = BlueprintStore.ValidateBlueprintName(args.Name);
        var blueprintDir = BlueprintStore.ResolveBlueprintDirectory(canonicalRoot, safeBlueprintName);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, blueprintDir], token).ConfigureAwait(false);

        var projectConnections = BlueprintDtoMapper.LoadProjectConnections(canonicalRoot, args.ProjectPath);
        var exportOptions = new BlueprintExportOptions(
            Name: args.Name,
            Description: args.Description ?? string.Empty,
            Version: string.IsNullOrWhiteSpace(args.Version) ? "1.0.0" : args.Version!,
            ProjectConnectionManagers: projectConnections);

        BlueprintExportResult exported;
        if (args.Kind == BlueprintKinds.ControlFlow)
        {
            var (package, _) = PackageGraphMapper.LoadPackageForEditing(
                state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
            if (args.Executables is not null && args.PrecedenceConstraints is not null)
            {
                PackageGraphMapper.MergeGraphIntoPackage(
                    package,
                    args.Executables,
                    args.PrecedenceConstraints,
                    args.EventHandlers ?? []);
            }
            var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
            exported = BlueprintExporter.ExportControlFlow(package, args.SelectedIds, exportOptions, sidecar, canonicalRoot);
        }
        else
        {
            SsisStudioLimits.RequireBounded(args.TaskId ?? string.Empty, "taskId", SsisDataFlowLimits.MaxRefIdChars);
            var (package, task, sidecar) = SchemaPropagationDtoMapper.LoadMergedInMemoryPipeline(
                state,
                canonicalRoot,
                resolvedPkg,
                args.TaskId!,
                args.SolutionSessionId,
                args.ProjectKey,
                args.Components,
                args.Paths);
            exported = BlueprintExporter.ExportDataFlow(package, task, args.SelectedIds, exportOptions, sidecar, canonicalRoot);
        }

        var savedSummary = BlueprintStore.SaveBlueprint(
            canonicalRoot,
            exported.Manifest,
            exported.FragmentXml,
            exported.Layout,
            exported.EmbeddedScriptFiles);

        return new SsisStudioBlueprintsSaveResult(
            Saved: true,
            Blueprint: BlueprintDtoMapper.ToSummaryDto(savedSummary));
    }
}

internal sealed class InstantiateBlueprintHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.instantiate";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsInstantiateArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.BlueprintName, "blueprintName", BlueprintLimits.MaxNameChars);
        if (args.TargetContainerId is not null)
            SsisStudioLimits.RequireBounded(args.TargetContainerId, "targetContainerId", SsisGraphLimits.MaxRefIdChars, allowEmpty: true);
        if (args.TaskId is not null)
            SsisStudioLimits.RequireBounded(args.TaskId, "taskId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
        if (args.NamePrefix is not null)
            SsisStudioLimits.RequireBounded(args.NamePrefix, "namePrefix", 64, allowEmpty: true);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (!double.IsFinite(args.DropX) || !double.IsFinite(args.DropY))
            throw new RequestException("INVALID_PARAMS", "dropX and dropY must be finite numbers.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var blueprint = BlueprintStore.LoadBlueprint(canonicalRoot, args.BlueprintName);

        var connBindings = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase);
        if (args.ConnectionBindings is not null)
        {
            if (args.ConnectionBindings.Count > BlueprintLimits.MaxBindings)
                throw new RequestException("INVALID_PARAMS", "Too many connection bindings.");
            foreach (var (slot, b) in args.ConnectionBindings)
            {
                SsisStudioLimits.RequireBounded(slot, "connectionSlot", BlueprintLimits.MaxSlotNameChars);
                SsisStudioLimits.RequireBounded(b.ConnectionManagerId, "connectionManagerId", SsisGraphLimits.MaxRefIdChars);
                SsisStudioLimits.RequireBounded(b.ConnectionManagerRefId, "connectionManagerRefId", SsisGraphLimits.MaxRefIdChars);
                connBindings[slot] = new BlueprintConnectionBinding(b.ConnectionManagerId, b.ConnectionManagerRefId);
            }
        }

        var paramBindings = ValidateStringBindings(args.ParameterBindings, "parameterBindings");
        var varBindings = ValidateStringBindings(args.VariableBindings, "variableBindings");

        var inputColBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase);
        if (args.InputColumnBindings is not null)
        {
            if (args.InputColumnBindings.Count > BlueprintLimits.MaxBindings)
                throw new RequestException("INVALID_PARAMS", "Too many input column bindings.");
            foreach (var (slot, b) in args.InputColumnBindings)
            {
                SsisStudioLimits.RequireBounded(slot, "inputColumnSlot", BlueprintLimits.MaxSlotNameChars);
                SsisStudioLimits.RequireBounded(b.UpstreamComponentId, "upstreamComponentId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                SsisStudioLimits.RequireBounded(b.UpstreamOutputId, "upstreamOutputId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                SsisStudioLimits.RequireBounded(b.LineageId, "lineageId", SsisDataFlowLimits.MaxRefIdChars);
                SsisStudioLimits.RequireBounded(b.ColumnName, "columnName", SsisDataFlowLimits.MaxNameChars);
                inputColBindings[slot] = new BlueprintInputColumnBinding(
                    b.UpstreamComponentId,
                    b.UpstreamOutputId,
                    b.LineageId,
                    b.ColumnName,
                    b.DataType,
                    b.Length,
                    b.Precision,
                    b.Scale,
                    b.CodePage);
            }
        }

        var options = new BlueprintInstantiationOptions
        {
            DropX = args.DropX,
            DropY = args.DropY,
            NamePrefix = args.NamePrefix,
            ConnectionBindings = connBindings,
            ParameterBindings = paramBindings,
            VariableBindings = varBindings,
            InputColumnBindings = inputColBindings,
            TargetServerVersion = BlueprintDtoMapper.ParseTargetServerVersion(args.TargetServerVersion),
        };

        if (blueprint.Manifest.Kind == BlueprintKinds.ControlFlow)
        {
            var (package, _) = PackageGraphMapper.LoadPackageForEditing(
                state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
            if (args.Executables is not null && args.PrecedenceConstraints is not null)
            {
                PackageGraphMapper.MergeGraphIntoPackage(
                    package,
                    args.Executables,
                    args.PrecedenceConstraints,
                    args.EventHandlers ?? []);
            }

            DtsxExecutable? targetContainer = null;
            if (!string.IsNullOrWhiteSpace(args.TargetContainerId))
            {
                targetContainer = FindExecutableByIdOrRef(package.Executables, args.TargetContainerId!);
            }

            var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
            var expanded = BlueprintInstantiator.InstantiateControlFlow(
                package, blueprint, options, sidecar, canonicalRoot, targetContainer);

            // Persist additive script & blueprint instance metadata in .varia.json without mutating .dtsx on disk
            // (the renderer pushes expanded executables/constraints as a single undoable ControlFlowHistory step).
            if (expanded.AddedScriptBindings.Count > 0 || sidecar.BlueprintInstances is { Count: > 0 })
            {
                VariaLayoutSerializer.SaveFile(canonicalRoot, resolvedPkg, sidecar);
            }

            return new SsisStudioBlueprintsInstantiateResult(
                Kind: BlueprintKinds.ControlFlow,
                InstanceId: expanded.InstanceId,
                InstanceRef: BlueprintDtoMapper.ToInstanceRefDto(expanded.InstanceRef),
                AddedExecutables: expanded.AddedExecutables.Select(PackageGraphMapper.ToExecutableDto).ToList(),
                AddedConstraints: PackageGraphMapper.ToConstraintDtos(expanded.AddedConstraints, expanded.AddedExecutables),
                AddedLayoutNodes: BlueprintDtoMapper.ToLayoutNodesDto(expanded.AddedLayoutNodes),
                DataFlow: null,
                LinkedScriptTargetIds: expanded.AddedScriptBindings
                    .Where(kv => kv.Value.IsLinked == true)
                    .Select(kv => kv.Key)
                    .ToList());
        }
        else
        {
            SsisStudioLimits.RequireBounded(args.TaskId ?? string.Empty, "taskId", SsisDataFlowLimits.MaxRefIdChars);
            var (package, task, sidecar) = SchemaPropagationDtoMapper.LoadMergedInMemoryPipeline(
                state,
                canonicalRoot,
                resolvedPkg,
                args.TaskId!,
                args.SolutionSessionId,
                args.ProjectKey,
                args.Components,
                args.Paths);

            var expanded = BlueprintInstantiator.InstantiateDataFlow(
                package, task, blueprint, options, sidecar, canonicalRoot);

            var lineage = DataFlowLineageEngine.Analyze(task.DataFlow!);
            var dataFlowDto = DataFlowDtoMapper.BuildLoadResult(package, task, sidecar, lineage);

            // The designer sends the components back as edits, which carry less than the blueprint's XML and spell ids their own
            // way. The snapshot must be of what its first save writes, or an untouched insert reads as edited.
            var (_, savedTask, _) = SchemaPropagationDtoMapper.LoadMergedInMemoryPipeline(
                state,
                canonicalRoot,
                resolvedPkg,
                args.TaskId!,
                args.SolutionSessionId,
                args.ProjectKey,
                dataFlowDto.Components.Select(ToComponentEdit).ToList(),
                dataFlowDto.Paths.Select(p => new SsisStudioDataFlowPathEditDto(p.Id, p.StartId, p.EndId, p.RefId, p.Name)).ToList());
            var instanceRef = expanded.InstanceRef with
            {
                InstanceSnapshotHash = BlueprintUpdater.ComputeDataFlowInstanceSnapshotHash(savedTask, expanded.InstanceRef.MemberIds),
            };
            (sidecar.BlueprintInstances ??= new SortedDictionary<string, VariaBlueprintInstanceRef>(StringComparer.Ordinal))[expanded.InstanceId] = instanceRef;
            VariaLayoutSerializer.SaveFile(canonicalRoot, resolvedPkg, sidecar);

            return new SsisStudioBlueprintsInstantiateResult(
                Kind: BlueprintKinds.DataFlow,
                InstanceId: expanded.InstanceId,
                InstanceRef: BlueprintDtoMapper.ToInstanceRefDto(instanceRef),
                AddedExecutables: null,
                AddedConstraints: null,
                AddedLayoutNodes: BlueprintDtoMapper.ToLayoutNodesDto(expanded.AddedLayoutNodes),
                DataFlow: dataFlowDto,
                LinkedScriptTargetIds: expanded.AddedScriptBindings
                    .Where(kv => kv.Value.IsLinked == true)
                    .Select(kv => kv.Key)
                    .ToList());
        }
    }

    private static SsisStudioDataFlowComponentEditDto ToComponentEdit(SsisStudioDataFlowComponentDto c) =>
        new(c.Id, c.Name, c.ComponentClassId, c.RefId, c.Description, null, c.Properties, c.Connections, c.InputDetails, c.OutputDetails);

    private static Dictionary<string, string> ValidateStringBindings(Dictionary<string, string>? input, string fieldName)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (input is null) return map;
        if (input.Count > BlueprintLimits.MaxBindings)
            throw new RequestException("INVALID_PARAMS", $"Too many {fieldName}.");
        foreach (var (slot, val) in input)
        {
            SsisStudioLimits.RequireBounded(slot, fieldName, BlueprintLimits.MaxSlotNameChars);
            SsisStudioLimits.RequireBounded(val ?? string.Empty, fieldName, SsisGraphLimits.MaxRefIdChars, allowEmpty: true);
            if (!string.IsNullOrWhiteSpace(val))
            {
                map[slot] = val.Trim();
            }
        }
        return map;
    }

    private static DtsxExecutable? FindExecutableByIdOrRef(List<DtsxExecutable> list, string id)
    {
        foreach (var exec in list)
        {
            if ((!string.IsNullOrWhiteSpace(exec.DtsId) && exec.DtsId.Equals(id, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrWhiteSpace(exec.RefId) && exec.RefId.Equals(id, StringComparison.OrdinalIgnoreCase))
                || exec.ObjectName.Equals(id, StringComparison.OrdinalIgnoreCase))
            {
                return exec;
            }
            var nested = FindExecutableByIdOrRef(exec.Executables, id);
            if (nested is not null) return nested;
        }
        return null;
    }
}

internal sealed class DeleteBlueprintHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.delete";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsDeleteArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.Name, "name", BlueprintLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var safeBlueprintName = BlueprintStore.ValidateBlueprintName(args.Name);
        var blueprintDir = BlueprintStore.ResolveBlueprintDirectory(canonicalRoot, safeBlueprintName);
        using var fileLock = await state.AcquireFileLockAsync(blueprintDir, token).ConfigureAwait(false);

        var deleted = BlueprintStore.DeleteBlueprint(canonicalRoot, safeBlueprintName);
        return new SsisStudioBlueprintsDeleteResult(Deleted: deleted);
    }
}

/// <summary>
/// Prepares a Shared Script from the Solution Library for Control Flow (<c>scriptTask</c>) or Data Flow
/// (<c>scriptComponent</c>) insertion in either <c>linked</c> (pointing <c>.varia.json</c> <c>sourcePath</c>
/// at <c>shared-scripts/&lt;Name&gt;/</c>) or <c>copy</c> (scaffolding a package-local copy under
/// <c>scripts/&lt;Package&gt;/&lt;Task&gt;/</c>) mode, allocating a fresh collision-free <c>VSTAProjectName</c>.
/// Does NOT mutate <c>.dtsx</c> on disk so the renderer pushes a single undoable canvas operation.
/// </summary>
internal sealed class InsertSharedScriptHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.insertSharedScript";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioInsertSharedScriptArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SharedSourcePath, "sharedSourcePath", SsisStudioLimits.MaxPathChars);
        if (args.DisplayName is not null)
            SsisStudioLimits.RequireBounded(args.DisplayName, "displayName", SsisGraphLimits.MaxNameChars, allowEmpty: true);
        if (args.TargetPrefix is not null)
            SsisStudioLimits.RequireBounded(args.TargetPrefix, "targetPrefix", SsisGraphLimits.MaxRefIdChars, allowEmpty: true);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);

        if (args.Kind is not ("scriptTask" or "scriptComponent"))
            throw new RequestException("INVALID_PARAMS", "kind must be 'scriptTask' or 'scriptComponent'.");
        if (args.Mode is not ("linked" or "copy"))
            throw new RequestException("INVALID_PARAMS", "mode must be 'linked' or 'copy'.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var normalizedShared = SsisPathGuard.NormalizeRelativeSsisPath(args.SharedSourcePath);
        _ = SsisPathGuard.ResolveContainedPath(canonicalRoot, normalizedShared);

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (sharedManifest, sharedSources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, normalizedShared);
        var (package, _) = PackageGraphMapper.LoadPackageForEditing(
            state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);

        var baseName = !string.IsNullOrWhiteSpace(args.DisplayName)
            ? args.DisplayName!.Trim()
            : Path.GetFileName(normalizedShared.TrimEnd('/'));
        if (string.IsNullOrWhiteSpace(baseName)) baseName = args.Kind == "scriptTask" ? "Script Task" : "Script Component";

        var guid = Guid.NewGuid();
        var vstaProjectName = (args.Kind == "scriptTask" ? "ST_" : "SC_") + guid.ToString("N");
        var dtsId = "{" + guid.ToString("D").ToUpperInvariant() + "}";
        var isLinked = args.Mode == "linked";
        var targetServerVersion = BlueprintDtoMapper.ParseTargetServerVersion(args.TargetServerVersion);

        string effectiveSourcePath;
        if (isLinked)
        {
            effectiveSourcePath = normalizedShared;
        }
        else
        {
            var baseLocal = ExternalizedScriptStore.GetDefaultSourcePath(package.ObjectName, baseName);
            effectiveSourcePath = baseLocal;
            var suffix = 2;
            while (SsisPathGuard.TryResolveContainedPath(canonicalRoot, effectiveSourcePath, out var existingDir, out _)
                && (Directory.Exists(existingDir) || File.Exists(existingDir)))
            {
                effectiveSourcePath = SsisPathGuard.NormalizeRelativeSsisPath($"{baseLocal}_{suffix++}");
            }

            var targetDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, effectiveSourcePath);
            Directory.CreateDirectory(targetDir);

            foreach (var src in sharedSources)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(src.RelativePath);
                if (rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)) continue;
                var full = SsisPathGuard.ResolveContainedPath(targetDir, rel);
                BlueprintDtoMapper.WriteTextAtomic(targetDir, full, src.Content.Replace("\r\n", "\n"));
            }

            var localManifest = new SsisScriptManifest
            {
                SchemaVersion = SsisScriptManifest.CurrentSchemaVersion,
                Kind = args.Kind,
                VstaProjectName = vstaProjectName,
                Language = string.IsNullOrWhiteSpace(sharedManifest.Language) ? "CSharp" : sharedManifest.Language,
                TargetServerVersion = targetServerVersion.ToString(),
                EntryPoint = string.IsNullOrWhiteSpace(sharedManifest.EntryPoint) ? "Main" : sharedManifest.EntryPoint,
                Tier = sharedManifest.Tier,
                IsShared = false,
                ReadOnlyVariables = sharedManifest.ReadOnlyVariables.ToList(),
                ReadWriteVariables = sharedManifest.ReadWriteVariables.ToList(),
                SharedLibraries = sharedManifest.SharedLibraries.ToList(),
                Contract = sharedManifest.Contract,
            };
            var manifestPath = SsisPathGuard.ResolveContainedPath(targetDir, SsisScriptManifest.FileName);
            BlueprintDtoMapper.WriteTextAtomic(targetDir, manifestPath, SsisScriptManifestSerializer.Write(localManifest));
        }

        string targetId;
        var effectiveDisplayName = baseName;
        string? objectDataXml = null;
        if (args.Kind == "scriptTask")
        {
            targetId = dtsId;
            var scriptProj = new ScriptTaskProject
            {
                ProjectName = vstaProjectName,
                Language = string.IsNullOrWhiteSpace(sharedManifest.Language) ? "CSharp" : sharedManifest.Language,
                EntryPoint = string.IsNullOrWhiteSpace(sharedManifest.EntryPoint) ? "Main" : sharedManifest.EntryPoint,
            };
            scriptProj.ReadOnlyVariables.AddRange(sharedManifest.ReadOnlyVariables);
            scriptProj.ReadWriteVariables.AddRange(sharedManifest.ReadWriteVariables);
            foreach (var src in sharedSources)
            {
                if (src.RelativePath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)) continue;
                scriptProj.ProjectItems.Add(src);
            }
            var objDataEl = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName),
                ScriptTaskProjectCodec.ToElement(scriptProj, includeBinaries: false));
            objectDataXml = objDataEl.ToString(SaveOptions.DisableFormatting);
        }
        else
        {
            var prefix = !string.IsNullOrWhiteSpace(args.TargetPrefix)
                ? args.TargetPrefix!.TrimEnd('\\')
                : $"{package.RefId}\\Data Flow Task";
            var existingTargetIds = new HashSet<string>(sidecar.Scripts.Keys, StringComparer.OrdinalIgnoreCase);
            CollectExistingDataFlowComponentRefIds(package.Executables, existingTargetIds);
            targetId = $"{prefix}\\{effectiveDisplayName}";
            var compSuffix = 2;
            while (existingTargetIds.Contains(targetId))
            {
                effectiveDisplayName = $"{baseName} {compSuffix++}";
                targetId = $"{prefix}\\{effectiveDisplayName}";
            }
        }

        sidecar.Scripts[targetId] = new VariaScriptBinding(
            Kind: args.Kind,
            TargetId: targetId,
            ProjectName: vstaProjectName,
            SourcePath: effectiveSourcePath,
            Tier: sharedManifest.Tier,
            SyncBinaryToSourceDtsx: false,
            IsLinked: isLinked);
        VariaLayoutSerializer.SaveFile(canonicalRoot, resolvedPkg, sidecar);

        return new SsisStudioInsertSharedScriptResult(
            Kind: args.Kind,
            Mode: args.Mode,
            IsLinked: isLinked,
            TargetId: targetId,
            DtsId: dtsId,
            DisplayName: effectiveDisplayName,
            VstaProjectName: vstaProjectName,
            SourcePath: effectiveSourcePath,
            Tier: sharedManifest.Tier,
            ObjectDataXml: objectDataXml);
    }

    private static void CollectExistingDataFlowComponentRefIds(
        IEnumerable<DtsxExecutable> executables,
        HashSet<string> target)
    {
        foreach (var exec in executables)
        {
            if (exec.DataFlow is not null)
            {
                foreach (var comp in exec.DataFlow.Components)
                {
                    if (!string.IsNullOrWhiteSpace(comp.RefId)) target.Add(comp.RefId);
                }
            }
            if (exec.Executables.Count > 0)
            {
                CollectExistingDataFlowComponentRefIds(exec.Executables, target);
            }
        }
    }
}

/// <summary>
/// Scans open solution packages (or a single package/blueprint filter) for tracked blueprint instances
/// in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c>, reporting version drift, missing blueprints,
/// local edit warnings, and any new required slots added by updated blueprints.
/// </summary>
internal sealed class CheckBlueprintUpdatesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.checkUpdates";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsCheckUpdatesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        if (args.PackagePath is not null)
            SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars, allowEmpty: true);
        if (args.BlueprintName is not null)
            SsisStudioLimits.RequireBounded(args.BlueprintName, "blueprintName", BlueprintLimits.MaxNameChars, allowEmpty: true);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var targets = ResolveScanTargets(canonicalRoot, args);
        var results = new List<SsisStudioBlueprintInstanceUpdateDto>();

        foreach (var target in targets)
        {
            token.ThrowIfCancellationRequested();
            if (results.Count >= BlueprintLimits.MaxInstancesPerUpdateCheck)
            {
                break;
            }

            string resolvedPkg;
            try
            {
                resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, target.PackagePath);
            }
            catch (SsisCoreException)
            {
                continue;
            }
            if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase) || !File.Exists(resolvedPkg))
            {
                continue;
            }

            // Fast-path: skip packages that do not have a .varia/<Package>.dtsx.varia.json sidecar on disk!
            string sidecarPath;
            try
            {
                sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
            }
            catch (SsisCoreException)
            {
                continue;
            }
            if (!File.Exists(sidecarPath))
            {
                continue;
            }

            VariaLayoutSidecar sidecar;
            try
            {
                var sidecarInfo = new FileInfo(sidecarPath);
                if (sidecarInfo.Length > VariaLayoutSerializer.MaxSidecarBytes) continue;
                sidecar = VariaLayoutSerializer.ParseJson(File.ReadAllText(sidecarPath, Encoding.UTF8));
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                continue;
            }
            if (sidecar.BlueprintInstances is null || sidecar.BlueprintInstances.Count == 0)
            {
                continue;
            }

            DtsxPackage package;
            try
            {
                (package, _) = PackageGraphMapper.LoadPackageForEditing(
                    state,
                    canonicalRoot,
                    resolvedPkg,
                    args.SolutionSessionId,
                    target.ProjectKey ?? args.ProjectKey);
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                continue;
            }

            var projectConns = BlueprintDtoMapper.LoadProjectConnections(canonicalRoot, target.ProjectPath);
            var pkgUpdates = BlueprintUpdater.CheckPackageUpdates(
                canonicalRoot,
                resolvedPkg,
                package,
                sidecar,
                args.BlueprintName,
                projectConns);

            foreach (var item in pkgUpdates)
            {
                if (results.Count >= BlueprintLimits.MaxInstancesPerUpdateCheck) break;
                results.Add(new SsisStudioBlueprintInstanceUpdateDto(
                    PackageId: target.PackageId,
                    PackageName: !string.IsNullOrWhiteSpace(target.PackageName) ? target.PackageName : item.PackageName,
                    InstanceId: item.InstanceId,
                    BlueprintName: item.BlueprintName,
                    Kind: item.Kind,
                    Status: item.Status,
                    InstalledVersion: item.InstalledVersion,
                    LatestVersion: item.LatestVersion,
                    InstalledContentHash: item.InstalledContentHash,
                    LatestContentHash: item.LatestContentHash,
                    HasLocalEdits: item.HasLocalEdits,
                    NamePrefix: item.NamePrefix,
                    SlotBindings: new Dictionary<string, string>(item.SlotBindings, StringComparer.Ordinal),
                    MemberIds: item.MemberIds.ToList(),
                    MissingRequiredSlots: BlueprintDtoMapper.ToSlotsDto(item.MissingRequiredSlots),
                    LatestSlots: item.LatestSlots is null ? null : BlueprintDtoMapper.ToSlotsDto(item.LatestSlots),
                    ProjectId: target.ProjectId));
            }
        }

        return Task.FromResult<object>(new SsisStudioBlueprintsCheckUpdatesResult(Instances: results));
    }

    private static List<SsisStudioBlueprintUpdatePackageTargetDto> ResolveScanTargets(
        string canonicalRoot,
        SsisStudioBlueprintsCheckUpdatesArgs args)
    {
        if (args.Packages is { Count: > 0 })
        {
            if (args.Packages.Count > BlueprintLimits.MaxPackagesPerUpdateCheck)
                throw new RequestException("INVALID_PARAMS", $"Too many packages in update check (max {BlueprintLimits.MaxPackagesPerUpdateCheck}).");

            var list = new List<SsisStudioBlueprintUpdatePackageTargetDto>(args.Packages.Count);
            foreach (var p in args.Packages)
            {
                SsisStudioLimits.RequireBounded(p.PackageId, "packageId", SsisStudioLimits.MaxNameChars);
                SsisStudioLimits.RequireBounded(p.PackageName, "packageName", SsisStudioLimits.MaxNameChars);
                SsisStudioLimits.RequireBounded(p.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
                if (p.ProjectId is not null)
                    SsisStudioLimits.RequireBounded(p.ProjectId, "projectId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
                if (p.ProjectKey is not null)
                    SsisStudioLimits.RequireBounded(p.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);
                if (p.ProjectPath is not null)
                    SsisStudioLimits.RequireBounded(p.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars, allowEmpty: true);
                list.Add(p);
            }
            return list;
        }

        if (!string.IsNullOrWhiteSpace(args.PackagePath))
        {
            var resolved = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
            var pkgName = Path.GetFileName(resolved);
            return [new SsisStudioBlueprintUpdatePackageTargetDto(pkgName, pkgName, resolved, ProjectKey: args.ProjectKey)];
        }

        // Fallback: enumerate contained .dtsx files beneath canonicalRoot (skipping .git, bin, obj, blueprints).
        var discovered = new List<SsisStudioBlueprintUpdatePackageTargetDto>();
        var queue = new Queue<(string Dir, int Depth)>();
        queue.Enqueue((canonicalRoot, 0));
        while (queue.Count > 0 && discovered.Count < BlueprintLimits.MaxPackagesPerUpdateCheck)
        {
            var (dir, depth) = queue.Dequeue();
            IEnumerable<string> files;
            try { files = Directory.EnumerateFiles(dir, "*.dtsx", SearchOption.TopDirectoryOnly); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }

            foreach (var f in files.OrderBy(static p => p, StringComparer.OrdinalIgnoreCase))
            {
                if (discovered.Count >= BlueprintLimits.MaxPackagesPerUpdateCheck) break;
                if (!SsisPathGuard.TryResolveContainedPath(canonicalRoot, f, out var safeFile, out _)) continue;
                var rel = Path.GetRelativePath(canonicalRoot, safeFile).Replace('\\', '/');
                discovered.Add(new SsisStudioBlueprintUpdatePackageTargetDto(rel, Path.GetFileName(safeFile), safeFile, ProjectKey: args.ProjectKey));
            }

            if (depth >= 6) continue;
            IEnumerable<string> subDirs;
            try { subDirs = Directory.EnumerateDirectories(dir, "*", SearchOption.TopDirectoryOnly); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }

            foreach (var sub in subDirs.OrderBy(static d => d, StringComparer.OrdinalIgnoreCase))
            {
                var name = Path.GetFileName(sub);
                if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                    || name.Equals(".varia", StringComparison.OrdinalIgnoreCase)
                    || name.Equals(BlueprintStore.BlueprintsFolderName, StringComparison.OrdinalIgnoreCase)
                    || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("obj", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("node_modules", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (SsisPathGuard.TryResolveContainedPath(canonicalRoot, sub, out var safeSub, out _, allowRoot: false))
                {
                    queue.Enqueue((safeSub, depth + 1));
                }
            }
        }
        return discovered;
    }
}

/// <summary>
/// Strictly in-memory preview (zero disk writes) of re-applying an updated blueprint to a tracked instance,
/// returning a full <see cref="SsisStudioSemanticDiffResult"/> along with warnings and any new required slots.
/// </summary>
internal sealed class PreviewBlueprintReapplyHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.previewReapply";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsPreviewReapplyArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.InstanceId, "instanceId", BlueprintLimits.MaxSlotNameChars);
        if (args.ProjectPath is not null)
            SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars, allowEmpty: true);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.NamePrefixOverride is not null)
            SsisStudioLimits.RequireBounded(args.NamePrefixOverride, "namePrefixOverride", 64, allowEmpty: true);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var (package, _) = PackageGraphMapper.LoadPackageForEditing(
            state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);

        var reapplyOpts = BlueprintDtoMapper.BuildReapplyOptions(
            canonicalRoot,
            args.ProjectPath,
            args.TargetServerVersion,
            args.NamePrefixOverride,
            args.ConnectionBindingOverrides,
            args.ParameterBindingOverrides,
            args.VariableBindingOverrides,
            args.InputColumnBindingOverrides);

        var rawProjectDir = !string.IsNullOrWhiteSpace(args.ProjectPath)
            ? Path.GetDirectoryName(SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath))
            : Path.GetDirectoryName(resolvedPkg);
        var projectDir = !string.IsNullOrWhiteSpace(rawProjectDir)
            && !string.Equals(rawProjectDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                canonicalRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)
            ? rawProjectDir
            : null;
        var hints = ComponentHintsConfig.LoadForWorkspace(canonicalRoot, projectDir);
        var relPath = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');

        var preview = BlueprintUpdater.PreviewReapply(
            canonicalRoot,
            package,
            sidecar,
            args.InstanceId,
            reapplyOpts,
            relativePath: relPath,
            hints: hints);

        return Task.FromResult<object>(new SsisStudioBlueprintsPreviewReapplyResult(
            InstanceId: preview.InstanceId,
            BlueprintName: preview.BlueprintName,
            Kind: preview.Kind,
            InstalledVersion: preview.InstalledVersion,
            LatestVersion: preview.LatestVersion,
            HasLocalEdits: preview.HasLocalEdits,
            CanApply: preview.CanApply,
            Warnings: preview.Warnings.ToList(),
            MissingRequiredSlots: BlueprintDtoMapper.ToSlotsDto(preview.MissingRequiredSlots),
            PreservedSlotBindings: new Dictionary<string, string>(preview.PreservedSlotBindings, StringComparer.Ordinal),
            SemanticDiff: BlueprintDtoMapper.ToSemanticDiffDto(preview.SemanticDiff),
            UpdatedMemberIds: preview.UpdatedMemberIds.ToList(),
            UpdatedContentHash: preview.UpdatedContentHash,
            UpdatedInstanceSnapshotHash: preview.UpdatedInstanceSnapshotHash));
    }
}

/// <summary>
/// Atomically applies a confirmed blueprint update to a target package (<c>.dtsx</c> + <c>.varia/&lt;Package&gt;.dtsx.varia.json</c>),
/// validating all paths via <see cref="SsisPathGuard"/>, preserving encryption level and external constraints/paths, and
/// invalidating solution search caches via <see cref="SsisStudioDispatcher"/>.
/// </summary>
internal sealed class ReapplyBlueprintHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.reapply";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsReapplyArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.InstanceId, "instanceId", BlueprintLimits.MaxSlotNameChars);
        if (args.ProjectPath is not null)
            SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars, allowEmpty: true);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.NamePrefixOverride is not null)
            SsisStudioLimits.RequireBounded(args.NamePrefixOverride, "namePrefixOverride", 64, allowEmpty: true);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(
            state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);

        // Fail closed on UserKey (DPAPI) or password-protected packages without an unlocked password — never downgrade encryption!
        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "UserKey (DPAPI) encrypted packages cannot be saved in plaintext; change ProtectionLevel or save via Varia.SsisHost.");
        }

        string? effectivePassword = passwordUsed;
        if (SsisProjectInspector.RequiresPassword(package.ProtectionLevel))
        {
            if (string.IsNullOrEmpty(effectivePassword)
                && !string.IsNullOrWhiteSpace(args.SolutionSessionId)
                && !string.IsNullOrWhiteSpace(args.ProjectKey)
                && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cached))
            {
                effectivePassword = cached;
            }
            if (string.IsNullOrEmpty(effectivePassword))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidPassword,
                    "Password-protected package requires an unlocked project session before re-applying a blueprint.");
            }
        }

        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
        var reapplyOpts = BlueprintDtoMapper.BuildReapplyOptions(
            canonicalRoot,
            args.ProjectPath,
            args.TargetServerVersion,
            args.NamePrefixOverride,
            args.ConnectionBindingOverrides,
            args.ParameterBindingOverrides,
            args.VariableBindingOverrides,
            args.InputColumnBindingOverrides);

        var rawProjectDir = !string.IsNullOrWhiteSpace(args.ProjectPath)
            ? Path.GetDirectoryName(SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath))
            : Path.GetDirectoryName(resolvedPkg);
        var projectDir = !string.IsNullOrWhiteSpace(rawProjectDir)
            && !string.Equals(rawProjectDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                canonicalRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)
            ? rawProjectDir
            : null;
        var hints = ComponentHintsConfig.LoadForWorkspace(canonicalRoot, projectDir);
        var relPath = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');

        var applied = BlueprintUpdater.ReapplyInMemory(
            canonicalRoot,
            package,
            sidecar,
            args.InstanceId,
            reapplyOpts,
            relativePath: relPath,
            hints: hints);

        var saveMode = args.CleanGitMode == true ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
        SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var xml = DtsxSerializer.Write(applied.UpdatedPackage, saveMode);
        if (SsisProjectInspector.RequiresPassword(applied.UpdatedPackage.ProtectionLevel))
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, effectivePassword!.AsSpan(), applied.UpdatedPackage.ProtectionLevel);
        }

        BlueprintDtoMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, xml);
        VariaLayoutSerializer.SaveFile(canonicalRoot, resolvedPkg, applied.UpdatedSidecar);

        if (!string.IsNullOrWhiteSpace(args.SolutionSessionId))
        {
            state.InvalidateSearchSnapshot(args.SolutionSessionId);
        }
        else
        {
            state.InvalidateAllSearchSnapshots();
        }

        var summary = applied.Summary;
        return new SsisStudioBlueprintsReapplyResult(
            Applied: true,
            InstanceId: summary.InstanceId,
            BlueprintName: summary.BlueprintName,
            Kind: summary.Kind,
            PreviousVersion: summary.InstalledVersion,
            AppliedVersion: summary.LatestVersion,
            HasLocalEdits: summary.HasLocalEdits,
            Warnings: summary.Warnings.ToList(),
            SlotBindings: new Dictionary<string, string>(summary.PreservedSlotBindings, StringComparer.Ordinal),
            MemberIds: summary.UpdatedMemberIds.ToList(),
            ContentHash: summary.UpdatedContentHash,
            InstanceSnapshotHash: summary.UpdatedInstanceSnapshotHash,
            ExecutableCount: applied.UpdatedPackage.Executables.Count,
            SemanticDiff: BlueprintDtoMapper.ToSemanticDiffDto(summary.SemanticDiff));
    }
}
