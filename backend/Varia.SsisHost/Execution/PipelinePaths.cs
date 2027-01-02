using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Xml;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Execution;

/// <summary>Names and canonical path IDs in the in-memory package, before any viewer taps are spliced in.</summary>
internal sealed class PipelinePath
{
    public PipelinePath(string id, string name, string source, string destination, string input)
    {
        Id = id;
        Name = name;
        Source = source;
        Destination = destination;
        Input = input;
    }

    public string Id { get; }
    public string Name { get; }
    public string Source { get; }
    public string Destination { get; }
    public string Input { get; }
    private long largestBuffer;

    public void ObserveBuffer(string pathName, string inputName, long rows)
    {
        if (Name != pathName || Input != inputName) return;
        lock (this) largestBuffer = Math.Max(largestBuffer, rows);
    }

    public bool CanShowDestinationTotal(long rows)
    {
        lock (this)
        {
            var consistent = rows >= largestBuffer;
            largestBuffer = 0;
            return consistent;
        }
    }
}

internal sealed class PipelinePaths
{
    private readonly Dictionary<string, Dictionary<string, PipelinePath?>?> byTask = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> ids = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> repeated = new(StringComparer.OrdinalIgnoreCase);

    public void AddFlow(string? id, string? refId, string? name, IReadOnlyList<PipelinePath> paths)
    {
        var byDestination = new Dictionary<string, PipelinePath?>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in paths)
        {
            if (!ids.Add(path.Id)) repeated.Add(path.Id);
            // A component's total cannot be assigned to either of two inputs.
            byDestination[path.Destination] = byDestination.ContainsKey(path.Destination) ? null : path;
        }

        // A destination that redirects errors can have fewer written rows than its input path.
        foreach (var path in paths)
            if (byDestination.ContainsKey(path.Source)) byDestination[path.Source] = null;

        foreach (var key in new[] { id, refId, name })
        {
            if (string.IsNullOrWhiteSpace(key)) continue;
            var normalized = key!.Trim('{', '}');
            if (!byTask.TryGetValue(normalized, out var prior)) byTask[normalized] = byDestination;
            else if (prior != byDestination) byTask[normalized] = null;
        }
    }

    public PipelinePath? ToDestination(string? taskId, string? taskRefId, string? taskName, string component)
    {
        // A child package can use the same task name. Do not fall back to it when the ID differs.
        var key = taskId ?? taskRefId ?? taskName;
        if (key is null || !byTask.TryGetValue(key.Trim('{', '}'), out var byDestination) || byDestination is null
            || !byDestination.TryGetValue(component, out var path) || path is null || repeated.Contains(path.Id)
            || path.Id.Length > ExecutionEventBatcher.MaxSourceChars)
            return null;
        return path;
    }
}

internal static partial class DataViewerTapInjector
{
    // Read only the selected entry. This telemetry must not cause a valid package to fail,
    // require decryption, mutate the graph, or register a viewer without the user's request.
    internal static PipelinePaths ReadPipelinePaths(string? xml, byte[] bytes, int length, string? packageEntryName)
    {
        try
        {
            if (xml is null && packageEntryName is not null)
            {
                using var stream = new MemoryStream(bytes, 0, length, writable: false);
                using var archive = new ZipArchive(stream, ZipArchiveMode.Read);
                if (archive.Entries.Count > MaxArchiveEntries) return new PipelinePaths();
                foreach (var entry in archive.Entries)
                {
                    var fullName = entry.FullName.Replace('\\', '/').TrimStart('/');
                    if (!string.Equals(fullName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                        && !string.Equals(Path.GetFileName(fullName), packageEntryName, StringComparison.OrdinalIgnoreCase))
                        continue;
                    if (xml is not null || entry.Length > MaxSingleEntryBytes) return new PipelinePaths();
                    xml = ReadEntryUtf8(entry, MaxSingleEntryBytes, out _);
                }
            }

            var index = new PipelinePaths();
            if (xml is null || xml.IndexOf("<pipeline", StringComparison.Ordinal) < 0) return index;
            var root = LoadHardenedXml(xml).DocumentElement;
            if (root is null) return index;
            var flows = new List<DataFlowXmlTarget>();
            CollectDataFlows(root, flows, 0);
            foreach (var flow in flows)
            {
                var components = FindDirectChild(flow.Pipeline, "components");
                var paths = FindDirectChild(flow.Pipeline, "paths");
                if (components is null || paths is null) continue;
                var inputs = new Dictionary<string, (string Name, string Input)>(StringComparer.Ordinal);
                var outputs = new Dictionary<string, string>(StringComparer.Ordinal);
                foreach (XmlNode child in components.ChildNodes)
                {
                    if (child is not XmlElement component || component.LocalName != "component") continue;
                    var name = component.GetAttribute("name");
                    foreach (var kind in new[] { "input", "output" })
                    {
                        var ports = FindDirectChild(component, kind + "s");
                        if (ports is null) continue;
                        foreach (XmlNode node in ports.ChildNodes)
                        {
                            if (node is not XmlElement port || port.LocalName != kind) continue;
                            foreach (var key in new[] { port.GetAttribute("refId"), port.GetAttribute("id") })
                            {
                                if (key.Length == 0) continue;
                                if (kind == "input") inputs[key] = (name, port.GetAttribute("name"));
                                else outputs[key] = name;
                            }
                        }
                    }
                }

                var mapped = new List<PipelinePath>();
                foreach (XmlNode child in paths.ChildNodes)
                {
                    if (child is not XmlElement path || path.LocalName != "path") continue;
                    var id = path.GetAttribute("refId");
                    if (id.Length == 0) id = path.GetAttribute("id");
                    if (!inputs.TryGetValue(path.GetAttribute("endId"), out var dest)
                        || !outputs.TryGetValue(path.GetAttribute("startId"), out var source)
                        || id.Length == 0)
                    {
                        // An unresolved path could be another input to a known component.
                        mapped.Clear();
                        break;
                    }
                    mapped.Add(new PipelinePath(id, path.GetAttribute("name"), source, dest.Name, dest.Input));
                }
                index.AddFlow(flow.DtsId, flow.RefId, flow.ObjectName, mapped);
            }
            return index;
        }
        catch (Exception ex) when (ex is RequestException or XmlException or IOException or InvalidDataException or ArgumentException or NotSupportedException)
        {
            return new PipelinePaths();
        }
    }
}
