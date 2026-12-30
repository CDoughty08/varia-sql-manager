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
    public const long LargePackageMaxCharacters = 64L * 1024 * 1024;
    public const int DefaultMaxDepth = 256;
    public const long DefaultMaxCharactersFromEntities = 1;

    public static SsisXmlLimits Default { get; } = new();
    public static SsisXmlLimits LargePackage { get; } = new(MaxCharacters: LargePackageMaxCharacters);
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
        return LoadResolvedFile(resolved, limits);
    }

    public static XDocument LoadFileFromCanonicalRoot(
        string canonicalRoot,
        string candidatePath,
        SsisXmlLimits? limits = null,
        bool canonicalizeRegularSegments = true)
    {
        var resolved = SsisPathGuard.ResolveContainedFromCanonicalRoot(
            canonicalRoot,
            candidatePath,
            allowRoot: false,
            canonicalizeRegularSegments: canonicalizeRegularSegments);
        return LoadResolvedFile(resolved, limits);
    }

    internal static XDocument LoadResolvedFile(string resolved, SsisXmlLimits? limits = null)
    {
        var effective = ValidateLimits(limits);
        using var stream = OpenRegularXmlFile(resolved, effective);
        return Load(stream, effective);
    }

    internal static FileStream OpenRegularXmlFile(string resolved, SsisXmlLimits effective)
    {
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

        return SsisAtomicFile.OpenReadShared(resolved, 65536, FileOptions.SequentialScan);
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

    internal static SsisXmlLimits ValidateLimits(SsisXmlLimits? limits)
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

    internal static void ReadWithHardenedXmlReader(
        TextReader textReader,
        SsisXmlLimits limits,
        Action<XmlReader> consume,
        bool ignoreWhitespace = false,
        bool ignoreComments = false)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = limits.MaxCharacters,
            MaxCharactersFromEntities = limits.MaxCharactersFromEntities,
            CheckCharacters = true,
            IgnoreComments = ignoreComments,
            IgnoreProcessingInstructions = ignoreComments,
            IgnoreWhitespace = ignoreWhitespace,
            CloseInput = false,
        };

        try
        {
            using var boundedText = new BoundedXmlTextReader(textReader, limits.MaxCharacters);
            using var inner = XmlReader.Create(boundedText, settings);
            using var bounded = new DepthBoundedXmlReader(inner, limits.MaxDepth);
            consume(bounded);
        }
        catch (SsisCoreException)
        {
            throw;
        }
        catch (XmlException error)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidXml, "XML document is malformed: " + error.Message, error);
        }
    }

    private static XDocument LoadCore(TextReader textReader, SsisXmlLimits limits)
    {
        XDocument? loaded = null;
        ReadWithHardenedXmlReader(
            textReader,
            limits,
            reader => loaded = XDocument.Load(reader, LoadOptions.None));
        return loaded!;
    }

    private sealed class Utf8StringWriter(StringBuilder builder) : StringWriter(builder)
    {
        public override Encoding Encoding => new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
    }

    /// <summary>
    /// Locale-independent character-count guard and lexical DTD/entity scanner that wraps any <see cref="TextReader"/>
    /// before it reaches <see cref="XmlReader"/> (which also enforces <see cref="DtdProcessing.Prohibit"/> and
    /// <see cref="XmlReaderSettings.XmlResolver"/> = null).
    /// </summary>
    private sealed class BoundedXmlTextReader(TextReader inner, long maxCharacters) : TextReader
    {
        private const int RingMask = 15;
        private long _charsRead;
        private int _scanState; // 0=normal, 1=in comment, 2=in cdata, 3=in processing instruction
        private readonly char[] _ring = new char[16];
        private int _ringPos;
        private int _ringCount;
        private bool _inEntityRef;
        private bool _entityOverflow;
        private readonly char[] _entityChars = new char[64];
        private int _entityLen;
        private bool _inPotentialTag;
        private int _charsSinceLt;

        public override int Peek() => inner.Peek();

        public override int Read()
        {
            var ch = inner.Read();
            if (ch < 0)
            {
                return -1;
            }
            AccountAndScan((char)ch);
            return ch;
        }

        public override int Read(char[] buffer, int index, int count)
        {
            var read = inner.Read(buffer, index, count);
            if (read > 0)
            {
                AccountAndScanSpan(buffer.AsSpan(index, read));
            }
            return read;
        }

        public override int Read(Span<char> buffer)
        {
            var read = inner.Read(buffer);
            if (read > 0)
            {
                AccountAndScanSpan(buffer[..read]);
            }
            return read;
        }

        private void AccountAndScanSpan(ReadOnlySpan<char> span)
        {
            if (span.Length > maxCharacters - _charsRead)
            {
                throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"XML document exceeds the maximum length of {maxCharacters} characters.");
            }

            var i = 0;
            while (i < span.Length)
            {
                if (_scanState == 0 && !_inEntityRef && !_inPotentialTag)
                {
                    var next = span[i..].IndexOfAny('<', '&');
                    if (next < 0)
                    {
                        _charsRead += span.Length - i;
                        _ringCount = 0;
                        return;
                    }
                    if (next > 0)
                    {
                        _charsRead += next;
                        _ringCount = 0;
                        i += next;
                    }
                }
                else if (_scanState != 0)
                {
                    // Inside comment / CDATA / PI: fast-skip to '>' (only '>' can terminate -->, ]]>, ?>).
                    var gt = span[i..].IndexOf('>');
                    if (gt < 0)
                    {
                        var remaining = span.Length - i;
                        _charsRead += remaining;
                        // Keep the last 2 chars in the ring buffer in case '--' / ']]' / '?' straddles chunk boundary.
                        var tailStart = Math.Max(i, span.Length - 2);
                        for (var k = tailStart; k < span.Length; k++)
                        {
                            _ring[_ringPos] = span[k];
                            _ringPos = (_ringPos + 1) & RingMask;
                            if (_ringCount < 16) _ringCount++;
                        }
                        return;
                    }
                    if (gt > 2)
                    {
                        var skip = gt - 2;
                        _charsRead += skip;
                        i += skip;
                    }
                }

                AccountAndScan(span[i++]);
            }
        }

        private void AccountAndScan(char ch)
        {
            if (++_charsRead > maxCharacters)
            {
                throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"XML document exceeds the maximum length of {maxCharacters} characters.");
            }

            _ring[_ringPos] = ch;
            _ringPos = (_ringPos + 1) & RingMask;
            if (_ringCount < 16)
            {
                _ringCount++;
            }

            if (_scanState != 0)
            {
                if (ch == '>')
                {
                    if ((_scanState == 1 && EndsWith("-->"))
                        || (_scanState == 2 && EndsWith("]]>"))
                        || (_scanState == 3 && EndsWith("?>")))
                    {
                        _scanState = 0;
                        _ringCount = 0;
                        _inPotentialTag = false;
                    }
                }
                return;
            }

            if (ch == '<')
            {
                _inPotentialTag = true;
                _charsSinceLt = 0;
            }
            else if (_inPotentialTag && ++_charsSinceLt >= 9)
            {
                _inPotentialTag = false;
            }

            switch (ch)
            {
                case '-':
                    if (EndsWith("<!--"))
                    {
                        _scanState = 1;
                        _inEntityRef = false;
                        _entityOverflow = false;
                        _ringCount = 0;
                        return;
                    }
                    break;
                case '[':
                    if (EndsWith("<![CDATA["))
                    {
                        _scanState = 2;
                        _inEntityRef = false;
                        _entityOverflow = false;
                        _ringCount = 0;
                        return;
                    }
                    break;
                case '?':
                    if (EndsWith("<?"))
                    {
                        _scanState = 3;
                        _inEntityRef = false;
                        _entityOverflow = false;
                        _ringCount = 0;
                        return;
                    }
                    break;
                case 'E':
                case 'e':
                    if (EndsWithIgnoreCase("<!DOCTYPE"))
                    {
                        throw new SsisCoreException(SsisErrorCodes.XmlSecurityViolation, "XML document contains prohibited DTD or entity constructs.");
                    }
                    break;
                case 'Y':
                case 'y':
                    if (EndsWithIgnoreCase("<!ENTITY"))
                    {
                        throw new SsisCoreException(SsisErrorCodes.XmlSecurityViolation, "XML document contains prohibited DTD or entity constructs.");
                    }
                    break;
            }

            if (ch == '&')
            {
                _inEntityRef = true;
                _entityOverflow = false;
                _entityLen = 0;
            }
            else if (_inEntityRef)
            {
                if (ch == ';')
                {
                    _inEntityRef = false;
                    var overflowed = _entityOverflow;
                    _entityOverflow = false;
                    if (overflowed || !IsAllowedEntityName(_entityChars.AsSpan(0, _entityLen)))
                    {
                        throw new SsisCoreException(SsisErrorCodes.XmlSecurityViolation, "XML document contains prohibited entity reference.");
                    }
                }
                else if (ch == '<' || char.IsWhiteSpace(ch))
                {
                    _inEntityRef = false;
                    _entityOverflow = false;
                }
                else if (_entityLen < _entityChars.Length)
                {
                    _entityChars[_entityLen++] = ch;
                }
                else
                {
                    _entityOverflow = true;
                }
            }
        }

        private bool EndsWith(string token)
        {
            if (_ringCount < token.Length) return false;
            var start = (_ringPos - token.Length) & RingMask;
            for (var i = 0; i < token.Length; i++)
            {
                if (_ring[(start + i) & RingMask] != token[i]) return false;
            }
            return true;
        }

        private bool EndsWithIgnoreCase(string token)
        {
            if (_ringCount < token.Length) return false;
            var start = (_ringPos - token.Length) & RingMask;
            for (var i = 0; i < token.Length; i++)
            {
                var c = _ring[(start + i) & RingMask];
                var t = token[i];
                if (c != t && char.ToUpperInvariant(c) != t) return false;
            }
            return true;
        }

        private static bool IsAllowedEntityName(ReadOnlySpan<char> name)
        {
            if (name.Length == 0) return true;
            if (name[0] == '#') return true; // numeric character reference
            return name.SequenceEqual("lt")
                || name.SequenceEqual("gt")
                || name.SequenceEqual("amp")
                || name.SequenceEqual("apos")
                || name.SequenceEqual("quot");
        }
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
