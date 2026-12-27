using System.Reflection;
using Varia.Proof.Contract;

namespace Varia.Proof.Core;

/// <summary>The steps, containers and flow tools that the loaded extensions bring, by their names.</summary>
public sealed class Toolbox
{
    private readonly Dictionary<(Type Kind, string Name), Type> tools = [];

    public Toolbox Add(Assembly extension)
    {
        foreach (Type type in extension.GetExportedTypes())
        {
            if (type.GetCustomAttribute<ToolAttribute>() is not { } tool) continue;
            Type[] kinds = [.. new[] { typeof(IGraphStep), typeof(IGraphContainer), typeof(IFunctionTool) }.Where(kind => kind.IsAssignableFrom(type))];
            if (kinds.Length == 0) throw new InvalidOperationException($"{type} is neither a step nor a container nor a flow tool.");
            foreach (Type kind in kinds)
                if (!tools.TryAdd((kind, tool.Name), type)) throw new InvalidOperationException($"Two extensions bring \"{tool.Name}\": {tools[(kind, tool.Name)]} and {type}.");
        }
        return this;
    }

    internal bool Has<T>(string name) => tools.ContainsKey((typeof(T), name));

    internal T Make<T>(string name) => tools.TryGetValue((typeof(T), name), out Type? type) ? (T)Activator.CreateInstance(type, BindingFlags.Public | BindingFlags.Instance | BindingFlags.DoNotWrapExceptions, null, null, null)! : throw new InvalidOperationException($"No loaded extension brings \"{name}\" as {typeof(T).Name}.");
}
