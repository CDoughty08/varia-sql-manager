using System.Collections.Immutable;
using System.Reflection;
using System.Reflection.Metadata;

namespace Panel.Reader;

/// <summary>Names every type as text while signatures and attributes are read, and knows the enums of the file.</summary>
internal sealed class TypeNames(MetadataReader metadata) : ISignatureTypeProvider<string, object?>, ICustomAttributeTypeProvider<string>
{
    internal readonly record struct Member(string Name, object Value, CustomAttributeHandleCollection Attributes);

    private readonly Dictionary<string, TypeDefinition> own = [];
    private Dictionary<string, TypeDefinition> Own
    {
        get
        {
            if (own.Count == 0) foreach (var type in metadata.TypeDefinitions.Select(metadata.GetTypeDefinition)) own[Of(type)] = type;
            return own;
        }
    }

    public string Of(TypeDefinition type)
    {
        var name = metadata.GetString(type.Name);
        if (type.IsNested) return $"{Of(metadata.GetTypeDefinition(type.GetDeclaringType()))}+{name}";
        return type.Namespace.IsNil ? name : $"{metadata.GetString(type.Namespace)}.{name}";
    }

    public string Of(TypeReferenceHandle handle)
    {
        var type = metadata.GetTypeReference(handle);
        var name = metadata.GetString(type.Name);
        if (type.ResolutionScope.Kind == HandleKind.TypeReference) return $"{Of((TypeReferenceHandle)type.ResolutionScope)}+{name}";
        return type.Namespace.IsNil ? name : $"{metadata.GetString(type.Namespace)}.{name}";
    }

    /// <summary>The members of an enum of this file in the order of the source, or null if it is none.</summary>
    public List<Member>? Members(string type)
    {
        if (!Own.TryGetValue(type, out var definition) || definition.BaseType.Kind != HandleKind.TypeReference || Of((TypeReferenceHandle)definition.BaseType) != "System.Enum") return null;
        var members = new List<Member>();
        foreach (var field in definition.GetFields().Select(metadata.GetFieldDefinition))
        {
            if (!field.Attributes.HasFlag(FieldAttributes.Literal)) continue;
            var constant = metadata.GetConstant(field.GetDefaultValue());
            members.Add(new(metadata.GetString(field.Name), metadata.GetBlobReader(constant.Value).ReadConstant(constant.TypeCode)!, field.GetCustomAttributes()));
        }
        return members;
    }

    public PrimitiveTypeCode GetUnderlyingEnumType(string type)
    {
        if (!Own.TryGetValue(type, out var definition)) throw new InvalidDescriptionException($"The enum {type} must be declared in the extension itself.");
        var value = definition.GetFields().Select(metadata.GetFieldDefinition).First(field => !field.Attributes.HasFlag(FieldAttributes.Static));
        return value.DecodeSignature(this, null) switch { "int" => PrimitiveTypeCode.Int32, "byte" => PrimitiveTypeCode.Byte, "short" => PrimitiveTypeCode.Int16, "long" => PrimitiveTypeCode.Int64, var other => throw new InvalidDescriptionException($"The enum {type} counts in {other}. Use int, byte, short or long.") };
    }

    public string GetPrimitiveType(PrimitiveTypeCode code) => code switch
    {
        PrimitiveTypeCode.String => "string", PrimitiveTypeCode.Int32 => "int", PrimitiveTypeCode.Int64 => "long", PrimitiveTypeCode.Boolean => "bool", PrimitiveTypeCode.Object => "object",
        PrimitiveTypeCode.Byte => "byte", PrimitiveTypeCode.Int16 => "short", _ => code.ToString()
    };
    public string GetTypeFromDefinition(MetadataReader reader, TypeDefinitionHandle handle, byte rawTypeKind) => Of(reader.GetTypeDefinition(handle));
    public string GetTypeFromReference(MetadataReader reader, TypeReferenceHandle handle, byte rawTypeKind) => Of(handle);
    public string GetTypeFromSpecification(MetadataReader reader, object? context, TypeSpecificationHandle handle, byte rawTypeKind) => reader.GetTypeSpecification(handle).DecodeSignature(this, context);
    /// <summary>The compiler adds the assembly to the name of a type from another file. Those are refused where it matters.</summary>
    public string GetTypeFromSerializedName(string name) => name.Split(',')[0];
    public string GetSystemType() => "System.Type";
    public bool IsSystemType(string type) => type == "System.Type";
    public string GetSZArrayType(string elementType) => elementType + "[]";
    public string GetGenericInstantiation(string genericType, ImmutableArray<string> typeArguments) => $"{genericType}<{string.Join(", ", typeArguments)}>";
    public string GetArrayType(string elementType, ArrayShape shape) => $"{elementType}[{new string(',', shape.Rank - 1)}]";
    public string GetByReferenceType(string elementType) => elementType + "&";
    public string GetPointerType(string elementType) => elementType + "*";
    public string GetPinnedType(string elementType) => elementType;
    public string GetFunctionPointerType(MethodSignature<string> signature) => "delegate*";
    public string GetGenericMethodParameter(object? context, int index) => $"!!{index}";
    public string GetGenericTypeParameter(object? context, int index) => $"!{index}";
    public string GetModifiedType(string modifier, string unmodifiedType, bool isRequired) => unmodifiedType;
}
