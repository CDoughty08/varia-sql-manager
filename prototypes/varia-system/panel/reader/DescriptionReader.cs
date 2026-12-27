using System.Reflection;
using System.Reflection.Metadata;
using System.Text.Json.Nodes;
using Panel.Sdk;

namespace Panel.Reader;

public sealed class InvalidDescriptionException(string message) : Exception(message);

/// <summary>Turns the attributes of every step in one compiled file into its saved description.</summary>
public sealed class DescriptionReader(MetadataReader metadata)
{
    private readonly TypeNames names = new(metadata);

    public JsonObject Read()
    {
        var steps = new JsonArray();
        foreach (var handle in metadata.TypeDefinitions)
        {
            var type = metadata.GetTypeDefinition(handle);
            if (Attributes(type.GetCustomAttributes()).TryGetValue(nameof(StepAttribute), out var step)) steps.Add(ReadStep(type, step));
        }
        return new JsonObject { ["format"] = 1, ["extension"] = metadata.GetString(metadata.GetAssemblyDefinition().Name), ["steps"] = steps };
    }

    private JsonObject ReadStep(TypeDefinition type, CustomAttributeValue<string> step)
    {
        var id = names.Of(type);
        var methods = type.GetMethods().Select(metadata.GetMethodDefinition).Where(method => method.Attributes.HasFlag(MethodAttributes.Static | MethodAttributes.Public)).ToList();
        var methodNames = methods.Select(method => metadata.GetString(method.Name)).ToHashSet(StringComparer.Ordinal);
        var properties = type.GetProperties().Select(metadata.GetPropertyDefinition).Where(IsPublic).ToList();
        var settingNames = properties.Select(property => metadata.GetString(property.Name)).ToHashSet(StringComparer.Ordinal);
        string Method(string name) => methodNames.Contains(name) ? name : throw new InvalidDescriptionException($"{id} names the method {name}, but has no public static method with that name.");
        string Setting(string name) => settingNames.Contains(name) ? name : throw new InvalidDescriptionException($"{id} names the setting {name}, which it does not have.");

        string? section = null;
        var settings = new JsonArray();
        foreach (var property in properties)
        {
            var found = Attributes(property.GetCustomAttributes());
            if (found.TryGetValue(nameof(SectionAttribute), out var heading)) section = Text(heading);
            settings.Add(ReadSetting(property, found, section, Method, Setting));
        }

        JsonArray views = [], samples = [];
        foreach (var method in methods)
        {
            var on = Attributes(method.GetCustomAttributes());
            if (on.TryGetValue(nameof(SampleAttribute), out var sample)) samples.Add(WithoutEmpty(new JsonObject { ["method"] = metadata.GetString(method.Name), ["name"] = Text(sample), ["help"] = Named(sample, nameof(SampleAttribute.Help)) }));
            if (on.TryGetValue(nameof(ViewAttribute), out var view)) views.Add(WithoutEmpty(new JsonObject { ["method"] = metadata.GetString(method.Name), ["name"] = Text(view), ["language"] = Text(view, 1), ["help"] = Named(view, nameof(ViewAttribute.Help)) }));
        }
        return WithoutEmpty(new JsonObject
        {
            ["id"] = id, ["name"] = Text(step), ["icon"] = Named(step, nameof(StepAttribute.Icon)), ["help"] = Named(step, nameof(StepAttribute.Help)), ["settings"] = settings, ["samples"] = samples, ["views"] = views
        });
    }

