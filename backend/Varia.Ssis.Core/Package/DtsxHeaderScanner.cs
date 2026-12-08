using System.Text;
using System.Xml;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;

namespace Varia.Ssis.Core;

/// <summary>
/// Lightweight package metadata extracted in a single streaming <see cref="XmlReader"/> pass without
/// materializing full <see cref="XDocument"/> DOMs or <see cref="DtsxDataFlowPipeline"/> models.
/// </summary>
public sealed record DtsxPackageHeaderSummary(
    string? DtsId,
    SsisProtectionLevel ProtectionLevel,
    int ExecutableCount,
    bool IsRootEncrypted,
    bool HasEncryptedXml,
    IReadOnlyList<ConnectionManagerDocument> ConnectionManagers,
    bool HasEncryptedConnectionManager,
    bool NeedsFullPackageDecryptForConnections,
    bool PasswordVerified = false);

/// <summary>
/// Options controlling single-pass streaming <c>.dtsx</c> header inspection.
/// </summary>
public readonly record struct DtsxHeaderScanOptions(
    bool ExtractConnections = false,
    int MaxConnections = 256,
    bool ScanNestedEncryption = false,
    bool VerifyEncryptedElements = false,
    string? Password = null,
    ISsisPasswordCrypto? Crypto = null,
    SsisXmlLimits? Limits = null);

/// <summary>
/// Hardened single-pass streaming scanner for <c>.dtsx</c> package headers and package-scoped connection managers.
/// Shares <see cref="SsisXml"/>'s DTD/entity prohibition, character ceiling, and depth bounds while skipping
/// large <c>&lt;pipeline&gt;</c> data flows and <c>&lt;DTS:DesignTimeProperties&gt;</c> subtrees.
/// </summary>
public static class DtsxHeaderScanner
{
    private static readonly string DtsNs = SsisNamespaces.Dts.NamespaceName;

    public static DtsxPackageHeaderSummary ScanFileFromCanonicalRoot(
        string canonicalRoot,
        string candidatePath,
        DtsxHeaderScanOptions options = default,
        CancellationToken cancellationToken = default,
        bool canonicalizeRegularSegments = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var resolved = SsisPathGuard.ResolveContainedFromCanonicalRoot(
            canonicalRoot,
            candidatePath,
            allowRoot: false,
            canonicalizeRegularSegments: canonicalizeRegularSegments);
        return ScanResolvedFile(resolved, options, cancellationToken);
    }

