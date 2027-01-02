using System.Text;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed record SsisPropertyExpression(string Name, string Expression);

public static class ConnectionStringSanitizer
{
    private static readonly HashSet<string> SensitiveConnectionExactKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Password",
        "Pwd",
        "UserPassword",
        "ServerPassword",
        "ProxyPassword",
        "FtpPassword",
        "SmtpPassword",
        "PrivateKeyPassword",
        "Passphrase",
        "Secret",
        "ClientSecret",
        "UserSecret",
        "SecretKey",
        "AccessToken",
        "BearerToken",
        "RefreshToken",
        "AuthToken",
        "SasToken",
        "Token",
        "AccountKey",
        "AccessKey",
        "SharedAccessKey",
        "SharedAccessSignature",
        "ApiKey",
        "PrivateKey",
        "ServiceAccountKey",
        "ServiceAccountJson",
    };

    private static readonly string[] SensitiveConnectionKeySuffixes =
    [
        "password",
        "pwd",
        "passphrase",
        "secret",
        "secretkey",
        "token",
        "apikey",
        "accesskey",
        "accountkey",
        "privatekey",
        "sharedaccesssignature",
        "sharedaccesskey",
        "serviceaccountkey",
        "serviceaccountjson",
    ];

    private static readonly HashSet<string> SensitiveMetadataExactNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "EncryptedData",
        "CipherValue",
        "Salt",
        "IV",
    };

    /// <summary>
    /// Returns <see langword="true"/> if <paramref name="key"/> names a sensitive credential key in a connection string
    /// (covering Password, Pwd, AccessToken, AccountKey, ClientSecret, SharedAccessKey, SharedAccessSignature,
    /// ServerPassword, ProxyPassword, FtpPassword, SmtpPassword, BearerToken, ApiKey, Passphrase, PrivateKey, etc.).
    /// </summary>
    public static bool IsSensitiveConnectionKey(string? key)
    {
        if (string.IsNullOrWhiteSpace(key))
        {
            return false;
        }

        var trimmed = key.Trim().Trim('"', '\'').Trim();
        if (trimmed.Length == 0)
        {
            return false;
        }

        if (SensitiveConnectionExactKeys.Contains(trimmed))
        {
            return true;
        }

        var norm = NormalizeKeyAlphanumeric(trimmed);
        if (norm.Length == 0)
        {
            return false;
        }

        if (SensitiveConnectionExactKeys.Contains(norm))
        {
            return true;
        }

        foreach (var suffix in SensitiveConnectionKeySuffixes)
        {
            if (norm.Equals(suffix, StringComparison.Ordinal) || norm.EndsWith(suffix, StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// Returns <see langword="true"/> if <paramref name="name"/> is a sensitive XML property/attribute/element name
    /// (all sensitive connection keys plus encryption metadata fields such as <c>Salt</c>, <c>IV</c>,
    /// <c>EncryptedData</c>, and <c>CipherValue</c>).
    /// </summary>
    public static bool IsSensitivePropertyName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return false;
        }

        var trimmed = name.Trim();
        return SensitiveMetadataExactNames.Contains(trimmed) || IsSensitiveConnectionKey(trimmed);
    }

    /// <summary>
    /// Splits a semicolon-delimited connection string while respecting single quotes (<c>'...'</c> with <c>''</c>),
    /// double quotes (<c>"..."</c> with <c>""</c>), backslash-escaped double quotes inside SSIS expressions
    /// (<c>\"...\"</c>), and ODBC/OLE DB brace quoting (<c>{...}</c> with <c>}}</c>).
    /// Preserves outer-quoted SSIS expressions by only activating value quoting after <c>=</c>.
    /// </summary>
    public static List<string> SplitSegments(string input)
    {
        var segments = new List<string>();
        if (string.IsNullOrEmpty(input))
        {
            return segments;
        }

        var start = 0;
        var seenEquals = false;
        var atValueStart = false;
        char quote = '\0';
        var inBrace = false;
        var inEscapedDoubleQuote = false;

        for (var i = 0; i < input.Length; i++)
        {
            var ch = input[i];

            if (inBrace)
            {
                if (ch == '}')
                {
                    if (i + 1 < input.Length && input[i + 1] == '}')
                    {
                        i++;
                        continue;
                    }
                    inBrace = false;
                }
                continue;
            }

            if (inEscapedDoubleQuote)
            {
                if (ch == '\\' && i + 1 < input.Length)
                {
                    var next = input[i + 1];
                    i++;
                    if (next == '"')
                    {
                        inEscapedDoubleQuote = false;
                    }
                }
                continue;
            }

            if (quote != '\0')
            {
                if (ch == quote)
                {
                    if (i + 1 < input.Length && input[i + 1] == quote)
                    {
                        i++;
                        continue;
                    }
                    quote = '\0';
                }
                continue;
            }

            if (!seenEquals)
            {
                if (ch == '=')
                {
                    seenEquals = true;
                    atValueStart = true;
                }
                else if (ch == ';')
                {
                    segments.Add(input[start..i]);
                    start = i + 1;
                }
                continue;
            }

            if (atValueStart)
            {
                if (char.IsWhiteSpace(ch))
                {
                    continue;
                }

                atValueStart = false;
                if (ch == '{')
                {
                    inBrace = true;
                    continue;
                }
                if (ch is '"' or '\'')
                {
                    quote = ch;
                    continue;
                }
                if (ch == '\\' && i + 1 < input.Length && input[i + 1] == '"')
                {
                    inEscapedDoubleQuote = true;
                    i++;
                    continue;
                }
            }

            if (ch == ';')
            {
                segments.Add(input[start..i]);
                start = i + 1;
                seenEquals = false;
                atValueStart = false;
            }
        }

        if (start < input.Length)
        {
            segments.Add(input[start..]);
        }

        return segments;
    }

    /// <summary>
    /// Extracts the normalized key and raw value slice from a single connection-string segment.
    /// </summary>
    public static bool TryParseSegment(string segment, out string key, out string rawValue, out int equalsIndex)
    {
        equalsIndex = segment.IndexOf('=');
        if (equalsIndex <= 0)
        {
            key = string.Empty;
            rawValue = string.Empty;
            return false;
        }

        var rawKey = segment[..equalsIndex].Trim();
        if (rawKey.Length >= 2 && ((rawKey[0] == '"' && rawKey[^1] == '"') || (rawKey[0] == '\'' && rawKey[^1] == '\'')))
        {
            rawKey = rawKey[1..^1].Trim();
        }
        else if (rawKey.Length >= 1 && (rawKey[0] == '"' || rawKey[0] == '\''))
        {
            // Outer-quoted SSIS expression prefix such as `"Server=sql-a`
            rawKey = rawKey[1..].Trim();
        }

        if (rawKey.Length == 0)
        {
            key = string.Empty;
            rawValue = string.Empty;
            return false;
        }

        key = rawKey;
        rawValue = segment[(equalsIndex + 1)..];
        return true;
    }

    /// <summary>
    /// Unquotes a single connection-string value supporting <c>{...}</c> (<c>}}</c> escape),
    /// <c>"..."</c> (<c>""</c> escape), and <c>'...'</c> (<c>''</c> escape).
    /// </summary>
    public static string UnquoteValue(string rawValue)
    {
        var trimmed = rawValue.Trim();
        if (trimmed.Length >= 2)
        {
            if (trimmed[0] == '{' && trimmed[^1] == '}')
            {
                return trimmed[1..^1].Replace("}}", "}", StringComparison.Ordinal);
            }
            if ((trimmed[0] == '"' && trimmed[^1] == '"') || (trimmed[0] == '\'' && trimmed[^1] == '\''))
            {
                var q = trimmed[0];
                return trimmed[1..^1].Replace(new string(q, 2), q.ToString(), StringComparison.Ordinal);
            }
        }
        return trimmed;
    }

    /// <summary>
    /// Returns <see langword="true"/> when <paramref name="value"/> contains at least one sensitive connection-string
    /// key/value segment. When <paramref name="requireMultipleOrSemicolon"/> is true, also requires either a semicolon
    /// or at least two key=value segments.
    /// </summary>
    public static bool LooksLikeConnectionStringWithSecret(string? value, bool requireMultipleOrSemicolon = false)
    {
        if (string.IsNullOrWhiteSpace(value) || !value.Contains('=', StringComparison.Ordinal))
        {
            return false;
        }

        var segments = SplitSegments(value);
        var keyValueCount = 0;
        var hasSecretKey = false;
        foreach (var seg in segments)
        {
            if (!TryParseSegment(seg, out var key, out _, out _))
            {
                continue;
            }
            keyValueCount++;
            if (IsSensitiveConnectionKey(key))
            {
                hasSecretKey = true;
                if (!requireMultipleOrSemicolon)
                {
                    return true;
                }
            }
        }

        return hasSecretKey && (!requireMultipleOrSemicolon || keyValueCount >= 2 || value.Contains(';', StringComparison.Ordinal));
    }

    // A URL is not a semicolon-delimited SQL connection string. Keep query
    // delimiters and path parameters intact, and reject embedded credentials.
    public static bool IsPublicHttpUrl(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")
            || uri.UserInfo.Length != 0 || uri.Host.Length == 0)
            return false;

        foreach (var part in value.Split('?', '&', ';', '#'))
        {
            var equals = part.IndexOf('=');
            if (equals <= 0) continue;
            var key = Uri.UnescapeDataString(part[..equals]).Trim();
            if (IsSensitiveConnectionKey(key) || key.Equals("sig", StringComparison.OrdinalIgnoreCase)
                || key.Equals("signature", StringComparison.OrdinalIgnoreCase))
                return false;
        }
        return true;
    }

    /// <summary>
    /// Removes sensitive credential keys from a semicolon-delimited SSIS connection string while preserving
    /// non-sensitive entries, quoting, and ordering.
    /// </summary>
    public static string StripSensitiveKeys(string connectionString)
    {
        if (string.IsNullOrEmpty(connectionString)) return connectionString;
        var url = connectionString.Trim();
        if (url.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            return IsPublicHttpUrl(url) ? url : string.Empty;

        var kept = new List<string>();
        foreach (var entry in SplitSegments(connectionString))
        {
            var trimmed = entry.Trim();
            if (trimmed.Length == 0)
            {
                continue;
            }

            if (TryParseSegment(trimmed, out var key, out _, out _) && IsSensitiveConnectionKey(key))
            {
                continue;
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

    /// <summary>
    /// Redacts sensitive credential values in a connection string in place with <paramref name="redactionMarker"/>,
    /// preserving all non-sensitive segments and delimiters.
    /// </summary>
    public static string RedactSensitiveKeys(string connectionString, string redactionMarker, out bool hadSecret)
    {
        hadSecret = false;
        if (string.IsNullOrEmpty(connectionString))
        {
            return connectionString;
        }

        var segments = SplitSegments(connectionString);
        var redacted = new List<string>(segments.Count);
        foreach (var seg in segments)
        {
            if (TryParseSegment(seg, out var key, out _, out var eq) && IsSensitiveConnectionKey(key))
            {
                hadSecret = true;
                var displayKey = seg[..eq].Trim();
                redacted.Add($"{displayKey}={redactionMarker}");
            }
            else
            {
                redacted.Add(seg);
            }
        }

        if (!hadSecret)
        {
            return connectionString;
        }

        var hadTrailingSemicolon = connectionString.TrimEnd().EndsWith(';');
        var joined = string.Join(';', redacted);
        return hadTrailingSemicolon && !joined.EndsWith(';') ? joined + ";" : joined;
    }

    /// <summary>
    /// Extracts and strips all sensitive credential key/value pairs from a connection string, returning
    /// unquoted values alongside the sanitized connection string.
    /// </summary>
    public static bool TryExtractAndStripSensitiveKeys(
        string connectionString,
        out List<(string Key, string Value)> extractedSecrets,
        out string sanitizedConnectionString)
    {
        extractedSecrets = [];
        sanitizedConnectionString = connectionString;
        if (string.IsNullOrEmpty(connectionString))
        {
            return false;
        }

        var foundAny = false;
        var kept = new List<string>();
        foreach (var entry in SplitSegments(connectionString))
        {
            var trimmed = entry.Trim();
            if (trimmed.Length == 0)
            {
                continue;
            }

            if (TryParseSegment(trimmed, out var key, out var rawValue, out _) && IsSensitiveConnectionKey(key))
            {
                foundAny = true;
                var unquoted = UnquoteValue(rawValue);
                if (unquoted.Length > 0)
                {
                    extractedSecrets.Add((key, unquoted));
                }
                continue;
            }

            kept.Add(entry);
        }

        if (!foundAny)
        {
            return false;
        }

        if (kept.Count == 0)
        {
            sanitizedConnectionString = string.Empty;
        }
        else
        {
            var hadTrailingSemicolon = connectionString.TrimEnd().EndsWith(';');
            var joined = string.Join(';', kept);
            sanitizedConnectionString = hadTrailingSemicolon && !joined.EndsWith(';') ? joined + ";" : joined;
        }

        return true;
    }

    private static string NormalizeKeyAlphanumeric(string value)
    {
        var sb = new StringBuilder(value.Length);
        foreach (var ch in value)
        {
            if (char.IsLetterOrDigit(ch))
            {
                sb.Append(char.ToLowerInvariant(ch));
            }
        }
        return sb.ToString();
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
    // SSIS stores HTTP credentials separately from the plain URL.
    public string? HttpServerUserName { get; set; }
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
        // Strip ConnectionString attribute and any sensitive attributes on nested elements.
        foreach (var descendant in element.DescendantsAndSelf())
        {
            var connStrAttr = descendant.Attribute(SsisNamespaces.Dts + "ConnectionString")
                ?? descendant.Attribute("ConnectionString");
            if (connStrAttr is not null)
            {
                connStrAttr.Value = ConnectionStringSanitizer.StripSensitiveKeys(connStrAttr.Value);
            }

            var sensitiveAttrs = descendant.Attributes()
                .Where(a => !a.IsNamespaceDeclaration
                    && !a.Name.LocalName.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase)
                    && ConnectionStringSanitizer.IsSensitivePropertyName(a.Name.LocalName))
                .ToList();
            foreach (var attr in sensitiveAttrs)
            {
                attr.Remove();
            }
        }

        // Remove <DTS:Password>, <DTS:ServerPassword>, <DTS:ProxyPassword>, <DTS:FtpPassword>, <DTS:SmtpPassword>,
        // <SSIS:Password>, <EncryptedData>, and any element explicitly marked sensitive/encrypted.
        var toRemove = element.Descendants()
            .Where(IsSensitiveElement)
            .ToList();

        foreach (var node in toRemove)
        {
            if (node.Parent is not null)
            {
                node.Remove();
            }
        }
    }

    internal static bool IsSensitiveElement(XElement element) =>
        element.Name == SsisNamespaces.Dts + "Password"
        || element.Name == SsisNamespaces.Dts + "ServerPassword"
        || element.Name == SsisNamespaces.Dts + "ProxyPassword"
        || element.Name == SsisNamespaces.Dts + "FtpPassword"
        || element.Name == SsisNamespaces.Dts + "SmtpPassword"
        || element.Name == SsisNamespaces.Ssis + "Password"
        || element.Name == SsisNamespaces.Ssis + "ServerPassword"
        || element.Name == SsisNamespaces.Ssis + "ProxyPassword"
        || element.Name == SsisNamespaces.Ssis + "FtpPassword"
        || element.Name == SsisNamespaces.Ssis + "SmtpPassword"
        || element.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
        || IsSensitiveMarked(element);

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

    public static ConnectionManagerDocument Parse(XDocument document)
    {
        ArgumentNullException.ThrowIfNull(document);
        return ParseElement(document.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document."));
    }

    public static string Write(ConnectionManagerDocument document, bool stripSensitive = false) =>
        Write(document, stripSensitive, executionConnectionString: null);

    internal static string Write(ConnectionManagerDocument document, bool stripSensitive, string? executionConnectionString)
    {
        ArgumentNullException.ThrowIfNull(document);
        var element = ToElement(document, includeNamespaceDeclaration: true, stripSensitive, executionConnectionString);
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
                if (conn.CreationName.Equals("SMTP", StringComparison.OrdinalIgnoreCase)
                    && cloned.Element("SmtpConnectionManager") is { } smtp)
                {
                    conn.ConnectionString = smtp.Attribute("ConnectionString")?.Value;
                    continue;
                }

                var inner = cloned.Element(SsisNamespaces.Dts + "ConnectionManager");
                if (inner is not null)
                {
                    conn.ConnectionString = inner.Attribute(SsisNamespaces.Dts + "ConnectionString")?.Value;
                    conn.RetainSameConnection = ParseBool(inner.Attribute(SsisNamespaces.Dts + "RetainSameConnection")?.Value);
                    if (conn.CreationName.Equals("HTTP", StringComparison.OrdinalIgnoreCase)
                        && inner.Element(SsisNamespaces.Dts + "HttpConnection") is { } http)
                    {
                        conn.ConnectionString ??= http.Attribute(SsisNamespaces.Dts + "ServerURL")?.Value;
                        conn.HttpServerUserName = http.Attribute(SsisNamespaces.Dts + "ServerUserName")?.Value;
                    }
                }
            }
            else
            {
                conn.UnknownElements.Add(new XElement(child));
            }
        }

        return conn;
    }

    internal static XElement ToElement(ConnectionManagerDocument document, bool includeNamespaceDeclaration,
        bool stripSensitive, string? executionConnectionString = null)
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

        var dts = SsisNamespaces.Dts;
        var objectData = document.RawObjectData is null ? null : new XElement(document.RawObjectData);
        var connectionString = document.ConnectionString;
        if (stripSensitive && connectionString is not null)
            connectionString = ConnectionStringSanitizer.StripSensitiveKeys(connectionString);
        if (objectData is null && (connectionString is not null || document.RetainSameConnection))
            objectData = new XElement(dts + "ObjectData", new XElement(dts + "ConnectionManager"));

        if (objectData is not null)
        {
            var inner = objectData.Element(dts + "ConnectionManager");
            if (document.CreationName.Equals("SMTP", StringComparison.OrdinalIgnoreCase))
            {
                // SMTP uses neither the generic ConnectionManager element nor its
                // namespace. Repair older Varia files and preserve native options.
                var smtp = objectData.Element("SmtpConnectionManager") ?? inner;
                if (smtp is not null)
                {
                    smtp.Name = "SmtpConnectionManager";
                    smtp.SetAttributeValue(dts + "ConnectionString", null);
                    smtp.SetAttributeValue(dts + "RetainSameConnection", null);
                    smtp.SetAttributeValue("ConnectionString", connectionString);
                }
            }
            else if (inner is not null)
            {
                inner.SetAttributeValue(dts + "ConnectionString", connectionString);
                inner.SetAttributeValue(dts + "RetainSameConnection", document.RetainSameConnection ? "True" : null);
                if (document.CreationName.Equals("HTTP", StringComparison.OrdinalIgnoreCase) && connectionString is not null)
                {
                    var http = inner.Element(dts + "HttpConnection");
                    if (http is null)
                    {
                        http = new XElement(dts + "HttpConnection");
                        inner.Add(http);
                    }
                    http.SetAttributeValue(dts + "ServerURL", connectionString);
                    var name = document.HttpServerUserName;
                    if (name is not null && name != http.Attribute(dts + "ServerUserName")?.Value)
                    {
                        http.SetAttributeValue(dts + "ServerUserName", name.Length == 0 ? null : name);
                        http.SetAttributeValue(dts + "UseServerCredentials", name.Length == 0 ? "False" : "True");
                    }
                }
            }
        }

        if (objectData is not null)
        {
            if (stripSensitive)
            {
                ConnectionManagerDocument.StripSensitiveFromElement(objectData);
            }
            // A live snapshot can restore just this connection after the normal ServerStorage
            // scrub. Leave all other sensitive nodes, attributes and parameters stripped.
            if (executionConnectionString is not null)
            {
                objectData.Element(SsisNamespaces.Dts + "ConnectionManager")?
                    .SetAttributeValue(SsisNamespaces.Dts + "ConnectionString", executionConnectionString);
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

    private static bool ParseBool(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var trimmed = value.Trim();
        return trimmed.Equals("True", StringComparison.OrdinalIgnoreCase) || trimmed is "1" or "-1";
    }
}
