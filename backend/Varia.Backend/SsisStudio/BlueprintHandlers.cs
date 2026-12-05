using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Blueprints;
using Varia.Ssis.Core.DataFlow;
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
        Scripts: summary.Scripts.Select(ToScriptRefDto).ToList());

    public static SsisStudioBlueprintInstanceRefDto ToInstanceRefDto(VariaBlueprintInstanceRef instanceRef) => new(
        BlueprintName: instanceRef.BlueprintName,
        BlueprintVersion: instanceRef.BlueprintVersion,
        Kind: instanceRef.Kind,
        SlotBindings: instanceRef.SlotBindings is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(instanceRef.SlotBindings, StringComparer.Ordinal),
        MemberIds: instanceRef.MemberIds?.ToList() ?? []);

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

    public static void WriteTextAtomic(string containmentRoot, string targetPath, string content)
    {
        var safeTarget = SsisPathGuard.ResolveContainedPath(containmentRoot, targetPath);
        var dir = Path.GetDirectoryName(safeTarget);
        if (!string.IsNullOrEmpty(dir))
        {
            var safeDir = SsisPathGuard.ResolveContainedPath(containmentRoot, dir, allowRoot: true);
            Directory.CreateDirectory(safeDir);
        }
        var tempPath = safeTarget + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(tempPath, content, Utf8NoBom);
            File.Move(tempPath, safeTarget, overwrite: true);
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch (IOException) { }
            }
        }
    }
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

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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

        return Task.FromResult<object>(new SsisStudioBlueprintsSaveResult(
            Saved: true,
            Blueprint: BlueprintDtoMapper.ToSummaryDto(savedSummary)));
    }
}

internal sealed class InstantiateBlueprintHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.instantiate";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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

            return Task.FromResult<object>(new SsisStudioBlueprintsInstantiateResult(
                Kind: BlueprintKinds.ControlFlow,
                InstanceId: expanded.InstanceId,
                InstanceRef: BlueprintDtoMapper.ToInstanceRefDto(expanded.InstanceRef),
                AddedExecutables: expanded.AddedExecutables.Select(PackageGraphMapper.ToExecutableDto).ToList(),
                AddedConstraints: expanded.AddedConstraints.Select(PackageGraphMapper.ToConstraintDto).ToList(),
                AddedLayoutNodes: BlueprintDtoMapper.ToLayoutNodesDto(expanded.AddedLayoutNodes),
                DataFlow: null,
                LinkedScriptTargetIds: expanded.AddedScriptBindings
                    .Where(kv => kv.Value.IsLinked == true)
                    .Select(kv => kv.Key)
                    .ToList()));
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

            if (expanded.AddedScriptBindings.Count > 0 || sidecar.BlueprintInstances is { Count: > 0 })
            {
                VariaLayoutSerializer.SaveFile(canonicalRoot, resolvedPkg, sidecar);
            }

            var lineage = DataFlowLineageEngine.Analyze(task.DataFlow!);
            var dataFlowDto = DataFlowDtoMapper.BuildLoadResult(package, task, sidecar, lineage);

            return Task.FromResult<object>(new SsisStudioBlueprintsInstantiateResult(
                Kind: BlueprintKinds.DataFlow,
                InstanceId: expanded.InstanceId,
                InstanceRef: BlueprintDtoMapper.ToInstanceRefDto(expanded.InstanceRef),
                AddedExecutables: null,
                AddedConstraints: null,
                AddedLayoutNodes: BlueprintDtoMapper.ToLayoutNodesDto(expanded.AddedLayoutNodes),
                DataFlow: dataFlowDto,
                LinkedScriptTargetIds: expanded.AddedScriptBindings
                    .Where(kv => kv.Value.IsLinked == true)
                    .Select(kv => kv.Key)
                    .ToList()));
        }
    }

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

internal sealed class DeleteBlueprintHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.blueprints.delete";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBlueprintsDeleteArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.Name, "name", BlueprintLimits.MaxNameChars);

        var deleted = BlueprintStore.DeleteBlueprint(args.RootPath, args.Name);
        return Task.FromResult<object>(new SsisStudioBlueprintsDeleteResult(Deleted: deleted));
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

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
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

        return Task.FromResult<object>(new SsisStudioInsertSharedScriptResult(
            Kind: args.Kind,
            Mode: args.Mode,
            IsLinked: isLinked,
            TargetId: targetId,
            DtsId: dtsId,
            DisplayName: effectiveDisplayName,
            VstaProjectName: vstaProjectName,
            SourcePath: effectiveSourcePath,
            Tier: sharedManifest.Tier,
            ObjectDataXml: objectDataXml));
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