    public static DtsxPackageHeaderSummary ScanResolvedFile(
        string resolvedPath,
        DtsxHeaderScanOptions options = default,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var limits = SsisXml.ValidateLimits(options.Limits);
        using var stream = SsisXml.OpenRegularXmlFile(resolvedPath, limits);
        using var textReader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, bufferSize: 64 * 1024, leaveOpen: true);
        return ScanTextReader(textReader, limits, options, cancellationToken);
    }

    public static DtsxPackageHeaderSummary ScanXml(
        string xml,
        DtsxHeaderScanOptions options = default,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(xml);
        cancellationToken.ThrowIfCancellationRequested();
        var limits = SsisXml.ValidateLimits(options.Limits);
        if (xml.Length > limits.MaxCharacters)
        {
            throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, $"XML document exceeds the maximum length of {limits.MaxCharacters} characters.");
        }

        using var stringReader = new StringReader(xml);
        return ScanTextReader(stringReader, limits, options, cancellationToken);
    }

    private static DtsxPackageHeaderSummary ScanTextReader(
        TextReader textReader,
        SsisXmlLimits limits,
        DtsxHeaderScanOptions options,
        CancellationToken cancellationToken)
    {
        DtsxPackageHeaderSummary? result = null;
        SsisXml.ReadWithHardenedXmlReader(
            textReader,
            limits,
            reader => result = ReadPackageHeader(reader, options, cancellationToken),
            ignoreWhitespace: true,
            ignoreComments: true);
        return result ?? new DtsxPackageHeaderSummary(
            null,
            SsisProtectionLevel.EncryptSensitiveWithUserKey,
            0,
            false,
            false,
            [],
            false,
            false);
    }

    private static DtsxPackageHeaderSummary ReadPackageHeader(
        XmlReader reader,
        DtsxHeaderScanOptions options,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (reader.MoveToContent() != XmlNodeType.Element)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtsx package must be <DTS:Executable>.");
        }

        var rootIsEncrypted = IsCurrentElementEncrypted(reader);
        if (rootIsEncrypted)
        {
            // Drain the entire XML stream so DepthBoundedXmlReader & BoundedXmlTextReader
            // enforce well-formedness, MaxDepth, MaxCharacters, and entity prohibition.
            reader.Skip();
            while (!reader.EOF && reader.Read())
            {
                cancellationToken.ThrowIfCancellationRequested();
            }

            return new DtsxPackageHeaderSummary(
                null,
                SsisProtectionLevel.EncryptAllWithPassword,
                0,
                IsRootEncrypted: true,
                HasEncryptedXml: true,
                ConnectionManagers: [],
                HasEncryptedConnectionManager: options.ExtractConnections,
                NeedsFullPackageDecryptForConnections: options.ExtractConnections,
                PasswordVerified: false);
        }

        if (!string.Equals(reader.LocalName, "Executable", StringComparison.Ordinal)
            || !string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtsx package must be <DTS:Executable>.");
        }

        string? dtsId = null;
        var hasExplicitProtectionLevel = false;
        var protectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey;
        if (reader.MoveToFirstAttribute())
        {
            do
            {
                if (string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal))
                {
                    if (string.Equals(reader.LocalName, "DTSID", StringComparison.Ordinal))
                    {
                        if (!string.IsNullOrWhiteSpace(reader.Value))
                        {
                            dtsId = reader.Value;
                        }
                    }
                    else if (string.Equals(reader.LocalName, "ProtectionLevel", StringComparison.Ordinal))
                    {
                        if (SsisEnumParsing.TryParseProtectionLevel(reader.Value, out var parsedProt))
                        {
                            protectionLevel = parsedProt;
                            hasExplicitProtectionLevel = true;
                        }
                    }
                }
            }
            while (reader.MoveToNextAttribute());

            reader.MoveToElement();
        }

        if (reader.IsEmptyElement)
        {
            while (!reader.EOF && reader.Read())
            {
                cancellationToken.ThrowIfCancellationRequested();
            }
            return new DtsxPackageHeaderSummary(dtsId, protectionLevel, 0, false, false, [], false, false, false);
        }

        var verifyProvider = options.VerifyEncryptedElements && !string.IsNullOrEmpty(options.Password)
            ? (options.Crypto ?? SsisPasswordCrypto.Default) as SsisPasswordCryptoProvider
            : null;
        var verifyAll = verifyProvider is not null;

        // Scan nested elements for encryption markers if explicitly requested, verifying, OR if the package declares a sensitive/encrypted protection level.
        var scanNestedEncryption = options.ScanNestedEncryption
            || options.VerifyEncryptedElements
            || protectionLevel is not (SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage);

        var execCount = 0;
        var hasEncryptedXml = false;
        var hasEncryptedConnection = false;
        var needsFullDecryptForConnections = false;
        var passwordVerified = false;
        List<ConnectionManagerDocument>? connections = options.ExtractConnections ? [] : null;
        var maxConnections = options.MaxConnections > 0 ? options.MaxConnections : 256;

        var rootDepth = reader.Depth;
        if (!reader.Read())
        {
            return new DtsxPackageHeaderSummary(dtsId, protectionLevel, 0, false, false, connections ?? [], false, false, false);
        }

        while (!reader.EOF && reader.Depth > rootDepth)
        {
            cancellationToken.ThrowIfCancellationRequested();

            if (reader.NodeType != XmlNodeType.Element)
            {
                if (!reader.Read()) break;
                continue;
            }

            if (reader.Depth != rootDepth + 1)
            {
                if (!reader.Read()) break;
                continue;
            }

            var isDts = string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal);
            var local = reader.LocalName;

            if (isDts && string.Equals(local, "Executables", StringComparison.Ordinal))
            {
                if (reader.IsEmptyElement)
                {
                    if (!reader.Read()) break;
                    continue;
                }

                var execsDepth = reader.Depth;
                if (!reader.Read()) break;
                while (!reader.EOF && reader.Depth > execsDepth)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (reader.NodeType != XmlNodeType.Element)
                    {
                        if (!reader.Read()) break;
                        continue;
                    }

                    if (reader.Depth == execsDepth + 1
                        && string.Equals(reader.LocalName, "Executable", StringComparison.Ordinal)
                        && string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal))
                    {
                        execCount++;
                        if (scanNestedEncryption && (!hasEncryptedXml || verifyAll))
                        {
                            var found = ScanCurrentSubtreeForEncryption(
                                reader,
                                verifyProvider,
                                options.Password,
                                hasExplicitProtectionLevel,
                                protectionLevel,
                                cancellationToken);
                            if (found)
                            {
                                hasEncryptedXml = true;
                                if (verifyAll) passwordVerified = true;
                            }
                        }
                        else
                        {
                            reader.Skip();
                        }
                    }
                    else
                    {
                        if (scanNestedEncryption && (!hasEncryptedXml || verifyAll))
                        {
                            var found = ScanCurrentSubtreeForEncryption(
                                reader,
                                verifyProvider,
                                options.Password,
                                hasExplicitProtectionLevel,
                                protectionLevel,
                                cancellationToken);
                            if (found)
                            {
                                hasEncryptedXml = true;
                                if (verifyAll) passwordVerified = true;
                            }
                        }
                        else
                        {
                            reader.Skip();
                        }
                    }
                }
            }
            else if (isDts && string.Equals(local, "ConnectionManagers", StringComparison.Ordinal))
            {
                if (reader.IsEmptyElement)
                {
                    if (!reader.Read()) break;
                    continue;
                }

                var cmsDepth = reader.Depth;
                if (!reader.Read()) break;
                while (!reader.EOF && reader.Depth > cmsDepth)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (reader.NodeType != XmlNodeType.Element)
                    {
                        if (!reader.Read()) break;
                        continue;
                    }

                    if (reader.Depth == cmsDepth + 1
                        && string.Equals(reader.LocalName, "ConnectionManager", StringComparison.Ordinal)
                        && string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal))
                    {
                        if (options.ExtractConnections)
                        {
                            // ReadFrom advances reader past the </DTS:ConnectionManager> end element.
                            if (XNode.ReadFrom(reader) is XElement cmEl)
                            {
                                var cmEncrypted = HasEncryptionMarkerInTree(cmEl);
                                if (cmEncrypted)
                                {
                                    hasEncryptedXml = true;
                                    hasEncryptedConnection = true;
                                }

                                if (connections!.Count < maxConnections)
                                {
                                    if (cmEncrypted)
                                    {
                                        if (!string.IsNullOrEmpty(options.Password))
                                        {
                                            if ((options.Crypto ?? SsisPasswordCrypto.Default) is SsisPasswordCryptoProvider provider)
                                            {
                                                var cmXml = SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(cmEl));
                                                var decryptedCmXml = provider.DecryptConnectionManagerXml(cmXml, options.Password.AsSpan());
                                                connections.Add(ConnectionManagerSerializer.Parse(decryptedCmXml));
                                                passwordVerified = true;
                                            }
                                            else
                                            {
                                                needsFullDecryptForConnections = true;
                                            }
                                        }
                                    }
                                    else
                                    {
                                        connections.Add(ConnectionManagerSerializer.ParseElement(cmEl));
                                    }
                                }
                                else if (cmEncrypted && verifyAll)
                                {
                                    verifyProvider!.VerifyEncryptedSubtree(cmEl, options.Password.AsSpan(), hasExplicitProtectionLevel, protectionLevel);
                                    passwordVerified = true;
                                }
                            }
                        }
                        else if (!hasEncryptedXml || verifyAll)
                        {
                            var found = ScanCurrentSubtreeForEncryption(
                                reader,
                                verifyProvider,
                                options.Password,
                                hasExplicitProtectionLevel,
                                protectionLevel,
                                cancellationToken);
                            if (found)
                            {
                                hasEncryptedXml = true;
                                if (verifyAll) passwordVerified = true;
                            }
                        }
                        else
                        {
                            reader.Skip();
                        }
                    }
                    else
                    {
                        if (!hasEncryptedXml || verifyAll)
                        {
                            var found = ScanCurrentSubtreeForEncryption(
                                reader,
                                verifyProvider,
                                options.Password,
                                hasExplicitProtectionLevel,
                                protectionLevel,
                                cancellationToken);
                            if (found)
                            {
                                hasEncryptedXml = true;
                                if (verifyAll) passwordVerified = true;
                            }
                        }
                        else
                        {
                            reader.Skip();
                        }
                    }
                }
            }
            else if (isDts && string.Equals(local, "DesignTimeProperties", StringComparison.Ordinal))
            {
                // Visual Studio layout CDATA never contains executables, connections, or encrypted payloads.
                reader.Skip();
            }
            else if (IsCurrentElementEncrypted(reader))
            {
                hasEncryptedXml = true;
                if (verifyAll)
                {
                    if (XNode.ReadFrom(reader) is XElement encEl)
                    {
                        verifyProvider!.VerifyEncryptedSubtree(encEl, options.Password.AsSpan(), hasExplicitProtectionLevel, protectionLevel);
                        passwordVerified = true;
                    }
                }
                else
                {
                    reader.Skip();
                }
            }
            else if ((!hasEncryptedXml || verifyAll) && (scanNestedEncryption || (isDts && (string.Equals(local, "Variables", StringComparison.Ordinal) || string.Equals(local, "PackageParameters", StringComparison.Ordinal)))))
            {
                var found = ScanCurrentSubtreeForEncryption(
                    reader,
                    verifyProvider,
                    options.Password,
                    hasExplicitProtectionLevel,
                    protectionLevel,
                    cancellationToken);
                if (found)
                {
                    hasEncryptedXml = true;
                    if (verifyAll) passwordVerified = true;
                }
            }
            else
            {
                reader.Skip();
            }
        }

        // Drain any remaining trailing nodes/whitespace so well-formedness & limits hold to EOF.
        while (!reader.EOF && reader.Read())
        {
            cancellationToken.ThrowIfCancellationRequested();
        }

        return new DtsxPackageHeaderSummary(
            dtsId,
            protectionLevel,
            execCount,
            IsRootEncrypted: false,
            HasEncryptedXml: hasEncryptedXml,
            ConnectionManagers: connections ?? [],
            HasEncryptedConnectionManager: hasEncryptedConnection,
            NeedsFullPackageDecryptForConnections: needsFullDecryptForConnections,
            PasswordVerified: passwordVerified);
    }

    /// <summary>
    /// Streams through the current element's subtree checking for encryption markers (<c>EncryptedData</c> or
    /// <c>Salt</c>+<c>IV</c> attributes) while skipping <c>&lt;DTS:DesignTimeProperties&gt;</c> layout CDATA.
    /// When <paramref name="verifyProvider"/> is supplied, verifies EVERY encrypted element encountered in the
    /// subtree via <see cref="SsisPasswordCryptoProvider.VerifyEncryptedSubtree"/> without allocating a full DOM.
    /// Leaves <paramref name="reader"/> positioned at the node immediately after the subtree (identical to <see cref="XmlReader.Skip"/>).
    /// </summary>
    private static bool ScanCurrentSubtreeForEncryption(
        XmlReader reader,
        SsisPasswordCryptoProvider? verifyProvider,
        string? password,
        bool hasExplicitProtectionLevel,
        SsisProtectionLevel protectionLevel,
        CancellationToken cancellationToken)
    {
        if (string.Equals(reader.LocalName, "DesignTimeProperties", StringComparison.Ordinal)
            && string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal))
        {
            reader.Skip();
            return false;
        }

        if (IsCurrentElementEncrypted(reader))
        {
            if (verifyProvider is not null && !string.IsNullOrEmpty(password))
            {
                if (XNode.ReadFrom(reader) is XElement encEl)
                {
                    verifyProvider.VerifyEncryptedSubtree(encEl, password.AsSpan(), hasExplicitProtectionLevel, protectionLevel);
                }
            }
            else
            {
                reader.Skip();
            }
            return true;
        }

        if (reader.IsEmptyElement)
        {
            reader.Read();
            return false;
        }

        var foundAny = false;
        var startDepth = reader.Depth;
        if (!reader.Read()) return false;

        while (!reader.EOF && reader.Depth > startDepth)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (reader.NodeType == XmlNodeType.Element)
            {
                if (string.Equals(reader.LocalName, "DesignTimeProperties", StringComparison.Ordinal)
                    && string.Equals(reader.NamespaceURI, DtsNs, StringComparison.Ordinal))
                {
                    reader.Skip();
                    continue;
                }

                if (IsCurrentElementEncrypted(reader))
                {
                    foundAny = true;
                    if (verifyProvider is not null && !string.IsNullOrEmpty(password))
                    {
                        // ReadFrom consumes the encrypted element and positions reader at the next sibling/end node.
                        if (XNode.ReadFrom(reader) is XElement encEl)
                        {
                            verifyProvider.VerifyEncryptedSubtree(encEl, password.AsSpan(), hasExplicitProtectionLevel, protectionLevel);
                        }
                        continue;
                    }

                    // Detection-only mode: skip remaining content up to and including the matching end element at startDepth.
                    while (!reader.EOF && reader.Depth > startDepth)
                    {
                        reader.Skip();
                    }
                    if (!reader.EOF && reader.NodeType == XmlNodeType.EndElement && reader.Depth == startDepth)
                    {
                        reader.Read();
                    }
                    return true;
                }
            }
            if (!reader.Read()) return foundAny;
        }

        if (!reader.EOF && reader.NodeType == XmlNodeType.EndElement && reader.Depth == startDepth)
        {
            reader.Read();
        }
        return foundAny;
    }

    private static bool IsCurrentElementEncrypted(XmlReader reader)
    {
        if (string.Equals(reader.LocalName, "EncryptedData", StringComparison.Ordinal))
        {
            return true;
        }

        if (!reader.HasAttributes)
        {
            return false;
        }

        var hasSalt = false;
        var hasIv = false;
        if (reader.MoveToFirstAttribute())
        {
            do
            {
                if (string.Equals(reader.LocalName, "Salt", StringComparison.Ordinal)) hasSalt = true;
                else if (string.Equals(reader.LocalName, "IV", StringComparison.Ordinal)) hasIv = true;
                if (hasSalt && hasIv)
                {
                    reader.MoveToElement();
                    return true;
                }
            }
            while (reader.MoveToNextAttribute());

            reader.MoveToElement();
        }
        return false;
    }

    internal static bool HasEncryptionMarkerInTree(XElement root)
    {
        foreach (var el in root.DescendantsAndSelf())
        {
            if (el.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal))
            {
                return true;
            }

            var hasSalt = false;
            var hasIv = false;
            foreach (var attr in el.Attributes())
            {
                if (attr.Name.LocalName.Equals("Salt", StringComparison.Ordinal)) hasSalt = true;
                else if (attr.Name.LocalName.Equals("IV", StringComparison.Ordinal)) hasIv = true;
                if (hasSalt && hasIv) return true;
            }
        }
        return false;
    }
}
