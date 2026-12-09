using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Blueprints;

/// <summary>
/// Deterministic expansion engine for Control Flow and Data Flow Blueprints into pure standard
/// SSDT/DTExec-compatible <c>.dtsx</c> XML:
/// <list type="bullet">
///   <item>Allocates fresh RFC-4122 <c>{GUID}</c> <c>DTSID</c>s for every executable, variable, constraint, and nested Event Handler.</item>
///   <item>Rewrites all <c>RefId</c> paths (including nested Event Handlers) to target package/container/data-flow prefix.</item>
///   <item>Rebinds BOTH <c>ConnectionManagerID</c> (<c>{GUID}</c>) AND <c>ConnectionManagerRefId</c>.</item>
///   <item>Remaps BOTH integer <c>lineageId</c>s (<c>max + 1..k</c>) AND Format-8 RefId-style string <c>lineageId</c>s,
///         updating <c>OutputColumn.lineageId</c>, <c>InputColumn.lineageId</c>, <c>SynchronousInputId</c>,
///         <c>ExternalMetadataColumnId</c>, <c>Path.startId/endId</c>, and <c>#{...}</c>/<c>#&lt;id&gt;</c> expressions,
///         and wiring <c>inputColumns</c> slots to selected upstream output columns.</item>
///   <item>Allocates fresh unique <c>VSTAProjectName</c> (<c>ST_</c>/<c>SC_</c>) per script-bearing instantiation and
///         creates <c>.varia.json</c> script bindings (linked to <c>shared-scripts/</c> or local copy).</item>
///   <item>Records optional <see cref="VariaBlueprintInstanceRef"/> in <c>.varia.json</c> (<c>schemaVersion = 1</c>).</item>
/// </list>
/// </summary>
public static partial class BlueprintInstantiator
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    [GeneratedRegex(@"@\[(\$Project|\$Package|User)::([A-Za-z_][A-Za-z0-9_]*)\]|(\$Project|\$Package|User)::([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])", RegexOptions.IgnoreCase)]
    private static partial Regex ParamOrVarRefRegex();

    private static readonly HashSet<string> ExpressionPropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Expression",
        "FriendlyExpression",
    };

    public static BlueprintControlFlowInstantiationResult InstantiateControlFlow(
        DtsxPackage targetPackage,
        BlueprintPackage blueprint,
        BlueprintInstantiationOptions options,
        VariaLayoutSidecar? sidecar = null,
        string? solutionRoot = null,
        DtsxExecutable? targetContainer = null)
    {
        ArgumentNullException.ThrowIfNull(targetPackage);
        ArgumentNullException.ThrowIfNull(blueprint);
        ArgumentNullException.ThrowIfNull(options);

        if (!string.Equals(blueprint.Manifest.Kind, BlueprintKinds.ControlFlow, StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint '{blueprint.Manifest.Name}' is a '{blueprint.Manifest.Kind}' blueprint, not a Control Flow blueprint.");
        }

        ValidateRequiredSlots(blueprint.Manifest, options, isDataFlow: false);

        var nextGuid = options.GuidFactory ?? Guid.NewGuid;
        var doc = SsisXml.Parse(blueprint.FragmentXml);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint XML fragment is empty.");

        var parsedExecs = new List<DtsxExecutable>();
        var parsedConstraints = new List<DtsxPrecedenceConstraint>();

        var execsEl = root.Element(SsisNamespaces.Dts + "Executables");
        if (execsEl is not null)
        {
            foreach (var el in execsEl.Elements(SsisNamespaces.Dts + "Executable"))
            {
                parsedExecs.Add(DtsxSerializer.ParseExecutable(el));
            }
        }
        var pcsEl = root.Element(SsisNamespaces.Dts + "PrecedenceConstraints");
        if (pcsEl is not null)
        {
            DtsxSerializer.ParsePrecedenceConstraints(pcsEl, parsedConstraints);
        }

        if (parsedExecs.Count == 0)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Control Flow blueprint '{blueprint.Manifest.Name}' contains no executables.");
        }

        var targetExecList = targetContainer?.Executables ?? targetPackage.Executables;
        var targetConstraintList = targetContainer?.PrecedenceConstraints ?? targetPackage.PrecedenceConstraints;
        var targetPrefix = !string.IsNullOrWhiteSpace(options.TargetPrefix)
            ? options.TargetPrefix!.TrimEnd('\\')
            : (targetContainer is not null
                ? (!string.IsNullOrWhiteSpace(targetContainer.RefId) ? targetContainer.RefId : $"Package\\{targetContainer.ObjectName}")
                : (!string.IsNullOrWhiteSpace(targetPackage.RefId) ? targetPackage.RefId : "Package"));

        var existingNames = new HashSet<string>(targetExecList.Select(e => e.ObjectName), StringComparer.OrdinalIgnoreCase);

        // Build connection & parameter/variable replacement maps from manifest slots + options.
        var connRebindMap = BuildConnectionRebindMap(blueprint.Manifest, options);
        var refTextRebindMap = BuildParamAndVarRebindMap(blueprint.Manifest, options);
        var scriptRefByTargetKey = IndexScriptRefs(blueprint.Manifest);

        var refIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var dtsIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var oldRefToNewRefForLayout = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var addedScriptBindings = new Dictionary<string, VariaScriptBinding>(StringComparer.Ordinal);
        var memberIds = new List<string>();

        var availableVariables = CollectScopedVariables(targetPackage, targetContainer);

        foreach (var exec in parsedExecs)
        {
            var baseName = string.IsNullOrWhiteSpace(options.NamePrefix)
                ? exec.ObjectName
                : $"{options.NamePrefix}{exec.ObjectName}";
            var uniqueName = MakeUniqueSiblingName(baseName, existingNames);
            exec.ObjectName = uniqueName;

            RewriteExecutableTree(
                exec,
                targetPrefix,
                targetPackage.ObjectName,
                nextGuid,
                refIdMap,
                dtsIdMap,
                oldRefToNewRefForLayout,
                connRebindMap,
                refTextRebindMap,
                scriptRefByTargetKey,
                blueprint,
                options,
                availableVariables,
                solutionRoot,
                addedScriptBindings,
                memberIds);
        }

        // Rewrite top-level precedence constraints between the newly instantiated executables.
        var existingConstraintNames = new HashSet<string>(targetConstraintList.Select(c => c.ObjectName), StringComparer.OrdinalIgnoreCase);
        foreach (var pc in parsedConstraints)
        {
            RewritePrecedenceConstraint(pc, targetPrefix, nextGuid, refIdMap, dtsIdMap, refTextRebindMap, existingConstraintNames);
        }

        // Append into target package/container DOM.
        targetExecList.AddRange(parsedExecs);
        targetConstraintList.AddRange(parsedConstraints);

        // Compute translated layout nodes.
        var addedLayoutNodes = new Dictionary<string, VariaNodeGeometry>(StringComparer.Ordinal);
        foreach (var (oldKey, geom) in blueprint.Layout.Nodes)
        {
            if (oldRefToNewRefForLayout.TryGetValue(oldKey, out var newKey))
            {
                var translated = geom with
                {
                    X = Math.Round(geom.X + options.DropX, 2),
                    Y = Math.Round(geom.Y + options.DropY, 2),
                };
                addedLayoutNodes[newKey] = translated;
                if (sidecar is not null)
                {
                    sidecar.ControlFlow.Nodes[newKey] = translated;
                }
            }
        }

        var instanceId = $"bp_{nextGuid():N}";
        var contentHash = blueprint.Manifest.ContentHash ?? BlueprintStore.ComputeContentHash(blueprint);
        var snapshotHash = BlueprintUpdater.ComputeControlFlowInstanceSnapshotHash(targetPackage, memberIds);
        var instanceRef = BuildInstanceRef(blueprint.Manifest, options, memberIds, contentHash, snapshotHash);

        if (sidecar is not null)
        {
            foreach (var (key, binding) in addedScriptBindings)
            {
                sidecar.Scripts[key] = binding;
            }
            sidecar.BlueprintInstances ??= new SortedDictionary<string, VariaBlueprintInstanceRef>(StringComparer.Ordinal);
            sidecar.BlueprintInstances[instanceId] = instanceRef;
        }

        return new BlueprintControlFlowInstantiationResult(
            InstanceId: instanceId,
            InstanceRef: instanceRef,
            AddedExecutables: parsedExecs,
            AddedConstraints: parsedConstraints,
            AddedLayoutNodes: addedLayoutNodes,
            AddedScriptBindings: addedScriptBindings);
    }

    public static BlueprintDataFlowInstantiationResult InstantiateDataFlow(
        DtsxPackage targetPackage,
        DtsxExecutable targetDataFlowTask,
        BlueprintPackage blueprint,
        BlueprintInstantiationOptions options,
        VariaLayoutSidecar? sidecar = null,
        string? solutionRoot = null)
    {
        ArgumentNullException.ThrowIfNull(targetPackage);
        ArgumentNullException.ThrowIfNull(targetDataFlowTask);
        ArgumentNullException.ThrowIfNull(blueprint);
        ArgumentNullException.ThrowIfNull(options);

        if (!string.Equals(blueprint.Manifest.Kind, BlueprintKinds.DataFlow, StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint '{blueprint.Manifest.Name}' is a '{blueprint.Manifest.Kind}' blueprint, not a Data Flow blueprint.");
        }

        ValidateRequiredSlots(blueprint.Manifest, options, isDataFlow: true);

        var nextGuid = options.GuidFactory ?? Guid.NewGuid;
        var doc = SsisXml.Parse(blueprint.FragmentXml);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint XML fragment is empty.");
        var pipelineEl = root.Element("pipeline")
            ?? (root.Name.LocalName == "pipeline" ? root : null)
            ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Data Flow blueprint fragment is missing <pipeline>.");

        var fragmentPipeline = DtsxDataFlowPipeline.Parse(pipelineEl);
        if (fragmentPipeline.Components.Count == 0)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Data Flow blueprint '{blueprint.Manifest.Name}' contains no components.");
        }

        targetDataFlowTask.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };
        var targetPipeline = targetDataFlowTask.DataFlow;
        var taskPrefix = !string.IsNullOrWhiteSpace(options.TargetPrefix)
            ? options.TargetPrefix!.TrimEnd('\\')
            : (!string.IsNullOrWhiteSpace(targetDataFlowTask.RefId)
                ? targetDataFlowTask.RefId
                : $"Package\\{targetDataFlowTask.ObjectName}");

        var connRebindMap = BuildConnectionRebindMap(blueprint.Manifest, options);
        var refTextRebindMap = BuildParamAndVarRebindMap(blueprint.Manifest, options);
        var scriptRefByTargetKey = IndexScriptRefs(blueprint.Manifest);
        var availableVariables = CollectScopedVariables(targetPackage, targetDataFlowTask);

        var (addedComponents, addedPaths, oldCompRefToNewRef, addedScriptBindings, memberIds) =
            ExpandPipelineFragment(
                targetPackage.ObjectName,
                targetPipeline,
                fragmentPipeline,
                taskPrefix,
                blueprint,
                options,
                nextGuid,
                connRebindMap,
                refTextRebindMap,
                scriptRefByTargetKey,
                availableVariables,
                solutionRoot);

        targetPipeline.Components.AddRange(addedComponents);
        targetPipeline.Paths.AddRange(addedPaths);

        // Compute translated layout nodes for Data Flow canvas.
        var addedLayoutNodes = new Dictionary<string, VariaNodeGeometry>(StringComparer.Ordinal);
        VariaCanvasLayout? dfSidecarLayout = null;
        if (sidecar is not null)
        {
            var dfKey = !string.IsNullOrWhiteSpace(targetDataFlowTask.RefId) ? targetDataFlowTask.RefId : targetDataFlowTask.DtsId;
            if (!sidecar.DataFlows.TryGetValue(dfKey, out dfSidecarLayout))
            {
                dfSidecarLayout = new VariaCanvasLayout();
                sidecar.DataFlows[dfKey] = dfSidecarLayout;
            }
        }

        foreach (var (oldKey, geom) in blueprint.Layout.Nodes)
        {
            if (oldCompRefToNewRef.TryGetValue(oldKey, out var newKey))
            {
                var translated = geom with
                {
                    X = Math.Round(geom.X + options.DropX, 2),
                    Y = Math.Round(geom.Y + options.DropY, 2),
                };
                addedLayoutNodes[newKey] = translated;
                if (dfSidecarLayout is not null)
                {
                    dfSidecarLayout.Nodes[newKey] = translated;
                }
            }
        }

        var instanceId = $"bp_{nextGuid():N}";
        var contentHash = blueprint.Manifest.ContentHash ?? BlueprintStore.ComputeContentHash(blueprint);
        var snapshotHash = BlueprintUpdater.ComputeDataFlowInstanceSnapshotHash(targetDataFlowTask, memberIds);
        var instanceRef = BuildInstanceRef(blueprint.Manifest, options, memberIds, contentHash, snapshotHash);

        if (sidecar is not null)
        {
            foreach (var (key, binding) in addedScriptBindings)
            {
                sidecar.Scripts[key] = binding;
            }
            sidecar.BlueprintInstances ??= new SortedDictionary<string, VariaBlueprintInstanceRef>(StringComparer.Ordinal);
            sidecar.BlueprintInstances[instanceId] = instanceRef;
        }

        return new BlueprintDataFlowInstantiationResult(
            InstanceId: instanceId,
            InstanceRef: instanceRef,
            AddedComponents: addedComponents,
            AddedPaths: addedPaths,
            AddedLayoutNodes: addedLayoutNodes,
            AddedScriptBindings: addedScriptBindings);
    }

    private static (
        List<DtsxPipelineComponent> Components,
        List<DtsxPipelinePath> Paths,
        Dictionary<string, string> OldCompRefToNewRef,
        Dictionary<string, VariaScriptBinding> ScriptBindings,
        List<string> MemberIds)
        ExpandPipelineFragment(
            string packageName,
            DtsxDataFlowPipeline targetPipeline,
            DtsxDataFlowPipeline fragmentPipeline,
            string taskPrefix,
            BlueprintPackage blueprint,
            BlueprintInstantiationOptions options,
            Func<Guid> nextGuid,
            Dictionary<string, BlueprintConnectionBinding> connRebindMap,
            Dictionary<string, string> refTextRebindMap,
            Dictionary<string, BlueprintScriptRef> scriptRefByTargetKey,
            IReadOnlyList<DtsxVariable> availableVariables,
            string? solutionRoot)
    {
        // Scan existing integer IDs, lineageIds, component names, and path names in the target pipeline.
        var existingCompNames = new HashSet<string>(targetPipeline.Components.Select(c => c.Name), StringComparer.OrdinalIgnoreCase);
        var existingPathNames = new HashSet<string>(targetPipeline.Paths.Select(p => p.Name), StringComparer.OrdinalIgnoreCase);
        var existingLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var nextIntId = ComputeMaxNumericId(targetPipeline, existingLineageIds) + 1;
        var nextIntLineageId = ComputeMaxNumericLineageId(targetPipeline, existingLineageIds) + 1;
        // Keep numeric IDs and numeric lineageIds mutually disjoint when starting from scratch.
        var allocBase = Math.Max(nextIntId, nextIntLineageId);
        nextIntId = allocBase;
        nextIntLineageId = allocBase;

        var oldCompRefToNewRef = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var inputIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var outputIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var extColIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var lineageIdMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var scriptBindings = new Dictionary<string, VariaScriptBinding>(StringComparer.Ordinal);
        var memberIds = new List<string>();

        // Pre-seed lineageIdMap with declared inputColumns slot bindings -> selected upstream lineageId!
        var inputSlotBindingByOldLineage = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase);
        var inputColumnNameRebindMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in blueprint.Manifest.Slots.InputColumns)
        {
            if (options.InputColumnBindings.TryGetValue(slot.Name, out var boundCol)
                && !string.IsNullOrWhiteSpace(boundCol.LineageId))
            {
                if (!string.IsNullOrWhiteSpace(slot.OriginalLineageId))
                {
                    var origLid = slot.OriginalLineageId.Trim();
                    lineageIdMap[origLid] = boundCol.LineageId.Trim();
                    inputSlotBindingByOldLineage[origLid] = boundCol;
                }
                if (!string.IsNullOrWhiteSpace(boundCol.ColumnName))
                {
                    inputColumnNameRebindMap[slot.Name] = boundCol.ColumnName.Trim();
                }
            }
        }

        var deferredScriptComponents = new List<(DtsxPipelineComponent Comp, string OrigRefId, string OrigName, string? OrigVsta)>();

        // Track which entry inputs receive external upstream bindings so we can auto-wire incoming paths.
        var entryInputUpstreamOutputs = new Dictionary<string, (string UpstreamOutputId, string UpstreamCompId, DtsxPipelineComponent TargetComp, DtsxComponentInput TargetInput)>(StringComparer.OrdinalIgnoreCase);
        var internalPathTargetInputs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in fragmentPipeline.Paths)
        {
            if (!string.IsNullOrWhiteSpace(p.EndId)) internalPathTargetInputs.Add(p.EndId);
        }

        // Pass 1: Allocate new Component, Input, Output, ExternalMetadataColumn, and OutputColumn IDs/RefIds/LineageIds.
        foreach (var comp in fragmentPipeline.Components)
        {
            var origCompRefId = comp.RefId;
            var origCompName = comp.Name;
            var baseCompName = string.IsNullOrWhiteSpace(options.NamePrefix)
                ? comp.Name
                : $"{options.NamePrefix}{comp.Name}";
            var newCompName = MakeUniqueSiblingName(baseCompName, existingCompNames);
            comp.Name = newCompName;

            var newCompRefId = $"{taskPrefix}\\{newCompName}";
            var oldCompId = comp.Id;
            var useNumericCompId = IsNumericId(oldCompId);
            comp.RefId = newCompRefId;
            comp.Id = useNumericCompId ? (nextIntId++).ToString(CultureInfo.InvariantCulture) : newCompRefId;

            if (!string.IsNullOrWhiteSpace(origCompRefId)) oldCompRefToNewRef[origCompRefId] = newCompRefId;
            if (!string.IsNullOrWhiteSpace(origCompName)) oldCompRefToNewRef.TryAdd(origCompName, newCompRefId);
            memberIds.Add(newCompRefId);

            // Rebind connections (BOTH ConnectionManagerId AND ConnectionManagerRefId)
            foreach (var conn in comp.Connections)
            {
                conn.RefId = $"{newCompRefId}.Connections[{conn.Name}]";
                if (IsNumericId(conn.Id)) conn.Id = (nextIntId++).ToString(CultureInfo.InvariantCulture);
                else if (!string.IsNullOrEmpty(conn.Id)) conn.Id = conn.RefId;

                if (TryFindConnectionBinding(conn.ConnectionManagerId, conn.ConnectionManagerRefId, connRebindMap, out var boundConn))
                {
                    conn.ConnectionManagerId = boundConn.ConnectionManagerId;
                    conn.ConnectionManagerRefId = boundConn.ConnectionManagerRefId;
                }
            }

            // Inputs & their ExternalMetadataColumns
            foreach (var input in comp.Inputs)
            {
                var oldInId = input.Id;
                var oldInRefId = input.RefId;
                var isInternalTarget = (!string.IsNullOrWhiteSpace(oldInId) && internalPathTargetInputs.Contains(oldInId))
                    || (!string.IsNullOrWhiteSpace(oldInRefId) && internalPathTargetInputs.Contains(oldInRefId));

                var newInRefId = $"{newCompRefId}.Inputs[{input.Name}]";
                var newInId = IsNumericId(oldInId)
                    ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                    : newInRefId;

                if (!string.IsNullOrWhiteSpace(oldInId)) inputIdMap[oldInId] = newInId;
                if (!string.IsNullOrWhiteSpace(oldInRefId)) inputIdMap[oldInRefId] = IsNumericId(oldInId) && string.Equals(oldInId, oldInRefId, StringComparison.Ordinal) ? newInId : newInRefId;
                // Also support paths that reference either oldInId or oldInRefId
                if (!string.IsNullOrWhiteSpace(oldInRefId) && !IsNumericId(oldInRefId))
                {
                    inputIdMap[oldInRefId] = newInRefId;
                }

                input.RefId = newInRefId;
                input.Id = newInId;

                foreach (var ext in input.ExternalMetadataColumns)
                {
                    var oldExtId = ext.Id;
                    var oldExtRef = ext.RefId;
                    var newExtRef = $"{newInRefId}.ExternalColumns[{ext.Name}]";
                    var newExtId = IsNumericId(oldExtId)
                        ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                        : newExtRef;

                    if (!string.IsNullOrWhiteSpace(oldExtId)) extColIdMap[oldExtId] = newExtId;
                    if (!string.IsNullOrWhiteSpace(oldExtRef)) extColIdMap[oldExtRef] = newExtRef;
                    ext.RefId = newExtRef;
                    ext.Id = newExtId;
                }

                // Check if any InputColumn references a bound external slot to wire incoming path!
                if (!isInternalTarget)
                {
                    foreach (var inCol in input.InputColumns)
                    {
                        var oldLid = inCol.LineageId?.Trim();
                        if (!string.IsNullOrWhiteSpace(oldLid)
                            && inputSlotBindingByOldLineage.TryGetValue(oldLid, out var upstreamBinding)
                            && !string.IsNullOrWhiteSpace(upstreamBinding.UpstreamOutputId))
                        {
                            entryInputUpstreamOutputs.TryAdd(
                                newInRefId,
                                (upstreamBinding.UpstreamOutputId, upstreamBinding.UpstreamComponentId, comp, input));
                        }
                    }
                }
            }

            // Outputs, their ExternalMetadataColumns, and OutputColumns (allocating fresh lineageIds!)
            foreach (var output in comp.Outputs)
            {
                var oldOutId = output.Id;
                var oldOutRefId = output.RefId;
                var newOutRefId = $"{newCompRefId}.Outputs[{output.Name}]";
                var newOutId = IsNumericId(oldOutId)
                    ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                    : newOutRefId;

                if (!string.IsNullOrWhiteSpace(oldOutId)) outputIdMap[oldOutId] = newOutId;
                if (!string.IsNullOrWhiteSpace(oldOutRefId)) outputIdMap[oldOutRefId] = newOutRefId;

                output.RefId = newOutRefId;
                output.Id = newOutId;

                foreach (var ext in output.ExternalMetadataColumns)
                {
                    var oldExtId = ext.Id;
                    var oldExtRef = ext.RefId;
                    var newExtRef = $"{newOutRefId}.ExternalColumns[{ext.Name}]";
                    var newExtId = IsNumericId(oldExtId)
                        ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                        : newExtRef;

                    if (!string.IsNullOrWhiteSpace(oldExtId)) extColIdMap[oldExtId] = newExtId;
                    if (!string.IsNullOrWhiteSpace(oldExtRef)) extColIdMap[oldExtRef] = newExtRef;
                    ext.RefId = newExtRef;
                    ext.Id = newExtId;
                }

                foreach (var col in output.OutputColumns)
                {
                    var oldColId = col.Id;
                    var oldColRef = col.RefId;
                    var oldLineage = col.LineageId?.Trim();

                    var newColRef = $"{newOutRefId}.Columns[{col.Name}]";
                    var newColId = IsNumericId(oldColId)
                        ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                        : newColRef;

                    string newLineage;
                    if (IsNumericId(oldLineage))
                    {
                        while (existingLineageIds.Contains(nextIntLineageId.ToString(CultureInfo.InvariantCulture)))
                        {
                            nextIntLineageId++;
                        }
                        newLineage = (nextIntLineageId++).ToString(CultureInfo.InvariantCulture);
                        existingLineageIds.Add(newLineage);
                    }
                    else
                    {
                        // SQL Server 2019–2025 Format-8 RefId-style string lineageId
                        newLineage = MakeUniqueLineageRefId(newColRef, existingLineageIds);
                    }

                    if (!string.IsNullOrWhiteSpace(oldLineage))
                    {
                        lineageIdMap[oldLineage] = newLineage;
                    }
                    if (!string.IsNullOrWhiteSpace(oldColRef))
                    {
                        lineageIdMap.TryAdd(oldColRef, newLineage);
                    }

                    col.RefId = newColRef;
                    col.Id = newColId;
                    col.LineageId = newLineage;
                }
            }

            // Defer Script Component rewriting until after Pass 2 so remapped InputColumns,
            // SynchronousInputId, and OutputColumns are finalized before generating *.g.cs wrappers.
            if (ScriptComponentCodec.IsScriptComponent(comp))
            {
                var origVsta = comp.Properties
                    .FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.VstaProjectNamePropertyName, StringComparison.OrdinalIgnoreCase))
                    ?.Value;
                deferredScriptComponents.Add((comp, origCompRefId, origCompName, origVsta));
            }
        }

        // Pass 2: Remap all internal references (SynchronousInputId, InputColumn.LineageId, ExternalMetadataColumnId, expressions, properties).
        var perComponentInputColNameRebind = new Dictionary<DtsxPipelineComponent, Dictionary<string, string>>(ReferenceEqualityComparer.Instance);
        foreach (var comp in fragmentPipeline.Components)
        {
            var isScriptComp = ScriptComponentCodec.IsScriptComponent(comp);
            foreach (var prop in comp.Properties)
            {
                if (isScriptComp && (prop.Name.Equals(ScriptComponentCodec.ReadOnlyVariablesPropertyName, StringComparison.OrdinalIgnoreCase)
                    || prop.Name.Equals(ScriptComponentCodec.ReadWriteVariablesPropertyName, StringComparison.OrdinalIgnoreCase)
                    || prop.Name.Equals(ScriptComponentCodec.SourceCodePropertyName, StringComparison.OrdinalIgnoreCase)
                    || prop.Name.Equals(ScriptComponentCodec.BinaryCodePropertyName, StringComparison.OrdinalIgnoreCase)))
                {
                    // Single-pass variable rebinding & source handling is owned by RewriteScriptComponentProject below.
                    continue;
                }
                RemapComponentProperty(prop, lineageIdMap, refTextRebindMap);
            }

            Dictionary<string, string>? compColNameMap = null;
            foreach (var input in comp.Inputs)
            {
                foreach (var inCol in input.InputColumns)
                {
                    var oldLid = inCol.LineageId?.Trim();
                    if (!string.IsNullOrWhiteSpace(oldLid))
                    {
                        if (inputSlotBindingByOldLineage.TryGetValue(oldLid, out var boundUpstream))
                        {
                            if (isScriptComp && !string.IsNullOrWhiteSpace(boundUpstream.ColumnName))
                            {
                                compColNameMap ??= new Dictionary<string, string>(inputColumnNameRebindMap, StringComparer.OrdinalIgnoreCase);
                                if (!string.IsNullOrWhiteSpace(inCol.Name))
                                {
                                    compColNameMap[inCol.Name.Trim()] = boundUpstream.ColumnName.Trim();
                                }
                                if (!string.IsNullOrWhiteSpace(inCol.CachedName))
                                {
                                    compColNameMap[inCol.CachedName.Trim()] = boundUpstream.ColumnName.Trim();
                                }
                            }
                            inCol.LineageId = boundUpstream.LineageId.Trim();
                            inCol.CachedName = boundUpstream.ColumnName;
                            if (!string.IsNullOrWhiteSpace(boundUpstream.DataType))
                            {
                                inCol.DataType = boundUpstream.DataType;
                                inCol.Length = boundUpstream.Length;
                                inCol.Precision = boundUpstream.Precision;
                                inCol.Scale = boundUpstream.Scale;
                                inCol.CodePage = boundUpstream.CodePage;
                            }
                            else
                            {
                                if (boundUpstream.Length is not null) inCol.Length = boundUpstream.Length;
                                if (boundUpstream.Precision is not null) inCol.Precision = boundUpstream.Precision;
                                if (boundUpstream.Scale is not null) inCol.Scale = boundUpstream.Scale;
                                if (boundUpstream.CodePage is not null) inCol.CodePage = boundUpstream.CodePage;
                            }
                            SyncInputColumnCachedTypeAttrs(inCol);
                        }
                        else if (lineageIdMap.TryGetValue(oldLid, out var mappedLid))
                        {
                            inCol.LineageId = mappedLid;
                        }
                    }

                    inCol.RefId = $"{input.RefId}.Columns[{(!string.IsNullOrWhiteSpace(inCol.CachedName) ? inCol.CachedName : inCol.Name)}]";
                    if (IsNumericId(inCol.Id)) inCol.Id = (nextIntId++).ToString(CultureInfo.InvariantCulture);
                    else if (!string.IsNullOrEmpty(inCol.Id)) inCol.Id = inCol.RefId;

                    RemapExternalMetadataColumnId(inCol, extColIdMap);
                    RemapColumnUnknownElements(inCol.UnknownElements, lineageIdMap, refTextRebindMap);
                }
                RemapColumnUnknownElements(input.UnknownElements, lineageIdMap, refTextRebindMap);
            }

            if (compColNameMap is not null)
            {
                perComponentInputColNameRebind[comp] = compColNameMap;
            }

            foreach (var output in comp.Outputs)
            {
                if (!string.IsNullOrWhiteSpace(output.SynchronousInputId)
                    && !output.SynchronousInputId.Equals("0", StringComparison.Ordinal)
                    && inputIdMap.TryGetValue(output.SynchronousInputId, out var mappedSyncInput))
                {
                    output.SynchronousInputId = mappedSyncInput;
                }

                foreach (var outCol in output.OutputColumns)
                {
                    RemapExternalMetadataColumnId(outCol, extColIdMap);
                    RemapColumnUnknownElements(outCol.UnknownElements, lineageIdMap, refTextRebindMap);
                }
                RemapColumnUnknownElements(output.UnknownElements, lineageIdMap, refTextRebindMap);
            }

            RemapColumnUnknownElements(comp.UnknownElements, lineageIdMap, refTextRebindMap);
        }

        // Pass 2.5: Rewrite Script Components now that all InputColumns, OutputColumns, and SynchronousInputId are finalized.
        foreach (var (comp, origCompRefId, origCompName, origVsta) in deferredScriptComponents)
        {
            var newVsta = $"SC_{nextGuid():N}";
            var scriptRef = ResolveScriptRef(scriptRefByTargetKey, origCompRefId, origCompName, origVsta);
            var colNameRebind = perComponentInputColNameRebind.TryGetValue(comp, out var specificMap)
                ? specificMap
                : inputColumnNameRebindMap;
            RewriteScriptComponentProject(
                comp,
                packageName,
                comp.Name,
                comp.RefId,
                newVsta,
                scriptRef,
                blueprint,
                options,
                refTextRebindMap,
                lineageIdMap,
                colNameRebind,
                availableVariables,
                solutionRoot,
                scriptBindings);
        }

        // Pass 3: Remap internal paths (StartId, EndId, Id, RefId, Name).
        var addedPaths = new List<DtsxPipelinePath>(fragmentPipeline.Paths.Count + entryInputUpstreamOutputs.Count);
        foreach (var path in fragmentPipeline.Paths)
        {
            var newPathName = MakeUniqueSiblingName(
                string.IsNullOrWhiteSpace(path.Name) ? "Blueprint Path" : path.Name,
                existingPathNames);
            var newPathRef = $"{taskPrefix}.Paths[{newPathName}]";
            var newPathId = IsNumericId(path.Id)
                ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                : newPathRef;

            var newStart = outputIdMap.TryGetValue(path.StartId, out var mappedStart) ? mappedStart : path.StartId;
            var newEnd = inputIdMap.TryGetValue(path.EndId, out var mappedEnd) ? mappedEnd : path.EndId;

            addedPaths.Add(new DtsxPipelinePath
            {
                Id = newPathId,
                RefId = newPathRef,
                Name = newPathName,
                StartId = newStart,
                EndId = newEnd,
                UnknownAttributes = new Dictionary<XName, string>(path.UnknownAttributes),
            });
        }

        // Pass 4: Auto-wire incoming paths from selected upstream outputs to blueprint entry inputs!
        foreach (var (_, (upstreamOutputId, _, targetComp, targetInput)) in entryInputUpstreamOutputs)
        {
            // Resolve canonical target endpoint ID (matching whether upstreamOutputId is numeric or Format-8 RefId).
            var targetEndId = IsNumericId(upstreamOutputId) && IsNumericId(targetInput.Id)
                ? targetInput.Id
                : (!string.IsNullOrWhiteSpace(targetInput.RefId) ? targetInput.RefId : targetInput.Id);

            // Avoid duplicate incoming path if already wired.
            if (addedPaths.Any(p => p.StartId.Equals(upstreamOutputId, StringComparison.OrdinalIgnoreCase)
                && p.EndId.Equals(targetEndId, StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            var pathName = MakeUniqueSiblingName($"{targetComp.Name} Input", existingPathNames);
            var pathRef = $"{taskPrefix}.Paths[{pathName}]";
            var pathId = IsNumericId(upstreamOutputId)
                ? (nextIntId++).ToString(CultureInfo.InvariantCulture)
                : pathRef;

            addedPaths.Add(new DtsxPipelinePath
            {
                Id = pathId,
                RefId = pathRef,
                Name = pathName,
                StartId = upstreamOutputId,
                EndId = targetEndId,
            });
        }

        return (fragmentPipeline.Components, addedPaths, oldCompRefToNewRef, scriptBindings, memberIds);
    }

    private static void RewriteExecutableTree(
        DtsxExecutable exec,
        string parentPrefix,
        string packageName,
        Func<Guid> nextGuid,
        Dictionary<string, string> refIdMap,
        Dictionary<string, string> dtsIdMap,
        Dictionary<string, string> oldRefToNewRefForLayout,
        Dictionary<string, BlueprintConnectionBinding> connRebindMap,
        Dictionary<string, string> refTextRebindMap,
        Dictionary<string, BlueprintScriptRef> scriptRefByTargetKey,
        BlueprintPackage blueprint,
        BlueprintInstantiationOptions options,
        IReadOnlyList<DtsxVariable> inheritedVariables,
        string? solutionRoot,
        Dictionary<string, VariaScriptBinding> addedScriptBindings,
        List<string> memberIds)
    {
        var oldRefId = exec.RefId;
        var oldDtsId = exec.DtsId;
        var newDtsId = FormatDtsGuid(nextGuid());
        var newRefId = $"{parentPrefix}\\{exec.ObjectName}";

        if (!string.IsNullOrWhiteSpace(oldRefId))
        {
            refIdMap[oldRefId] = newRefId;
            oldRefToNewRefForLayout[oldRefId] = newRefId;
        }
        oldRefToNewRefForLayout.TryAdd(exec.ObjectName, newRefId);
        if (!string.IsNullOrWhiteSpace(oldDtsId))
        {
            dtsIdMap[oldDtsId] = newDtsId;
            refIdMap.TryAdd(oldDtsId, newRefId);
        }

        exec.DtsId = newDtsId;
        exec.RefId = newRefId;
        memberIds.Add(newDtsId);

        // Fresh DTSIDs & RefIds for local variables
        foreach (var v in exec.Variables)
        {
            v.DtsId = FormatDtsGuid(nextGuid());
            v.RefId = $"{newRefId}.Variables[{v.Namespace}::{v.ObjectName}]";
            if (!string.IsNullOrEmpty(v.Expression))
            {
                v.Expression = RebindParamAndVarText(v.Expression, refTextRebindMap);
            }
        }

        IReadOnlyList<DtsxVariable> scopedVariables = exec.Variables.Count == 0
            ? inheritedVariables
            : [.. inheritedVariables, .. exec.Variables];

        // Rebind PropertyExpressions
        for (var i = 0; i < exec.PropertyExpressions.Count; i++)
        {
            var pe = exec.PropertyExpressions[i];
            var updatedExpr = RebindParamAndVarText(pe.Expression, refTextRebindMap);
            if (!ReferenceEquals(updatedExpr, pe.Expression))
            {
                exec.PropertyExpressions[i] = pe with { Expression = updatedExpr };
            }
        }

        // Rebind RawObjectData (Execute SQL connection & param bindings, etc.)
        if (exec.RawObjectData is not null)
        {
            RebindRawObjectData(exec.RawObjectData, connRebindMap, refTextRebindMap);
        }

        // Script Task: fresh VSTAProjectName (ST_<32hex>) + .varia.json script binding
        if (ScriptTaskProjectCodec.IsScriptTask(exec))
        {
            var newVsta = $"ST_{nextGuid():N}";
            if (ScriptTaskProjectCodec.TryRead(exec, out var st))
            {
                var origVsta = st.ProjectName;
                var scriptRef = ResolveScriptRef(scriptRefByTargetKey, oldRefId, exec.ObjectName, origVsta);
                RewriteScriptTaskProject(
                    exec,
                    st,
                    packageName,
                    newVsta,
                    scriptRef,
                    blueprint,
                    options,
                    refTextRebindMap,
                    scopedVariables,
                    solutionRoot,
                    addedScriptBindings);
            }
            else
            {
                var shell = BuildUninitializedScriptTaskShell(exec, newVsta);
                var scriptRef = ResolveScriptRef(scriptRefByTargetKey, oldRefId, exec.ObjectName, null);
                if (scriptRef is not null)
                {
                    RewriteScriptTaskProject(
                        exec,
                        shell,
                        packageName,
                        newVsta,
                        scriptRef,
                        blueprint,
                        options,
                        refTextRebindMap,
                        scopedVariables,
                        solutionRoot,
                        addedScriptBindings);
                }
                else
                {
                    for (var i = 0; i < shell.ReadOnlyVariables.Count; i++)
                    {
                        shell.ReadOnlyVariables[i] = RebindParamAndVarText(shell.ReadOnlyVariables[i], refTextRebindMap);
                    }
                    for (var i = 0; i < shell.ReadWriteVariables.Count; i++)
                    {
                        shell.ReadWriteVariables[i] = RebindParamAndVarText(shell.ReadWriteVariables[i], refTextRebindMap);
                    }
                    ScriptTaskProjectCodec.Write(exec, shell, includeBinaries: false);
                }
            }
        }

        // Nested Data Flow Task inside Control Flow blueprint
        if (exec.DataFlow is not null)
        {
            var emptyTarget = new DtsxDataFlowPipeline { Version = exec.DataFlow.Version ?? "1" };
            var (expandedComps, expandedPaths, _, dfScriptBindings, _) = ExpandPipelineFragment(
                packageName,
                emptyTarget,
                exec.DataFlow,
                newRefId,
                blueprint,
                options,
                nextGuid,
                connRebindMap,
                refTextRebindMap,
                scriptRefByTargetKey,
                scopedVariables,
                solutionRoot);
            exec.DataFlow = new DtsxDataFlowPipeline
            {
                Version = exec.DataFlow.Version ?? "1",
                DefaultBufferMaxRows = exec.DataFlow.DefaultBufferMaxRows,
                DefaultBufferSize = exec.DataFlow.DefaultBufferSize,
                Components = expandedComps,
                Paths = expandedPaths,
            };
            foreach (var (k, b) in dfScriptBindings)
            {
                addedScriptBindings[k] = b;
            }
        }

        // Child executables inside containers
        var childNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var child in exec.Executables)
        {
            child.ObjectName = MakeUniqueSiblingName(child.ObjectName, childNames);
            RewriteExecutableTree(
                child,
                newRefId,
                packageName,
                nextGuid,
                refIdMap,
                dtsIdMap,
                oldRefToNewRefForLayout,
                connRebindMap,
                refTextRebindMap,
                scriptRefByTargetKey,
                blueprint,
                options,
                scopedVariables,
                solutionRoot,
                addedScriptBindings,
                memberIds);
        }

        // Container-level precedence constraints
        var pcNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pc in exec.PrecedenceConstraints)
        {
            RewritePrecedenceConstraint(pc, newRefId, nextGuid, refIdMap, dtsIdMap, refTextRebindMap, pcNames);
        }

        // Nested Event Handlers (fresh DTSIDs, rewritten RefIds, recursive child executables & constraints!)
        foreach (var eh in exec.EventHandlers)
        {
            var oldEhRef = eh.RefId;
            var oldEhDts = eh.DtsId;
            var newEhDts = FormatDtsGuid(nextGuid());
            var newEhRef = $"{newRefId}.EventHandlers[{eh.EventName}]";

            if (!string.IsNullOrWhiteSpace(oldEhRef)) refIdMap[oldEhRef] = newEhRef;
            if (!string.IsNullOrWhiteSpace(oldEhDts)) dtsIdMap[oldEhDts] = newEhDts;

            eh.DtsId = newEhDts;
            eh.RefId = newEhRef;
            memberIds.Add(newEhDts);

            foreach (var v in eh.Variables)
            {
                v.DtsId = FormatDtsGuid(nextGuid());
                v.RefId = $"{newEhRef}.Variables[{v.Namespace}::{v.ObjectName}]";
                if (!string.IsNullOrEmpty(v.Expression))
                {
                    v.Expression = RebindParamAndVarText(v.Expression, refTextRebindMap);
                }
            }

            IReadOnlyList<DtsxVariable> ehScopedVariables = eh.Variables.Count == 0
                ? scopedVariables
                : [.. scopedVariables, .. eh.Variables];

            for (var i = 0; i < eh.PropertyExpressions.Count; i++)
            {
                var pe = eh.PropertyExpressions[i];
                var updatedExpr = RebindParamAndVarText(pe.Expression, refTextRebindMap);
                if (!ReferenceEquals(updatedExpr, pe.Expression))
                {
                    eh.PropertyExpressions[i] = pe with { Expression = updatedExpr };
                }
            }

            var ehChildNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var ehChild in eh.Executables)
            {
                ehChild.ObjectName = MakeUniqueSiblingName(ehChild.ObjectName, ehChildNames);
                RewriteExecutableTree(
                    ehChild,
                    newEhRef,
                    packageName,
                    nextGuid,
                    refIdMap,
                    dtsIdMap,
                    oldRefToNewRefForLayout,
                    connRebindMap,
                    refTextRebindMap,
                    scriptRefByTargetKey,
                    blueprint,
                    options,
                    ehScopedVariables,
                    solutionRoot,
                    addedScriptBindings,
                    memberIds);
            }

            var ehPcNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var ehPc in eh.PrecedenceConstraints)
            {
                RewritePrecedenceConstraint(ehPc, newEhRef, nextGuid, refIdMap, dtsIdMap, refTextRebindMap, ehPcNames);
            }
        }
    }

    private static void RewritePrecedenceConstraint(
        DtsxPrecedenceConstraint pc,
        string scopePrefix,
        Func<Guid> nextGuid,
        Dictionary<string, string> refIdMap,
        Dictionary<string, string> dtsIdMap,
        Dictionary<string, string> refTextRebindMap,
        HashSet<string> existingConstraintNames)
    {
        var baseName = string.IsNullOrWhiteSpace(pc.ObjectName) ? "Constraint" : pc.ObjectName;
        pc.ObjectName = MakeUniqueSiblingName(baseName, existingConstraintNames);
        pc.DtsId = FormatDtsGuid(nextGuid());
        pc.RefId = $"{scopePrefix}.PrecedenceConstraints[{pc.ObjectName}]";

        if (refIdMap.TryGetValue(pc.From, out var newFrom))
        {
            pc.From = newFrom;
        }
        else if (dtsIdMap.TryGetValue(pc.From, out var newFromId))
        {
            pc.From = newFromId;
        }

        if (refIdMap.TryGetValue(pc.To, out var newTo))
        {
            pc.To = newTo;
        }
        else if (dtsIdMap.TryGetValue(pc.To, out var newToId))
        {
            pc.To = newToId;
        }

        if (!string.IsNullOrEmpty(pc.Expression))
        {
            pc.Expression = RebindParamAndVarText(pc.Expression, refTextRebindMap);
        }
    }

    private static void RebindRawObjectData(
        XElement rawObjectData,
        Dictionary<string, BlueprintConnectionBinding> connRebindMap,
        Dictionary<string, string> refTextRebindMap)
    {
        foreach (var el in rawObjectData.DescendantsAndSelf())
        {
            var isScriptProjectEl = el.Name.LocalName.Equals("ScriptProject", StringComparison.OrdinalIgnoreCase);
            foreach (var attr in el.Attributes())
            {
                var local = attr.Name.LocalName;
                if (isScriptProjectEl && (local.Equals("ReadOnlyVariables", StringComparison.OrdinalIgnoreCase)
                    || local.Equals("ReadWriteVariables", StringComparison.OrdinalIgnoreCase)))
                {
                    // Single-pass variable rebinding is owned by RewriteScriptTaskProject.
                    continue;
                }
                if (local.Equals("Connection", StringComparison.OrdinalIgnoreCase)
                    || local.Equals("ConnectionManagerID", StringComparison.OrdinalIgnoreCase))
                {
                    if (TryFindConnectionBinding(attr.Value, attr.Value, connRebindMap, out var bound))
                    {
                        attr.Value = bound.ConnectionManagerId;
                    }
                }
                else if (local.Equals("ConnectionManagerRefId", StringComparison.OrdinalIgnoreCase))
                {
                    if (TryFindConnectionBinding(attr.Value, attr.Value, connRebindMap, out var bound))
                    {
                        attr.Value = bound.ConnectionManagerRefId;
                    }
                }
                else if (local.Equals("ConnectionName", StringComparison.OrdinalIgnoreCase))
                {
                    if (TryFindConnectionBinding(attr.Value, attr.Value, connRebindMap, out var bound))
                    {
                        attr.Value = ExtractConnectionDisplayName(bound.ConnectionManagerRefId) ?? bound.ConnectionManagerId;
                    }
                }
                else if (refTextRebindMap.Count > 0 && !string.IsNullOrEmpty(attr.Value))
                {
                    var updated = RebindParamAndVarText(attr.Value, refTextRebindMap);
                    if (!string.Equals(updated, attr.Value, StringComparison.Ordinal))
                    {
                        attr.Value = updated;
                    }
                }
            }
        }
    }

    private static void RewriteScriptTaskProject(
        DtsxExecutable exec,
        ScriptTaskProject st,
        string packageName,
        string newVstaProjectName,
        BlueprintScriptRef? scriptRef,
        BlueprintPackage blueprint,
        BlueprintInstantiationOptions options,
        Dictionary<string, string> refTextRebindMap,
        IReadOnlyList<DtsxVariable> availableVariables,
        string? solutionRoot,
        Dictionary<string, VariaScriptBinding> addedScriptBindings)
    {
        st.ProjectName = newVstaProjectName;
        for (var i = 0; i < st.ReadOnlyVariables.Count; i++)
        {
            st.ReadOnlyVariables[i] = RebindParamAndVarText(st.ReadOnlyVariables[i], refTextRebindMap);
        }
        for (var i = 0; i < st.ReadWriteVariables.Count; i++)
        {
            st.ReadWriteVariables[i] = RebindParamAndVarText(st.ReadWriteVariables[i], refTextRebindMap);
        }
        st.BinaryItems.Clear();

        exec.RawObjectData = new XElement(
            SsisNamespaces.Dts + "ObjectData",
            ScriptTaskProjectCodec.ToElement(st, includeBinaries: false));

        var bindingKey = exec.DtsId;
        var variableBindings = RebindVariableBindings(scriptRef?.VariableBindings, refTextRebindMap);
        var inputColumnBindings = CloneBindingMap(scriptRef?.InputColumnBindings);
        var outputColumnBindings = CloneBindingMap(scriptRef?.OutputColumnBindings);

        if (scriptRef is not null && !string.IsNullOrWhiteSpace(scriptRef.SharedSourcePath))
        {
            var normalizedShared = SsisPathGuard.NormalizeRelativeSsisPath(scriptRef.SharedSourcePath);
            if (!string.IsNullOrWhiteSpace(solutionRoot))
            {
                _ = SsisPathGuard.ResolveContainedPath(solutionRoot, normalizedShared);
            }
            addedScriptBindings[bindingKey] = new VariaScriptBinding(
                Kind: "scriptTask",
                TargetId: bindingKey,
                ProjectName: newVstaProjectName,
                SourcePath: normalizedShared,
                Tier: scriptRef.Tier,
                SyncBinaryToSourceDtsx: false,
                IsLinked: true,
                VariableBindings: variableBindings,
                InputColumnBindings: inputColumnBindings,
                OutputColumnBindings: outputColumnBindings);
        }
        else
        {
            var localSourcePath = AllocateLocalScriptSourcePath(solutionRoot, packageName, exec.ObjectName, newVstaProjectName);
            var effectiveTier = ScaffoldLocalScriptCopyIfPossible(
                solutionRoot,
                localSourcePath,
                kind: "scriptTask",
                vstaProjectName: newVstaProjectName,
                language: st.Language,
                entryPoint: st.EntryPoint,
                readOnlyVariables: st.ReadOnlyVariables,
                readWriteVariables: st.ReadWriteVariables,
                tier: scriptRef?.Tier ?? "tierA",
                targetServerVersion: options.TargetServerVersion,
                embeddedFolder: scriptRef?.EmbeddedFolder,
                embeddedFiles: blueprint.EmbeddedScriptFiles,
                inlineSources: st.ProjectItems,
                refTextRebindMap: refTextRebindMap,
                availableVariables: availableVariables,
                scriptComponent: null,
                scriptComponentProject: null);

            addedScriptBindings[bindingKey] = new VariaScriptBinding(
                Kind: "scriptTask",
                TargetId: bindingKey,
                ProjectName: newVstaProjectName,
                SourcePath: localSourcePath,
                Tier: effectiveTier,
                SyncBinaryToSourceDtsx: false,
                IsLinked: false,
                VariableBindings: variableBindings,
                InputColumnBindings: inputColumnBindings,
                OutputColumnBindings: outputColumnBindings);
        }
    }

    private static void RewriteScriptComponentProject(
        DtsxPipelineComponent comp,
        string packageName,
        string newCompName,
        string newCompRefId,
        string newVstaProjectName,
        BlueprintScriptRef? scriptRef,
        BlueprintPackage blueprint,
        BlueprintInstantiationOptions options,
        Dictionary<string, string> refTextRebindMap,
        Dictionary<string, string> lineageIdMap,
        Dictionary<string, string> inputColumnNameRebindMap,
        IReadOnlyList<DtsxVariable> availableVariables,
        string? solutionRoot,
        Dictionary<string, VariaScriptBinding> addedScriptBindings)
    {
        if (!ScriptComponentCodec.TryRead(comp, out var sc))
        {
            sc = BuildUninitializedScriptComponentShell(comp, newVstaProjectName);
            if (scriptRef is null)
            {
                for (var i = 0; i < sc.ReadOnlyVariables.Count; i++)
                {
                    sc.ReadOnlyVariables[i] = RebindParamAndVarText(sc.ReadOnlyVariables[i], refTextRebindMap);
                }
                for (var i = 0; i < sc.ReadWriteVariables.Count; i++)
                {
                    sc.ReadWriteVariables[i] = RebindParamAndVarText(sc.ReadWriteVariables[i], refTextRebindMap);
                }
                ScriptComponentCodec.Write(comp, sc, includeBinaries: false);
                return;
            }
        }

        sc.VstaProjectName = newVstaProjectName;
        for (var i = 0; i < sc.ReadOnlyVariables.Count; i++)
        {
            sc.ReadOnlyVariables[i] = RebindParamAndVarText(sc.ReadOnlyVariables[i], refTextRebindMap);
        }
        for (var i = 0; i < sc.ReadWriteVariables.Count; i++)
        {
            sc.ReadWriteVariables[i] = RebindParamAndVarText(sc.ReadWriteVariables[i], refTextRebindMap);
        }
        sc.BinaryItems.Clear();
        ScriptComponentCodec.Write(comp, sc, includeBinaries: false);

        var bindingKey = newCompRefId;
        var variableBindings = RebindVariableBindings(scriptRef?.VariableBindings, refTextRebindMap);
        var inputColumnBindings = RebindInputColumnBindings(scriptRef?.InputColumnBindings, lineageIdMap, inputColumnNameRebindMap);
        var outputColumnBindings = RebindOutputColumnBindings(scriptRef?.OutputColumnBindings, lineageIdMap);

        if (scriptRef is not null && !string.IsNullOrWhiteSpace(scriptRef.SharedSourcePath))
        {
            var normalizedShared = SsisPathGuard.NormalizeRelativeSsisPath(scriptRef.SharedSourcePath);
            if (!string.IsNullOrWhiteSpace(solutionRoot))
            {
                _ = SsisPathGuard.ResolveContainedPath(solutionRoot, normalizedShared);
            }
            addedScriptBindings[bindingKey] = new VariaScriptBinding(
                Kind: "scriptComponent",
                TargetId: bindingKey,
                ProjectName: newVstaProjectName,
                SourcePath: normalizedShared,
                Tier: scriptRef.Tier,
                SyncBinaryToSourceDtsx: false,
                IsLinked: true,
                VariableBindings: variableBindings,
                InputColumnBindings: inputColumnBindings,
                OutputColumnBindings: outputColumnBindings);
        }
        else
        {
            var localSourcePath = AllocateLocalScriptSourcePath(solutionRoot, packageName, newCompName, newVstaProjectName);
            var effectiveTier = ScaffoldLocalScriptCopyIfPossible(
                solutionRoot,
                localSourcePath,
                kind: "scriptComponent",
                vstaProjectName: newVstaProjectName,
                language: sc.Language,
                entryPoint: "Main",
                readOnlyVariables: sc.ReadOnlyVariables,
                readWriteVariables: sc.ReadWriteVariables,
                tier: scriptRef?.Tier ?? "tierA",
                targetServerVersion: options.TargetServerVersion,
                embeddedFolder: scriptRef?.EmbeddedFolder,
                embeddedFiles: blueprint.EmbeddedScriptFiles,
                inlineSources: sc.SourceItems,
                refTextRebindMap: refTextRebindMap,
                availableVariables: availableVariables,
                scriptComponent: comp,
                scriptComponentProject: sc);

            addedScriptBindings[bindingKey] = new VariaScriptBinding(
                Kind: "scriptComponent",
                TargetId: bindingKey,
                ProjectName: newVstaProjectName,
                SourcePath: localSourcePath,
                Tier: effectiveTier,
                SyncBinaryToSourceDtsx: false,
                IsLinked: false,
                VariableBindings: variableBindings,
                InputColumnBindings: inputColumnBindings,
                OutputColumnBindings: outputColumnBindings);
        }
    }

    private static string AllocateLocalScriptSourcePath(
        string? solutionRoot,
        string packageName,
        string taskOrCompName,
        string vstaProjectName)
    {
        var basePath = ExternalizedScriptStore.GetDefaultSourcePath(packageName, taskOrCompName);
        if (string.IsNullOrWhiteSpace(solutionRoot))
        {
            return basePath;
        }
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var candidate = basePath;
        var suffix = 2;
        while (SsisPathGuard.TryResolveContainedPath(canonicalRoot, candidate, out var resolved, out _)
            && (Directory.Exists(resolved) || File.Exists(resolved)))
        {
            candidate = SsisPathGuard.NormalizeRelativeSsisPath($"{basePath}_{suffix++}");
            if (suffix > 999)
            {
                candidate = SsisPathGuard.NormalizeRelativeSsisPath($"{basePath}_{vstaProjectName[^6..]}");
                break;
            }
        }
        return candidate;
    }

    private static string ScaffoldLocalScriptCopyIfPossible(
        string? solutionRoot,
        string localSourcePath,
        string kind,
        string vstaProjectName,
        string language,
        string entryPoint,
        IReadOnlyList<string> readOnlyVariables,
        IReadOnlyList<string> readWriteVariables,
        string tier,
        SsisTargetServerVersion targetServerVersion,
        string? embeddedFolder,
        IReadOnlyDictionary<string, string> embeddedFiles,
        IReadOnlyList<SsisScriptSourceItem> inlineSources,
        Dictionary<string, string> refTextRebindMap,
        IReadOnlyList<DtsxVariable> availableVariables,
        DtsxPipelineComponent? scriptComponent,
        ScriptComponentProject? scriptComponentProject)
    {
        SsisScriptManifest? embeddedManifest = null;
        string? normalizedPrefix = null;
        if (!string.IsNullOrWhiteSpace(embeddedFolder))
        {
            normalizedPrefix = SsisPathGuard.NormalizeRelativeSsisPath(embeddedFolder) + "/";
            foreach (var (rel, content) in embeddedFiles)
            {
                if (!rel.StartsWith(normalizedPrefix, StringComparison.OrdinalIgnoreCase)) continue;
                var subRel = SsisPathGuard.NormalizeRelativeSsisPath(rel[normalizedPrefix.Length..]);
                if (subRel.Equals(SsisScriptManifest.FileName, StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        embeddedManifest = SsisScriptManifestSerializer.Parse(content);
                    }
                    catch (SsisCoreException)
                    {
                        // Ignore malformed embedded manifest metadata and fall back to defaults.
                    }
                    break;
                }
            }
        }

        var effectiveTier = !string.IsNullOrWhiteSpace(embeddedManifest?.Tier) ? embeddedManifest.Tier : tier;
        if (string.IsNullOrWhiteSpace(solutionRoot))
        {
            return effectiveTier;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var targetDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, localSourcePath);
        Directory.CreateDirectory(targetDir);

        var wroteSource = false;
        if (normalizedPrefix is not null)
        {
            foreach (var (rel, content) in embeddedFiles)
            {
                if (!rel.StartsWith(normalizedPrefix, StringComparison.OrdinalIgnoreCase)) continue;
                var subRel = SsisPathGuard.NormalizeRelativeSsisPath(rel[normalizedPrefix.Length..]);
                if (subRel.Equals(SsisScriptManifest.FileName, StringComparison.OrdinalIgnoreCase)
                    || subRel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)
                    || ExternalizedScriptStore.IsLegacySsdtWrapperFile(subRel))
                {
                    continue;
                }
                var full = SsisPathGuard.ResolveContainedPath(targetDir, subRel);
                WriteUtf8Atomic(targetDir, full, content.Replace("\r\n", "\n"));
                wroteSource = true;
            }
        }

        if (!wroteSource)
        {
            foreach (var item in inlineSources)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                if (rel.Equals(SsisScriptManifest.FileName, StringComparison.OrdinalIgnoreCase)
                    || rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)
                    || ExternalizedScriptStore.IsLegacySsdtWrapperFile(rel))
                {
                    continue;
                }
                var full = SsisPathGuard.ResolveContainedPath(targetDir, rel);
                WriteUtf8Atomic(targetDir, full, item.Content.Replace("\r\n", "\n"));
            }
        }

        var effectiveLanguage = string.IsNullOrWhiteSpace(language)
            ? (string.IsNullOrWhiteSpace(embeddedManifest?.Language) ? "CSharp" : embeddedManifest.Language)
            : language;
        var effectiveEntryPoint = string.IsNullOrWhiteSpace(entryPoint)
            ? (string.IsNullOrWhiteSpace(embeddedManifest?.EntryPoint) ? "Main" : embeddedManifest.EntryPoint)
            : entryPoint;
        var effectiveProxyPathParam = string.IsNullOrWhiteSpace(embeddedManifest?.ProxyPathParameter)
            ? null
            : RebindParamAndVarText(embeddedManifest.ProxyPathParameter, refTextRebindMap);

        var manifest = new SsisScriptManifest
        {
            SchemaVersion = SsisScriptManifest.CurrentSchemaVersion,
            Kind = kind,
            VstaProjectName = vstaProjectName,
            Language = effectiveLanguage,
            TargetServerVersion = targetServerVersion.ToDtprojString(),
            EntryPoint = effectiveEntryPoint,
            Tier = effectiveTier,
            TargetFramework = embeddedManifest?.TargetFramework,
            ProxyDeliveryMode = embeddedManifest?.ProxyDeliveryMode,
            ProxyPathParameter = effectiveProxyPathParam,
            RuntimeDeployment = embeddedManifest?.RuntimeDeployment,
            BatchSize = embeddedManifest?.BatchSize,
            IsShared = false,
            ReadOnlyVariables = readOnlyVariables.ToList(),
            ReadWriteVariables = readWriteVariables.ToList(),
            Packages = embeddedManifest?.Packages.ToList() ?? [],
            SharedLibraries = embeddedManifest?.SharedLibraries.ToList() ?? [],
            Contract = embeddedManifest?.Contract,
            UseILRepackIfCached = embeddedManifest?.UseILRepackIfCached ?? false,
        };
        var manifestPath = SsisPathGuard.ResolveContainedPath(targetDir, SsisScriptManifest.FileName);
        WriteUtf8Atomic(targetDir, manifestPath, SsisScriptManifestSerializer.Write(manifest));

        // Generate fresh typed *.g.cs wrappers immediately for local Tier A C# blueprint scripts.
        // Tier B (.NET 11) scripts use Varia.Ssis.ScriptSdk and do not reference Microsoft.SqlServer.Dts.Runtime.
        if (effectiveLanguage.Equals("CSharp", StringComparison.OrdinalIgnoreCase)
            && !effectiveTier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
        {
            var isComponent = kind.Equals("scriptComponent", StringComparison.OrdinalIgnoreCase);
            var dtsVarsFile = WrapperGenerator.GenerateDtsVariables(
                availableVariables,
                readOnlyVariables,
                readWriteVariables,
                vstaProjectName,
                isScriptComponent: isComponent);
            WriteGeneratedFile(targetDir, dtsVarsFile);

            if (isComponent && scriptComponent is not null && scriptComponentProject is not null)
            {
                foreach (var wrapper in WrapperGenerator.GenerateScriptComponentWrappers(
                    scriptComponent,
                    availableVariables,
                    scriptComponentProject))
                {
                    WriteGeneratedFile(targetDir, wrapper);
                }
            }
        }

        return effectiveTier;
    }

    private static void WriteGeneratedFile(string targetDir, GeneratedScriptFile generated)
    {
        var rel = SsisPathGuard.NormalizeRelativeSsisPath(generated.RelativePath);
        var full = SsisPathGuard.ResolveContainedPath(targetDir, rel);
        WriteUtf8Atomic(targetDir, full, generated.Content.Replace("\r\n", "\n"));
    }

    private static List<DtsxVariable> CollectScopedVariables(DtsxPackage package, DtsxExecutable? targetExec)
    {
        var rootVars = new List<DtsxVariable>(package.Variables);
        if (targetExec is null)
        {
            return rootVars;
        }

        if (TryCollectScopedVariables(package.Executables, targetExec, rootVars, out var matched))
        {
            return matched;
        }

        foreach (var eh in package.EventHandlers)
        {
            var ehVars = new List<DtsxVariable>(rootVars);
            ehVars.AddRange(eh.Variables);
            if (TryCollectScopedVariables(eh.Executables, targetExec, ehVars, out matched))
            {
                return matched;
            }
        }

        rootVars.AddRange(targetExec.Variables);
        return rootVars;
    }

    private static bool TryCollectScopedVariables(
        IEnumerable<DtsxExecutable> executables,
        DtsxExecutable targetExec,
        List<DtsxVariable> inheritedVars,
        out List<DtsxVariable> result)
    {
        foreach (var exec in executables)
        {
            var scoped = exec.Variables.Count == 0
                ? inheritedVars
                : [.. inheritedVars, .. exec.Variables];

            if (ReferenceEquals(exec, targetExec)
                || (!string.IsNullOrWhiteSpace(targetExec.DtsId) && !string.IsNullOrWhiteSpace(exec.DtsId)
                    && exec.DtsId.Equals(targetExec.DtsId, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrWhiteSpace(targetExec.RefId) && !string.IsNullOrWhiteSpace(exec.RefId)
                    && exec.RefId.Equals(targetExec.RefId, StringComparison.OrdinalIgnoreCase)))
            {
                result = new List<DtsxVariable>(scoped);
                return true;
            }

            if (exec.Executables.Count > 0 && TryCollectScopedVariables(exec.Executables, targetExec, scoped, out result))
            {
                return true;
            }

            foreach (var eh in exec.EventHandlers)
            {
                var ehScoped = eh.Variables.Count == 0
                    ? scoped
                    : [.. scoped, .. eh.Variables];
                if (TryCollectScopedVariables(eh.Executables, targetExec, ehScoped, out result))
                {
                    return true;
                }
            }
        }

        result = inheritedVars;
        return false;
    }

    private static ScriptTaskProject BuildUninitializedScriptTaskShell(DtsxExecutable exec, string newVstaProjectName)
    {
        var scriptProjectEl = exec.RawObjectData?.Elements()
            .FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
        var lang = scriptProjectEl?.Attribute("Language")?.Value;
        var entryPoint = scriptProjectEl?.Attribute("EntryPoint")?.Value;
        var shell = new ScriptTaskProject
        {
            ProjectName = newVstaProjectName,
            Language = string.IsNullOrWhiteSpace(lang) ? "CSharp" : lang.Trim(),
            EntryPoint = string.IsNullOrWhiteSpace(entryPoint) ? "Main" : entryPoint.Trim(),
        };
        shell.ReadOnlyVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(scriptProjectEl?.Attribute("ReadOnlyVariables")?.Value));
        shell.ReadWriteVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(scriptProjectEl?.Attribute("ReadWriteVariables")?.Value));
        return shell;
    }

    private static ScriptComponentProject BuildUninitializedScriptComponentShell(DtsxPipelineComponent comp, string newVstaProjectName)
    {
        var lang = comp.Properties.FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.ScriptLanguagePropertyName, StringComparison.OrdinalIgnoreCase))?.Value;
        var userType = comp.Properties.FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.UserComponentTypeNamePropertyName, StringComparison.OrdinalIgnoreCase))?.Value;
        var roCsv = comp.Properties.FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.ReadOnlyVariablesPropertyName, StringComparison.OrdinalIgnoreCase))?.Value;
        var rwCsv = comp.Properties.FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.ReadWriteVariablesPropertyName, StringComparison.OrdinalIgnoreCase))?.Value;
        var shell = new ScriptComponentProject
        {
            VstaProjectName = newVstaProjectName,
            Language = string.IsNullOrWhiteSpace(lang) ? "CSharp" : lang.Trim(),
            UserComponentTypeName = string.IsNullOrWhiteSpace(userType) ? "Microsoft.ScriptComponentHost" : userType.Trim(),
        };
        shell.ReadOnlyVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(roCsv));
        shell.ReadWriteVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(rwCsv));
        return shell;
    }

    private static SortedDictionary<string, string>? CloneBindingMap(SortedDictionary<string, string>? source)
    {
        if (source is null || source.Count == 0)
        {
            return null;
        }
        var copy = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (slot, val) in source)
        {
            if (string.IsNullOrWhiteSpace(slot) || val is null)
            {
                continue;
            }
            copy[slot] = val;
        }
        return copy.Count > 0 ? copy : null;
    }

    private static SortedDictionary<string, string>? RebindVariableBindings(
        SortedDictionary<string, string>? source,
        Dictionary<string, string> refTextRebindMap)
    {
        if (source is null || source.Count == 0)
        {
            return null;
        }
        var result = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (slot, val) in source)
        {
            if (string.IsNullOrWhiteSpace(slot) || val is null)
            {
                continue;
            }
            result[slot] = RebindParamAndVarText(val, refTextRebindMap);
        }
        return result.Count > 0 ? result : null;
    }

    private static SortedDictionary<string, string>? RebindInputColumnBindings(
        SortedDictionary<string, string>? source,
        Dictionary<string, string> lineageIdMap,
        Dictionary<string, string> inputColumnNameRebindMap)
    {
        if (source is null || source.Count == 0)
        {
            return null;
        }
        var result = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (slot, val) in source)
        {
            if (string.IsNullOrWhiteSpace(slot) || val is null)
            {
                continue;
            }
            var trimmed = val.Trim();
            if (lineageIdMap.TryGetValue(trimmed, out var mappedLineage))
            {
                result[slot] = mappedLineage;
            }
            else if (inputColumnNameRebindMap.TryGetValue(trimmed, out var mappedColName))
            {
                result[slot] = mappedColName;
            }
            else
            {
                result[slot] = val;
            }
        }
        return result.Count > 0 ? result : null;
    }

    private static SortedDictionary<string, string>? RebindOutputColumnBindings(
        SortedDictionary<string, string>? source,
        Dictionary<string, string> lineageIdMap)
    {
        if (source is null || source.Count == 0)
        {
            return null;
        }
        var result = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (slot, val) in source)
        {
            if (string.IsNullOrWhiteSpace(slot) || val is null)
            {
                continue;
            }
            var trimmed = val.Trim();
            result[slot] = lineageIdMap.TryGetValue(trimmed, out var mappedLineage)
                ? mappedLineage
                : val;
        }
        return result.Count > 0 ? result : null;
    }

    internal static void RemapComponentProperty(
        DtsxComponentProperty prop,
        Dictionary<string, string> lineageIdMap,
        Dictionary<string, string> refTextRebindMap)
    {
        if (prop.Value is not null)
        {
            if (DataFlowComponentCatalog.LineageBearingPropertyNames.Contains(prop.Name))
            {
                prop.Value = RemapDirectLineageOrExpression(prop.Value, lineageIdMap);
            }
            else if (ExpressionPropertyNames.Contains(prop.Name) || prop.Value.Contains('#'))
            {
                prop.Value = RemapExpressionLineageIds(prop.Value, lineageIdMap);
            }
            prop.Value = RebindParamAndVarText(prop.Value, refTextRebindMap);
        }

        if (prop.RawElement is not null)
        {
            RemapXmlLineageAndParams(prop.RawElement, lineageIdMap, refTextRebindMap);
        }
    }

    private static void RemapExternalMetadataColumnId(DtsxPipelineColumn col, Dictionary<string, string> extColIdMap)
    {
        if (!string.IsNullOrWhiteSpace(col.ExternalMetadataColumnId)
            && !col.ExternalMetadataColumnId.Equals("0", StringComparison.Ordinal)
            && extColIdMap.TryGetValue(col.ExternalMetadataColumnId, out var mappedExt))
        {
            col.ExternalMetadataColumnId = mappedExt;
        }
    }

    internal static void RemapColumnUnknownElements(
        List<XElement> elements,
        Dictionary<string, string> lineageIdMap,
        Dictionary<string, string> refTextRebindMap)
    {
        foreach (var el in elements)
        {
            RemapXmlLineageAndParams(el, lineageIdMap, refTextRebindMap);
        }
    }

    private static void RemapXmlLineageAndParams(
        XElement element,
        Dictionary<string, string> lineageIdMap,
        Dictionary<string, string> refTextRebindMap)
    {
        foreach (var node in element.DescendantsAndSelf())
        {
            if (!node.HasElements && !string.IsNullOrEmpty(node.Value))
            {
                var propName = node.Attribute("name")?.Value ?? node.Name.LocalName;
                var val = node.Value;
                if (DataFlowComponentCatalog.LineageBearingPropertyNames.Contains(propName))
                {
                    val = RemapDirectLineageOrExpression(val, lineageIdMap);
                }
                else if (ExpressionPropertyNames.Contains(propName) || val.Contains('#'))
                {
                    val = RemapExpressionLineageIds(val, lineageIdMap);
                }
                val = RebindParamAndVarText(val, refTextRebindMap);
                if (!string.Equals(val, node.Value, StringComparison.Ordinal))
                {
                    node.Value = val;
                }
            }

            foreach (var attr in node.Attributes())
            {
                if (string.IsNullOrEmpty(attr.Value)) continue;
                var val = attr.Value;
                if (attr.Name.LocalName.Contains("LineageID", StringComparison.OrdinalIgnoreCase)
                    || DataFlowComponentCatalog.LineageBearingPropertyNames.Contains(attr.Name.LocalName))
                {
                    val = RemapDirectLineageOrExpression(val, lineageIdMap);
                }
                else if (val.Contains('#'))
                {
                    val = RemapExpressionLineageIds(val, lineageIdMap);
                }
                val = RebindParamAndVarText(val, refTextRebindMap);
                if (!string.Equals(val, attr.Value, StringComparison.Ordinal))
                {
                    attr.Value = val;
                }
            }
        }
    }

    internal static string RemapDirectLineageOrExpression(string value, Dictionary<string, string> lineageIdMap)
    {
        var trimmed = value.Trim();
        if (lineageIdMap.TryGetValue(trimmed, out var direct))
        {
            return direct;
        }
        // Handle #{...} wrapped value (e.g., Data Conversion SourceInputColumnLineageID="#{Package\...}")
        if (trimmed.StartsWith("#{", StringComparison.Ordinal) && trimmed.EndsWith('}'))
        {
            var inner = trimmed[2..^1];
            if (lineageIdMap.TryGetValue(inner, out var mappedInner))
            {
                return $"#{{{mappedInner}}}";
            }
        }
        return RemapExpressionLineageIds(value, lineageIdMap);
    }

    internal static string RemapExpressionLineageIds(string expression, Dictionary<string, string> lineageIdMap) =>
        DataFlowComponentCatalog.RemapExpressionLineageIds(expression, lineageIdMap);

    private static void ValidateRequiredSlots(
        BlueprintManifest manifest,
        BlueprintInstantiationOptions options,
        bool isDataFlow)
    {
        foreach (var connSlot in manifest.Slots.Connections)
        {
            if (!connSlot.Required) continue;
            if (!options.ConnectionBindings.TryGetValue(connSlot.Name, out var binding)
                || string.IsNullOrWhiteSpace(binding.ConnectionManagerId)
                || string.IsNullOrWhiteSpace(binding.ConnectionManagerRefId))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Required connection slot '{connSlot.Name}' must be bound to a Connection Manager (both ID and RefId).");
            }
        }

        foreach (var paramSlot in manifest.Slots.Parameters)
        {
            if (!paramSlot.Required) continue;
            if (!TryLookupParameterBinding(options.ParameterBindings, paramSlot, out var bound) || string.IsNullOrWhiteSpace(bound))
            {
                if (string.IsNullOrWhiteSpace(paramSlot.DefaultValue))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Required parameter slot '{paramSlot.Name}' must be bound.");
                }
            }
        }

        foreach (var varSlot in manifest.Slots.Variables)
        {
            if (!varSlot.Required) continue;
            if (!options.VariableBindings.TryGetValue(varSlot.Name, out var bound) || string.IsNullOrWhiteSpace(bound))
            {
                if (string.IsNullOrWhiteSpace(varSlot.DefaultValue))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Required variable slot '{varSlot.Name}' must be bound.");
                }
            }
        }

        if (isDataFlow)
        {
            foreach (var colSlot in manifest.Slots.InputColumns)
            {
                if (!colSlot.Required) continue;
                if (!options.InputColumnBindings.TryGetValue(colSlot.Name, out var bound)
                    || string.IsNullOrWhiteSpace(bound.LineageId))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Required input column slot '{colSlot.Name}' must be bound to an upstream output column.");
                }
            }
        }
    }

    private static Dictionary<string, BlueprintConnectionBinding> BuildConnectionRebindMap(
        BlueprintManifest manifest,
        BlueprintInstantiationOptions options)
    {
        var map = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in manifest.Slots.Connections)
        {
            if (!options.ConnectionBindings.TryGetValue(slot.Name, out var bound))
            {
                continue;
            }
            map[slot.Name] = bound;
            if (!string.IsNullOrWhiteSpace(slot.OriginalId)) map[slot.OriginalId.Trim()] = bound;
            if (!string.IsNullOrWhiteSpace(slot.OriginalRefId)) map[slot.OriginalRefId.Trim()] = bound;
        }
        return map;
    }

    private static bool TryFindConnectionBinding(
        string? connId,
        string? connRefId,
        Dictionary<string, BlueprintConnectionBinding> map,
        out BlueprintConnectionBinding binding)
    {
        if (!string.IsNullOrWhiteSpace(connId) && map.TryGetValue(connId.Trim(), out binding!))
        {
            return true;
        }
        if (!string.IsNullOrWhiteSpace(connRefId) && map.TryGetValue(connRefId.Trim(), out binding!))
        {
            return true;
        }
        var displayName = ExtractConnectionDisplayName(connRefId);
        if (!string.IsNullOrWhiteSpace(displayName) && map.TryGetValue(displayName, out binding!))
        {
            return true;
        }
        binding = null!;
        return false;
    }

    private static string? ExtractConnectionDisplayName(string? refId)
    {
        if (string.IsNullOrWhiteSpace(refId)) return null;
        var open = refId.IndexOf('[');
        var close = refId.LastIndexOf(']');
        return open >= 0 && close > open + 1 ? refId[(open + 1)..close] : null;
    }

    private static Dictionary<string, string> BuildParamAndVarRebindMap(
        BlueprintManifest manifest,
        BlueprintInstantiationOptions options)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in manifest.Slots.Parameters)
        {
            if (!TryLookupParameterBinding(options.ParameterBindings, slot, out var target) || string.IsNullOrWhiteSpace(target))
            {
                continue;
            }
            var orig = !string.IsNullOrWhiteSpace(slot.OriginalRef) ? slot.OriginalRef.Trim() : $"$Project::{slot.Name}";
            var normalizedTarget = NormalizeBoundRef(target.Trim());
            if (!orig.Equals(normalizedTarget, StringComparison.Ordinal))
            {
                map[orig] = normalizedTarget;
            }
        }
        foreach (var slot in manifest.Slots.Variables)
        {
            if (!options.VariableBindings.TryGetValue(slot.Name, out var target) || string.IsNullOrWhiteSpace(target))
            {
                continue;
            }
            var orig = !string.IsNullOrWhiteSpace(slot.OriginalRef) ? slot.OriginalRef.Trim() : $"User::{slot.Name}";
            var normalizedTarget = NormalizeBoundRef(target.Trim());
            if (!orig.Equals(normalizedTarget, StringComparison.Ordinal))
            {
                map[orig] = normalizedTarget;
            }
        }
        return map;
    }

    private static string NormalizeBoundRef(string value)
    {
        // Accept "@[$Project::Foo]" or "$Project::Foo" cleanly.
        if (value.StartsWith("@[", StringComparison.Ordinal) && value.EndsWith(']'))
        {
            return value[2..^1];
        }
        return value;
    }

    private static bool TryLookupParameterBinding(
        IReadOnlyDictionary<string, string> bindings,
        BlueprintParameterSlot slot,
        out string value)
    {
        if (bindings.TryGetValue(slot.Name, out value!))
        {
            return true;
        }
        if (!string.IsNullOrWhiteSpace(slot.OriginalRef) && bindings.TryGetValue(slot.OriginalRef.Trim(), out value!))
        {
            return true;
        }
        value = string.Empty;
        return false;
    }

    private static string RebindParamAndVarText(string text, Dictionary<string, string> map)
    {
        if (string.IsNullOrEmpty(text) || map.Count == 0) return text;
        return ParamOrVarRefRegex().Replace(text, match =>
        {
            var bracketed = match.Groups[1].Success;
            var ns = bracketed ? match.Groups[1].Value : match.Groups[3].Value;
            var ident = bracketed ? match.Groups[2].Value : match.Groups[4].Value;
            var fullRef = $"{ns}::{ident}";
            if (map.TryGetValue(fullRef, out var replacement))
            {
                return bracketed ? $"@[{replacement}]" : replacement;
            }
            return match.Value;
        });
    }

    private static Dictionary<string, BlueprintScriptRef> IndexScriptRefs(BlueprintManifest manifest)
    {
        var map = new Dictionary<string, BlueprintScriptRef>(StringComparer.OrdinalIgnoreCase);
        if (manifest.Scripts is null) return map;
        foreach (var s in manifest.Scripts)
        {
            if (!string.IsNullOrWhiteSpace(s.TargetKey)) map.TryAdd(s.TargetKey, s);
            if (!string.IsNullOrWhiteSpace(s.OriginalVstaProjectName)) map.TryAdd(s.OriginalVstaProjectName, s);
        }
        return map;
    }

    private static BlueprintScriptRef? ResolveScriptRef(
        Dictionary<string, BlueprintScriptRef> index,
        string? oldRefId,
        string? objectName,
        string? origVsta)
    {
        if (!string.IsNullOrWhiteSpace(origVsta) && index.TryGetValue(origVsta, out var byVsta)) return byVsta;
        if (!string.IsNullOrWhiteSpace(oldRefId) && index.TryGetValue(oldRefId, out var byRef)) return byRef;
        if (!string.IsNullOrWhiteSpace(objectName) && index.TryGetValue(objectName, out var byName)) return byName;
        return null;
    }

    private static VariaBlueprintInstanceRef BuildInstanceRef(
        BlueprintManifest manifest,
        BlueprintInstantiationOptions options,
        List<string> memberIds,
        string? contentHash,
        string? instanceSnapshotHash)
    {
        var slotBindings = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (slot, b) in options.ConnectionBindings)
        {
            slotBindings[$"connection:{slot}"] = b.ConnectionManagerRefId;
            if (!string.IsNullOrWhiteSpace(b.ConnectionManagerId))
            {
                slotBindings[$"connectionId:{slot}"] = b.ConnectionManagerId;
            }
        }
        foreach (var (slot, b) in options.ParameterBindings)
        {
            slotBindings[$"parameter:{slot}"] = b;
        }
        foreach (var (slot, b) in options.VariableBindings)
        {
            slotBindings[$"variable:{slot}"] = b;
        }
        foreach (var (slot, b) in options.InputColumnBindings)
        {
            slotBindings[$"inputColumn:{slot}"] = b.LineageId;
        }

        return new VariaBlueprintInstanceRef(
            BlueprintName: manifest.Name,
            BlueprintVersion: manifest.Version,
            Kind: manifest.Kind,
            SlotBindings: slotBindings.Count > 0 ? slotBindings : null,
            MemberIds: memberIds.Count > 0 ? memberIds : null,
            ContentHash: contentHash,
            InstanceSnapshotHash: instanceSnapshotHash,
            NamePrefix: string.IsNullOrWhiteSpace(options.NamePrefix) ? null : options.NamePrefix);
    }

    private static int ComputeMaxNumericId(DtsxDataFlowPipeline pipeline, HashSet<string> existingLineageIds)
    {
        var max = 0;
        void Check(string? s)
        {
            if (int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) && n > max) max = n;
        }
        foreach (var comp in pipeline.Components)
        {
            Check(comp.Id);
            foreach (var c in comp.Connections) Check(c.Id);
            foreach (var inp in comp.Inputs)
            {
                Check(inp.Id);
                foreach (var col in inp.InputColumns) { Check(col.Id); Check(col.LineageId); if (!string.IsNullOrWhiteSpace(col.LineageId)) existingLineageIds.Add(col.LineageId.Trim()); }
                foreach (var col in inp.ExternalMetadataColumns) Check(col.Id);
            }
            foreach (var outp in comp.Outputs)
            {
                Check(outp.Id);
                foreach (var col in outp.OutputColumns) { Check(col.Id); Check(col.LineageId); if (!string.IsNullOrWhiteSpace(col.LineageId)) existingLineageIds.Add(col.LineageId.Trim()); }
                foreach (var col in outp.ExternalMetadataColumns) Check(col.Id);
            }
        }
        foreach (var p in pipeline.Paths) Check(p.Id);
        return max;
    }

    private static int ComputeMaxNumericLineageId(DtsxDataFlowPipeline pipeline, HashSet<string> existingLineageIds)
    {
        var max = 0;
        foreach (var lid in existingLineageIds)
        {
            if (int.TryParse(lid, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) && n > max)
            {
                max = n;
            }
        }
        return max;
    }

    private static bool IsNumericId(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && int.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out _);

    private static string MakeUniqueLineageRefId(string preferred, HashSet<string> existing)
    {
        if (existing.Add(preferred)) return preferred;
        var i = 2;
        while (!existing.Add($"{preferred}_{i}")) i++;
        return $"{preferred}_{i}";
    }

    private static string MakeUniqueSiblingName(string baseName, HashSet<string> existing)
    {
        var clean = string.IsNullOrWhiteSpace(baseName) ? "Item" : baseName.Trim();
        if (existing.Add(clean)) return clean;
        var i = 2;
        while (!existing.Add($"{clean} {i}")) i++;
        return $"{clean} {i}";
    }

    private static void SyncInputColumnCachedTypeAttrs(DtsxPipelineColumn col)
    {
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedDataType", col.DataType);
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedLength", col.Length?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedPrecision", col.Precision?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedScale", col.Scale?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedCodePage", col.CodePage?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "dataType", null);
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "length", null);
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "precision", null);
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "scale", null);
        SetOrRemoveUnknownAttr(col.UnknownAttributes, "codePage", null);
    }

    private static void SetOrRemoveUnknownAttr(Dictionary<XName, string> attrs, string localName, string? value)
    {
        var existingKey = attrs.Keys.FirstOrDefault(k => k.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase));
        if (string.IsNullOrWhiteSpace(value))
        {
            if (existingKey is not null) attrs.Remove(existingKey);
        }
        else
        {
            attrs[existingKey ?? XName.Get(localName)] = value;
        }
    }

    private static string FormatDtsGuid(Guid guid) =>
        "{" + guid.ToString("D").ToUpperInvariant() + "}";

    private static void WriteUtf8Atomic(string containmentRoot, string resolvedTarget, string content)
    {
        var safeTarget = SsisPathGuard.ResolveContainedPath(containmentRoot, resolvedTarget);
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