    private JsonObject ReadSetting(PropertyDefinition property, Dictionary<string, CustomAttributeValue<string>> found, string? section, Func<string, string> method, Func<string, string> setting)
    {
        var name = metadata.GetString(property.Name);
        var type = property.DecodeSignature(names, null).ReturnType;
        if (type.StartsWith("System.Nullable`1<", StringComparison.Ordinal)) type = type["System.Nullable`1<".Length..^1];
        string? Arg(string attribute, int index = 0) => found.TryGetValue(attribute, out var value) ? Text(value, index) : null;

        var choices = names.Members(type)?.Select(member =>
        {
            var on = Attributes(member.Attributes);
            return (JsonNode)WithoutEmpty(new JsonObject { ["value"] = member.Name, ["label"] = on.TryGetValue(nameof(LabelAttribute), out var label) ? Text(label) : Words(member.Name), ["help"] = on.TryGetValue(nameof(HelpAttribute), out var help) ? Text(help) : null });
        }).ToArray();
        var neverFixed = found.TryGetValue(nameof(NeverFixedAttribute), out var worked);
        var control = type switch
        {
            _ when choices is not null => "choice",
            _ when found.ContainsKey(nameof(ChoicesAttribute)) => "picker",
            _ when found.ContainsKey(nameof(CodeAttribute)) => "code",
            "string" => "text",
            "int" or "long" => "number",
            "bool" => "switch",
            "System.TimeSpan" => "duration",
            "string[]" => "columns",
            "Panel.Sdk.Connection" => "connection",
            "Panel.Sdk.ColumnMap" => "mapper",
            "Panel.Sdk.ColumnList" => "fields",
            "Panel.Sdk.ItemList" when neverFixed => "none",
            _ => throw new InvalidDescriptionException($"The setting {name} has the type {type}, for which there is no control.")
        };
        if (control is "picker" or "code" && type != "string") throw new InvalidDescriptionException($"The setting {name} has the type {type}, but this control needs text.");

        if (neverFixed && found.ContainsKey(nameof(FixedAttribute))) throw new InvalidDescriptionException($"The setting {name} is always fixed and never fixed.");
        var types = property.GetCustomAttributes().Select(handle => Read(metadata.GetCustomAttribute(handle))).Where(attribute => attribute.Name == nameof(ColumnTypeAttribute))
            .Select(attribute => (JsonNode)WithoutEmpty(new JsonObject { ["name"] = Text(attribute.Value), ["format"] = Named(attribute.Value, nameof(ColumnTypeAttribute.Format)) })).ToArray();
        if (control == "fields" && types.Length == 0) throw new InvalidDescriptionException($"The setting {name} is a list of columns, but names no {nameof(ColumnTypeAttribute)}.");

        return WithoutEmpty(new JsonObject
        {
            ["id"] = name,
            ["label"] = Arg(nameof(LabelAttribute)) ?? Words(name),
            ["help"] = Arg(nameof(HelpAttribute)),
            ["section"] = section,
            ["control"] = control,
            ["type"] = control == "none" ? "list" : type[(type.LastIndexOf('.') + 1)..],
            ["needed"] = found.ContainsKey("RequiredMemberAttribute") || found.ContainsKey(nameof(NeededAttribute)) ? true : null,
            ["default"] = found.TryGetValue(nameof(DefaultAttribute), out var value) ? Value(value.FixedArguments[0]) : null,
            ["fixed"] = Arg(nameof(FixedAttribute)),
            ["modes"] = !neverFixed ? null : worked.NamedArguments.Any(argument => argument is { Name: nameof(NeverFixedAttribute.OnlyCSharp), Value: true }) ? new JsonArray("code") : new JsonArray("variable", "code"),
            ["when"] = neverFixed ? Named(worked, nameof(NeverFixedAttribute.When)) : null,
            ["whenEmpty"] = Arg(nameof(WhenEmptyAttribute)),
            ["variableName"] = found.ContainsKey(nameof(VariableNameAttribute)) ? true : null,
            ["showIf"] = found.TryGetValue(nameof(ShowIfAttribute), out var show) ? new JsonObject { ["setting"] = setting(Text(show)), ["values"] = List(show, 1) } : null,
            ["range"] = found.TryGetValue(nameof(RangeAttribute), out var range) ? new JsonArray(Value(range.FixedArguments[0]), Value(range.FixedArguments[1])) : null,
            ["kind"] = Arg(nameof(ConnectionKindAttribute)),
            ["language"] = Arg(nameof(CodeAttribute)),
            ["choices"] = choices is null ? null : new JsonArray(choices),
            ["list"] = Arg(nameof(ChoicesAttribute)) is { } list ? method(list) : null,
            ["columnsOf"] = found.TryGetValue(nameof(ColumnsOfAttribute), out var of) ? new JsonObject { ["map"] = setting(Text(of)), ["onlyFilled"] = of.NamedArguments.Any(argument => argument is { Name: nameof(ColumnsOfAttribute.OnlyFilled), Value: true }) } : null,
            ["types"] = types.Length > 0 ? new JsonArray(types) : null,
            ["button"] = found.TryGetValue(nameof(ButtonAttribute), out var button) ? new JsonObject { ["name"] = Text(button), ["method"] = method(Text(button, 1)) } : null,
            ["describe"] = found.TryGetValue(nameof(DescribeAttribute), out var describe)
                ? new JsonObject { ["method"] = method(Text(describe)), ["reads"] = new JsonArray([.. Items(describe, 1).Select(item => (JsonNode)setting((string)item.Value!))]) } : null
        });
    }

