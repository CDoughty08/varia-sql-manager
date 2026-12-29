using System.Globalization;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed record RedactedProjectParameter(
    string Name,
    string Id,
    int DataType,
    bool Sensitive,
    bool Required,
    bool HasValue,
    string? NonSensitiveValue,
    string Description);

public sealed class SsisProjectParameter
{
    public required string Name { get; set; }
    public string Id { get; set; } = string.Empty;
    public int DataType { get; set; } = 18; // String
    public string? Value { get; set; }
    public bool Sensitive { get; set; }
    public bool Required { get; set; }
    public bool IncludeInDebugDump { get; set; }
    public string Description { get; set; } = string.Empty;
    public string CreationName { get; set; } = string.Empty;
    public string? Salt { get; set; }
    public string? Iv { get; set; }
    public string? Algorithm { get; set; }
    public Dictionary<XName, string> UnknownValueAttributes { get; init; } = [];
    public XElement? RawEncryptedValueElement { get; set; }
    public List<XElement> UnknownProperties { get; init; } = [];

    /// <summary>The value is still encrypted, so neither the secret itself nor text to check against the type.</summary>
    public bool IsCiphertext => SsisCiphertext.Is(RawEncryptedValueElement, Salt, Iv, UnknownValueAttributes);

    public bool HasValue => !string.IsNullOrEmpty(Value) || RawEncryptedValueElement is not null;

    public RedactedProjectParameter ToRedactedSnapshot() => new(
        Name,
        Id,
        DataType,
        Sensitive,
        Required,
        HasValue,
        Sensitive ? null : Value,
        Description);
}

public sealed class ProjectParamsDocument
{
    public List<SsisProjectParameter> Parameters { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];

    /// <summary>
    /// Strips sensitive parameter values and encryption metadata for <see cref="SsisProtectionLevel.DontSaveSensitive"/>.
    /// </summary>
    public void StripSensitive()
    {
        foreach (var param in Parameters)
        {
            if (param.Sensitive)
            {
                param.Value = null;
                param.Salt = null;
                param.Iv = null;
                param.Algorithm = null;
                param.UnknownValueAttributes.Clear();
                param.RawEncryptedValueElement = null;
            }
            DtsxDataFlowPipeline.StripSensitiveList(param.UnknownProperties);
        }

        DtsxDataFlowPipeline.StripSensitiveList(UnknownElements);
    }

    public IReadOnlyList<RedactedProjectParameter> ToRedactedSnapshots() =>
        [.. Parameters.Select(p => p.ToRedactedSnapshot())];
}

public static class ProjectParamsSerializer
{
    public static ProjectParamsDocument LoadFile(string rootPath, string paramsPath, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.LoadFile(rootPath, paramsPath, limits);
        return ParseDocument(doc);
    }

