using System.Globalization;
using System.Xml.Linq;

namespace Varia.Ssis.Core.DataFlow;

public sealed record DataFlowPropertyEdit(
    string Name,
    string? Value,
    string? DataType = null,
    string? Description = null,
    bool IsSensitive = false,
    bool IsReadOnly = false);

public sealed record DataFlowConnectionRefEdit(
    string Name,
    string? Id = null,
    string? RefId = null,
    string? ConnectionManagerId = null,
    string? ConnectionManagerRefId = null,
    string? Description = null);

public sealed record DataFlowColumnDetailEdit(
    string Name,
    string? Id = null,
    string? RefId = null,
    string? LineageId = null,
    string? CachedName = null,
    string? DataType = null,
    int? Length = null,
    int? Precision = null,
    int? Scale = null,
    int? CodePage = null,
    string? ExternalMetadataColumnId = null,
    string? UsageType = null,
    string? ErrorRowDisposition = null,
    string? TruncationRowDisposition = null,
    IReadOnlyList<DataFlowPropertyEdit>? Properties = null);

public sealed record DataFlowInputDetailEdit(
    string Id,
    string Name,
    string? RefId = null,
    bool? HasSideEffects = null,
    string? ErrorRowDisposition = null,
    string? ErrorOrTruncationOperation = null,
    IReadOnlyList<DataFlowColumnDetailEdit>? InputColumns = null,
    IReadOnlyList<DataFlowColumnDetailEdit>? ExternalMetadataColumns = null);

public sealed record DataFlowOutputDetailEdit(
    string Id,
    string Name,
    bool IsErrorOut,
    string? RefId = null,
    string? SynchronousInputId = null,
    int? ExclusionGroup = null,
    IReadOnlyList<DataFlowPropertyEdit>? Properties = null,
    IReadOnlyList<DataFlowColumnDetailEdit>? OutputColumns = null,
    IReadOnlyList<DataFlowColumnDetailEdit>? ExternalMetadataColumns = null,
    string? ErrorRowDisposition = null);

public sealed record DataFlowComponentEdit(
    string Id,
    string RefId,
    string Name,
    string ComponentClassId,
    string? Description,
    IReadOnlyList<DataFlowColumnEdit>? OutputColumns = null,
    IReadOnlyList<DataFlowPropertyEdit>? Properties = null,
    IReadOnlyList<DataFlowConnectionRefEdit>? Connections = null,
    IReadOnlyList<DataFlowInputDetailEdit>? InputDetails = null,
    IReadOnlyList<DataFlowOutputDetailEdit>? OutputDetails = null);

public sealed record DataFlowColumnEdit(
    string LineageId,
    string Name,
    string? DataType,
    int? Length,
    int? Precision,
    int? Scale,
    int? CodePage,
    string? OutputId = null);

public sealed record DataFlowPathEdit(
    string Id,
    string RefId,
    string Name,
    string StartId,
    string EndId);

/// <summary>
/// Cleanly finds and updates a Data Flow Task's <see cref="DtsxDataFlowPipeline"/> inside a
/// <see cref="DtsxPackage"/> while losslessly preserving all unknown <c>&lt;component&gt;</c>
/// properties, attributes, connections, XML elements, and sibling Control Flow / Event Handlers.
/// </summary>
public static class DataFlowPipelineEditor
{
    private const int MaxTraversalDepth = 32;

    public static DtsxExecutable? FindDataFlowTask(DtsxPackage package, string taskIdOrRefId)
    {
        ArgumentNullException.ThrowIfNull(package);
        if (string.IsNullOrWhiteSpace(taskIdOrRefId)) return null;
        var key = taskIdOrRefId.Trim();
        var candidates = AllExecutables(package);

        // Strict priority passes across the entire tree so colliding ObjectNames never shadow exact DtsId or RefId:
        // Pass 1: exact DtsId -> Pass 2: exact RefId -> Pass 3: exact ObjectName.
        foreach (var exec in candidates)
        {
            if (!string.IsNullOrWhiteSpace(exec.DtsId) && exec.DtsId.Equals(key, StringComparison.OrdinalIgnoreCase))
                return exec;
        }
        foreach (var exec in candidates)
        {
            if (!string.IsNullOrWhiteSpace(exec.RefId) && exec.RefId.Equals(key, StringComparison.OrdinalIgnoreCase))
                return exec;
        }
        foreach (var exec in candidates)
        {
            if (exec.ObjectName.Equals(key, StringComparison.OrdinalIgnoreCase))
                return exec;
        }
        return null;
    }

    /// <summary>Every task and container of the package, those in event handlers included.</summary>
    internal static List<DtsxExecutable> AllExecutables(DtsxPackage package)
    {
        var all = new List<DtsxExecutable>();
        CollectExecutables(package.Executables, all, depth: 0);
        CollectFromEventHandlers(package.EventHandlers, all, depth: 0);
        return all;
    }

    private static void CollectExecutables(List<DtsxExecutable> list, List<DtsxExecutable> outList, int depth)
    {
        if (depth > MaxTraversalDepth) return;
        foreach (var exec in list)
        {
            outList.Add(exec);
            if (exec.Executables.Count > 0)
                CollectExecutables(exec.Executables, outList, depth + 1);
            if (exec.EventHandlers.Count > 0)
                CollectFromEventHandlers(exec.EventHandlers, outList, depth + 1);
        }
    }

    private static void CollectFromEventHandlers(List<DtsxEventHandler> handlers, List<DtsxExecutable> outList, int depth)
    {
        if (depth > MaxTraversalDepth) return;
        foreach (var eh in handlers)
        {
            if (eh.Executables.Count > 0)
                CollectExecutables(eh.Executables, outList, depth + 1);
        }
    }

    /// <summary>
    /// Merges logical Data Flow component/path edits into <paramref name="task"/>'s pipeline
    /// while preserving all unknown properties, connections, inputs, outputs, and XML subtrees on existing components.
    /// </summary>
    public static void MergePipelineEdits(
        DtsxExecutable task,
        IReadOnlyList<DataFlowComponentEdit> incomingComponents,
        IReadOnlyList<DataFlowPathEdit> incomingPaths,
        int? packageLocaleId = null)
    {
        ArgumentNullException.ThrowIfNull(task);
        ArgumentNullException.ThrowIfNull(incomingComponents);
        ArgumentNullException.ThrowIfNull(incomingPaths);

        task.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };
        var pipeline = task.DataFlow;
        var generatedLookupReferences = DataFlowNativeMetadata.CaptureGeneratedLookupReferences(pipeline);
        var taskRef = string.IsNullOrWhiteSpace(task.RefId) ? $"Package\\{task.ObjectName}" : task.RefId;