    private bool IsPublic(PropertyDefinition property) =>
        property.GetAccessors() is { Getter.IsNil: false, Setter.IsNil: false } accessors
        && metadata.GetMethodDefinition(accessors.Getter).Attributes is var get && (get & MethodAttributes.MemberAccessMask) == MethodAttributes.Public && !get.HasFlag(MethodAttributes.Static);

    /// <summary>The attributes of the SDK by name, and the one that the compiler writes for <c>required</c>.</summary>
    private Dictionary<string, CustomAttributeValue<string>> Attributes(CustomAttributeHandleCollection handles)
    {
        var found = new Dictionary<string, CustomAttributeValue<string>>(StringComparer.Ordinal);
        foreach (var (name, value) in handles.Select(handle => Read(metadata.GetCustomAttribute(handle)))) if (name is not null) found[name] = value;
        return found;
    }

    private (string? Name, CustomAttributeValue<string> Value) Read(CustomAttribute attribute)
    {
        var type = attribute.Constructor.Kind == HandleKind.MemberReference ? metadata.GetMemberReference((MemberReferenceHandle)attribute.Constructor).Parent : default;
        if (type.Kind != HandleKind.TypeReference) return default;
        var name = names.Of((TypeReferenceHandle)type);
        return name.StartsWith("Panel.Sdk.", StringComparison.Ordinal) || name == "System.Runtime.CompilerServices.RequiredMemberAttribute" ? (name[(name.LastIndexOf('.') + 1)..], attribute.DecodeValue(names)) : default;
    }

    private static string Text(CustomAttributeValue<string> attribute, int index = 0) => (string?)attribute.FixedArguments[index].Value ?? "";
    private static string? Named(CustomAttributeValue<string> attribute, string name) => attribute.NamedArguments.FirstOrDefault(argument => argument.Name == name).Value as string;
    private static IEnumerable<CustomAttributeTypedArgument<string>> Items(CustomAttributeValue<string> attribute, int index) => (IEnumerable<CustomAttributeTypedArgument<string>>)attribute.FixedArguments[index].Value!;
    private JsonArray List(CustomAttributeValue<string> attribute, int index) => new([.. Items(attribute, index).Select(Value)]);

    /// <summary>A value from the source. Inside an <c>object</c>, the value stands in one more layer.</summary>
    private JsonNode? Value(CustomAttributeTypedArgument<string> argument) => argument.Value switch
    {
        CustomAttributeTypedArgument<string> inner => Value(inner),
        string text => text,
        bool flag => flag,
        { } number when names.Members(argument.Type) is { } members => members.FirstOrDefault(member => Convert.ToInt64(member.Value) == Convert.ToInt64(number)).Name ?? throw new InvalidDescriptionException($"{argument.Type} has no member with the value {number}."),
        { } number => Convert.ToInt64(number),
        null => null
    };

    private static JsonObject WithoutEmpty(JsonObject from)
    {
        foreach (var name in from.Where(pair => pair.Value is null).Select(pair => pair.Key).ToList()) from.Remove(name);
        return from;
    }

    /// <summary><c>BatchSize</c> as "Batch size".</summary>
    private static string Words(string name) => string.Concat(name.Select((letter, index) => index > 0 && char.IsUpper(letter) ? $" {char.ToLowerInvariant(letter)}" : $"{letter}"));
}
