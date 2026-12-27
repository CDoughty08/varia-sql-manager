using System.Text.Json;
using Varia.Proof.Contract;

namespace Varia.Proof.Core;

/// <summary>The variables that a setting can read: those of the loops around it, and what steps before it gave.</summary>
public sealed class Scope(IReadOnlyDictionary<string, JsonElement> values)
{
    internal IReadOnlyDictionary<string, JsonElement> Values { get; } = values;

    public T Get<T>(string name) => Values.TryGetValue(name, out JsonElement value) ? value.Deserialize<T>()! : throw new KeyNotFoundException($"There is no variable {name} here.");

    internal Scope With(IEnumerable<(string Name, object? Value)> more)
    {
        var all = new Dictionary<string, JsonElement>(Values);
        foreach ((string name, object? value) in more) all[name] = JsonSerializer.SerializeToElement(value);
        return new(all);
    }
}

/// <summary>A step or a container. Which of the two it is follows from what the extension brings.</summary>
public sealed record Node(string Id, string Tool)
{
    /// <summary>What Varia would compile from the C# in the graph.</summary>
    public IReadOnlyDictionary<string, Func<Scope, object?>> Settings { get; init; } = new Dictionary<string, Func<Scope, object?>>();
    /// <summary>The nodes of the same lane that must have succeeded before. They stand earlier in the lane.</summary>
    public IReadOnlyList<string> After { get; init; } = [];
    public IReadOnlyDictionary<string, Lane> Lanes { get; init; } = new Dictionary<string, Lane>();
}

public sealed record Lane(params IReadOnlyList<Node> Nodes)
{
    /// <summary>What the lane gives to its container when it has succeeded.</summary>
    public Func<Scope, object?>? Result { get; init; }
}

public sealed record Graph(string Name, Lane Lane)
{
    /// <summary>Finds what is wrong before anything runs, and gives a text that shows whether two graphs have the same nodes.</summary>
    internal string Check(Toolbox tools)
    {
        HashSet<string> ids = [];
        return $"{Name}{Shape(Lane)}";

        string Shape(Lane lane)
        {
            HashSet<string> before = [];
            List<string> parts = [];
            foreach (Node node in lane.Nodes)
            {
                if (!ids.Add(node.Id)) throw new InvalidOperationException($"Two nodes have the id {node.Id}.");
                if (node.After.FirstOrDefault(id => !before.Contains(id)) is { } missing) throw new InvalidOperationException($"{node.Id} comes after {missing}, which does not stand before it in the same lane.");
                before.Add(node.Id);
                bool container = tools.Has<IGraphContainer>(node.Tool), step = tools.Has<IGraphStep>(node.Tool);
                if (container == step) throw new InvalidOperationException(step ? $"\"{node.Tool}\" is both a step and a container." : $"No loaded extension brings \"{node.Tool}\" for a graph.");
                if (step && node.Lanes.Count > 0) throw new InvalidOperationException($"{node.Id} is a step and cannot have lanes.");
                parts.Add($"{node.Id}={node.Tool}<{string.Join(",", node.After)}{string.Concat(node.Lanes.OrderBy(one => one.Key, StringComparer.Ordinal).Select(one => $" {one.Key}{Shape(one.Value)}"))}>");
            }
            return $"({string.Join(";", parts)})";
        }
    }
}
