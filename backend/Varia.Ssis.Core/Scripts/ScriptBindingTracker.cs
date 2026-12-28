using Varia.Ssis.Core.DataFlow;

namespace Varia.Ssis.Core.Scripts;

/// <summary>
/// Follows the Script Components of a package through a save. Unlike a Script Task they have no DTSID, so the layout sidecar
/// knows them by <c>RefId</c>, which a new name of the component, its Data Flow Task or a container around it changes.
/// </summary>
public sealed class ScriptBindingTracker
{
    private readonly DtsxPackage package;
    private readonly Dictionary<DtsxPipelineComponent, (string RefId, string Id)> saved = new(ReferenceEqualityComparer.Instance);

    /// <summary>Remembers the components as the package on disk has them, so it has to be made before the edits are merged.</summary>
    public ScriptBindingTracker(DtsxPackage package)
    {
        ArgumentNullException.ThrowIfNull(package);
        this.package = package;
        foreach (var comp in ScriptComponents()) saved[comp] = (comp.RefId, comp.Id);
    }

    /// <summary>Puts each binding under the <c>RefId</c> its component has now. Returns whether there was one to move.</summary>
    public bool MoveBindings(VariaLayoutSidecar sidecar)
    {
        ArgumentNullException.ThrowIfNull(sidecar);
        var moved = new List<(string RefId, VariaScriptBinding Binding)>();
        var components = ScriptComponents().Where(comp => !string.IsNullOrWhiteSpace(comp.RefId)).ToList();
        // All are taken out before the first is put back: two components can have swapped their names.
        foreach (var comp in components.Where(saved.ContainsKey))
        {
            var before = saved[comp];
            string[] keys = before.Id == comp.Id ? [before.RefId] : [before.RefId, before.Id];
            if (keys.FirstOrDefault(key => key != comp.RefId && sidecar.Scripts.ContainsKey(key)) is { } key) Take(key, comp);
        }
        // A component the package did not have can be one that was renamed before its first save, or one an undo brought back
        // under its former name. Its script project tells which entry is its own, if no component that is still there has it.
        var taken = components.SelectMany(comp => new[] { comp.RefId, comp.Id }).ToHashSet(StringComparer.Ordinal);
        foreach (var comp in components.Where(comp => !saved.ContainsKey(comp) && !sidecar.Scripts.ContainsKey(comp.RefId)))
        {
            var project = ProjectNameOf(comp);
            if (string.IsNullOrWhiteSpace(project)) continue;
            var own = sidecar.Scripts.FirstOrDefault(entry =>
                entry.Value.Kind.Equals("scriptComponent", StringComparison.OrdinalIgnoreCase)
                && entry.Value.ProjectName.Equals(project, StringComparison.OrdinalIgnoreCase)
                && (entry.Key == comp.Id || !taken.Contains(entry.Key)));
            if (own.Key is not null) Take(own.Key, comp);
        }
        foreach (var (refId, binding) in moved) sidecar.Scripts[refId] = binding with { TargetId = refId };
        return moved.Count > 0;

        void Take(string key, DtsxPipelineComponent comp)
        {
            moved.Add((comp.RefId, sidecar.Scripts[key]));
            sidecar.Scripts.Remove(key);
        }
    }

    private IEnumerable<DtsxPipelineComponent> ScriptComponents() =>
        DataFlowPipelineEditor.AllExecutables(package)
            .SelectMany(exec => exec.DataFlow?.Components ?? [])
            .Where(ScriptComponentCodec.IsScriptComponent);

    private static string? ProjectNameOf(DtsxPipelineComponent comp) =>
        comp.Properties.FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.VstaProjectNamePropertyName, StringComparison.OrdinalIgnoreCase))?.Value;
}