    public static ProjectParamsDocument Parse(string xml, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits);
        return ParseDocument(doc);
    }

    public static ProjectParamsDocument Parse(XDocument document)
    {
        ArgumentNullException.ThrowIfNull(document);
        return ParseDocument(document);
    }

    public static string Write(ProjectParamsDocument document, bool stripSensitive = false)
    {
        ArgumentNullException.ThrowIfNull(document);

        var root = new XElement(
            SsisNamespaces.Ssis + "Parameters",
            new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName));

        foreach (var param in document.Parameters)
        {
            var propsEl = new XElement(SsisNamespaces.Ssis + "Properties");
            propsEl.Add(BuildProperty("ID", param.Id));
            propsEl.Add(BuildProperty("CreationName", param.CreationName));
            propsEl.Add(BuildProperty("Description", param.Description));
            propsEl.Add(BuildProperty("IncludeInDebugDump", param.IncludeInDebugDump ? "1" : "0"));
            propsEl.Add(BuildProperty("Required", param.Required ? "1" : "0"));
            propsEl.Add(BuildProperty("Sensitive", param.Sensitive ? "1" : "0"));

            var valueProp = new XElement(
                SsisNamespaces.Ssis + "Property",
                new XAttribute(SsisNamespaces.Ssis + "Name", "Value"));

            if (param.Sensitive && stripSensitive)
            {
                // DontSaveSensitive: leave value element empty with no Salt/IV or ciphertext.
            }
            else if (param.Sensitive)
            {
                var hasPayload = param.HasValue
                    || !string.IsNullOrEmpty(param.Salt)
                    || !string.IsNullOrEmpty(param.Iv)
                    || !string.IsNullOrEmpty(param.Algorithm);
                if (hasPayload)
                {
                    valueProp.Add(new XAttribute(SsisNamespaces.Ssis + "Sensitive", "1"));
                    if (!string.IsNullOrEmpty(param.Salt))
                    {
                        valueProp.Add(new XAttribute(SsisNamespaces.Ssis + "Salt", param.Salt));
                    }
                    if (!string.IsNullOrEmpty(param.Iv))
                    {
                        valueProp.Add(new XAttribute(SsisNamespaces.Ssis + "IV", param.Iv));
                    }
                    if (!string.IsNullOrEmpty(param.Algorithm))
                    {
                        valueProp.Add(new XAttribute(SsisNamespaces.Ssis + "Algorithm", param.Algorithm));
                    }
                    foreach (var (attrName, attrVal) in param.UnknownValueAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
                    {
                        if (valueProp.Attribute(attrName) is null)
                        {
                            valueProp.Add(new XAttribute(attrName, attrVal));
                        }
                    }

                    if (param.RawEncryptedValueElement is not null)
                    {
                        valueProp.Add(new XElement(param.RawEncryptedValueElement));
                    }
                    else if (param.Value is not null)
                    {
                        valueProp.Value = param.Value;
                    }
                }
            }
            else
            {
                foreach (var (attrName, attrVal) in param.UnknownValueAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
                {
                    if (valueProp.Attribute(attrName) is null)
                    {
                        valueProp.Add(new XAttribute(attrName, attrVal));
                    }
                }
                if (param.Value is not null)
                {
                    valueProp.Value = param.Value;
                }
            }

            propsEl.Add(valueProp);
            propsEl.Add(BuildProperty("DataType", param.DataType.ToString(CultureInfo.InvariantCulture)));

            foreach (var unknownProp in param.UnknownProperties)
            {
                var cloned = new XElement(unknownProp);
                if (stripSensitive)
                {
                    if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                    ConnectionManagerDocument.StripSensitiveFromElement(cloned);
                }
                propsEl.Add(cloned);
            }

            root.Add(new XElement(
                SsisNamespaces.Ssis + "Parameter",
                new XAttribute(SsisNamespaces.Ssis + "Name", param.Name),
                propsEl));
        }

        foreach (var unknown in document.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            root.Add(cloned);
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    private static XElement BuildProperty(string name, string value) => new(
        SsisNamespaces.Ssis + "Property",
        new XAttribute(SsisNamespaces.Ssis + "Name", name),
        value);

    internal static ProjectParamsDocument ParseDocument(XDocument doc)
    {
        var root = doc.Root;
        if (root is null || !root.Name.LocalName.Equals("Parameters", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of Project.params must be <SSIS:Parameters>.");
        }

        var result = new ProjectParamsDocument();

        foreach (var element in root.Elements())
        {
            if (!element.Name.LocalName.Equals("Parameter", StringComparison.Ordinal))
            {
                result.UnknownElements.Add(new XElement(element));
                continue;
            }

            var name = element.Attributes().FirstOrDefault(a => a.Name.LocalName == "Name")?.Value;
            if (string.IsNullOrWhiteSpace(name))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "<SSIS:Parameter> is missing its SSIS:Name attribute.");
            }

            var param = new SsisProjectParameter { Name = name };
            var propsEl = element.Elements().FirstOrDefault(e => e.Name.LocalName == "Properties");
            if (propsEl is not null)
            {
                foreach (var prop in propsEl.Elements().Where(e => e.Name.LocalName == "Property"))
                {
                    var propName = prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "Name")?.Value;
                    switch (propName)
                    {
                        case "ID":
                            param.Id = prop.Value;
                            break;
                        case "CreationName":
                            param.CreationName = prop.Value;
                            break;
                        case "Description":
                            param.Description = prop.Value;
                            break;
                        case "IncludeInDebugDump":
                            param.IncludeInDebugDump = ParseBool(prop.Value);
                            break;
                        case "Required":
                            param.Required = ParseBool(prop.Value);
                            break;
                        case "Sensitive":
                            param.Sensitive = ParseBool(prop.Value);
                            break;
                        case "DataType":
                            if (int.TryParse(prop.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var dt))
                            {
                                param.DataType = dt;
                            }
                            break;
                        case "Value":
                            if (ParseBool(prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "Sensitive")?.Value))
                            {
                                param.Sensitive = true;
                            }
                            param.Salt = prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "Salt")?.Value;
                            param.Iv = prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "IV")?.Value;
                            param.Algorithm = prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "Algorithm")?.Value;
                            foreach (var attr in prop.Attributes())
                            {
                                if (attr.IsNamespaceDeclaration) continue;
                                if (attr.Name.LocalName is "Name" or "Sensitive" or "Salt" or "IV" or "Algorithm") continue;
                                param.UnknownValueAttributes[attr.Name] = attr.Value;
                            }
                            var nestedEncrypted = prop.Elements().FirstOrDefault();
                            if (nestedEncrypted is not null)
                            {
                                param.RawEncryptedValueElement = new XElement(nestedEncrypted);
                            }
                            else
                            {
                                param.Value = prop.Value;
                            }
                            break;
                        default:
                            param.UnknownProperties.Add(new XElement(prop));
                            break;
                    }
                }
            }

            result.Parameters.Add(param);
        }

        return result;
    }

    private static bool ParseBool(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var trimmed = value.Trim();
        return trimmed is "1" or "-1" || trimmed.Equals("true", StringComparison.OrdinalIgnoreCase);
    }
}
