using System.Diagnostics.CodeAnalysis;
using System.Linq.Expressions;
using System.Text.Json;

namespace Panel.Sdk;

/// <summary>A connection of the project. The panel knows only its name. Varia adds the text for the extension's process.</summary>
public sealed record Connection(string Name, string Text);

/// <summary>Which column is filled from which incoming one, as the panel worked it out by name and by hand.</summary>
public sealed record ColumnMap(IReadOnlyList<ColumnPair> Pairs);
public sealed record ColumnPair(string To, string From);

public sealed record IncomingColumn(string Name, string Type);

/// <summary>What the user typed into a list, and where the next page starts.</summary>
public sealed record Search(string Text, string? After);
public sealed record Choice(string Value, string? Detail = null);

/// <summary>One page of a list. <see cref="Next"/> comes back as <see cref="Search.After"/>. If a setting is missing, the
/// list names it instead.</summary>
public sealed record ChoicePage(IReadOnlyList<Choice> Items, string? Next = null, string? Missing = null)
{
    public static ChoicePage AskFor(string setting) => new([], null, setting);
}

public sealed record Columns(IReadOnlyList<TargetColumn> Items, string? Missing = null)
{
    public static Columns AskFor(string setting) => new([], setting);
}

/// <summary>A column that can be filled.</summary>
/// <param name="WhenEmpty">What it gets if nothing fills it. Without this it must be filled.</param>
/// <param name="Closed">Why it can never be filled.</param>
/// <param name="OpenIf">It can be filled only while a setting has a value.</param>
public sealed record TargetColumn(string Name, string Type, string? WhenEmpty = null, string? Closed = null, OpenIf? OpenIf = null);
public sealed record OpenIf(string Setting, string Value, string Otherwise);

/// <summary>A text to read, and the parts of it that are known only during a run.</summary>
public sealed record Shown(string Text, IReadOnlyList<string> Unknown);

/// <summary>The type of a setting that takes a list of any type. It has no value until the graph runs.</summary>
public sealed class ItemList { private ItemList() { } }

/// <summary>The columns of the rows that a step makes, as the user wrote them.</summary>
public sealed record ColumnList(IReadOnlyList<RowColumn> Columns);
public sealed record RowColumn(string Name, string Type, string? Format = null);

/// <summary>What a button did: a new value for its setting, or only a message. One undo takes the value back.</summary>
public sealed record Change(object? Value, string Message, string? Missing = null)
{
    public static Change AskFor(string setting) => new(null, "", setting);
}

/// <summary>The first lines of some data. <see cref="Note"/> says what the reader must know, such as where it stopped.</summary>
public sealed record Sample(IReadOnlyList<string> Columns, IReadOnlyList<SampleLine> Lines, string? Note = null, string? Missing = null)
{
    public static Sample AskFor(string setting) => new([], [], null, setting);
}

/// <summary>One row, or the line that gave none. It has values, an error, or the reason why it is skipped.</summary>
public sealed record SampleLine(int Number, string Raw, IReadOnlyList<string?>? Values = null, string? Error = null, string? Skipped = null);

/// <summary>
/// The settings as they stand in the panel. A setting can be a variable or C#, and then it has no value until the graph
/// runs. So an extension asks whether a value is known, and never gets a guess.
/// </summary>
public sealed class Draft<T>
{
    private readonly Dictionary<string, object?> known = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> written = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> wrong = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Columns> described = new(StringComparer.Ordinal);

    public Draft(JsonElement json)
    {
        foreach (var setting in json.GetProperty("settings").EnumerateObject())
        {
            // The panel may send a setting that a newer or older build of the extension does not have.
            if (typeof(T).GetProperty(setting.Name) is not { } property) continue;
            if (setting.Value.TryGetProperty("written", out var text)) written[setting.Name] = text.GetString() ?? "";
            else if (setting.Value.TryGetProperty("wrong", out var refused)) wrong[setting.Name] = refused.GetString() ?? "";
            else known[setting.Name] = Read(setting.Value.GetProperty("value"), Nullable.GetUnderlyingType(property.PropertyType) ?? property.PropertyType);
        }
        foreach (var map in json.GetProperty("described").EnumerateObject()) described[map.Name] = map.Value.Deserialize<Columns>(JsonSerializerOptions.Web)!;
        Incoming = json.GetProperty("incoming").Deserialize<IncomingColumn[]>(JsonSerializerOptions.Web)!;
    }

    /// <summary>The columns of the rows that arrive at the step.</summary>
    public IReadOnlyList<IncomingColumn> Incoming { get; }

    /// <summary>True if the setting has a value now, and false if it is empty, not valid, a variable or C#.</summary>
    public bool Known<TValue>(Expression<Func<T, TValue>> setting, [NotNullWhen(true)] out TValue? value)
    {
        value = default;
        if (!known.TryGetValue(Name(setting), out var found) || found is not TValue typed) return false;
        value = typed;
        return true;
    }

    /// <summary>What is written for a setting that is a variable or C#, or null if it is neither.</summary>
    public string? Written<TValue>(Expression<Func<T, TValue>> setting) => written.GetValueOrDefault(Name(setting));

    /// <summary>For a text to read: what is written for a variable or C#, or why a fixed setting has no value.</summary>
    public string Instead<TValue>(Expression<Func<T, TValue>> setting) =>
        Written(setting) ?? (wrong.TryGetValue(Name(setting), out var refused) ? $"{refused} is not valid" : "not chosen yet");

    /// <summary>The saved answer of the setting's Describe method, or null.</summary>
    public Columns? Described<TValue>(Expression<Func<T, TValue>> setting) => described.GetValueOrDefault(Name(setting));

    private static string Name<TValue>(Expression<Func<T, TValue>> setting) => ((MemberExpression)setting.Body).Member.Name;

    private static object? Read(JsonElement value, Type type) => type switch
    {
        _ when type.IsEnum => Enum.Parse(type, value.GetString()!),
        _ when type == typeof(TimeSpan) => TimeSpan.FromSeconds(value.GetDouble()),
        _ => value.Deserialize(type, JsonSerializerOptions.Web)
    };
}
