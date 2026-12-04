using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed record SsisXmlLimits(
    long MaxCharacters = SsisXmlLimits.DefaultMaxCharacters,
    int MaxDepth = SsisXmlLimits.DefaultMaxDepth,
    long MaxCharactersFromEntities = SsisXmlLimits.DefaultMaxCharactersFromEntities)
{
    public const long DefaultMaxCharacters = 32L * 1024 * 1024;
    public const int DefaultMaxDepth = 128;
    public const long DefaultMaxCharactersFromEntities = 1;

    public static SsisXmlLimits Default { get; } = new();
}

/// <summary>
/// Hardened XML loader and canonical deterministic LF writer shared by all SSIS XML parsers.
/// Prohibits DTDs and external entity resolution, and bounds total characters, entity expansion, and element depth.
/// </summary>
public static class SsisXml
{
    public static XDocument Parse(string xml, SsisXmlLimits? limits = null)
    {
        ArgumentNullException.ThrowIfNull(xml);
        var effective = ValidateLimits(limits);
        if (xml.Length > effective.MaxCharacters)
        {
            throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"XML document exceeds the maximum length of {effective.MaxCharacters} characters.");
        }

        using var stringReader = new StringReader(xml);
        return LoadCore(stringReader, effective);
    }

    public static XDocument Load(Stream stream, SsisXmlLimits? limits = null)
    {
        ArgumentNullException.ThrowIfNull(stream);
        var effective = ValidateLimits(limits);
        using var streamReader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, bufferSize: 16 * 1024, leaveOpen: true);
        return LoadCore(streamReader, effective);
    }

    public static XDocument LoadFile(string rootPath, string candidatePath, SsisXmlLimits? limits = null)
    {
        var resolved = SsisPathGuard.ResolveContainedPath(rootPath, candidatePath);
        var effective = ValidateLimits(limits);
        var info = new FileInfo(resolved);
        if (!info.Exists)
        {
            throw new FileNotFoundException("SSIS XML file does not exist.", resolved);
        }

        if ((info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "SSIS XML target is not a regular file.");
        }

        // UTF-8/UTF-16 byte ceiling check before opening.
        var maxBytes = effective.MaxCharacters <= long.MaxValue / 4 ? effective.MaxCharacters * 4 : long.MaxValue;
        if (info.Length > maxBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"XML file exceeds the maximum allowed size ({effective.MaxCharacters} characters).");
        }

        using var stream = new FileStream(resolved, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Load(stream, effective);
    }

    public static string WriteCanonical(XDocument document, bool omitXmlDeclaration = false)
    {
        ArgumentNullException.ThrowIfNull(document);

        var builder = new StringBuilder(4096);
        var settings = new XmlWriterSettings
        {
            Encoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            Indent = true,
            IndentChars = "  ",
            NewLineChars = "\n",
            NewLineHandling = NewLineHandling.Replace,
            OmitXmlDeclaration = omitXmlDeclaration,
            CheckCharacters = true,
        };

        using (var stringWriter = new Utf8StringWriter(builder))
        using (var xmlWriter = XmlWriter.Create(stringWriter, settings))
        {
            document.WriteTo(xmlWriter);
        }

        var result = builder.ToString();
        if (!result.EndsWith('\n'))
        {
            result += "\n";
        }
        return result;
    }

    public static XDocument CreateCanonicalDocument(XElement root)
    {
        ArgumentNullException.ThrowIfNull(root);
        return new XDocument(new XDeclaration("1.0", "utf-8", null), root);
    }

    private static SsisXmlLimits ValidateLimits(SsisXmlLimits? limits)
    {
        var effective = limits ?? SsisXmlLimits.Default;
        if (effective.MaxCharacters <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limits), "MaxCharacters must be positive.");
        }
        if (effective.MaxDepth <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limits), "MaxDepth must be positive.");
        }
        if (effective.MaxCharactersFromEntities <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limits), "MaxCharactersFromEntities must be positive.");
        }
        return effective;
    }

    private static XDocument LoadCore(TextReader textReader, SsisXmlLimits limits)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = limits.MaxCharacters,
            MaxCharactersFromEntities = limits.MaxCharactersFromEntities,
            CheckCharacters = true,
            IgnoreComments = false,
            IgnoreProcessingInstructions = false,
            IgnoreWhitespace = false,
            CloseInput = false,
        };

        try
        {
            using var inner = XmlReader.Create(textReader, settings);
            using var bounded = new DepthBoundedXmlReader(inner, limits.MaxDepth);
            return XDocument.Load(bounded, LoadOptions.None);
        }
        catch (SsisCoreException)
        {
            throw;
        }
        catch (XmlException error)
        {
            var message = error.Message;
            if (message.Contains("DTD", StringComparison.OrdinalIgnoreCase)
                || message.Contains("entity", StringComparison.OrdinalIgnoreCase)
                || message.Contains("MaxCharactersFromEntities", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(SsisErrorCodes.XmlSecurityViolation, "XML document contains prohibited DTD or entity constructs.", error);
            }

            if (message.Contains("MaxCharactersInDocument", StringComparison.OrdinalIgnoreCase)
                || message.Contains("maximum number of characters", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"XML document exceeds the maximum length of {limits.MaxCharacters} characters.", error);
            }

            throw new SsisCoreException(SsisErrorCodes.InvalidXml, "XML document is malformed: " + message, error);
        }
    }

    private sealed class Utf8StringWriter(StringBuilder builder) : StringWriter(builder)
    {
        public override Encoding Encoding => new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
    }

    private sealed class DepthBoundedXmlReader(XmlReader inner, int maxDepth) : XmlReader
    {
        public override bool Read()
        {
            var moved = inner.Read();
            if (!moved)
            {
                return false;
            }

            if (inner.NodeType is XmlNodeType.DocumentType or XmlNodeType.Entity or XmlNodeType.EntityReference)
            {
                throw new SsisCoreException(SsisErrorCodes.XmlSecurityViolation, "XML document contains prohibited DTD or entity constructs.");
            }

            if (inner.Depth > maxDepth)
            {
                throw new SsisCoreException(SsisErrorCodes.XmlDepthExceeded, $"XML document exceeds the maximum nesting depth of {maxDepth}.");
            }

            return true;
        }

        public override int AttributeCount => inner.AttributeCount;
        public override string BaseURI => inner.BaseURI;
        public override int Depth => inner.Depth;
        public override bool EOF => inner.EOF;
        public override bool IsEmptyElement => inner.IsEmptyElement;
        public override string LocalName => inner.LocalName;
        public override XmlNameTable NameTable => inner.NameTable;
        public override string NamespaceURI => inner.NamespaceURI;
        public override XmlNodeType NodeType => inner.NodeType;
        public override string Prefix => inner.Prefix;
        public override ReadState ReadState => inner.ReadState;
        public override string Value => inner.Value;
        public override string GetAttribute(int i) => inner.GetAttribute(i);
        public override string? GetAttribute(string name) => inner.GetAttribute(name);
        public override string? GetAttribute(string name, string? namespaceURI) => inner.GetAttribute(name, namespaceURI);
        public override string? LookupNamespace(string prefix) => inner.LookupNamespace(prefix);
        public override bool MoveToAttribute(string name) => inner.MoveToAttribute(name);
        public override bool MoveToAttribute(string name, string? ns) => inner.MoveToAttribute(name, ns);
        public override bool MoveToElement() => inner.MoveToElement();
        public override bool MoveToFirstAttribute() => inner.MoveToFirstAttribute();
        public override bool MoveToNextAttribute() => inner.MoveToNextAttribute();
        public override bool ReadAttributeValue() => inner.ReadAttributeValue();
        public override void ResolveEntity() => throw new SsisCoreException(SsisErrorCodes.XmlSecurityViolation, "XML entity resolution is prohibited.");
    }
}