        var existingByRefId = new Dictionary<string, DtsxPipelineComponent>(StringComparer.OrdinalIgnoreCase);
        var existingById = new Dictionary<string, DtsxPipelineComponent>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in pipeline.Components)
        {
            // A component that Varia wrote has its RefId as its id. One from an earlier version can have that of a name it no
            // longer has, which another component may have by now.
            if (IsRefId(comp.Id) && !string.IsNullOrWhiteSpace(comp.RefId)) comp.Id = comp.RefId;
            if (!string.IsNullOrWhiteSpace(comp.RefId)) existingByRefId.TryAdd(comp.RefId, comp);
            if (!string.IsNullOrWhiteSpace(comp.Id)) existingById.TryAdd(comp.Id, comp);
        }

        var claimed = new HashSet<DtsxPipelineComponent>(ReferenceEqualityComparer.Instance);
        var seenIncomingIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenIncomingRefIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var matchedExisting = new DtsxPipelineComponent?[incomingComponents.Count];

        for (var i = 0; i < incomingComponents.Count; i++)
        {
            var edit = incomingComponents[i];
            if (!string.IsNullOrWhiteSpace(edit.RefId) && !seenIncomingRefIds.Add(edit.RefId))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate component reference '{edit.Name}'.");
            if (!string.IsNullOrWhiteSpace(edit.Id) && !seenIncomingIds.Add(edit.Id))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate component reference '{edit.Name}'.");
        }

        // Pass 1: Match by stable Id first so a renamed component (same Id, new RefId) claims its
        // original DtsxPipelineComponent before a newly added component reusing the old RefId can collide (C-08).
        // The Id the designer sends is the RefId the component was loaded with (DataFlowComponentCatalog.ResolveComponentKey).
        for (var i = 0; i < incomingComponents.Count; i++)
        {
            var edit = incomingComponents[i];
            if (!string.IsNullOrWhiteSpace(edit.Id)
                && (existingByRefId.TryGetValue(edit.Id, out var byId) || existingById.TryGetValue(edit.Id, out byId))
                && claimed.Add(byId))
            {
                matchedExisting[i] = byId;
            }
        }
        // Pass 2: Match remaining edits by RefId.
        for (var i = 0; i < incomingComponents.Count; i++)
        {
            if (matchedExisting[i] is not null) continue;
            var edit = incomingComponents[i];
            if (!string.IsNullOrWhiteSpace(edit.RefId)
                && existingByRefId.TryGetValue(edit.RefId, out var byRef)
                && claimed.Add(byRef))
            {
                matchedExisting[i] = byRef;
            }
        }

        var mergedComponents = new List<DtsxPipelineComponent>(incomingComponents.Count);
        var matchedPreExisting = new List<DtsxPipelineComponent>();
        // Every component is listed, also under an unchanged RefId: a renamed "Load" must not take what belongs to "Load.v2".
        var compRefIds = new Dictionary<DtsxPipelineComponent, (string OldRefId, string NewRefId)>(ReferenceEqualityComparer.Instance);
        foreach (var comp in pipeline.Components) compRefIds[comp] = (comp.RefId, comp.RefId);
        var seenEffectiveIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenEffectiveRefIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // Pass A: Rewrite own structural identity fields (Id/RefId/ExternalMetadataColumnId) on renamed matched components
        // and collect all rename pairs BEFORE running the single simultaneous lineage/expression pass.
        for (var i = 0; i < incomingComponents.Count; i++)
        {
            var edit = incomingComponents[i];
            var existing = matchedExisting[i];
            if (existing is null) continue;

            var oldRefId = existing.RefId;
            var nextRefId = !string.IsNullOrWhiteSpace(edit.RefId) ? edit.RefId : oldRefId;
            if (!string.IsNullOrWhiteSpace(oldRefId)
                && !string.IsNullOrWhiteSpace(nextRefId)
                && !oldRefId.Equals(nextRefId, StringComparison.OrdinalIgnoreCase))
            {
                CascadeComponentStructuralIdentity(existing, oldRefId, nextRefId);
                compRefIds[existing] = (oldRefId, nextRefId);
            }
            matchedPreExisting.Add(existing);
        }

        var renamePairs = OrderRenamePairs(compRefIds.Values);

        // Pass B: Rewrite ALL LineageId and UnknownElements expression references across matched pre-existing components
        // ONCE in a single simultaneous longest-prefix pass BEFORE applying detailed edits (prevents double-rewriting
        // A -> B -> C or A <-> B and never touches newly created components reusing an old RefId, C-08).
        if (renamePairs.Length > 0)
        {
            CascadeLineageAndExpressionReferencesOnce(matchedPreExisting, renamePairs);
        }

        // Pass C: Apply component metadata/column/property edits and create newly added components.
        for (var i = 0; i < incomingComponents.Count; i++)
        {
            var edit = incomingComponents[i];
            var existing = matchedExisting[i];

            DtsxPipelineComponent comp;
            if (existing is not null)
            {
                var nextRefId = !string.IsNullOrWhiteSpace(edit.RefId) ? edit.RefId : existing.RefId;
                existing.Name = edit.Name;
                if (edit.Description is not null) existing.Description = edit.Description;
                if (!string.IsNullOrWhiteSpace(nextRefId)) existing.RefId = nextRefId;
                if (edit.OutputColumns is { Count: > 0 })
                {
                    ApplyOutputColumnUpdates(existing, edit.OutputColumns);
                }
                ApplyDetailedComponentEdits(existing, edit, preserveOmittedErrorOutputs: true);
                comp = existing;
            }
            else
            {
                var compRefId = !string.IsNullOrWhiteSpace(edit.RefId)
                    ? edit.RefId
                    : $"{taskRef}\\{edit.Name}";
                var created = CreateDefaultComponent(compRefId, IsRefId(edit.Id) ? compRefId : edit.Id, edit.Name, edit.ComponentClassId, edit.Description, edit.Properties);
                if (edit.OutputColumns is { Count: > 0 })
                {
                    ApplyOutputColumnUpdates(created, edit.OutputColumns);
                }
                ApplyDetailedComponentEdits(created, edit, preserveOmittedErrorOutputs: false);
                comp = created;
            }

            if (!string.IsNullOrWhiteSpace(comp.Id) && !seenEffectiveIds.Add(comp.Id))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate component identifier '{comp.Id}'.");
            if (!string.IsNullOrWhiteSpace(comp.RefId) && !seenEffectiveRefIds.Add(comp.RefId))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate component reference '{comp.RefId}'.");

            mergedComponents.Add(comp);
        }

        var existingPathByRef = new Dictionary<string, DtsxPipelinePath>(StringComparer.OrdinalIgnoreCase);
        var existingPathById = new Dictionary<string, DtsxPipelinePath>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in pipeline.Paths)
        {
            if (!string.IsNullOrWhiteSpace(path.RefId)) existingPathByRef.TryAdd(path.RefId, path);
            if (!string.IsNullOrWhiteSpace(path.Id)) existingPathById.TryAdd(path.Id, path);
        }

        var seenIncomingPathIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenIncomingPathRefIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < incomingPaths.Count; i++)
        {
            var pEdit = incomingPaths[i];
            if (!string.IsNullOrWhiteSpace(pEdit.Id) && !seenIncomingPathIds.Add(pEdit.Id))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate pipeline path reference '{pEdit.Name}'.");
            if (!string.IsNullOrWhiteSpace(pEdit.RefId) && !seenIncomingPathRefIds.Add(pEdit.RefId))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate pipeline path reference '{pEdit.Name}'.");
        }

        // 2-pass Id-first path matching (mirrors component matching so renamed paths claim their original instance first, C-08).
        var claimedPaths = new HashSet<DtsxPipelinePath>(ReferenceEqualityComparer.Instance);
        var matchedPaths = new DtsxPipelinePath?[incomingPaths.Count];
        for (var i = 0; i < incomingPaths.Count; i++)
        {
            var pEdit = incomingPaths[i];
            if (!string.IsNullOrWhiteSpace(pEdit.Id)
                && existingPathById.TryGetValue(pEdit.Id, out var byId)
                && claimedPaths.Add(byId))
            {
                matchedPaths[i] = byId;
            }
        }
        for (var i = 0; i < incomingPaths.Count; i++)
        {
            if (matchedPaths[i] is not null) continue;
            var pEdit = incomingPaths[i];
            if (!string.IsNullOrWhiteSpace(pEdit.RefId)
                && existingPathByRef.TryGetValue(pEdit.RefId, out var byRef)
                && claimedPaths.Add(byRef))
            {
                matchedPaths[i] = byRef;
            }
        }

        var mergedPaths = new List<DtsxPipelinePath>(incomingPaths.Count);
        var pathCascadeEntries = new List<(DtsxPipelinePath Path, bool WasExisting, string? PreEditStartId, string? PreEditEndId)>(incomingPaths.Count);
        var seenEffectivePathIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenEffectivePathRefIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < incomingPaths.Count; i++)
        {
            var pEdit = incomingPaths[i];
            var existing = matchedPaths[i];
            var preEditStartId = existing?.StartId;
            var preEditEndId = existing?.EndId;

            var pathName = string.IsNullOrWhiteSpace(pEdit.Name) ? $"Path {i + 1}" : pEdit.Name;
            var pathRefId = !string.IsNullOrWhiteSpace(pEdit.RefId)
                ? pEdit.RefId
                : $"{taskRef}.Paths[{pathName}]";
            var target = existing ?? new DtsxPipelinePath
            {
                StartId = pEdit.StartId,
                EndId = pEdit.EndId,
            };
            target.Id = string.IsNullOrWhiteSpace(pEdit.Id) ? pathRefId : pEdit.Id;
            target.RefId = pathRefId;
            target.Name = pathName;
            target.StartId = pEdit.StartId;
            target.EndId = pEdit.EndId;

            if (!string.IsNullOrWhiteSpace(target.Id) && !seenEffectivePathIds.Add(target.Id))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate pipeline path identifier '{target.Id}'.");
            if (!string.IsNullOrWhiteSpace(target.RefId) && !seenEffectivePathRefIds.Add(target.RefId))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate pipeline path reference '{target.RefId}'.");

            mergedPaths.Add(target);
            pathCascadeEntries.Add((target, existing is not null, preEditStartId, preEditEndId));
        }

        pipeline.Components.Clear();
        pipeline.Components.AddRange(mergedComponents);
        pipeline.Paths.Clear();
        pipeline.Paths.AddRange(mergedPaths);

        // Cascade stale path endpoints in a single simultaneous pass so chained/swapped renames (A -> B, B -> C or A <-> B)
        // remap every existing path cleanly while newly created paths targeting a live endpoint stay untouched (C-08).
        if (renamePairs.Length > 0)
        {
            CascadePathEndpointsOnce(pipeline.Components, pathCascadeEntries, renamePairs);
        }
        DataFlowNativeMetadata.Complete(pipeline, packageLocaleId, generatedLookupReferences);
    }

    /// <summary>
    /// Refreshes a destination's external input metadata, or a source's primary output and external metadata.
    /// Preserve identities on name matches so existing mappings and downstream lineage remain valid.
    /// </summary>
    public static int ApplyRefreshedColumns(
        DtsxPipelineComponent component,
        IReadOnlyList<DataFlowColumnEdit> refreshedColumns,
        bool preserveExistingLineageIds = true)
    {
        ArgumentNullException.ThrowIfNull(component);
        ArgumentNullException.ThrowIfNull(refreshedColumns);

        if (DataFlowComponentCatalog.Classify(component).Role == DataFlowComponentRole.Destination)
            return RefreshDestinationColumns(component, refreshedColumns);

        var primaryOutput = component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutput is null)
        {
            var compRef = DataFlowComponentCatalog.ResolveComponentKey(component);
            primaryOutput = new DtsxComponentOutput
            {
                Id = $"{compRef}.Outputs[Output]",
                RefId = $"{compRef}.Outputs[Output]",
                Name = "Output",
                IsErrorOut = false,
            };
            component.Outputs.Insert(0, primaryOutput);
        }

        var firstDescription = primaryOutput.OutputColumns.Count == 0 && primaryOutput.ExternalMetadataColumns.Count == 0;
        var existingByName = primaryOutput.OutputColumns.ToLookup(c => c.Name, StringComparer.OrdinalIgnoreCase);
        var existingExtByName = primaryOutput.ExternalMetadataColumns.ToLookup(c => c.Name, StringComparer.OrdinalIgnoreCase);
        var claimed = new HashSet<DtsxPipelineColumn>();
        var requested = refreshedColumns.Select(c => c.Name.Trim()).ToHashSet(StringComparer.Ordinal);
        var references = primaryOutput.ExternalMetadataColumns.Concat(preserveExistingLineageIds ? primaryOutput.OutputColumns : [])
            .Select(c => c.RefId).ToHashSet(StringComparer.OrdinalIgnoreCase);

        var outRef = DataFlowComponentCatalog.ResolveOutputKey(primaryOutput);
        var updatedOutputCols = new List<DtsxPipelineColumn>(refreshedColumns.Count);
        var updatedExtCols = new List<DtsxPipelineColumn>(refreshedColumns.Count);

        foreach (var rc in refreshedColumns)
        {
            var colName = rc.Name.Trim();
            if (string.IsNullOrEmpty(colName)) continue;

            var matched = preserveExistingLineageIds ? DataFlowNativeMetadata.ClaimColumn(existingByName, colName, claimed, requested) : null;
            var extMatched = DataFlowNativeMetadata.ClaimColumn(existingExtByName, colName, claimed, requested);

            var extRefId = extMatched is not null && !string.IsNullOrWhiteSpace(extMatched.RefId)
                ? extMatched.RefId
                : DataFlowNativeMetadata.AllocateRef(references, $"{outRef}.ExternalColumns", colName);
            var extCol = extMatched ?? new DtsxPipelineColumn { RefId = extRefId, Id = extRefId, Name = colName };
            SetColumnMetadata(extCol, rc);
            updatedExtCols.Add(extCol);

            var colRefId = matched is not null && !string.IsNullOrWhiteSpace(matched.RefId)
                ? matched.RefId
                : DataFlowNativeMetadata.AllocateRef(references, $"{outRef}.Columns", colName);
            var lineageId = matched is not null && !string.IsNullOrWhiteSpace(matched.LineageId)
                ? matched.LineageId
                : (!string.IsNullOrWhiteSpace(rc.LineageId) ? rc.LineageId : colRefId);

            var outCol = matched ?? new DtsxPipelineColumn { RefId = colRefId, Id = colRefId, Name = colName };
            SetColumnMetadata(outCol, rc);
            outCol.LineageId = lineageId;
            outCol.ExternalMetadataColumnId = extRefId;
            updatedOutputCols.Add(outCol);
        }

        primaryOutput.OutputColumns.Clear();
        primaryOutput.OutputColumns.AddRange(updatedOutputCols);
        primaryOutput.ExternalMetadataColumns.Clear();
        primaryOutput.ExternalMetadataColumns.AddRange(updatedExtCols);
        DataFlowNativeMetadata.CompleteSource(component, firstDescription);
        return updatedOutputCols.Count;
    }

    private static void SetColumnMetadata(DtsxPipelineColumn column, DataFlowColumnEdit metadata)
    {
        column.Name = metadata.Name.Trim();
        column.DataType = metadata.DataType;
        column.Length = metadata.Length;
        column.Precision = metadata.Precision;
        column.Scale = metadata.Scale;
        column.CodePage = metadata.CodePage;
    }

    private static int RefreshDestinationColumns(DtsxPipelineComponent component, IReadOnlyList<DataFlowColumnEdit> refreshed)
    {
        if (component.Inputs.Count != 1)
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Refresh Metadata requires a destination with one input.");

        var input = component.Inputs[0];
        var existing = input.ExternalMetadataColumns;
        var byName = existing.ToLookup(c => c.Name, StringComparer.OrdinalIgnoreCase);
        var claimed = new HashSet<DtsxPipelineColumn>();
        var requested = refreshed.Select(c => c.Name.Trim()).ToHashSet(StringComparer.Ordinal);
        var references = existing.SelectMany(c => new[] { c.Id, c.RefId }).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var owner = $"{DataFlowComponentCatalog.ResolveInputKey(input)}.ExternalColumns";
        var updates = new List<(DtsxPipelineColumn Column, DataFlowColumnEdit Metadata)>(refreshed.Count);
        foreach (var metadata in refreshed)
        {
            var name = metadata.Name.Trim();
            if (name.Length == 0) continue;
            var column = DataFlowNativeMetadata.ClaimColumn(byName, name, claimed, requested);
            if (column is null)
            {
                var id = DataFlowNativeMetadata.AllocateRef(references, owner, name);
                column = new DtsxPipelineColumn { Id = id, RefId = id };
            }
            updates.Add((column, metadata));
        }

        // Input columns describe the upstream rows. Never overwrite them with the target's types,
        // or orphan a mapping when a previously mapped target disappears.
        var retained = updates.Select(u => u.Column).ToHashSet();
        var byReference = existing.SelectMany(column => new[] { column.Id, column.RefId }
            .Distinct(StringComparer.Ordinal).Select(id => (id, column))).ToLookup(pair => pair.id, StringComparer.OrdinalIgnoreCase);
        foreach (var mapping in input.InputColumns)
        {
            if (mapping.ExternalMetadataColumnId is not { Length: > 0 } id || id == "0") continue;
            // Resolve against the original set so removing a column can never silently
            // rebind its exact mapping to another column whose ID differs only by case.
            var candidates = byReference[id];
            var exact = candidates.Where(pair => pair.id == id).Select(pair => pair.column).ToArray();
            var matches = exact.Length > 0 ? exact : candidates.Select(pair => pair.column).Distinct().ToArray();
            if (matches.Length != 1 || !retained.Contains(matches[0]))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat,
                    $"A mapped destination column is missing. Remove or change the mapping for '{mapping.CachedName ?? mapping.Name}', save the package and refresh again.");
        }
        existing.Clear();
        foreach (var (column, metadata) in updates)
        {
            SetColumnMetadata(column, metadata);
            existing.Add(column);
        }
        return updates.Count;
    }

    private static void ApplyOutputColumnUpdates(DtsxPipelineComponent component, IReadOnlyList<DataFlowColumnEdit> updates)
    {
        var primaryOut = component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        foreach (var upd in updates)
        {
            DtsxComponentOutput? targetOut = null;
            if (!string.IsNullOrWhiteSpace(upd.OutputId))
            {
                var outKey = upd.OutputId.Trim();
                targetOut = component.Outputs.FirstOrDefault(o =>
                    string.Equals(o.Id, outKey, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(o.RefId, outKey, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(o.Name, outKey, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(DataFlowComponentCatalog.ResolveOutputKey(o), outKey, StringComparison.OrdinalIgnoreCase));
            }
            else
            {
                if (!string.IsNullOrWhiteSpace(upd.LineageId))
                {
                    targetOut = component.Outputs.FirstOrDefault(o =>
                        o.OutputColumns.Any(c =>
                            !string.IsNullOrWhiteSpace(c.LineageId)
                            && string.Equals(c.LineageId, upd.LineageId, StringComparison.OrdinalIgnoreCase)));
                }
                targetOut ??= primaryOut;
            }

            if (targetOut is null) continue;

            var existing = !string.IsNullOrWhiteSpace(upd.LineageId)
                ? targetOut.OutputColumns.FirstOrDefault(c =>
                    !string.IsNullOrWhiteSpace(c.LineageId)
                    && string.Equals(c.LineageId, upd.LineageId, StringComparison.OrdinalIgnoreCase))
                : null;
            if (existing is not null)
            {
                existing.Name = upd.Name;
                if (upd.DataType is not null) existing.DataType = upd.DataType;
                if (upd.Length is not null) existing.Length = upd.Length;
                if (upd.Precision is not null) existing.Precision = upd.Precision;
                if (upd.Scale is not null) existing.Scale = upd.Scale;
                if (upd.CodePage is not null) existing.CodePage = upd.CodePage;
            }
            else if (!string.IsNullOrWhiteSpace(upd.Name))
            {
                var outRef = DataFlowComponentCatalog.ResolveOutputKey(targetOut);
                var colRef = $"{outRef}.Columns[{upd.Name}]";
                targetOut.OutputColumns.Add(new DtsxPipelineColumn
                {
                    Id = colRef,
                    RefId = colRef,
                    Name = upd.Name,
                    LineageId = string.IsNullOrWhiteSpace(upd.LineageId) ? colRef : upd.LineageId,
                    DataType = upd.DataType,
                    Length = upd.Length,
                    Precision = upd.Precision,
                    Scale = upd.Scale,
                    CodePage = upd.CodePage,
                });
            }
        }
    }

    public static DtsxPipelineComponent CreateDefaultComponent(
        string refId,
        string id,
        string name,
        string componentClassId,
        string? description,
        IReadOnlyList<DataFlowPropertyEdit>? initialProperties = null)
    {
        var isManagedAssemblyType = componentClassId.Contains(',', StringComparison.Ordinal);
        var comp = new DtsxPipelineComponent
        {
            Id = string.IsNullOrWhiteSpace(id) ? refId : id,
            RefId = refId,
            Name = name,
            ComponentClassId = isManagedAssemblyType ? "Microsoft.ManagedComponentHost" : componentClassId,
            Description = description,
        };
        if (initialProperties is { Count: > 0 })
        {
            // Apply incoming properties (e.g. UserComponentTypeName for Library Scripts / Extensions)
            // BEFORE DataFlowComponentCatalog.Classify so default inputs/outputs match the real role (C-07).
            ApplyComponentProperties(comp, initialProperties);
        }
        if (isManagedAssemblyType
            && !comp.Properties.Any(p => p.Name.Equals("UserComponentTypeName", StringComparison.OrdinalIgnoreCase)))
        {
            comp.Properties.Add(new DtsxComponentProperty
            {
                Name = "UserComponentTypeName",
                DataType = "System.String",
                Value = componentClassId,
            });
        }

        var (kind, role, displayLabel) = DataFlowComponentCatalog.Classify(comp);
        // SSIS forbids the dot in ADO.NET on input and output names as well as on the component.
        if (kind is "AdoNetSource" or "AdoNetDestination")
            displayLabel = displayLabel.Replace("ADO.NET", "ADO NET", StringComparison.Ordinal);
        var isAsync = kind is "Aggregate" or "MergeJoin" or "Sort" or "UnionAll";

        if (role != DataFlowComponentRole.Source)
        {
            if (kind == "UnionAll")
            {
                for (var idx = 1; idx <= 2; idx++)
                {
                    var inName = $"Union All Input {idx}";
                    var inRef = $"{refId}.Inputs[{inName}]";
                    comp.Inputs.Add(new DtsxComponentInput
                    {
                        Id = inRef,
                        RefId = inRef,
                        Name = inName,
                    });
                }
            }
            else
            {
                var inName = kind == "MergeJoin" ? "Merge Join Left Input" : $"{displayLabel} Input";
                var inRef = $"{refId}.Inputs[{inName}]";
                comp.Inputs.Add(new DtsxComponentInput
                {
                    Id = inRef,
                    RefId = inRef,
                    Name = inName,
                    HasSideEffects = role == DataFlowComponentRole.Destination,
                });
                if (kind == "MergeJoin")
                {
                    var rightRef = $"{refId}.Inputs[Merge Join Right Input]";
                    comp.Inputs.Add(new DtsxComponentInput
                    {
                        Id = rightRef,
                        RefId = rightRef,
                        Name = "Merge Join Right Input",
                    });
                }
            }
        }

        var syncInputRef = !isAsync && comp.Inputs.Count > 0 ? comp.Inputs[0].RefId : null;

        if (role != DataFlowComponentRole.Destination)
        {
            var outName = kind switch
            {
                "Lookup" => "Lookup Match Output",
                "ConditionalSplit" => "Conditional Split Default Output",
                "Multicast" => "Multicast Output 1",
                _ => $"{displayLabel} Output",
            };
            var outRef = $"{refId}.Outputs[{outName}]";
            comp.Outputs.Add(new DtsxComponentOutput
            {
                Id = outRef,
                RefId = outRef,
                Name = outName,
                IsErrorOut = false,
                SynchronousInputId = syncInputRef,
            });
            if (kind == "Lookup")
            {
                var noMatchRef = $"{refId}.Outputs[Lookup No Match Output]";
                comp.Outputs.Add(new DtsxComponentOutput
                {
                    Id = noMatchRef,
                    RefId = noMatchRef,
                    Name = "Lookup No Match Output",
                    IsErrorOut = false,
                    SynchronousInputId = syncInputRef,
                });
            }
        }

        // Standard Error Output for sources, destinations, and error-capable transforms
        if (kind is not ("Multicast" or "UnionAll" or "RowCount" or "CopyColumn" or "Sort" or "Aggregate" or "MergeJoin" or "FlatFileDestination"))
        {
            var errName = $"{displayLabel} Error Output";
            var errRef = $"{refId}.Outputs[{errName}]";
            var errOut = new DtsxComponentOutput
            {
                Id = errRef,
                RefId = errRef,
                Name = errName,
                IsErrorOut = true,
                SynchronousInputId = syncInputRef,
            };
            errOut.OutputColumns.Add(new DtsxPipelineColumn
            {
                Id = $"{errRef}.Columns[ErrorCode]",
                RefId = $"{errRef}.Columns[ErrorCode]",
                Name = "ErrorCode",
                LineageId = $"{errRef}.Columns[ErrorCode]",
                DataType = "i4",
            });
            errOut.OutputColumns.Add(new DtsxPipelineColumn
            {
                Id = $"{errRef}.Columns[ErrorColumn]",
                RefId = $"{errRef}.Columns[ErrorColumn]",
                Name = "ErrorColumn",
                LineageId = $"{errRef}.Columns[ErrorColumn]",
                DataType = "i4",
            });
            comp.Outputs.Add(errOut);
        }

        if (comp.ComponentClassId == "Microsoft.ManagedComponentHost"
            && DataFlowComponentCatalog.GetPropertyValue(comp, "UserComponentTypeName") is "Microsoft.DataReaderSourceAdapter" or "Microsoft.ADONETDestination")
            DataFlowNativeMetadata.InitializeAdoNet(comp, role == DataFlowComponentRole.Source);
        return comp;
    }

    private static void ApplyDetailedComponentEdits(DtsxPipelineComponent component, DataFlowComponentEdit edit, bool preserveOmittedErrorOutputs)
    {
        var lookup = DataFlowComponentCatalog.Classify(component).Kind == "Lookup";
        var usedNoMatchOutput = lookup && DataFlowComponentCatalog.GetPropertyValue(component, "NoMatchBehavior") == "1";
        if (edit.Properties is not null)
        {
            ApplyComponentProperties(component, edit.Properties);
        }
        if (edit.Connections is not null)
        {
            ApplyComponentConnections(component, edit.Connections);
        }
        if (edit.InputDetails is not null)
        {
            ApplyInputDetails(component, edit.InputDetails);
        }
        if (edit.OutputDetails is not null)
        {
            ApplyOutputDetails(component, edit.OutputDetails, preserveOmittedErrorOutputs);
        }
        if (lookup) CompleteLookupDisposition(component, usedNoMatchOutput);
    }

    private static void CompleteLookupDisposition(DtsxPipelineComponent component, bool usedNoMatchOutput)
    {
        // Older editor saves put this on the input, which ManagedDTS rejects. The native
        // Match output wins when both exist. Leave per-column dispositions untouched.
        var legacy = component.Inputs.FirstOrDefault()?.ErrorRowDisposition;
        foreach (var input in component.Inputs) input.ErrorRowDisposition = null;
        var match = component.Outputs.FirstOrDefault(o => !o.IsErrorOut && o.Name.Equals("Lookup Match Output", StringComparison.OrdinalIgnoreCase))
            ?? component.Outputs.FirstOrDefault(o => !o.IsErrorOut && !o.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase));
        if (match is null) return;
        if (DataFlowComponentCatalog.GetPropertyValue(component, "NoMatchBehavior") == "1")
        {
            if (!usedNoMatchOutput)
            {
                match.UnknownAttributes.Remove("errorRowDisposition");
                match.UnknownAttributes.Remove("errorOrTruncationOperation");
            }
        }
        else if (!string.IsNullOrWhiteSpace(legacy) && match.UnknownAttributes.TryAdd("errorRowDisposition", legacy))
        {
            match.UnknownAttributes.TryAdd("errorOrTruncationOperation", "Lookup");
        }
    }

    private static void ApplyComponentProperties(DtsxPipelineComponent component, IReadOnlyList<DataFlowPropertyEdit> incoming)
    {
        var existingByName = new Dictionary<string, DtsxComponentProperty>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in component.Properties)
        {
            if (!string.IsNullOrWhiteSpace(p.Name)) existingByName.TryAdd(p.Name, p);
        }

        foreach (var item in incoming)
        {
            if (string.IsNullOrWhiteSpace(item.Name) || item.IsSensitive || item.IsReadOnly) continue;
            if (existingByName.TryGetValue(item.Name, out var existing))
            {
                // Never overwrite encrypted/sensitive or complex nested RawElement (e.g. Script Component SourceCode arrays).
                if (existing.RawElement is not null
                    || string.Equals(existing.State, "encrypted", StringComparison.OrdinalIgnoreCase)
                    || existing.UnknownAttributes.Any(a => a.Key.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                        && (a.Value == "1" || a.Value.Equals("true", StringComparison.OrdinalIgnoreCase))))
                {
                    continue;
                }
                existing.Value = item.Value ?? string.Empty;
                if (!string.IsNullOrWhiteSpace(item.DataType) && string.IsNullOrWhiteSpace(existing.DataType))
                    existing.DataType = item.DataType;
                if (item.Description is not null && existing.Description is null)
                    existing.Description = item.Description;
            }
            else if (item.Value is not null)
            {
                var created = new DtsxComponentProperty
                {
                    Name = item.Name,
                    Value = item.Value,
                    DataType = item.DataType,
                    Description = item.Description,
                };
                component.Properties.Add(created);
                existingByName[item.Name] = created;
            }
        }
    }

    private static void ApplyComponentConnections(DtsxPipelineComponent component, IReadOnlyList<DataFlowConnectionRefEdit> incoming)
    {
        var compRef = DataFlowComponentCatalog.ResolveComponentKey(component);
        var existingByName = new Dictionary<string, DtsxComponentConnection>(StringComparer.OrdinalIgnoreCase);
        foreach (var c in component.Connections)
        {
            if (!string.IsNullOrWhiteSpace(c.Name)) existingByName.TryAdd(c.Name, c);
        }

        var merged = new List<DtsxComponentConnection>(incoming.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in incoming)
        {
            if (string.IsNullOrWhiteSpace(item.Name) || !seen.Add(item.Name)) continue;
            var managerId = item.ConnectionManagerRefId?.StartsWith("Package.ConnectionManagers[", StringComparison.Ordinal) == true
                ? item.ConnectionManagerRefId
                : item.ConnectionManagerId;
            if (existingByName.TryGetValue(item.Name, out var existing))
            {
                existing.ConnectionManagerId = managerId;
                existing.ConnectionManagerRefId = item.ConnectionManagerRefId;
                if (item.Description is not null) existing.Description = item.Description;
                merged.Add(existing);
            }
            else
            {
                var refId = !string.IsNullOrWhiteSpace(item.RefId) ? item.RefId : $"{compRef}.Connections[{item.Name}]";
                merged.Add(new DtsxComponentConnection
                {
                    Id = !string.IsNullOrWhiteSpace(item.Id) ? item.Id : refId,
                    RefId = refId,
                    Name = item.Name,
                    ConnectionManagerId = managerId,
                    ConnectionManagerRefId = item.ConnectionManagerRefId,
                    Description = item.Description,
                });
            }
        }

        // Preserve any extra connections not listed in incoming.
        foreach (var prev in component.Connections)
        {
            if (!seen.Contains(prev.Name)) merged.Add(prev);
        }

        component.Connections.Clear();
        component.Connections.AddRange(merged);
    }

    private static void ApplyInputDetails(DtsxPipelineComponent component, IReadOnlyList<DataFlowInputDetailEdit> incoming)
    {
        var compRef = DataFlowComponentCatalog.ResolveComponentKey(component);
        var existingById = new Dictionary<string, DtsxComponentInput>(StringComparer.OrdinalIgnoreCase);
        foreach (var inp in component.Inputs)
        {
            var key = DataFlowComponentCatalog.ResolveInputKey(inp);
            existingById.TryAdd(key, inp);
            if (!string.IsNullOrWhiteSpace(inp.Id)) existingById.TryAdd(inp.Id, inp);
            if (!string.IsNullOrWhiteSpace(inp.RefId)) existingById.TryAdd(inp.RefId, inp);
        }

        var merged = new List<DtsxComponentInput>(incoming.Count);
        var claimed = new HashSet<DtsxComponentInput>(ReferenceEqualityComparer.Instance);
        foreach (var item in incoming)
        {
            DtsxComponentInput? existing = null;
            if (!string.IsNullOrWhiteSpace(item.RefId)) existingById.TryGetValue(item.RefId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(item.Id)) existingById.TryGetValue(item.Id, out existing);

            var target = existing is not null && claimed.Add(existing)
                ? existing
                : new DtsxComponentInput
                {
                    Id = !string.IsNullOrWhiteSpace(item.Id) ? item.Id : $"{compRef}.Inputs[{item.Name}]",
                    RefId = !string.IsNullOrWhiteSpace(item.RefId) ? item.RefId : $"{compRef}.Inputs[{item.Name}]",
                    Name = item.Name,
                };

            target.Name = item.Name;
            if (item.HasSideEffects is bool hse) target.HasSideEffects = hse;
            if (item.ErrorRowDisposition is not null) target.ErrorRowDisposition = item.ErrorRowDisposition;
            if (item.ErrorOrTruncationOperation is not null) target.ErrorOrTruncationOperation = item.ErrorOrTruncationOperation;

            if (item.InputColumns is not null)
            {
                MergeColumnList(target.InputColumns, item.InputColumns, DataFlowComponentCatalog.ResolveInputKey(target), "Columns");
            }
            if (item.ExternalMetadataColumns is not null)
            {
                MergeColumnList(target.ExternalMetadataColumns, item.ExternalMetadataColumns, DataFlowComponentCatalog.ResolveInputKey(target), "ExternalColumns");
            }

            merged.Add(target);
        }

        component.Inputs.Clear();
        component.Inputs.AddRange(merged);
    }

    private static void ApplyOutputDetails(DtsxPipelineComponent component, IReadOnlyList<DataFlowOutputDetailEdit> incoming, bool preserveOmittedErrorOutputs)
    {
        var compRef = DataFlowComponentCatalog.ResolveComponentKey(component);
        var existingById = new Dictionary<string, DtsxComponentOutput>(StringComparer.OrdinalIgnoreCase);
        foreach (var o in component.Outputs)
        {
            var key = DataFlowComponentCatalog.ResolveOutputKey(o);
            existingById.TryAdd(key, o);
            if (!string.IsNullOrWhiteSpace(o.Id)) existingById.TryAdd(o.Id, o);
            if (!string.IsNullOrWhiteSpace(o.RefId)) existingById.TryAdd(o.RefId, o);
        }

        var merged = new List<DtsxComponentOutput>(incoming.Count);
        var claimed = new HashSet<DtsxComponentOutput>(ReferenceEqualityComparer.Instance);
        foreach (var item in incoming)
        {
            DtsxComponentOutput? existing = null;
            if (!string.IsNullOrWhiteSpace(item.RefId)) existingById.TryGetValue(item.RefId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(item.Id)) existingById.TryGetValue(item.Id, out existing);

            var target = existing is not null && claimed.Add(existing)
                ? existing
                : new DtsxComponentOutput
                {
                    Id = !string.IsNullOrWhiteSpace(item.Id) ? item.Id : $"{compRef}.Outputs[{item.Name}]",
                    RefId = !string.IsNullOrWhiteSpace(item.RefId) ? item.RefId : $"{compRef}.Outputs[{item.Name}]",
                    Name = item.Name,
                };

            target.Name = item.Name;
            target.IsErrorOut = item.IsErrorOut;
            if (item.SynchronousInputId is not null) target.SynchronousInputId = item.SynchronousInputId;
            if (item.ExclusionGroup is not null) target.ExclusionGroup = item.ExclusionGroup;
            if (item.ErrorRowDisposition is not null)
            {
                if (!target.UnknownAttributes.ContainsKey("errorRowDisposition") && DataFlowComponentCatalog.Classify(component).Kind == "Lookup")
                    target.UnknownAttributes.TryAdd("errorOrTruncationOperation", "Lookup");
                target.UnknownAttributes["errorRowDisposition"] = item.ErrorRowDisposition;
            }
            if (item.Properties is not null)
            {
                MergeNestedPropertiesElement(target.UnknownElements, item.Properties);
            }
            if (item.OutputColumns is not null)
            {
                MergeColumnList(target.OutputColumns, item.OutputColumns, DataFlowComponentCatalog.ResolveOutputKey(target), "Columns");
            }
            if (item.ExternalMetadataColumns is not null)
            {
                MergeColumnList(target.ExternalMetadataColumns, item.ExternalMetadataColumns, DataFlowComponentCatalog.ResolveOutputKey(target), "ExternalColumns");
            }

            merged.Add(target);
        }

        // An existing component keeps an error output that the edit left out. A new one has only what was sent, not its template's.
        if (preserveOmittedErrorOutputs)
        {
            foreach (var prev in component.Outputs)
            {
                if (prev.IsErrorOut && !claimed.Contains(prev))
                {
                    merged.Add(prev);
                }
            }
        }

        component.Outputs.Clear();
        component.Outputs.AddRange(merged);
    }

    private static void MergeColumnList(
        List<DtsxPipelineColumn> targetList,
        IReadOnlyList<DataFlowColumnDetailEdit> incoming,
        string ownerRef,
        string segmentName)
    {
        // Reserve exact references before the legacy lineage/name fallback. An earlier new ID mapping
        // must not take the existing id column and its opaque metadata, even with a distinct new RefId.
        var requestedRefs = incoming.Select(c => c.RefId).Where(id => !string.IsNullOrWhiteSpace(id)).ToHashSet(StringComparer.Ordinal);
        var exactRefs = new Dictionary<string, DtsxPipelineColumn>(StringComparer.Ordinal);
        var existingByKey = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in targetList)
        {
            if (requestedRefs.Contains(col.RefId))
            {
                exactRefs.TryAdd(col.RefId, col);
                continue;
            }
            if (!string.IsNullOrWhiteSpace(col.RefId)) existingByKey.TryAdd(col.RefId, col);
            if (!string.IsNullOrWhiteSpace(col.LineageId)) existingByKey.TryAdd(col.LineageId, col);
            if (!string.IsNullOrWhiteSpace(col.Name)) existingByKey.TryAdd(col.Name, col);
        }

        var merged = new List<DtsxPipelineColumn>(incoming.Count);
        var claimed = new HashSet<DtsxPipelineColumn>(ReferenceEqualityComparer.Instance);
        foreach (var item in incoming)
        {
            DtsxPipelineColumn? existing = null;
            if (!string.IsNullOrWhiteSpace(item.RefId) && !exactRefs.TryGetValue(item.RefId, out existing))
                existingByKey.TryGetValue(item.RefId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(item.LineageId)) existingByKey.TryGetValue(item.LineageId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(item.Name)) existingByKey.TryGetValue(item.Name, out existing);

            var colRef = !string.IsNullOrWhiteSpace(item.RefId) ? item.RefId : $"{ownerRef}.{segmentName}[{item.Name}]";
            var col = existing is not null && claimed.Add(existing)
                ? existing
                : new DtsxPipelineColumn
                {
                    Id = !string.IsNullOrWhiteSpace(item.Id) ? item.Id : colRef,
                    RefId = colRef,
                    Name = item.Name,
                };

            col.Name = item.Name;
            if (!string.IsNullOrWhiteSpace(item.LineageId)) col.LineageId = item.LineageId;
            else if (segmentName == "Columns" && string.IsNullOrWhiteSpace(col.LineageId)) col.LineageId = colRef;
            if (item.CachedName is not null) col.CachedName = item.CachedName;
            if (item.DataType is not null)
            {
                col.DataType = item.DataType;
                col.Length = item.Length;
                col.Precision = item.Precision;
                col.Scale = item.Scale;
                col.CodePage = item.CodePage;
                SyncCachedUnknownAttributesIfPresent(col);
            }
            else
            {
                col.Length = item.Length ?? col.Length;
                col.Precision = item.Precision ?? col.Precision;
                col.Scale = item.Scale ?? col.Scale;
                col.CodePage = item.CodePage ?? col.CodePage;
            }
            if (item.ExternalMetadataColumnId is not null) col.ExternalMetadataColumnId = item.ExternalMetadataColumnId;
            if (item.UsageType is not null) col.UsageType = item.UsageType;

            if (item.ErrorRowDisposition is not null)
            {
                if (string.IsNullOrWhiteSpace(item.ErrorRowDisposition))
                    col.UnknownAttributes.Remove("errorRowDisposition");
                else
                    col.UnknownAttributes["errorRowDisposition"] = item.ErrorRowDisposition;
            }
            if (item.TruncationRowDisposition is not null)
            {
                if (string.IsNullOrWhiteSpace(item.TruncationRowDisposition))
                    col.UnknownAttributes.Remove("truncationRowDisposition");
                else
                    col.UnknownAttributes["truncationRowDisposition"] = item.TruncationRowDisposition;
            }

            if (item.Properties is not null)
            {
                MergeNestedPropertiesElement(col.UnknownElements, item.Properties);
            }

            merged.Add(col);
        }

        targetList.Clear();
        targetList.AddRange(merged);
    }

    private static void SyncCachedUnknownAttributesIfPresent(DtsxPipelineColumn col)
    {
        var hasCached = col.UnknownAttributes.Keys.Any(k =>
            k.LocalName.Equals("cachedDataType", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedLength", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedPrecision", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedScale", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedCodePage", StringComparison.OrdinalIgnoreCase));
        if (!hasCached) return;

        SetOrRemoveAttr(col.UnknownAttributes, "cachedDataType", col.DataType);
        SetOrRemoveAttr(col.UnknownAttributes, "cachedLength", col.Length?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveAttr(col.UnknownAttributes, "cachedPrecision", col.Precision?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveAttr(col.UnknownAttributes, "cachedScale", col.Scale?.ToString(CultureInfo.InvariantCulture));
        SetOrRemoveAttr(col.UnknownAttributes, "cachedCodePage", col.CodePage?.ToString(CultureInfo.InvariantCulture));
    }

    private static void SetOrRemoveAttr(Dictionary<XName, string> attrs, string localName, string? value)
    {
        var existing = attrs.Keys.FirstOrDefault(k => k.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase));
        if (string.IsNullOrWhiteSpace(value))
        {
            if (existing is not null) attrs.Remove(existing);
        }
        else
        {
            attrs[existing ?? XName.Get(localName)] = value;
        }
    }

    private static bool IsSensitiveOrProtectedPropertyElement(XElement existing)
    {
        if (existing.HasElements) return true;
        if (string.Equals(existing.Attribute("state")?.Value, "encrypted", StringComparison.OrdinalIgnoreCase)) return true;
        if (string.Equals(existing.Attribute("isArray")?.Value, "true", StringComparison.OrdinalIgnoreCase)) return true;
        foreach (var attr in existing.Attributes())
        {
            var local = attr.Name.LocalName;
            if (local.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                && (attr.Value == "1" || attr.Value.Equals("true", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
            if (local.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                || local.Equals("IV", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static void MergeNestedPropertiesElement(List<XElement> unknownElements, IReadOnlyList<DataFlowPropertyEdit> props)
    {
        var propsEl = unknownElements.FirstOrDefault(e => e.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase));
        if (props.Count == 0 && propsEl is null) return;
        if (propsEl is null)
        {
            propsEl = new XElement("properties");
            unknownElements.Insert(0, propsEl);
        }

        foreach (var item in props)
        {
            if (string.IsNullOrWhiteSpace(item.Name) || item.IsSensitive || item.IsReadOnly) continue;
            var existing = propsEl.Elements().FirstOrDefault(e =>
                e.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                && string.Equals(e.Attribute("name")?.Value, item.Name, StringComparison.OrdinalIgnoreCase));
            if (existing is not null)
            {
                if (IsSensitiveOrProtectedPropertyElement(existing)) continue;
                existing.Value = item.Value ?? string.Empty;
                if (!string.IsNullOrWhiteSpace(item.DataType) && existing.Attribute("dataType") is null)
                    existing.Add(new XAttribute("dataType", item.DataType));
                // Lookup bindings switch between System.Null and System.String with the mapping.
                else if (item.Name is "JoinToReferenceColumn" or "CopyFromReferenceColumn"
                    && ((string?)existing.Attribute("dataType") is "System.String" or "System.Null")
                    && item.DataType == (string.IsNullOrEmpty(item.Value) ? "System.Null" : "System.String"))
                    existing.SetAttributeValue("dataType", item.DataType);
            }
            else if (item.Value is not null)
            {
                var el = new XElement("property", new XAttribute("name", item.Name));
                if (!string.IsNullOrWhiteSpace(item.DataType)) el.Add(new XAttribute("dataType", item.DataType));
                el.Value = item.Value;
                propsEl.Add(el);
            }
        }
    }

    /// <summary>
    /// Cascades a renamed/reparented Data Flow Task's <c>RefId</c> prefix across all inner components,
    /// connections, inputs, outputs, columns, lineage references, expressions, and paths (H-10).
    /// </summary>
    public static void CascadeTaskRefIdPrefix(DtsxDataFlowPipeline pipeline, string oldPrefix, string newPrefix)
    {
        ArgumentNullException.ThrowIfNull(pipeline);
        if (string.IsNullOrWhiteSpace(oldPrefix)
            || string.IsNullOrWhiteSpace(newPrefix)
            || oldPrefix.Equals(newPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        foreach (var comp in pipeline.Components)
        {
            CascadeComponentStructuralIdentity(comp, oldPrefix, newPrefix);
        }
        CascadeLineageAndExpressionReferencesOnce(pipeline.Components, OrderRenamePairs([(oldPrefix, newPrefix)]));

        foreach (var path in pipeline.Paths)
        {
            path.Id = RewriteRefIdPrefix(path.Id, oldPrefix, newPrefix);
            path.RefId = RewriteRefIdPrefix(path.RefId, oldPrefix, newPrefix);
            path.StartId = RewriteRefIdPrefix(path.StartId, oldPrefix, newPrefix);
            path.EndId = RewriteRefIdPrefix(path.EndId, oldPrefix, newPrefix);
        }
    }

    /// <summary>The pairs longest first, with the unchanged RefIds that begin like a renamed one, or none when nothing was renamed.</summary>
    private static (string OldRefId, string NewRefId)[] OrderRenamePairs(IEnumerable<(string OldRefId, string NewRefId)> pairs)
    {
        var named = pairs.Where(p => !string.IsNullOrWhiteSpace(p.OldRefId) && !string.IsNullOrWhiteSpace(p.NewRefId)).ToArray();
        var renamed = named.Where(p => !IsUnchanged(p)).ToArray();
        return renamed.Length == 0
            ? []
            : named
                .Where(p => renamed.Any(r => p.OldRefId.StartsWith(r.OldRefId, StringComparison.OrdinalIgnoreCase)))
                .OrderByDescending(p => p.OldRefId.Length)
                .ToArray();
    }

    private static bool IsUnchanged((string OldRefId, string NewRefId) pair) =>
        pair.OldRefId.Equals(pair.NewRefId, StringComparison.OrdinalIgnoreCase);

    private static string RewritePrefixSimultaneously(
        string value,
        (string OldRefId, string NewRefId)[] ordered)
    {
        if (string.IsNullOrEmpty(value)) return value;
        foreach (var pair in ordered)
        {
            var (oldPrefix, newPrefix) = pair;
            if (value.Equals(oldPrefix, StringComparison.OrdinalIgnoreCase)) return IsUnchanged(pair) ? value : newPrefix;
            if (value.Length > oldPrefix.Length
                && value.StartsWith(oldPrefix, StringComparison.OrdinalIgnoreCase)
                && (value[oldPrefix.Length] == '\\' || value[oldPrefix.Length] == '.'))
            {
                return IsUnchanged(pair) ? value : string.Concat(newPrefix, value.AsSpan(oldPrefix.Length));
            }
        }
        return value;
    }

    private static void CascadeLineageAndExpressionReferencesOnce(
        IReadOnlyList<DtsxPipelineComponent> matchedPreExisting,
        (string OldRefId, string NewRefId)[] ordered)
    {
        if (ordered.Length == 0) return;

        string RewriteOnce(string value) => RewritePrefixSimultaneously(value, ordered);

        void RewriteElementsOnce(List<XElement> elements)
        {
            foreach (var el in elements)
            {
                if (el.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase))
                {
                    foreach (var prop in el.Elements())
                    {
                        if (prop.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase))
                            RewritePropertyOnce(prop);
                    }
                }
                else if (el.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase))
                {
                    RewritePropertyOnce(el);
                }
            }
        }

        void RewritePropertyOnce(XElement prop)
        {
            if (prop.HasElements) return;
            var propName = prop.Attribute("name")?.Value;
            if (string.IsNullOrWhiteSpace(propName)) return;
            var val = prop.Value;
            if (string.IsNullOrWhiteSpace(val)) return;

            if (propName.Equals("Expression", StringComparison.OrdinalIgnoreCase))
            {
                var tokens = DataFlowComponentCatalog.ExtractExpressionLineageIds(val);
                if (tokens.Count == 0) return;
                Dictionary<string, string>? remap = null;
                foreach (var tok in tokens)
                {
                    var updated = RewriteOnce(tok);
                    if (!string.Equals(updated, tok, StringComparison.Ordinal))
                    {
                        remap ??= new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                        remap[tok] = updated;
                    }
                }
                if (remap is not null)
                    prop.Value = DataFlowComponentCatalog.RemapExpressionLineageIds(val, remap);
                return;
            }

            if (DataFlowComponentCatalog.LineageBearingPropertyNames.Contains(propName))
            {
                var trimmed = val.Trim();
                if (trimmed.StartsWith("#{", StringComparison.Ordinal) && trimmed.EndsWith("}", StringComparison.Ordinal) && trimmed.Length > 3)
                {
                    var inner = trimmed[2..^1];
                    var updated = RewriteOnce(inner);
                    if (!string.Equals(updated, inner, StringComparison.Ordinal))
                        prop.Value = $"#{{{updated}}}";
                }
                else
                {
                    var updated = RewriteOnce(trimmed);
                    if (!string.Equals(updated, trimmed, StringComparison.Ordinal))
                        prop.Value = updated;
                }
            }
        }

        foreach (var comp in matchedPreExisting)
        {
            foreach (var inp in comp.Inputs)
            {
                RewriteElementsOnce(inp.UnknownElements);
                foreach (var col in inp.InputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId))
                        col.LineageId = RewriteOnce(col.LineageId);
                    RewriteElementsOnce(col.UnknownElements);
                }
            }

            foreach (var output in comp.Outputs)
            {
                RewriteElementsOnce(output.UnknownElements);
                foreach (var col in output.OutputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId))
                        col.LineageId = RewriteOnce(col.LineageId);
                    RewriteElementsOnce(col.UnknownElements);
                }
            }
        }
    }

    private static void CascadePathEndpointsOnce(
        IReadOnlyList<DtsxPipelineComponent> mergedComponents,
        IReadOnlyList<(DtsxPipelinePath Path, bool WasExisting, string? PreEditStartId, string? PreEditEndId)> pathEntries,
        (string OldRefId, string NewRefId)[] ordered)
    {
        if (ordered.Length == 0) return;

        var liveEndpoints = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in mergedComponents)
        {
            foreach (var inp in comp.Inputs)
            {
                if (!string.IsNullOrWhiteSpace(inp.RefId)) liveEndpoints.Add(inp.RefId);
                if (!string.IsNullOrWhiteSpace(inp.Id)) liveEndpoints.Add(inp.Id);
            }
            foreach (var output in comp.Outputs)
            {
                if (!string.IsNullOrWhiteSpace(output.RefId)) liveEndpoints.Add(output.RefId);
                if (!string.IsNullOrWhiteSpace(output.Id)) liveEndpoints.Add(output.Id);
            }
        }

        foreach (var (path, wasExisting, preEditStartId, preEditEndId) in pathEntries)
        {
            if (wasExisting)
            {
                // For an existing matched path: rewrite StartId/EndId iff the caller left it unchanged (stale pre-rename value).
                // If the caller already explicitly updated the endpoint, preserve the caller's value untouched.
                if (!string.IsNullOrWhiteSpace(path.StartId)
                    && string.Equals(path.StartId, preEditStartId, StringComparison.OrdinalIgnoreCase))
                {
                    path.StartId = RewritePrefixSimultaneously(path.StartId, ordered);
                }
                if (!string.IsNullOrWhiteSpace(path.EndId)
                    && string.Equals(path.EndId, preEditEndId, StringComparison.OrdinalIgnoreCase))
                {
                    path.EndId = RewritePrefixSimultaneously(path.EndId, ordered);
                }
            }
            else
            {
                // For a newly created path: only remap endpoints that do NOT already resolve to a live endpoint
                // (so a new path wired to a brand-new component reusing an old RefId is never hijacked).
                if (!string.IsNullOrWhiteSpace(path.StartId) && !liveEndpoints.Contains(path.StartId))
                    path.StartId = RewritePrefixSimultaneously(path.StartId, ordered);
                if (!string.IsNullOrWhiteSpace(path.EndId) && !liveEndpoints.Contains(path.EndId))
                    path.EndId = RewritePrefixSimultaneously(path.EndId, ordered);
            }
        }
    }

    private static bool IsRefId(string? id) => id is not null && id.Contains('\\', StringComparison.Ordinal);

    private static void CascadeComponentStructuralIdentity(DtsxPipelineComponent comp, string oldPrefix, string newPrefix)
    {
        comp.Id = RewriteRefIdPrefix(comp.Id, oldPrefix, newPrefix);
        comp.RefId = RewriteRefIdPrefix(comp.RefId, oldPrefix, newPrefix);

        foreach (var conn in comp.Connections)
        {
            conn.Id = RewriteRefIdPrefix(conn.Id, oldPrefix, newPrefix);
            conn.RefId = RewriteRefIdPrefix(conn.RefId, oldPrefix, newPrefix);
        }

        foreach (var inp in comp.Inputs)
        {
            inp.Id = RewriteRefIdPrefix(inp.Id, oldPrefix, newPrefix);
            inp.RefId = RewriteRefIdPrefix(inp.RefId, oldPrefix, newPrefix);
            foreach (var col in inp.InputColumns) RewriteColumnStructuralIdentity(col, oldPrefix, newPrefix);
            foreach (var col in inp.ExternalMetadataColumns) RewriteColumnStructuralIdentity(col, oldPrefix, newPrefix);
        }

        foreach (var output in comp.Outputs)
        {
            output.Id = RewriteRefIdPrefix(output.Id, oldPrefix, newPrefix);
            output.RefId = RewriteRefIdPrefix(output.RefId, oldPrefix, newPrefix);
            if (!string.IsNullOrWhiteSpace(output.SynchronousInputId))
                output.SynchronousInputId = RewriteRefIdPrefix(output.SynchronousInputId, oldPrefix, newPrefix);
            foreach (var col in output.OutputColumns) RewriteColumnStructuralIdentity(col, oldPrefix, newPrefix);
            foreach (var col in output.ExternalMetadataColumns) RewriteColumnStructuralIdentity(col, oldPrefix, newPrefix);
        }
    }

    private static void RewriteColumnStructuralIdentity(DtsxPipelineColumn col, string oldPrefix, string newPrefix)
    {
        col.Id = RewriteRefIdPrefix(col.Id, oldPrefix, newPrefix);
        col.RefId = RewriteRefIdPrefix(col.RefId, oldPrefix, newPrefix);
        if (!string.IsNullOrWhiteSpace(col.ExternalMetadataColumnId))
            col.ExternalMetadataColumnId = RewriteRefIdPrefix(col.ExternalMetadataColumnId, oldPrefix, newPrefix);
    }

    private static string RewriteRefIdPrefix(string value, string oldPrefix, string newPrefix)
    {
        if (string.IsNullOrEmpty(value)) return value;
        if (value.Equals(oldPrefix, StringComparison.OrdinalIgnoreCase)) return newPrefix;
        if (value.Length > oldPrefix.Length
            && value.StartsWith(oldPrefix, StringComparison.OrdinalIgnoreCase)
            && (value[oldPrefix.Length] == '\\' || value[oldPrefix.Length] == '.'))
        {
            return string.Concat(newPrefix, value.AsSpan(oldPrefix.Length));
        }
        return value;
    }
}
