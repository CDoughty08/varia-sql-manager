using System.Text;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed record SsisPropertyExpression(string Name, string Expression);

public static class ConnectionStringSanitizer
{
    private static readonly HashSet<string> SensitiveKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Password",
        "Pwd",
        "Access Token",
        "AccessToken",
        "SharedAccessKey",
        "AccountKey",
        "ClientSecret",
        "Client Secret",
        "User Secret",
    };

    /// <summary>
    /// Removes sensitive credential keys from a semicolon-delimited SSIS connection string while preserving
    /// non-sensitive entries, quoting, and ordering.
    /// </summary>
    public static string StripSensitiveKeys(string connectionString)
    {
        if (string.IsNullOrEmpty(connectionString))
        {
            return connectionString;
        }

        var kept = new List<string>();
        foreach (var entry in SplitSegments(connectionString))
        {
            var trimmed = entry.Trim();
            if (trimmed.Length == 0)
            {
                continue;
            }

            var eq = trimmed.IndexOf('=');
            if (eq > 0)
            {
                var key = trimmed[..eq].Trim();
                if (SensitiveKeys.Contains(key))
                {
                    continue;
                }
            }

            kept.Add(entry);
        }

        if (kept.Count == 0)
        {
            return string.Empty;
        }

        var hadTrailingSemicolon = connectionString.TrimEnd().EndsWith(';');
        var joined = string.Join(';', kept);
        return hadTrailingSemicolon && !joined.EndsWith(';') ? joined + ";" : joined;
    }

    private static List<string> SplitSegments(string input)
    {
        var segments = new List<string>();
        var current = new StringBuilder(input.Length);
        char? quote = null;

        for (var i = 0; i < input.Length; i++)
        {
            var ch = input[i];
            if (quote is not null)
            {
                current.Append(ch);
                if (ch == quote.Value)
                {
                    if (i + 1 < input.Length && input[i + 1] == quote.Value)
                    {
                        current.Append(input[++i]);
                    }
                    else
                    {
                        quote = null;
                    }
                }
            }
            else if (ch is '"' or '\'')
            {
                quote = ch;
                current.Append(ch);
            }
            else if (ch == ';')
            {
                segments.Add(current.ToString());
                current.Clear();
            }
            else
            {
                current.Append(ch);
            }
        }

        if (current.Length > 0)
        {
            segments.Add(current.ToString());
        }

        return segments;
    }
}

public sealed class ConnectionManagerDocument
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public required string ObjectName { get; set; }
    public required string CreationName { get; set; }
    public string? Description { get; set; }
    public bool DelayValidation { get; set; }
    public bool RetainSameConnection { get; set; }
    public string? ConnectionString { get; set; }
    public List<SsisPropertyExpression> PropertyExpressions { get; init; } = [];
    public XElement? RawObjectData { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];

    /// <summary>
    /// Strips sensitive password keys from connection strings and removes sensitive password/encrypted nodes
    /// for <see cref="SsisProtectionLevel.DontSaveSensitive"/>.
    /// </summary>
    public void StripSensitive()
    {
        if (ConnectionString is not null)
        {
            ConnectionString = ConnectionStringSanitizer.StripSensitiveKeys(ConnectionString);
        }

        if (RawObjectData is not null)
        {
            StripSensitiveFromElement(RawObjectData);
        }

        DtsxDataFlowPipeline.StripSensitiveList(UnknownElements);
    }

    internal static void StripSensitiveFromElement(XElement element)
    {
        // Strip ConnectionString attribute on any nested <DTS:ConnectionManager> elements.
        foreach (var descendant in element.DescendantsAndSelf())
        {
            var connStrAttr = descendant.Attribute(SsisNamespaces.Dts + "ConnectionString");
            if (connStrAttr is not null)
            {
                connStrAttr.Value = ConnectionStringSanitizer.StripSensitiveKeys(connStrAttr.Value);
            }
        }

        // Remove <DTS:Password>, <SSIS:Password>, <EncryptedData>, and any element explicitly marked sensitive/encrypted.
        var toRemove = element.Descendants()
            .Where(d =>
                d.Name == SsisNamespaces.Dts + "Password"
                || d.Name == SsisNamespaces.Ssis + "Password"
                || d.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                || IsSensitiveMarked(d))
            .ToList();

        foreach (var node in toRemove)
        {
            if (node.Parent is not null)
            {
                node.Remove();
            }
        }
    }

    internal static bool IsSensitiveMarked(XElement element) =>
        element.Attributes().Any(attr =>
            (attr.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
             && (attr.Value == "1" || attr.Value.Equals("true", StringComparison.OrdinalIgnoreCase)))
            || (attr.Name.LocalName.Equals("state", StringComparison.OrdinalIgnoreCase)
                && attr.Value.Equals("encrypted", StringComparison.OrdinalIgnoreCase)));
}

public static class ConnectionManagerSerializer
{
    public static ConnectionManagerDocument LoadFile(string rootPath, string conmgrPath, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.LoadFile(rootPath, conmgrPath, limits);
        return ParseElement(doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document."));
    }

    public static ConnectionManagerDocument Parse(string xml, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits);
        return ParseElement(doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document."));
    }

    public static string Write(ConnectionManagerDocument document, bool stripSensitive = false)
    {
        ArgumentNullException.ThrowIfNull(document);
        var element = ToElement(document, includeNamespaceDeclaration: true, stripSensitive: stripSensitive);
        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(element));
    }

