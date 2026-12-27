using System.Collections;
using System.Globalization;
using System.Reflection;

namespace Varia.Proof.DebugNodes;

/// <summary>A value that a stop point shows. Rune would know them from the drawing.</summary>
public sealed record Var(string Name, Type Type, bool CanChange)
{
    /// <summary>An input, a loop variable or a computed value, which nothing may change.</summary>
    public static Var Of<T>(string name) => new(name, typeof(T), false);
    /// <summary>A variable of this call.</summary>
    public static Var Changes<T>(string name) => new(name, typeof(T), true);
}

public sealed record Node(string Name, string Title, params Var[] Variables)
{
    /// <summary>A call to another Function. Its values are kept while somebody is watching, because a pause may come inside.</summary>
    public bool IsCall { get; init; }
}

/// <summary>A pause on a node, with or without a condition.</summary>
public sealed record Pause(Func<object?[], bool>? When);

/// <summary>The nodes of a Function, by the numbers that its stop points use, and the pauses on them.</summary>
public sealed class FunctionMap(string name, params Node[] nodes)
{
    public string Name => name;
    public Node[] Nodes => nodes;
    /// <summary>One process debugs one execution, so the pauses can be kept here, where a stop point finds them at once.</summary>
    public Pause?[] Pauses { get; } = new Pause?[nodes.Length];

    public FunctionInfo Describe() => new(name, [.. nodes.Select(node =>
        new NodeInfo(node.Name, node.Title, [.. node.Variables.Select(one => new VariableInfo(one.Name, Values.TypeName(one.Type), Values.FullTypeName(one.Type), one.CanChange))]))]);
}

/// <summary>Turns values into text and back.</summary>
public static class Values
{
    private const int LongestText = 200, MostItems = 10, Deepest = 3;

    private static readonly Dictionary<Type, string> Short = new()
    {
        [typeof(int)] = "int", [typeof(long)] = "long", [typeof(decimal)] = "decimal", [typeof(double)] = "double", [typeof(bool)] = "bool", [typeof(string)] = "string"
    };

    public static string TypeName(Type type) => Short.TryGetValue(type, out string? name) ? name
        : type.IsGenericType ? $"{type.Name[..type.Name.IndexOf('`')]}<{string.Join(", ", type.GetGenericArguments().Select(TypeName))}>" : type.Name;

    public static string FullTypeName(Type type) => Short.TryGetValue(type, out string? name) ? name
        : type.IsGenericType ? $"global::{type.Namespace}.{type.Name[..type.Name.IndexOf('`')]}<{string.Join(", ", type.GetGenericArguments().Select(FullTypeName))}>" : $"global::{type.FullName}";

    public static string Text(object? value) => Text(value, 1);

    private static string Text(object? value, int depth)
    {
        switch (value)
        {
            case null: return "null";
            case string text: return text.Length <= LongestText ? $"\"{text}\"" : $"\"{text[..LongestText]}\"... ({text.Length} characters)";
            case bool yes: return yes ? "true" : "false";
            case IFormattable number when value.GetType().IsPrimitive || value is decimal or DateTime or DateTimeOffset or Guid || value.GetType().IsEnum:
                return number.ToString(value is DateTime or DateTimeOffset ? "O" : null, CultureInfo.InvariantCulture);
        }
        if (depth > Deepest) return "...";
        try
        {
            // Only a list that is there already. Reading any other sequence could run code of the project.
            if (value is ICollection list)
            {
                string[] items = [.. list.Cast<object?>().Take(MostItems).Select(item => Text(item, depth + 1))];
                return $"[{string.Join(", ", items)}{(list.Count > MostItems ? $", ... ({list.Count} items)" : "")}]";
            }
            if (value is IEnumerable) return $"{TypeName(value.GetType())}, not read";
            PropertyInfo[] properties = [.. value.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance).Where(one => one.CanRead && one.GetIndexParameters().Length == 0).Take(MostItems)];
            return $"{{ {string.Join(", ", properties.Select(one => $"{one.Name} = {Text(one.GetValue(value), depth + 1)}"))} }}";
        }
        // A property is code of the project, and may fail.
        catch (Exception error) { return $"cannot be read: {(error.InnerException ?? error).Message}"; }
    }

    /// <summary>Reads what a person typed. Returns an error text, or null if it worked.</summary>
    public static string? Read(Type type, string text, out object? value)
    {
        value = null;
        if (type == typeof(string)) { value = text; return null; }
        if (type == typeof(bool)) { if (!bool.TryParse(text, out bool yes)) return $"\"{text}\" is not a bool."; value = yes; return null; }
        if (type != typeof(int) && type != typeof(long) && type != typeof(decimal) && type != typeof(double)) return $"A {TypeName(type)} cannot be typed in.";
        try { value = Convert.ChangeType(text, type, CultureInfo.InvariantCulture); return null; }
        catch (Exception error) when (error is FormatException or OverflowException) { return $"\"{text}\" is not a {TypeName(type)}."; }
    }
}
