using Varia.Ssis.Core.DataFlow;

namespace Varia.Ssis.Core.Scripts;

/// <summary>
/// Follows the scripts of a package through a save. The layout sidecar knows a Script Component by its <c>RefId</c>, which a new
/// name of the component, its Data Flow Task or a container around it changes. It knows a Script Task by its DTSID, but by its
/// <c>RefId</c> too if the package had none for it, and the save that gives it a DTSID can rename it as well.
/// </summary>
public sealed class ScriptBindingTracker
{
    private readonly DtsxPackage package;
    private readonly Dictionary<DtsxPipelineComponent, (string RefId, string Id)> saved = new(ReferenceEqualityComparer.Instance);
    private readonly HashSet<(string DtsId, string RefId, string? Project)> savedTasks;

    /// <summary>Remembers the scripts as the package on disk has them, so it has to be made before the edits are merged.</summary>
    public ScriptBindingTracker(DtsxPackage package)
    {
        ArgumentNullException.ThrowIfNull(package);
        this.package = package;
        foreach (var comp in ScriptComponents()) saved[comp] = (comp.RefId, comp.Id);
        savedTasks = [.. ScriptTasks().Select(task => (task.DtsId, task.RefId, ExternalizedScriptStore.TryReadTaskProjectName(task)))];
    }

    /// <summary>Puts each binding under the key its component or task has now. Returns whether there was one to move.</summary>
    public bool MoveBindings(VariaLayoutSidecar sidecar)
    {
        ArgumentNullException.ThrowIfNull(sidecar);
        var moved = new List<(string Key, VariaScriptBinding Binding)>();
        var components = ScriptComponents().Where(comp => !string.IsNullOrWhiteSpace(comp.RefId)).ToList();
        // All are taken out before the first is put back: two components can have swapped their names.
        foreach (var comp in components.Where(saved.ContainsKey))
        {
            var before = saved[comp];
            string[] keys = before.Id == comp.Id ? [before.RefId] : [before.RefId, before.Id];
            if (keys.FirstOrDefault(key => key != comp.RefId && sidecar.Scripts.ContainsKey(key)) is { } key) Take(key, comp.RefId);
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
            if (own.Key is not null) Take(own.Key, comp.RefId);
        }
        // A task that got its DTSID or another name is recognized by its script project too, as a renamed one without a DTSID is
        // a new object after the merge, and one that took over its name has its DTSID. An entry stays with a task of its own project.
        var tasks = ScriptTasks().Select(task => (Task: task, Project: ExternalizedScriptStore.TryReadTaskProjectName(task))).ToList();
        foreach (var (task, project) in tasks)
        {
            if (string.IsNullOrWhiteSpace(task.DtsId) || string.IsNullOrWhiteSpace(project)
                || savedTasks.Contains((task.DtsId, task.RefId, project))
                || (sidecar.Scripts.TryGetValue(task.DtsId, out var current) && SameProject(current.ProjectName, project))) continue;
            var own = sidecar.Scripts.FirstOrDefault(entry =>
                entry.Value.Kind.Equals("scriptTask", StringComparison.OrdinalIgnoreCase)
                && SameProject(entry.Value.ProjectName, project)
                && !tasks.Any(other => other.Task != task && SameProject(other.Project, project)
                    && (entry.Key.Equals(other.Task.DtsId, StringComparison.OrdinalIgnoreCase) || entry.Key == other.Task.RefId)));
            if (own.Key is not null) Take(own.Key, task.DtsId);
        }
        foreach (var (key, binding) in moved) sidecar.Scripts[key] = binding with { TargetId = key };
        return moved.Count > 0;

        void Take(string key, string newKey)
        {
            moved.Add((newKey, sidecar.Scripts[key]));
            sidecar.Scripts.Remove(key);
        }

        static bool SameProject(string? one, string? other) => string.Equals(one, other, StringComparison.OrdinalIgnoreCase);
    }

    private IEnumerable<DtsxPipelineComponent> ScriptComponents() =>
        DataFlowPipelineEditor.AllExecutables(package)
            .SelectMany(exec => exec.DataFlow?.Components ?? [])
            .Where(ScriptComponentCodec.IsScriptComponent);

    private IEnumerable<DtsxExecutable> ScriptTasks() =>
        DataFlowPipelineEditor.AllExecutables(package).Where(ScriptTaskProjectCodec.IsScriptTask);

    private static string? ProjectNameOf(DtsxPipelineComponent comp) =>
        comp.Properties.FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.VstaProjectNamePropertyName, StringComparison.OrdinalIgnoreCase))?.Value;
}