    internal static ConnectionManagerDocument ParseElement(XElement root)
    {
        if (!root.Name.LocalName.Equals("ConnectionManager", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .conmgr must be <DTS:ConnectionManager>.");
        }

        var knownAttributes = new HashSet<XName>
        {
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "ObjectName",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "Description",
            SsisNamespaces.Dts + "DelayValidation",
            XNamespace.Xmlns + "DTS",
        };

        var conn = new ConnectionManagerDocument
        {
            DtsId = root.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
            RefId = root.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? string.Empty,
            ObjectName = root.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value ?? string.Empty,
            CreationName = root.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? string.Empty,
            Description = root.Attribute(SsisNamespaces.Dts + "Description")?.Value,
            DelayValidation = ParseBool(root.Attribute(SsisNamespaces.Dts + "DelayValidation")?.Value),
        };

        foreach (var attr in root.Attributes())
        {
            if (knownAttributes.Contains(attr.Name))
            {
                continue;
            }
            conn.UnknownAttributes[attr.Name] = attr.Value;
        }

        foreach (var child in root.Elements())
        {
            if (child.Name == SsisNamespaces.Dts + "PropertyExpression")
            {
                var name = child.Attribute(SsisNamespaces.Dts + "Name")?.Value ?? string.Empty;
                conn.PropertyExpressions.Add(new SsisPropertyExpression(name, child.Value));
            }
            else if (child.Name == SsisNamespaces.Dts + "ObjectData")
            {
                var cloned = new XElement(child);
                conn.RawObjectData = cloned;
                var inner = cloned.Element(SsisNamespaces.Dts + "ConnectionManager");
                if (inner is not null)
                {
                    conn.ConnectionString = inner.Attribute(SsisNamespaces.Dts + "ConnectionString")?.Value;
                    conn.RetainSameConnection = ParseBool(inner.Attribute(SsisNamespaces.Dts + "RetainSameConnection")?.Value);
                }
            }
            else
            {
                conn.UnknownElements.Add(new XElement(child));
            }
        }

        return conn;
    }

    internal static XElement ToElement(ConnectionManagerDocument document, bool includeNamespaceDeclaration, bool stripSensitive)
    {
        var root = new XElement(SsisNamespaces.Dts + "ConnectionManager");
        if (includeNamespaceDeclaration)
        {
            root.Add(new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName));
        }

        if (!string.IsNullOrEmpty(document.RefId))
        {
            root.Add(new XAttribute(SsisNamespaces.Dts + "refId", document.RefId));
        }
        root.Add(new XAttribute(SsisNamespaces.Dts + "CreationName", document.CreationName));
        if (!string.IsNullOrEmpty(document.DtsId))
        {
            root.Add(new XAttribute(SsisNamespaces.Dts + "DTSID", document.DtsId));
        }
        root.Add(new XAttribute(SsisNamespaces.Dts + "ObjectName", document.ObjectName));
        if (document.Description is not null)
        {
            root.Add(new XAttribute(SsisNamespaces.Dts + "Description", document.Description));
        }
        if (document.DelayValidation)
        {
            root.Add(new XAttribute(SsisNamespaces.Dts + "DelayValidation", "True"));
        }

        foreach (var (name, value) in document.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
        {
            root.Add(new XAttribute(name, value));
        }

        foreach (var expr in document.PropertyExpressions)
        {
            root.Add(new XElement(
                SsisNamespaces.Dts + "PropertyExpression",
                new XAttribute(SsisNamespaces.Dts + "Name", expr.Name),
                expr.Expression));
        }

        XElement? objectData;
        if (document.RawObjectData is not null)
        {
            objectData = new XElement(document.RawObjectData);
            var inner = objectData.Element(SsisNamespaces.Dts + "ConnectionManager");
            if (inner is not null)
            {
                if (document.ConnectionString is not null)
                {
                    inner.SetAttributeValue(
                        SsisNamespaces.Dts + "ConnectionString",
                        stripSensitive
                            ? ConnectionStringSanitizer.StripSensitiveKeys(document.ConnectionString)
                            : document.ConnectionString);
                }
                else
                {
                    inner.Attribute(SsisNamespaces.Dts + "ConnectionString")?.Remove();
                }

                if (document.RetainSameConnection)
                {
                    inner.SetAttributeValue(SsisNamespaces.Dts + "RetainSameConnection", "True");
                }
                else
                {
                    inner.Attribute(SsisNamespaces.Dts + "RetainSameConnection")?.Remove();
                }
            }
        }
        else if (document.ConnectionString is not null || document.RetainSameConnection)
        {
            var inner = new XElement(SsisNamespaces.Dts + "ConnectionManager");
            if (document.RetainSameConnection)
            {
                inner.Add(new XAttribute(SsisNamespaces.Dts + "RetainSameConnection", "True"));
            }
            if (document.ConnectionString is not null)
            {
                inner.Add(new XAttribute(
                    SsisNamespaces.Dts + "ConnectionString",
                    stripSensitive
                        ? ConnectionStringSanitizer.StripSensitiveKeys(document.ConnectionString)
                        : document.ConnectionString));
            }
            objectData = new XElement(SsisNamespaces.Dts + "ObjectData", inner);
        }
        else
        {
            objectData = null;
        }

        if (objectData is not null)
        {
            if (stripSensitive)
            {
                ConnectionManagerDocument.StripSensitiveFromElement(objectData);
            }
            root.Add(objectData);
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

        return root;
    }

    private static bool ParseBool(string? value) =>
        value is not null && (value.Equals("True", StringComparison.OrdinalIgnoreCase) || value == "1");
}
