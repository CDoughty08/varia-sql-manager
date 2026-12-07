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
    IReadOnlyList<DataFlowColumnDetailEdit>? ExternalMetadataColumns = null);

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
        var candidates = new List<DtsxExecutable>();
        CollectExecutables(package.Executables, candidates, depth: 0);
        CollectFromEventHandlers(package.EventHandlers, candidates, depth: 0);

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
        IReadOnlyList<DataFlowPathEdit> incomingPaths)
    {
        ArgumentNullException.ThrowIfNull(task);
        ArgumentNullException.ThrowIfNull(incomingComponents);
        ArgumentNullException.ThrowIfNull(incomingPaths);

        task.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };
        var pipeline = task.DataFlow;
        var taskRef = string.IsNullOrWhiteSpace(task.RefId) ? $"Package\\{task.ObjectName}" : task.RefId;

        var existingByRefId = new Dictionary<string, DtsxPipelineComponent>(StringComparer.OrdinalIgnoreCase);
        var existingById = new Dictionary<string, DtsxPipelineComponent>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in pipeline.Components)
        {
            if (!string.IsNullOrWhiteSpace(comp.RefId)) existingByRefId.TryAdd(comp.RefId, comp);
            if (!string.IsNullOrWhiteSpace(comp.Id)) existingById.TryAdd(comp.Id, comp);
        }

        var claimed = new HashSet<DtsxPipelineComponent>(ReferenceEqualityComparer.Instance);
        var mergedComponents = new List<DtsxPipelineComponent>(incomingComponents.Count);

        foreach (var edit in incomingComponents)
        {
            DtsxPipelineComponent? existing = null;
            if (!string.IsNullOrWhiteSpace(edit.RefId)) existingByRefId.TryGetValue(edit.RefId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(edit.Id)) existingById.TryGetValue(edit.Id, out existing);
            if (existing is not null && !claimed.Add(existing))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate component reference '{edit.Name}'.");

            if (existing is not null)
            {
                existing.Name = edit.Name;
                if (edit.Description is not null) existing.Description = edit.Description;
                if (!string.IsNullOrWhiteSpace(edit.RefId)) existing.RefId = edit.RefId;
                if (edit.OutputColumns is { Count: > 0 })
                {
                    ApplyOutputColumnUpdates(existing, edit.OutputColumns);
                }
                ApplyDetailedComponentEdits(existing, edit);
                mergedComponents.Add(existing);
            }
            else
            {
                var compRefId = !string.IsNullOrWhiteSpace(edit.RefId)
                    ? edit.RefId
                    : $"{taskRef}\\{edit.Name}";
                var created = CreateDefaultComponent(compRefId, edit.Id, edit.Name, edit.ComponentClassId, edit.Description);
                if (edit.OutputColumns is { Count: > 0 })
                {
                    ApplyOutputColumnUpdates(created, edit.OutputColumns);
                }
                ApplyDetailedComponentEdits(created, edit);
                mergedComponents.Add(created);
            }
        }

        var existingPathByRef = new Dictionary<string, DtsxPipelinePath>(StringComparer.OrdinalIgnoreCase);
        var existingPathById = new Dictionary<string, DtsxPipelinePath>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in pipeline.Paths)
        {
            if (!string.IsNullOrWhiteSpace(path.RefId)) existingPathByRef.TryAdd(path.RefId, path);
            if (!string.IsNullOrWhiteSpace(path.Id)) existingPathById.TryAdd(path.Id, path);
        }

        var claimedPaths = new HashSet<DtsxPipelinePath>(ReferenceEqualityComparer.Instance);
        var mergedPaths = new List<DtsxPipelinePath>(incomingPaths.Count);
        for (var i = 0; i < incomingPaths.Count; i++)
        {
            var pEdit = incomingPaths[i];
            DtsxPipelinePath? existing = null;
            if (!string.IsNullOrWhiteSpace(pEdit.RefId)) existingPathByRef.TryGetValue(pEdit.RefId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(pEdit.Id)) existingPathById.TryGetValue(pEdit.Id, out existing);
            if (existing is not null && !claimedPaths.Add(existing))
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Duplicate pipeline path reference '{pEdit.Name}'.");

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
            mergedPaths.Add(target);
        }

        pipeline.Components.Clear();
        pipeline.Components.AddRange(mergedComponents);
        pipeline.Paths.Clear();
        pipeline.Paths.AddRange(mergedPaths);
    }

    /// <summary>
    /// Applies refreshed column metadata to a component's primary non-error output and external metadata columns,
    /// preserving existing <c>lineageId</c>s for columns whose names match so downstream lineage stays intact!
    /// </summary>
    public static int ApplyRefreshedColumns(
        DtsxPipelineComponent component,
        IReadOnlyList<DataFlowColumnEdit> refreshedColumns,
        bool preserveExistingLineageIds = true)
    {
        ArgumentNullException.ThrowIfNull(component);
        ArgumentNullException.ThrowIfNull(refreshedColumns);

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

        var existingByName = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in primaryOutput.OutputColumns)
        {
            if (!string.IsNullOrWhiteSpace(col.Name)) existingByName.TryAdd(col.Name, col);
        }

        var existingExtByName = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var ext in primaryOutput.ExternalMetadataColumns)
        {
            if (!string.IsNullOrWhiteSpace(ext.Name)) existingExtByName.TryAdd(ext.Name, ext);
        }

        var outRef = DataFlowComponentCatalog.ResolveOutputKey(primaryOutput);
        var updatedOutputCols = new List<DtsxPipelineColumn>(refreshedColumns.Count);
        var updatedExtCols = new List<DtsxPipelineColumn>(refreshedColumns.Count);

        foreach (var rc in refreshedColumns)
        {
            var colName = rc.Name.Trim();
            if (string.IsNullOrEmpty(colName)) continue;

            var matched = preserveExistingLineageIds && existingByName.TryGetValue(colName, out var prev) ? prev : null;
            var extMatched = existingExtByName.TryGetValue(colName, out var prevExt) ? prevExt : null;

            var extRefId = extMatched is not null && !string.IsNullOrWhiteSpace(extMatched.RefId)
                ? extMatched.RefId
                : $"{outRef}.ExternalColumns[{colName}]";
            var extCol = extMatched ?? new DtsxPipelineColumn { RefId = extRefId, Id = extRefId, Name = colName };
            extCol.Name = colName;
            extCol.DataType = rc.DataType;
            extCol.Length = rc.Length;
            extCol.Precision = rc.Precision;
            extCol.Scale = rc.Scale;
            extCol.CodePage = rc.CodePage;
            updatedExtCols.Add(extCol);

            var colRefId = matched is not null && !string.IsNullOrWhiteSpace(matched.RefId)
                ? matched.RefId
                : $"{outRef}.Columns[{colName}]";
            var lineageId = matched is not null && !string.IsNullOrWhiteSpace(matched.LineageId)
                ? matched.LineageId
                : (!string.IsNullOrWhiteSpace(rc.LineageId) ? rc.LineageId : colRefId);

            var outCol = matched ?? new DtsxPipelineColumn { RefId = colRefId, Id = colRefId, Name = colName };
            outCol.Name = colName;
            outCol.LineageId = lineageId;
            outCol.DataType = rc.DataType;
            outCol.Length = rc.Length;
            outCol.Precision = rc.Precision;
            outCol.Scale = rc.Scale;
            outCol.CodePage = rc.CodePage;
            outCol.ExternalMetadataColumnId = extRefId;
            updatedOutputCols.Add(outCol);
        }

        primaryOutput.OutputColumns.Clear();
        primaryOutput.OutputColumns.AddRange(updatedOutputCols);
        primaryOutput.ExternalMetadataColumns.Clear();
        primaryOutput.ExternalMetadataColumns.AddRange(updatedExtCols);
        return updatedOutputCols.Count;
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
        string? description)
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
        if (isManagedAssemblyType)
        {
            comp.Properties.Add(new DtsxComponentProperty
            {
                Name = "UserComponentTypeName",
                DataType = "System.String",
                Value = componentClassId,
            });
        }

        var (kind, role, displayLabel) = DataFlowComponentCatalog.Classify(comp);
        var isAsync = kind is "Aggregate" or "MergeJoin" or "Sort" or "UnionAll";

        if (role != DataFlowComponentRole.Source)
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

        var syncInputRef = !isAsync && comp.Inputs.Count > 0 ? comp.Inputs[0].RefId : null;

        if (role != DataFlowComponentRole.Destination)
        {
            var outName = kind == "Lookup" ? "Lookup Match Output" : $"{displayLabel} Output";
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
        if (kind is not ("Multicast" or "UnionAll" or "RowCount" or "Sort" or "Aggregate" or "MergeJoin"))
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

        return comp;
    }

    private static void ApplyDetailedComponentEdits(DtsxPipelineComponent component, DataFlowComponentEdit edit)
    {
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
            ApplyOutputDetails(component, edit.OutputDetails);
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
            if (existingByName.TryGetValue(item.Name, out var existing))
            {
                existing.ConnectionManagerId = item.ConnectionManagerId;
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
                    ConnectionManagerId = item.ConnectionManagerId,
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

    private static void ApplyOutputDetails(DtsxPipelineComponent component, IReadOnlyList<DataFlowOutputDetailEdit> incoming)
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

        // Preserve any existing error output if incoming omitted error outputs.
        foreach (var prev in component.Outputs)
        {
            if (prev.IsErrorOut && !claimed.Contains(prev))
            {
                merged.Add(prev);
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
        var existingByKey = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in targetList)
        {
            if (!string.IsNullOrWhiteSpace(col.RefId)) existingByKey.TryAdd(col.RefId, col);
            if (!string.IsNullOrWhiteSpace(col.LineageId)) existingByKey.TryAdd(col.LineageId, col);
            if (!string.IsNullOrWhiteSpace(col.Name)) existingByKey.TryAdd(col.Name, col);
        }

        var merged = new List<DtsxPipelineColumn>(incoming.Count);
        var claimed = new HashSet<DtsxPipelineColumn>(ReferenceEqualityComparer.Instance);
        foreach (var item in incoming)
        {
            DtsxPipelineColumn? existing = null;
            if (!string.IsNullOrWhiteSpace(item.RefId)) existingByKey.TryGetValue(item.RefId, out existing);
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
}
