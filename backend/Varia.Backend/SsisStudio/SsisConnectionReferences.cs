using System.Xml.Linq;
using Varia.Ssis.Core;

namespace Varia.Backend.SsisStudio;

/// <summary>Resolve bindings against the old identity before changing the manager or its scope.</summary>
internal sealed class SsisConnectionReferences(ConnectionManagerDocument manager, bool project)
{
    private const string External = ":external";
    private const string PackagePrefix = "Package.ConnectionManagers[";
    private const string ProjectPrefix = "Project.ConnectionManagers[";
    private readonly string reference = (project ? ProjectPrefix : PackagePrefix) + manager.ObjectName + "]";

    private static string WithoutSuffix(string value) =>
        value.EndsWith(External, StringComparison.OrdinalIgnoreCase) ? value[..^External.Length] : value;

    private static bool Same(string a, string b) => a.Equals(b, StringComparison.OrdinalIgnoreCase);

    private bool Matches(string? id, string? refId, bool allowName)
    {
        // Package paths and project GUIDs are both valid connectionManagerID values. Never
        // let an identically named manager of the other scope claim an explicit binding.
        var key = id?.Trim() ?? "";
        var path = refId?.Trim() ?? "";
        if (!project && (key.EndsWith(External, StringComparison.OrdinalIgnoreCase)
            || path.EndsWith(External, StringComparison.OrdinalIgnoreCase))) return false;
        key = WithoutSuffix(key);
        path = WithoutSuffix(path);
        if (key.StartsWith(PackagePrefix, StringComparison.OrdinalIgnoreCase)
            || key.StartsWith(ProjectPrefix, StringComparison.OrdinalIgnoreCase))
            return Same(key, reference);
        if (path.StartsWith(project ? PackagePrefix : ProjectPrefix, StringComparison.OrdinalIgnoreCase)) return false;
        if (Guid.TryParse(key, out var guid) && Guid.TryParse(manager.DtsId, out var managerGuid))
            return guid == managerGuid;
        return Same(path, reference)
            || manager.DtsId.Length > 0 && (Same(key, manager.DtsId) || Same(path, manager.DtsId))
            || allowName && Same(path.Length != 0 ? path : key, manager.ObjectName);
    }

    // The package, containers and individual tasks can each own event-handler graphs.
    private static IEnumerable<DtsxExecutable> Tasks(DtsxPackage package)
    {
        var pending = new Queue<DtsxExecutable>(package.Executables);
        foreach (var child in package.EventHandlers.SelectMany(h => h.Executables)) pending.Enqueue(child);
        while (pending.TryDequeue(out var task))
        {
            yield return task;
            foreach (var child in task.Executables) pending.Enqueue(child);
            foreach (var child in task.EventHandlers.SelectMany(h => h.Executables)) pending.Enqueue(child);
        }
    }

    private IEnumerable<DtsxComponentConnection> Bindings(DtsxPackage package)
    {
        var allowName = !project || !package.ConnectionManagers.Any(c => Same(c.ObjectName, manager.ObjectName));
        foreach (var task in Tasks(package))
        {
            if (task.DataFlow is null) continue;
            foreach (var component in task.DataFlow.Components)
                foreach (var binding in component.Connections)
                    if (Matches(binding.ConnectionManagerId, binding.ConnectionManagerRefId, allowName))
                        yield return binding;
        }
    }

    public bool Rebind(DtsxPackage package, string newName, string newDtsId, bool toProject)
    {
        var newPath = (toProject ? ProjectPrefix : PackagePrefix) + newName + "]";
        var changed = false;
        foreach (var binding in Bindings(package))
        {
            binding.ConnectionManagerId = toProject ? newDtsId + External : newPath;
            binding.ConnectionManagerRefId = newPath;
            changed = true;
        }
        return changed;
    }

    // Demote has only one destination. In siblings also check Execute SQL and other
    // tasks' opaque ObjectData, plus package-level objects such as log providers.
    public bool IsUsedIn(DtsxPackage package)
    {
        if (Bindings(package).Any()) return true;
        var allowName = !package.ConnectionManagers.Any(c => Same(c.ObjectName, manager.ObjectName));
        bool Bound(string field, string value) =>
            (field.Contains("Connection", StringComparison.OrdinalIgnoreCase)
                || Same(field, "ConfigString") || Same(field, "Source") || Same(field, "Destination"))
            && Matches(value, null, allowName);
        bool Uses(XElement root)
        {
            foreach (var element in root.DescendantsAndSelf())
            {
                if (element.Attributes().Any(a => Bound(a.Name.LocalName, a.Value))) return true;
                if (element.HasElements || element.IsEmpty) continue;
                var field = element.Name.LocalName;
                if (Same(field, "Property"))
                    field = element.Attributes().FirstOrDefault(a => Same(a.Name.LocalName, "Name"))?.Value ?? "";
                if (Bound(field, element.Value)) return true;
            }
            return false;
        }

        return package.UnknownElements.Any(Uses) || Tasks(package).Any(task =>
            task.RawObjectData is not null && Uses(task.RawObjectData)
            || task.UnknownAttributes.Any(a => Bound(a.Key.LocalName, a.Value))
            || task.ExtraObjectDataElements.Any(Uses) || task.UnknownElements.Any(Uses));
    }
}
