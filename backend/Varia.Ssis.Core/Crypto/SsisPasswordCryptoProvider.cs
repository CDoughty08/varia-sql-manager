using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Crypto;

/// <summary>
/// Decrypted contents of an SSIS project deployment archive (<c>.ispac</c>).
/// </summary>
public sealed record SsisDecryptedIspac(
    string ManifestXml,
    string? ProjectParamsXml,
    IReadOnlyDictionary<string, string> ConnectionManagers,
    IReadOnlyDictionary<string, string> Packages);

/// <summary>
/// Pure cross-platform .NET 11 implementation of <see cref="ISsisPasswordCrypto"/> supporting SSIS
/// <see cref="SsisProtectionLevel.EncryptSensitiveWithPassword"/> and <see cref="SsisProtectionLevel.EncryptAllWithPassword"/>
/// with both AES-256-CBC and 3DES-CBC across standalone <c>.dtsx</c> packages and project-level
/// <c>Project.params</c>, <c>.conmgr</c>, <c>@Project.manifest</c>, <c>.dtproj</c>, and <c>.ispac</c> artifacts.
/// </summary>
public sealed class SsisPasswordCryptoProvider : ISsisPasswordCrypto
{
    private const int MaxIspacEntries = 512;
    public const long MaxIspacTotalUncompressedBytes = 256L * 1024 * 1024;
    public const long MaxIspacSingleEntryBytes = 256L * 1024 * 1024;
    public const int MaxCiphertextBytes = SsisCryptoPrimitives.MaxCiphertextBytes;
    private const string PasswordVerifierPlaintext = "SSIS";
    private const string IspacContentTypesXml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">" +
        "<Default Extension=\"dtsx\" ContentType=\"text/xml\" />" +
        "<Default Extension=\"conmgr\" ContentType=\"text/xml\" />" +
        "<Default Extension=\"params\" ContentType=\"text/xml\" />" +
        "<Default Extension=\"manifest\" ContentType=\"text/xml\" /></Types>";

    private readonly SsisXmlLimits _xmlLimits;

    public static SsisPasswordCryptoProvider Instance { get; } = new();

    /// <summary>
    /// Bounded 256 MiB-char instance used for staged Tier B self-contained <c>.dtsx</c> / <c>.ispac</c>
    /// encryption and decryption symmetry.
    /// </summary>
    public static SsisPasswordCryptoProvider LargePackageInstance { get; } = new(new SsisXmlLimits(MaxCharacters: MaxIspacSingleEntryBytes));

    public SsisPasswordCryptoProvider(SsisXmlLimits? xmlLimits = null)
    {
        _xmlLimits = xmlLimits ?? SsisXmlLimits.Default;
    }

    public bool IsImplemented => true;

    public string DecryptPackageXml(string encryptedPackageXml, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(encryptedPackageXml);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return DecryptPackageXmlCore(encryptedPackageXml, passwordUtf8);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    /// <summary>
    /// Verifies and decrypts all encrypted elements inside an isolated XML fragment (such as a single
    /// <c>&lt;EncryptedData&gt;</c> or <c>Salt</c>+<c>IV</c> leaf scanned by <see cref="DtsxHeaderScanner"/>)
    /// with full parity to <see cref="DecryptPackageXml"/> (including DPAPI and UserKey rejection) without
    /// materializing the surrounding package DOM.
    /// </summary>
    internal void VerifyEncryptedSubtree(
        XElement subtree,
        ReadOnlySpan<char> password,
        bool hasExplicitProtectionLevel = false,
        SsisProtectionLevel protectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword)
    {
        ArgumentNullException.ThrowIfNull(subtree);
        if (hasExplicitProtectionLevel
            && protectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "Package protection level is not password-based.");
        }

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            var wrapper = new XElement("Wrapper", new XElement(subtree));
            if (HasDpapiEncryptedMarker(wrapper))
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Package uses DPAPI UserKey encryption, which is not supported by password crypto.");
            }
            if (passwordUtf8.Length == 0)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.InvalidPassword,
                    "SSIS protection password cannot be empty.");
            }

            DecryptNestedPackageElements(wrapper, passwordUtf8);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string DecryptPackageXmlCore(string encryptedPackageXml, ReadOnlySpan<byte> passwordUtf8)
    {
        var doc = SsisXml.Parse(encryptedPackageXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .dtsx XML document.");

        if (IsEncryptedDataElement(root))
        {
            var decryptedRoot = DecryptEncryptedDataElement(root, passwordUtf8);
            if (decryptedRoot.Name != SsisNamespaces.Dts + "Executable")
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted .dtsx root element must be <DTS:Executable>.");
            }

            DecryptNestedPackageElements(decryptedRoot, passwordUtf8);
            NormalizeDecryptedPackageParameters(decryptedRoot);
            return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(decryptedRoot));
        }

        if (root.Name != SsisNamespaces.Dts + "Executable")
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtsx package must be <DTS:Executable> or <EncryptedData>.");
        }

        RejectUnsupportedPackageProtection(root, passwordUtf8);
        DecryptNestedPackageElements(root, passwordUtf8);
        NormalizeDecryptedPackageParameters(root);
        return SsisXml.WriteCanonical(doc);
    }

    public string EncryptPackageXml(
        string packageXml,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(packageXml);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return EncryptPackageXmlCore(packageXml, passwordUtf8, protectionLevel, algorithm);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string EncryptPackageXmlCore(
        string packageXml,
        ReadOnlySpan<byte> passwordUtf8,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm)
    {
        var doc = SsisXml.Parse(packageXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .dtsx XML document.");
        if (root.Name != SsisNamespaces.Dts + "Executable")
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of plaintext .dtsx package must be <DTS:Executable>.");
        }

        if (HasDpapiEncryptedMarker(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "DPAPI UserKey-encrypted packages must be decrypted before password encryption.");
        }

        if (HasPasswordEncryptedContent(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Package XML is already encrypted; decrypt before re-encrypting.");
        }

        ExtractInlineConnectionPasswords(root);
        root.SetAttributeValue(SsisNamespaces.Dts + "ProtectionLevel", ((int)protectionLevel).ToString(System.Globalization.CultureInfo.InvariantCulture));

        if (protectionLevel == SsisProtectionLevel.EncryptAllWithPassword)
        {
            WrapSensitivePackageParametersForEncryptAll(root);
            var encryptedRoot = EncryptElementAsXmlEnc(root, passwordUtf8, algorithm);
            return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(encryptedRoot));
        }

        EncryptSensitiveElementsInPackage(root, passwordUtf8, algorithm);
        return SsisXml.WriteCanonical(doc);
    }

    public string DecryptSensitiveValue(
        string encryptedValue,
        ReadOnlySpan<char> password,
        string? saltBase64 = null,
        string? ivBase64 = null)
    {
        ArgumentNullException.ThrowIfNull(encryptedValue);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            var trimmed = encryptedValue.Trim();
            if (trimmed.Length == 0)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS value cannot be empty.");
            }

            if (trimmed[0] == '<')
            {
                var doc = SsisXml.Parse(trimmed, _xmlLimits);
                var root = doc.Root ?? throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS XML snippet is empty.");

                if (IsEncryptedDataElement(root))
                {
                    if (!string.IsNullOrWhiteSpace(saltBase64))
                    {
                        var providedSalt = SsisCryptoPrimitives.DecodeSalt(saltBase64);
                        var attrSalt = SsisCryptoPrimitives.DecodeSalt(root.Attribute("Salt")?.Value);
                        if (!CryptographicOperations.FixedTimeEquals(providedSalt, attrSalt))
                        {
                            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidSalt, "Provided Salt does not match <EncryptedData> Salt attribute.");
                        }
                    }

                    if (!string.IsNullOrWhiteSpace(ivBase64))
                    {
                        var providedIv = SsisCryptoPrimitives.DecodeIv(ivBase64);
                        var attrIv = SsisCryptoPrimitives.DecodeIv(root.Attribute("IV")?.Value);
                        if (!CryptographicOperations.FixedTimeEquals(providedIv, attrIv))
                        {
                            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "Provided IV does not match <EncryptedData> IV attribute.");
                        }
                    }

                    var decrypted = DecryptEncryptedDataElement(root, passwordUtf8);
                    return decrypted.Value;
                }

                var attrSaltValue = FindLocalAttribute(root, "Salt");
                var attrIvValue = FindLocalAttribute(root, "IV");
                if (!string.IsNullOrWhiteSpace(attrSaltValue) && !string.IsNullOrWhiteSpace(saltBase64))
                {
                    var providedSalt = SsisCryptoPrimitives.DecodeSalt(saltBase64);
                    var decodedAttrSalt = SsisCryptoPrimitives.DecodeSalt(attrSaltValue);
                    if (!CryptographicOperations.FixedTimeEquals(providedSalt, decodedAttrSalt))
                    {
                        throw new SsisCoreException(SsisCryptoErrorCodes.InvalidSalt, "Provided Salt does not match encrypted element Salt attribute.");
                    }
                }

                if (!string.IsNullOrWhiteSpace(attrIvValue) && !string.IsNullOrWhiteSpace(ivBase64))
                {
                    var providedIv = SsisCryptoPrimitives.DecodeIv(ivBase64);
                    var decodedAttrIv = SsisCryptoPrimitives.DecodeIv(attrIvValue);
                    if (!CryptographicOperations.FixedTimeEquals(providedIv, decodedAttrIv))
                    {
                        throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "Provided IV does not match encrypted element IV attribute.");
                    }
                }

                var effectiveSalt = attrSaltValue ?? saltBase64;
                var effectiveIv = attrIvValue ?? ivBase64;
                var algorithmUri = FindLocalAttribute(root, "Algorithm");
                if (effectiveSalt is null && effectiveIv is null)
                {
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS element is missing Salt and IV attributes.");
                }

                var decryptedAttrElement = DecryptSsisAttributeElement(root.Value, effectiveSalt, effectiveIv, algorithmUri, passwordUtf8);
                return decryptedAttrElement.Value;
            }

            var salt = SsisCryptoPrimitives.DecodeSalt(saltBase64);
            var iv = SsisCryptoPrimitives.DecodeIv(ivBase64);
            var algorithm = iv.Length == SsisCryptoPrimitives.AesBlockSize
                ? SsisCipherAlgorithm.Aes256Cbc
                : SsisCipherAlgorithm.TripleDesCbc;
            var ciphertext = SsisCryptoPrimitives.DecodeBase64Ciphertext(trimmed);

            var decryptedElement = DecryptBytesToXmlElement(ciphertext, salt, iv, algorithm, SsisPaddingScheme.Pkcs7, passwordUtf8);
            return decryptedElement.Value;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public SsisEncryptedValue EncryptSensitiveValue(
        ReadOnlySpan<char> plaintext,
        ReadOnlySpan<char> password,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);
        ValidateXml10Characters(plaintext);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            var propertyEl = new XElement(
                SsisNamespaces.Ssis + "Property",
                new XAttribute(SsisNamespaces.Ssis + "Name", "Value"),
                new XAttribute(SsisNamespaces.Ssis + "Sensitive", "1"),
                new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName),
                plaintext.ToString());

            return EncryptElementAsSsisAttributePayload(propertyEl, passwordUtf8, algorithm);
        }
        catch (Exception error) when (error is ArgumentException or XmlException or EncoderFallbackException)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Sensitive value contains characters that are not valid in XML 1.0.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public string DecryptProjectParamsXml(string encryptedProjectParamsXml, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(encryptedProjectParamsXml);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return DecryptProjectParamsXmlCore(encryptedProjectParamsXml, passwordUtf8);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string DecryptProjectParamsXmlCore(string encryptedProjectParamsXml, ReadOnlySpan<byte> passwordUtf8)
    {
        var doc = SsisXml.Parse(encryptedProjectParamsXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty Project.params XML document.");
        if (!root.Name.LocalName.Equals("Parameters", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of Project.params must be <SSIS:Parameters>.");
        }

        if (HasDpapiEncryptedMarker(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "UserKey-encrypted Project.params is not supported by password crypto.");
        }

        if (HasSsisEncryptionAttributes(root))
        {
            var decryptedRoot = DecryptSsisAttributeElement(
                root.Value,
                FindLocalAttribute(root, "Salt"),
                FindLocalAttribute(root, "IV"),
                FindLocalAttribute(root, "Algorithm"),
                passwordUtf8);

            if (!decryptedRoot.Name.LocalName.Equals("Parameters", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted Project.params root element must be <SSIS:Parameters>.");
            }

            DecryptNestedSsisSensitiveProperties(decryptedRoot, passwordUtf8);
            return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(decryptedRoot));
        }

        DecryptNestedSsisSensitiveProperties(root, passwordUtf8);
        return SsisXml.WriteCanonical(doc);
    }

    public string EncryptProjectParamsXml(
        string projectParamsXml,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(projectParamsXml);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return EncryptProjectParamsXmlCore(projectParamsXml, passwordUtf8, protectionLevel, algorithm);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string EncryptProjectParamsXmlCore(
        string projectParamsXml,
        ReadOnlySpan<byte> passwordUtf8,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm)
    {
        var doc = SsisXml.Parse(projectParamsXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty Project.params XML document.");
        if (!root.Name.LocalName.Equals("Parameters", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of Project.params must be <SSIS:Parameters>.");
        }

        if (HasDpapiEncryptedMarker(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "UserKey-encrypted Project.params must be decrypted before password encryption.");
        }
        if (HasPasswordEncryptedContent(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Project.params XML is already encrypted; decrypt before re-encrypting.");
        }

        if (protectionLevel == SsisProtectionLevel.EncryptAllWithPassword)
        {
            var encrypted = EncryptElementAsSsisAttributePayload(root, passwordUtf8, algorithm);
            var shell = new XElement(
                SsisNamespaces.Ssis + "Parameters",
                new XAttribute(SsisNamespaces.Ssis + "Salt", encrypted.SaltBase64),
                new XAttribute(SsisNamespaces.Ssis + "IV", encrypted.IvBase64));
            if (algorithm == SsisCipherAlgorithm.Aes256Cbc)
            {
                shell.Add(new XAttribute(SsisNamespaces.Ssis + "Algorithm", SsisCryptoPrimitives.Aes256CbcAlgorithmUri));
            }
            shell.Add(new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName));
            shell.Value = encrypted.CiphertextBase64;
            return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(shell));
        }

        EncryptSensitiveSsisParameterProperties(root, passwordUtf8, algorithm);
        return SsisXml.WriteCanonical(doc);
    }

    public string DecryptConnectionManagerXml(string encryptedConmgrXml, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(encryptedConmgrXml);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return DecryptConnectionManagerXmlCore(encryptedConmgrXml, passwordUtf8);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string DecryptConnectionManagerXmlCore(string encryptedConmgrXml, ReadOnlySpan<byte> passwordUtf8)
    {
        var doc = SsisXml.Parse(encryptedConmgrXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document.");
        if (!root.Name.LocalName.Equals("ConnectionManager", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .conmgr must be <DTS:ConnectionManager>.");
        }

        if (HasDpapiEncryptedMarker(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "UserKey-encrypted .conmgr is not supported by password crypto.");
        }

        if (HasSsisEncryptionAttributes(root))
        {
            var decryptedRoot = DecryptSsisAttributeElement(
                root.Value,
                FindLocalAttribute(root, "Salt"),
                FindLocalAttribute(root, "IV"),
                FindLocalAttribute(root, "Algorithm"),
                passwordUtf8);

            if (!decryptedRoot.Name.LocalName.Equals("ConnectionManager", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted .conmgr root element must be <DTS:ConnectionManager>.");
            }

            DecryptNestedPackageElements(decryptedRoot, passwordUtf8);
            return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(decryptedRoot));
        }

        DecryptNestedPackageElements(root, passwordUtf8);
        return SsisXml.WriteCanonical(doc);
    }

    public string EncryptConnectionManagerXml(
        string conmgrXml,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(conmgrXml);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return EncryptConnectionManagerXmlCore(conmgrXml, passwordUtf8, protectionLevel, algorithm);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string EncryptConnectionManagerXmlCore(
        string conmgrXml,
        ReadOnlySpan<byte> passwordUtf8,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm)
    {
        var doc = SsisXml.Parse(conmgrXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document.");
        if (!root.Name.LocalName.Equals("ConnectionManager", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .conmgr must be <DTS:ConnectionManager>.");
        }

        if (HasDpapiEncryptedMarker(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "UserKey-encrypted .conmgr must be decrypted before password encryption.");
        }
        if (HasPasswordEncryptedContent(root))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, ".conmgr XML is already encrypted; decrypt before re-encrypting.");
        }

        ExtractInlineConnectionPasswords(root);

        if (protectionLevel == SsisProtectionLevel.EncryptAllWithPassword)
        {
            var encrypted = EncryptElementAsSsisAttributePayload(root, passwordUtf8, algorithm);
            var shell = new XElement(
                SsisNamespaces.Dts + "ConnectionManager",
                new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName));

            foreach (var attrName in new[] { SsisNamespaces.Dts + "ObjectName", SsisNamespaces.Dts + "DTSID", SsisNamespaces.Dts + "CreationName", SsisNamespaces.Dts + "refId" })
            {
                var attr = root.Attribute(attrName);
                if (attr is not null)
                {
                    shell.Add(new XAttribute(attrName, attr.Value));
                }
            }

            shell.Add(new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName));
            shell.Add(new XAttribute(SsisNamespaces.Ssis + "Salt", encrypted.SaltBase64));
            shell.Add(new XAttribute(SsisNamespaces.Ssis + "IV", encrypted.IvBase64));
            if (algorithm == SsisCipherAlgorithm.Aes256Cbc)
            {
                shell.Add(new XAttribute(SsisNamespaces.Ssis + "Algorithm", SsisCryptoPrimitives.Aes256CbcAlgorithmUri));
            }
            shell.Value = encrypted.CiphertextBase64;
            return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(shell));
        }

        // EncryptSensitiveWithPassword in project .conmgr uses SSIS:Salt / SSIS:IV / SSIS:Algorithm on
        // <DTS:Password>, <DTS:ServerPassword>, <DTS:ProxyPassword>, <DTS:FtpPassword>, <DTS:SmtpPassword>,
        // and any explicitly sensitive leaf elements.
        var passwordElements = root.Descendants()
            .Where(el => IsSensitivePackageLeafToEncrypt(el)
                && !HasSsisEncryptionAttributes(el)
                && !IsEncryptedDataElement(el)
                && !string.IsNullOrEmpty(el.Value))
            .ToList();

        foreach (var pwEl in passwordElements)
        {
            var standalone = CloneStandaloneElement(pwEl);
            var encrypted = EncryptElementAsSsisAttributePayload(standalone, passwordUtf8, algorithm);
            pwEl.RemoveNodes();
            SetSsisEncryptionAttributes(pwEl, encrypted, algorithm);
            pwEl.Value = encrypted.CiphertextBase64;
        }

        return SsisXml.WriteCanonical(doc);
    }

    public string DecryptProjectManifestXml(string encryptedManifestXml, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(encryptedManifestXml);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return DecryptProjectManifestXmlCore(encryptedManifestXml, passwordUtf8);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string DecryptProjectManifestXmlCore(string encryptedManifestXml, ReadOnlySpan<byte> passwordUtf8)
    {
        var doc = SsisXml.Parse(encryptedManifestXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty @Project.manifest XML document.");
        if (!root.Name.LocalName.Equals("Project", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of @Project.manifest must be <SSIS:Project>.");
        }

        var decryptedRoot = DecryptSsisProjectElement(root, passwordUtf8);
        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(decryptedRoot));
    }

    public string EncryptProjectManifestXml(
        string manifestXml,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(manifestXml);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            return EncryptProjectManifestXmlCore(manifestXml, passwordUtf8, protectionLevel, algorithm);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private string EncryptProjectManifestXmlCore(
        string manifestXml,
        ReadOnlySpan<byte> passwordUtf8,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm)
    {
        var doc = SsisXml.Parse(manifestXml, _xmlLimits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty @Project.manifest XML document.");
        if (!root.Name.LocalName.Equals("Project", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of @Project.manifest must be <SSIS:Project>.");
        }

        var encryptedRoot = EncryptSsisProjectElement(root, passwordUtf8, protectionLevel, algorithm);
        // Real SSIS @Project.manifest omits the XML declaration; ManagedDTS expects <SSIS:Project> as the first node.
        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(encryptedRoot), omitXmlDeclaration: true);
    }

    public string DecryptDtprojXml(string encryptedDtprojXml, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(encryptedDtprojXml);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            var doc = SsisXml.Parse(encryptedDtprojXml, _xmlLimits);
            var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .dtproj XML document.");
            if (!root.Name.LocalName.Equals("Project", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtproj must be <Project>.");
            }

            var ssisProject = FindEmbeddedSsisProject(root);
            if (ssisProject is not null)
            {
                var decrypted = DecryptSsisProjectElement(ssisProject, passwordUtf8);
                ssisProject.ReplaceWith(decrypted);
            }

            return SsisXml.WriteCanonical(doc);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public string EncryptDtprojXml(
        string dtprojXml,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(dtprojXml);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            var doc = SsisXml.Parse(dtprojXml, _xmlLimits);
            var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .dtproj XML document.");
            if (!root.Name.LocalName.Equals("Project", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtproj must be <Project>.");
            }

            // Update Configuration/Options/ProtectionLevel entries to match the encrypted protection level.
            var configsEl = root.Elements().FirstOrDefault(e => e.Name.LocalName == "Configurations");
            if (configsEl is not null)
            {
                foreach (var cfg in configsEl.Elements().Where(e => e.Name.LocalName == "Configuration"))
                {
                    var options = cfg.Elements().FirstOrDefault(e => e.Name.LocalName == "Options");
                    var protEl = options?.Elements().FirstOrDefault(e => e.Name.LocalName == "ProtectionLevel");
                    if (protEl is not null)
                    {
                        protEl.Value = protectionLevel.ToString();
                    }
                }
            }

            var ssisProject = FindEmbeddedSsisProject(root);
            if (ssisProject is not null)
            {
                var encrypted = EncryptSsisProjectElement(ssisProject, passwordUtf8, protectionLevel, algorithm);
                ssisProject.ReplaceWith(encrypted);
            }

            return SsisXml.WriteCanonical(doc);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public bool TryVerifyProjectPassword(string manifestOrDtprojXml, ReadOnlySpan<char> password)
    {
        try
        {
            VerifyProjectPassword(manifestOrDtprojXml, password);
            return true;
        }
        catch (SsisCoreException error) when (error.Code == SsisCryptoErrorCodes.InvalidPassword)
        {
            return false;
        }
    }

    public void VerifyProjectPassword(string manifestOrDtprojXml, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(manifestOrDtprojXml);
        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            var doc = SsisXml.Parse(manifestOrDtprojXml, _xmlLimits);
            var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty SSIS project manifest XML.");
            var ssisProject = root.Name == SsisNamespaces.Ssis + "Project"
                ? root
                : FindEmbeddedSsisProject(root)
                  ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "XML document does not contain an <SSIS:Project> manifest.");

            if (!HasSsisEncryptionAttributes(ssisProject)
                && !ssisProject.Descendants().Any(e =>
                    e.Name.LocalName == "Property"
                    && FindLocalAttribute(e, "Name") == "PasswordVerifier"
                    && HasSsisEncryptionAttributes(e)))
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "SSIS project manifest does not contain an encrypted payload or PasswordVerifier.");
            }

            _ = DecryptSsisProjectElement(ssisProject, passwordUtf8);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public SsisDecryptedIspac DecryptIspac(Stream ispacStream, ReadOnlySpan<char> password)
    {
        ArgumentNullException.ThrowIfNull(ispacStream);
        // Unencrypted archives (DontSaveSensitive / ServerStorage with zero encrypted payloads) can be read with an
        // empty password; any encrypted element or password-protected archive fails closed in DeriveKey / protection check.
        var passwordUtf8 = password.IsEmpty ? [] : SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            using var archive = new ZipArchive(ispacStream, ZipArchiveMode.Read, leaveOpen: true);
            ValidateArchiveBounds(archive);

            string? manifestXml = null;
            string? projectParamsXml = null;
            var conmgrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var packages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            long totalReadAcrossArchive = 0;

            foreach (var entry in archive.Entries)
            {
                var rawNormalized = entry.FullName.Replace('\\', '/');
                if (rawNormalized.EndsWith('/'))
                {
                    continue;
                }

                var name = NormalizeAndValidateZipEntryName(entry.FullName);
                if (name.Equals("[Content_Types].xml", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var content = ReadBoundedEntryText(entry, ref totalReadAcrossArchive);
                if (name.Equals("@Project.manifest", StringComparison.OrdinalIgnoreCase))
                {
                    if (manifestXml is not null)
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate @Project.manifest entries.");
                    }
                    manifestXml = DecryptProjectManifestXmlCore(content, passwordUtf8);
                }
                else if (name.Equals("Project.params", StringComparison.OrdinalIgnoreCase))
                {
                    if (projectParamsXml is not null)
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate Project.params entries.");
                    }
                    projectParamsXml = DecryptProjectParamsXmlCore(content, passwordUtf8);
                }
                else if (name.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase))
                {
                    if (!conmgrs.TryAdd(name, DecryptConnectionManagerXmlCore(content, passwordUtf8)))
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate connection manager entries.");
                    }
                }
                else if (name.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
                {
                    if (!packages.TryAdd(name, DecryptPackageXmlCore(content, passwordUtf8)))
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate package entries.");
                    }
                }
            }

            if (manifestXml is null)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive is missing @Project.manifest.");
            }

            return new SsisDecryptedIspac(manifestXml, projectParamsXml, conmgrs, packages);
        }
        catch (InvalidDataException)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive is not a valid ZIP package.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public void CreateEncryptedIspac(
        SsisDecryptedIspac content,
        Stream outputStream,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(content);
        ArgumentNullException.ThrowIfNull(outputStream);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            using var outArchive = new ZipArchive(outputStream, ZipArchiveMode.Create, leaveOpen: true);
            var writtenEntries = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "[Content_Types].xml",
                "@Project.manifest",
            };

            WriteArchiveEntry(outArchive, "[Content_Types].xml", IspacContentTypesXml);
            WriteArchiveEntry(outArchive, "@Project.manifest", EncryptProjectManifestXmlCore(content.ManifestXml, passwordUtf8, protectionLevel, algorithm));

            if (content.ProjectParamsXml is not null)
            {
                writtenEntries.Add("Project.params");
                WriteArchiveEntry(outArchive, "Project.params", EncryptProjectParamsXmlCore(content.ProjectParamsXml, passwordUtf8, protectionLevel, algorithm));
            }

            foreach (var (rawName, conmgrXml) in content.ConnectionManagers.OrderBy(p => p.Key, StringComparer.OrdinalIgnoreCase))
            {
                var name = NormalizeAndValidateZipEntryName(rawName);
                if (!writtenEntries.Add(name))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate entries.");
                }
                WriteArchiveEntry(outArchive, name, EncryptConnectionManagerXmlCore(conmgrXml, passwordUtf8, protectionLevel, algorithm));
            }

            foreach (var (rawName, pkgXml) in content.Packages.OrderBy(p => p.Key, StringComparer.OrdinalIgnoreCase))
            {
                var name = NormalizeAndValidateZipEntryName(rawName);
                if (!writtenEntries.Add(name))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate entries.");
                }
                WriteArchiveEntry(outArchive, name, EncryptPackageXmlCore(pkgXml, passwordUtf8, protectionLevel, algorithm));
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    public void EncryptIspac(
        Stream sourceIspacStream,
        Stream outputStream,
        ReadOnlySpan<char> password,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
    {
        ArgumentNullException.ThrowIfNull(sourceIspacStream);
        ArgumentNullException.ThrowIfNull(outputStream);
        ValidatePasswordProtectionLevel(protectionLevel);
        _ = SsisCryptoPrimitives.GetAlgorithmUri(algorithm);

        var passwordUtf8 = SsisCryptoPrimitives.EncodePasswordUtf8(password);
        try
        {
            using var sourceArchive = new ZipArchive(sourceIspacStream, ZipArchiveMode.Read, leaveOpen: true);
            ValidateArchiveBounds(sourceArchive);

            using var outArchive = new ZipArchive(outputStream, ZipArchiveMode.Create, leaveOpen: true);
            long totalReadAcrossArchive = 0;
            var seenEntries = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var sawManifest = false;

            foreach (var entry in sourceArchive.Entries)
            {
                var rawNormalized = entry.FullName.Replace('\\', '/');
                if (rawNormalized.EndsWith('/'))
                {
                    continue;
                }

                var name = NormalizeAndValidateZipEntryName(entry.FullName);
                if (!seenEntries.Add(name))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate entries.");
                }

                var content = ReadBoundedEntryText(entry, ref totalReadAcrossArchive);

                string outText;
                if (name.Equals("@Project.manifest", StringComparison.OrdinalIgnoreCase))
                {
                    sawManifest = true;
                    outText = EncryptProjectManifestXmlCore(content, passwordUtf8, protectionLevel, algorithm);
                }
                else if (name.Equals("Project.params", StringComparison.OrdinalIgnoreCase))
                {
                    outText = EncryptProjectParamsXmlCore(content, passwordUtf8, protectionLevel, algorithm);
                }
                else if (name.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase))
                {
                    outText = EncryptConnectionManagerXmlCore(content, passwordUtf8, protectionLevel, algorithm);
                }
                else if (name.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
                {
                    outText = EncryptPackageXmlCore(content, passwordUtf8, protectionLevel, algorithm);
                }
                else
                {
                    outText = content;
                }

                WriteArchiveEntry(outArchive, name, outText);
            }

            if (!sawManifest)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive is missing @Project.manifest.");
            }
        }
        catch (InvalidDataException)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive is not a valid ZIP package.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(passwordUtf8);
        }
    }

    private XElement DecryptSsisProjectElement(XElement ssisProject, ReadOnlySpan<byte> passwordUtf8)
    {
        if (HasDpapiEncryptedMarker(ssisProject))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "UserKey-encrypted SSIS project manifest is not supported by password crypto.");
        }

        var protAttr = FindLocalAttribute(ssisProject, "ProtectionLevel");
        if (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var parsedProt))
        {
            if (parsedProt is SsisProtectionLevel.EncryptSensitiveWithUserKey
                or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Project protection level is not password-based.");
            }
            if (passwordUtf8.IsEmpty
                && parsedProt is SsisProtectionLevel.EncryptSensitiveWithPassword
                    or SsisProtectionLevel.EncryptAllWithPassword)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "SSIS protection password cannot be empty.");
            }
        }

        if (HasSsisEncryptionAttributes(ssisProject))
        {
            var decrypted = DecryptSsisAttributeElement(
                ssisProject.Value,
                FindLocalAttribute(ssisProject, "Salt"),
                FindLocalAttribute(ssisProject, "IV"),
                FindLocalAttribute(ssisProject, "Algorithm"),
                passwordUtf8);

            if (!decrypted.Name.LocalName.Equals("Project", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted project manifest root must be <SSIS:Project>.");
            }

            if (protAttr is not null && decrypted.Attribute(SsisNamespaces.Ssis + "ProtectionLevel") is null)
            {
                decrypted.SetAttributeValue(SsisNamespaces.Ssis + "ProtectionLevel", protAttr);
            }

            DecryptNestedSsisSensitiveProperties(decrypted, passwordUtf8);
            return decrypted;
        }

        var cloned = new XElement(ssisProject);
        var verifierProp = cloned.Descendants()
            .FirstOrDefault(e => e.Name.LocalName == "Property"
                && FindLocalAttribute(e, "Name") == "PasswordVerifier"
                && HasSsisEncryptionAttributes(e));

        if (verifierProp is not null)
        {
            var decryptedVerifier = DecryptSsisAttributeElement(
                verifierProp.Value,
                FindLocalAttribute(verifierProp, "Salt"),
                FindLocalAttribute(verifierProp, "IV"),
                FindLocalAttribute(verifierProp, "Algorithm"),
                passwordUtf8);

            if (!string.Equals(decryptedVerifier.Value, PasswordVerifierPlaintext, StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to verify SSIS project password.");
            }

            verifierProp.ReplaceWith(decryptedVerifier);
        }

        DecryptNestedSsisSensitiveProperties(cloned, passwordUtf8);
        return cloned;
    }

    private XElement EncryptSsisProjectElement(
        XElement ssisProject,
        ReadOnlySpan<byte> passwordUtf8,
        SsisProtectionLevel protectionLevel,
        SsisCipherAlgorithm algorithm)
    {
        if (HasDpapiEncryptedMarker(ssisProject))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "UserKey-encrypted SSIS project manifest must be decrypted before password encryption.");
        }

        if (HasPasswordEncryptedContent(ssisProject))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "SSIS project manifest is already encrypted; decrypt before re-encrypting.");
        }

        var cloned = new XElement(ssisProject);

        // Keep any existing <SSIS:Property SSIS:Name="ProtectionLevel"> inside <SSIS:Properties> in sync so
        // reopening/decrypting a .dtproj never reverts ProtectionLevel to stale DontSaveSensitive.
        var existingPropsEl = cloned.Elements().FirstOrDefault(e => e.Name.LocalName == "Properties");
        var protPropEl = existingPropsEl?.Elements()
            .FirstOrDefault(e => e.Name.LocalName == "Property" && FindLocalAttribute(e, "Name") == "ProtectionLevel");
        if (protPropEl is not null)
        {
            protPropEl.Value = int.TryParse(protPropEl.Value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out _)
                ? ((int)protectionLevel).ToString(CultureInfo.InvariantCulture)
                : protectionLevel.ToString();
        }

        if (protectionLevel == SsisProtectionLevel.EncryptAllWithPassword)
        {
            // Real SSIS puts SSIS:ProtectionLevel="EncryptAllWithPassword" on the outer shell only.
            cloned.Attribute(SsisNamespaces.Ssis + "ProtectionLevel")?.Remove();
            var encrypted = EncryptElementAsSsisAttributePayload(cloned, passwordUtf8, algorithm);
            var shell = new XElement(
                SsisNamespaces.Ssis + "Project",
                new XAttribute(SsisNamespaces.Ssis + "Salt", encrypted.SaltBase64),
                new XAttribute(SsisNamespaces.Ssis + "IV", encrypted.IvBase64));
            if (algorithm == SsisCipherAlgorithm.Aes256Cbc)
            {
                shell.Add(new XAttribute(SsisNamespaces.Ssis + "Algorithm", SsisCryptoPrimitives.Aes256CbcAlgorithmUri));
            }
            shell.Add(new XAttribute(SsisNamespaces.Ssis + "ProtectionLevel", protectionLevel.ToString()));
            shell.Add(new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName));
            shell.Value = encrypted.CiphertextBase64;
            return shell;
        }

        cloned.SetAttributeValue(SsisNamespaces.Ssis + "ProtectionLevel", protectionLevel.ToString());

        var propsEl = cloned.Elements().FirstOrDefault(e => e.Name.LocalName == "Properties");
        if (propsEl is null)
        {
            propsEl = new XElement(SsisNamespaces.Ssis + "Properties");
            cloned.AddFirst(propsEl);
        }

        var verifierProp = propsEl.Elements()
            .FirstOrDefault(e => e.Name.LocalName == "Property" && FindLocalAttribute(e, "Name") == "PasswordVerifier");

        if (verifierProp is null)
        {
            verifierProp = new XElement(
                SsisNamespaces.Ssis + "Property",
                new XAttribute(SsisNamespaces.Ssis + "Name", "PasswordVerifier"),
                new XAttribute(SsisNamespaces.Ssis + "Sensitive", "1"),
                PasswordVerifierPlaintext);
            propsEl.Add(verifierProp);
        }
        else
        {
            RemoveSsisEncryptionAttributes(verifierProp);
            verifierProp.SetAttributeValue(SsisNamespaces.Ssis + "Sensitive", "1");
            verifierProp.Value = PasswordVerifierPlaintext;
        }

        var verifierStandalone = new XElement(
            SsisNamespaces.Ssis + "Property",
            new XAttribute(SsisNamespaces.Ssis + "Name", "PasswordVerifier"),
            new XAttribute(SsisNamespaces.Ssis + "Sensitive", "1"),
            new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName),
            PasswordVerifierPlaintext);

        var encVerifier = EncryptElementAsSsisAttributePayload(verifierStandalone, passwordUtf8, algorithm);
        verifierProp.RemoveNodes();
        SetSsisEncryptionAttributes(verifierProp, encVerifier, algorithm);
        verifierProp.Value = encVerifier.CiphertextBase64;

        EncryptSensitiveSsisParameterProperties(cloned, passwordUtf8, algorithm);
        return cloned;
    }

    private void DecryptNestedPackageElements(XElement root, ReadOnlySpan<byte> passwordUtf8)
    {
        // Snapshot encrypted elements to avoid mutating while enumerating.
        var xmlEncNodes = root.Descendants()
            .Where(IsEncryptedDataElement)
            .ToList();

        foreach (var encNode in xmlEncNodes)
        {
            if (encNode.Parent is null)
            {
                continue;
            }

            var decrypted = DecryptEncryptedDataElement(encNode, passwordUtf8);
            var parent = encNode.Parent;

            // Real SSIS wraps sensitive PackageParameter values and sensitive VariableValue elements as:
            //   <DTS:Property DTS:Name="ParameterValue"><EncryptedData .../></DTS:Property>
            //   <DTS:VariableValue DTS:DataType="8" DTS:Sensitive="1" [DTS:Salt="..." DTS:IV="..."]><EncryptedData .../></DTS:VariableValue>
            // Unwrap into the parent so DtsxSerializer.Parse reads the plaintext value directly and no wrapper Salt/IV remains.
            var unwrapMatchingProperty = parent.Name == decrypted.Name
                && parent.Name == SsisNamespaces.Dts + "Property"
                && string.Equals(parent.Attribute(SsisNamespaces.Dts + "Name")?.Value, decrypted.Attribute(SsisNamespaces.Dts + "Name")?.Value, StringComparison.Ordinal);
            var unwrapMatchingVariableValue = parent.Name == decrypted.Name
                && parent.Name == SsisNamespaces.Dts + "VariableValue";

            if (parent.Elements().Count() == 1 && (unwrapMatchingProperty || unwrapMatchingVariableValue))
            {
                RemoveSsisEncryptionAttributes(decrypted);
                StripRedundantNamespaceDeclarations(decrypted, parent.Parent);
                parent.ReplaceWith(decrypted);
            }
            else
            {
                if (HasSsisEncryptionAttributes(parent))
                {
                    RemoveSsisEncryptionAttributes(parent);
                }
                StripRedundantNamespaceDeclarations(decrypted, parent);
                encNode.ReplaceWith(decrypted);
            }
        }

        // Only decrypt leaf elements carrying SSIS:Salt/IV attributes (never container wrappers).
        var attrEncNodes = root.Descendants()
            .Where(el => !el.HasElements && HasSsisEncryptionAttributes(el) && !IsEncryptedDataElement(el))
            .ToList();

        foreach (var attrNode in attrEncNodes)
        {
            if (attrNode.Parent is null)
            {
                continue;
            }

            var decrypted = DecryptSsisAttributeElement(
                attrNode.Value,
                FindLocalAttribute(attrNode, "Salt"),
                FindLocalAttribute(attrNode, "IV"),
                FindLocalAttribute(attrNode, "Algorithm"),
                passwordUtf8);
            StripRedundantNamespaceDeclarations(decrypted, attrNode.Parent);
            attrNode.ReplaceWith(decrypted);
        }
    }

    private void DecryptNestedSsisSensitiveProperties(XElement root, ReadOnlySpan<byte> passwordUtf8)
    {
        var encProps = root.Descendants()
            .Where(HasSsisEncryptionAttributes)
            .ToList();

        foreach (var prop in encProps)
        {
            if (prop.Parent is null)
            {
                continue;
            }

            var decrypted = DecryptSsisAttributeElement(
                prop.Value,
                FindLocalAttribute(prop, "Salt"),
                FindLocalAttribute(prop, "IV"),
                FindLocalAttribute(prop, "Algorithm"),
                passwordUtf8);
            StripRedundantNamespaceDeclarations(decrypted, prop.Parent);
            prop.ReplaceWith(decrypted);
        }
    }

    private static void NormalizeDecryptedPackageParameters(XElement root)
    {
        // EncryptAllWithPassword wraps sensitive PackageParameter values as
        // <DTS:Property DTS:Name="ParameterValue"><DTS:Property DTS:DataType="8" DTS:Name="ParameterValue">val</DTS:Property></DTS:Property>.
        // Unwrap that duplicate wrapper so DtsxSerializer.Parse exposes param.Value cleanly.
        var nestedParamProps = root.Descendants(SsisNamespaces.Dts + "PackageParameter")
            .SelectMany(p => p.Elements(SsisNamespaces.Dts + "Property"))
            .Where(prop => prop.Attribute(SsisNamespaces.Dts + "Name")?.Value == "ParameterValue")
            .ToList();

        foreach (var prop in nestedParamProps)
        {
            var inner = prop.Elements(SsisNamespaces.Dts + "Property").FirstOrDefault();
            if (inner is not null
                && prop.Elements().Count() == 1
                && inner.Attribute(SsisNamespaces.Dts + "Name")?.Value == "ParameterValue")
            {
                StripRedundantNamespaceDeclarations(inner, prop.Parent);
                prop.ReplaceWith(inner);
            }
        }
    }

    private static void WrapSensitivePackageParametersForEncryptAll(XElement root)
    {
        foreach (var param in root.Descendants(SsisNamespaces.Dts + "PackageParameter"))
        {
            var valueProp = param.Elements(SsisNamespaces.Dts + "Property")
                .FirstOrDefault(e => e.Attribute(SsisNamespaces.Dts + "Name")?.Value == "ParameterValue");
            if (valueProp is null || valueProp.HasElements || string.IsNullOrEmpty(valueProp.Value))
            {
                continue;
            }

            var isSensitive = IsSensitiveTrue(param.Attribute(SsisNamespaces.Dts + "Sensitive")?.Value)
                || IsSensitiveTrue(FindLocalAttribute(valueProp, "Sensitive"));
            if (!isSensitive)
            {
                continue;
            }

            param.SetAttributeValue(SsisNamespaces.Dts + "Sensitive", "True");

            var dataType = valueProp.Attribute(SsisNamespaces.Dts + "DataType")?.Value
                ?? param.Attribute(SsisNamespaces.Dts + "DataType")?.Value
                ?? "8";

            var inner = new XElement(
                SsisNamespaces.Dts + "Property",
                new XAttribute(SsisNamespaces.Dts + "DataType", dataType),
                new XAttribute(SsisNamespaces.Dts + "Name", "ParameterValue"),
                valueProp.Value);

            var outer = new XElement(
                SsisNamespaces.Dts + "Property",
                new XAttribute(SsisNamespaces.Dts + "Name", "ParameterValue"),
                inner);

            valueProp.ReplaceWith(outer);
        }
    }

    private void EncryptSensitiveElementsInPackage(XElement root, ReadOnlySpan<byte> passwordUtf8, SsisCipherAlgorithm algorithm)
    {
        // 1. Sensitive <DTS:PackageParameter> values (sensitive flag on parent parameter OR ParameterValue child).
        foreach (var param in root.Descendants(SsisNamespaces.Dts + "PackageParameter").ToList())
        {
            var valueProp = param.Elements(SsisNamespaces.Dts + "Property")
                .FirstOrDefault(e => e.Attribute(SsisNamespaces.Dts + "Name")?.Value == "ParameterValue");
            if (valueProp is null || valueProp.Elements().Any(IsEncryptedDataElement))
            {
                continue;
            }

            // Handle both flat and double-wrapped ParameterValue elements.
            var innerProp = valueProp.Elements(SsisNamespaces.Dts + "Property").FirstOrDefault();
            var isSensitive = IsSensitiveTrue(param.Attribute(SsisNamespaces.Dts + "Sensitive")?.Value)
                || IsSensitiveTrue(FindLocalAttribute(valueProp, "Sensitive"))
                || (innerProp is not null && IsSensitiveTrue(FindLocalAttribute(innerProp, "Sensitive")));
            if (!isSensitive)
            {
                continue;
            }

            var valueText = innerProp is not null ? innerProp.Value : valueProp.Value;
            if (string.IsNullOrEmpty(valueText))
            {
                continue;
            }

            param.SetAttributeValue(SsisNamespaces.Dts + "Sensitive", "True");

            var dataType = innerProp?.Attribute(SsisNamespaces.Dts + "DataType")?.Value
                ?? valueProp.Attribute(SsisNamespaces.Dts + "DataType")?.Value
                ?? param.Attribute(SsisNamespaces.Dts + "DataType")?.Value
                ?? "8";

            var toEncrypt = new XElement(
                SsisNamespaces.Dts + "Property",
                new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName),
                new XAttribute(SsisNamespaces.Dts + "Name", "ParameterValue"),
                new XAttribute(SsisNamespaces.Dts + "DataType", dataType),
                valueText);

            var encrypted = EncryptElementAsXmlEnc(toEncrypt, passwordUtf8, algorithm);
            var wrapper = new XElement(
                SsisNamespaces.Dts + "Property",
                new XAttribute(SsisNamespaces.Dts + "Name", "ParameterValue"),
                encrypted);
            valueProp.ReplaceWith(wrapper);
        }

        // 2. Sensitive <DTS:Variable> / <DTS:VariableValue> elements (sensitive flag on variable OR VariableValue child).
        foreach (var variable in root.Descendants(SsisNamespaces.Dts + "Variable").ToList())
        {
            var varVal = variable.Element(SsisNamespaces.Dts + "VariableValue");
            if (varVal is null || varVal.Elements().Any(IsEncryptedDataElement))
            {
                continue;
            }

            var isSensitive = IsSensitiveTrue(FindLocalAttribute(variable, "Sensitive"))
                || IsSensitiveTrue(FindLocalAttribute(varVal, "Sensitive"));
            if (!isSensitive || string.IsNullOrEmpty(varVal.Value))
            {
                continue;
            }

            variable.SetAttributeValue(SsisNamespaces.Dts + "Sensitive", "True");
            var dataType = varVal.Attribute(SsisNamespaces.Dts + "DataType")?.Value ?? "8";

            var toEncrypt = CloneStandaloneElement(varVal);
            toEncrypt.SetAttributeValue(SsisNamespaces.Dts + "DataType", dataType);
            toEncrypt.SetAttributeValue(SsisNamespaces.Dts + "Sensitive", "1");

            var encrypted = EncryptElementAsXmlEnc(toEncrypt, passwordUtf8, algorithm);
            var wrapper = new XElement(
                SsisNamespaces.Dts + "VariableValue",
                new XAttribute(SsisNamespaces.Dts + "DataType", dataType),
                new XAttribute(SsisNamespaces.Dts + "Sensitive", "1"),
                encrypted);
            varVal.ReplaceWith(wrapper);
        }

        // 3. <DTS:Password>, <DTS:ServerPassword>, <DTS:ProxyPassword>, and other explicitly sensitive leaf elements.
        var sensitiveLeaves = root.Descendants()
            .Where(el => el.Parent is not null
                && !IsEncryptedDataElement(el)
                && !el.Ancestors().Any(IsEncryptedDataElement)
                && IsSensitivePackageLeafToEncrypt(el))
            .ToList();

        foreach (var leaf in sensitiveLeaves)
        {
            if (leaf.Parent is null)
            {
                continue;
            }

            var standalone = CloneStandaloneElement(leaf);
            var encrypted = EncryptElementAsXmlEnc(standalone, passwordUtf8, algorithm);
            leaf.ReplaceWith(encrypted);
        }
    }

    private void EncryptSensitiveSsisParameterProperties(XElement root, ReadOnlySpan<byte> passwordUtf8, SsisCipherAlgorithm algorithm)
    {
        foreach (var paramEl in root.Descendants().Where(e => e.Name.LocalName == "Parameter").ToList())
        {
            var propsEl = paramEl.Elements().FirstOrDefault(e => e.Name.LocalName == "Properties");
            if (propsEl is null)
            {
                continue;
            }

            var sensFlag = propsEl.Elements()
                .FirstOrDefault(e => e.Name.LocalName == "Property" && FindLocalAttribute(e, "Name") == "Sensitive");
            var valueProp = propsEl.Elements()
                .FirstOrDefault(e => e.Name.LocalName == "Property" && FindLocalAttribute(e, "Name") == "Value");

            if (valueProp is null || HasSsisEncryptionAttributes(valueProp))
            {
                continue;
            }

            var isSensitive = IsSensitiveTrue(sensFlag?.Value)
                || IsSensitiveTrue(FindLocalAttribute(valueProp, "Sensitive"));
            if (!isSensitive || string.IsNullOrEmpty(valueProp.Value))
            {
                continue;
            }

            var standalone = new XElement(
                SsisNamespaces.Ssis + "Property",
                new XAttribute(SsisNamespaces.Ssis + "Name", "Value"),
                new XAttribute(SsisNamespaces.Ssis + "Sensitive", "1"),
                new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName),
                valueProp.Value);

            var encrypted = EncryptElementAsSsisAttributePayload(standalone, passwordUtf8, algorithm);
            valueProp.RemoveNodes();
            valueProp.SetAttributeValue(SsisNamespaces.Ssis + "Sensitive", "1");
            SetSsisEncryptionAttributes(valueProp, encrypted, algorithm);
            valueProp.Value = encrypted.CiphertextBase64;
        }
    }

    private XElement DecryptEncryptedDataElement(XElement encryptedData, ReadOnlySpan<byte> passwordUtf8)
    {
        var methodEl = encryptedData.Elements().FirstOrDefault(e => e.Name.LocalName == "EncryptionMethod");
        var algorithmUri = methodEl?.Attribute("Algorithm")?.Value;
        var algorithm = SsisCryptoPrimitives.ParseAlgorithmUri(algorithmUri, allowOmittedAsTripleDes: false);

        var blockSize = SsisCryptoPrimitives.GetBlockSize(algorithm);
        var salt = SsisCryptoPrimitives.DecodeSalt(encryptedData.Attribute("Salt")?.Value);
        var attrIv = SsisCryptoPrimitives.DecodeIv(encryptedData.Attribute("IV")?.Value, expectedLength: blockSize);

        var cipherDataEl = encryptedData.Elements().FirstOrDefault(e => e.Name.LocalName == "CipherData");
        var cipherValueEl = cipherDataEl?.Elements().FirstOrDefault(e => e.Name.LocalName == "CipherValue");
        var cipherValueBytes = SsisCryptoPrimitives.DecodeBase64Ciphertext(cipherValueEl?.Value);

        // W3C XML Encryption <EncryptedData> prepends the block-sized IV to CipherValue.
        if (cipherValueBytes.Length < blockSize * 2)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "EncryptedData CipherValue is too short to contain IV and ciphertext.");
        }

        var embeddedIv = cipherValueBytes.AsSpan(0, blockSize);
        if (!CryptographicOperations.FixedTimeEquals(attrIv, embeddedIv))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "EncryptedData IV attribute does not match the IV prefix in CipherValue.");
        }

        var ciphertext = cipherValueBytes.AsSpan(blockSize);
        return DecryptBytesToXmlElement(ciphertext, salt, attrIv, algorithm, SsisPaddingScheme.Iso10126, passwordUtf8);
    }

    private XElement DecryptSsisAttributeElement(
        string? ciphertextBase64,
        string? saltBase64,
        string? ivBase64,
        string? algorithmUri,
        ReadOnlySpan<byte> passwordUtf8)
    {
        var algorithm = SsisCryptoPrimitives.ParseAlgorithmUri(algorithmUri, allowOmittedAsTripleDes: true);
        var blockSize = SsisCryptoPrimitives.GetBlockSize(algorithm);
        var salt = SsisCryptoPrimitives.DecodeSalt(saltBase64);
        var iv = SsisCryptoPrimitives.DecodeIv(ivBase64, expectedLength: blockSize);
        var ciphertext = SsisCryptoPrimitives.DecodeBase64Ciphertext(ciphertextBase64);

        return DecryptBytesToXmlElement(ciphertext, salt, iv, algorithm, SsisPaddingScheme.Pkcs7, passwordUtf8);
    }

    private XElement DecryptBytesToXmlElement(
        ReadOnlySpan<byte> ciphertext,
        ReadOnlySpan<byte> salt,
        ReadOnlySpan<byte> iv,
        SsisCipherAlgorithm algorithm,
        SsisPaddingScheme padding,
        ReadOnlySpan<byte> passwordUtf8)
    {
        var keyLength = SsisCryptoPrimitives.GetKeyLength(algorithm);
        Span<byte> key = stackalloc byte[32];
        var keySlice = key[..keyLength];

        byte[]? plaintextBytes = null;
        try
        {
            SsisCryptoPrimitives.DeriveKey(passwordUtf8, salt, algorithm, keySlice);
            plaintextBytes = SsisCryptoPrimitives.DecryptCbc(ciphertext, keySlice, iv, algorithm, padding);

            var payloadSpan = plaintextBytes.AsSpan();
            // Strip optional UTF-8 BOM (EF BB BF) emitted by SSIS project/parameter encryption.
            if (payloadSpan.Length >= 3 && payloadSpan[0] == 0xEF && payloadSpan[1] == 0xBB && payloadSpan[2] == 0xBF)
            {
                payloadSpan = payloadSpan[3..];
            }

            if (payloadSpan.IsEmpty)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; decrypted content is empty.");
            }

            string decodedXml;
            try
            {
                decodedXml = SsisCryptoPrimitives.StrictUtf8NoBom.GetString(payloadSpan);
            }
            catch (DecoderFallbackException)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; the password may be incorrect or the ciphertext is corrupted.");
            }

            XDocument innerDoc;
            try
            {
                // Apply strict XML hardening (BoundedXmlTextReader, DtdProcessing.Prohibit, XmlResolver=null, depth & char caps)
                // to every decrypted inner XML payload so encrypted ciphertext cannot smuggle XXE or XML bombs.
                innerDoc = SsisXml.Parse(decodedXml, _xmlLimits);
            }
            catch (SsisCoreException error) when (error.Code is SsisErrorCodes.XmlSecurityViolation or SsisErrorCodes.XmlDepthExceeded or SsisErrorCodes.XmlTooLarge)
            {
                throw;
            }
            catch (SsisCoreException)
            {
                // Never include XmlException text or decrypted content in the exception message.
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; the password may be incorrect or the decrypted XML is invalid.");
            }

            return innerDoc.Root ?? throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; decrypted XML has no root element.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
            if (plaintextBytes is not null)
            {
                CryptographicOperations.ZeroMemory(plaintextBytes);
            }
        }
    }

    private XElement EncryptElementAsXmlEnc(XElement element, ReadOnlySpan<byte> passwordUtf8, SsisCipherAlgorithm algorithm)
    {
        var keyLength = SsisCryptoPrimitives.GetKeyLength(algorithm);
        var blockSize = SsisCryptoPrimitives.GetBlockSize(algorithm);
        var saltLength = SsisCryptoPrimitives.GetSaltLength(algorithm);

        Span<byte> key = stackalloc byte[32];
        var keySlice = key[..keyLength];
        var salt = new byte[saltLength];
        var iv = new byte[blockSize];
        byte[]? plaintextBytes = null;

        try
        {
            RandomNumberGenerator.Fill(salt);
            RandomNumberGenerator.Fill(iv);
            SsisCryptoPrimitives.DeriveKey(passwordUtf8, salt, algorithm, keySlice);

            plaintextBytes = SerializeElementUtf8(element, includeBom: false);
            var ciphertext = SsisCryptoPrimitives.EncryptCbc(plaintextBytes, keySlice, iv, algorithm, SsisPaddingScheme.Iso10126);

            // W3C XML Encryption prepends IV to CipherValue.
            var cipherValueBytes = new byte[iv.Length + ciphertext.Length];
            iv.CopyTo(cipherValueBytes, 0);
            ciphertext.CopyTo(cipherValueBytes, iv.Length);

            var encNs = SsisNamespaces.XmlEnc;
            return new XElement(
                encNs + "EncryptedData",
                new XAttribute("Type", SsisCryptoPrimitives.XmlEncElementTypeUri),
                new XAttribute("Salt", Convert.ToBase64String(salt)),
                new XAttribute("IV", Convert.ToBase64String(iv)),
                new XElement(
                    encNs + "EncryptionMethod",
                    new XAttribute("Algorithm", SsisCryptoPrimitives.GetAlgorithmUri(algorithm))),
                new XElement(
                    encNs + "CipherData",
                    new XElement(encNs + "CipherValue", Convert.ToBase64String(cipherValueBytes))));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
            if (plaintextBytes is not null)
            {
                CryptographicOperations.ZeroMemory(plaintextBytes);
            }
        }
    }

    private SsisEncryptedValue EncryptElementAsSsisAttributePayload(XElement element, ReadOnlySpan<byte> passwordUtf8, SsisCipherAlgorithm algorithm)
    {
        var keyLength = SsisCryptoPrimitives.GetKeyLength(algorithm);
        var blockSize = SsisCryptoPrimitives.GetBlockSize(algorithm);
        var saltLength = SsisCryptoPrimitives.GetSaltLength(algorithm);

        Span<byte> key = stackalloc byte[32];
        var keySlice = key[..keyLength];
        var salt = new byte[saltLength];
        var iv = new byte[blockSize];
        byte[]? plaintextBytes = null;

        try
        {
            RandomNumberGenerator.Fill(salt);
            RandomNumberGenerator.Fill(iv);
            SsisCryptoPrimitives.DeriveKey(passwordUtf8, salt, algorithm, keySlice);

            plaintextBytes = SerializeElementUtf8(element, includeBom: true);
            var ciphertext = SsisCryptoPrimitives.EncryptCbc(plaintextBytes, keySlice, iv, algorithm, SsisPaddingScheme.Pkcs7);

            return new SsisEncryptedValue(
                Convert.ToBase64String(ciphertext),
                Convert.ToBase64String(salt),
                Convert.ToBase64String(iv),
                algorithm);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
            if (plaintextBytes is not null)
            {
                CryptographicOperations.ZeroMemory(plaintextBytes);
            }
        }
    }

    private static byte[] SerializeElementUtf8(XElement element, bool includeBom)
    {
        using var ms = new MemoryStream(256);
        try
        {
            var settings = new XmlWriterSettings
            {
                Encoding = includeBom ? SsisCryptoPrimitives.Utf8WithBom : SsisCryptoPrimitives.StrictUtf8NoBom,
                OmitXmlDeclaration = true,
                Indent = false,
                NewLineHandling = NewLineHandling.Entitize,
                CheckCharacters = true,
                CloseOutput = false,
            };

            using (var writer = XmlWriter.Create(ms, settings))
            {
                element.WriteTo(writer);
            }

            return ms.ToArray();
        }
        finally
        {
            if (ms.TryGetBuffer(out var segment) && segment.Array is not null)
            {
                CryptographicOperations.ZeroMemory(segment.Array);
            }
        }
    }

    private static void ExtractInlineConnectionPasswords(XElement root)
    {
        // 1. Inner <DTS:ConnectionManager DTS:ConnectionString="..."> elements inside <DTS:ObjectData>
        foreach (var cmEl in root.Descendants(SsisNamespaces.Dts + "ConnectionManager"))
        {
            var connStrAttr = cmEl.Attribute(SsisNamespaces.Dts + "ConnectionString");
            if (connStrAttr is null || string.IsNullOrWhiteSpace(connStrAttr.Value))
            {
                continue;
            }

            if (ConnectionStringSanitizer.TryExtractAndStripSensitiveKeys(connStrAttr.Value, out var extractedSecrets, out var sanitizedConnectionString))
            {
                connStrAttr.Value = sanitizedConnectionString;
                foreach (var (rawKey, secretValue) in extractedSecrets)
                {
                    if (secretValue.Length == 0)
                    {
                        continue;
                    }

                    var isPrimaryPassword = rawKey.Equals("Password", StringComparison.OrdinalIgnoreCase)
                        || rawKey.Equals("Pwd", StringComparison.OrdinalIgnoreCase);
                    var nameAttr = isPrimaryPassword ? "Password" : rawKey;

                    var existingNodes = isPrimaryPassword
                        ? cmEl.Elements().Where(e =>
                            (e.Name == SsisNamespaces.Dts + "Password"
                                && (e.Attribute(SsisNamespaces.Dts + "Name") is null
                                    || string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")!.Value, "Password", StringComparison.OrdinalIgnoreCase)
                                    || string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")!.Value, "Pwd", StringComparison.OrdinalIgnoreCase)))
                            || IsEncryptedDataElement(e)).ToList()
                        : cmEl.Elements().Where(e =>
                            e.Name == SsisNamespaces.Dts + "Password"
                            && string.Equals(e.Attribute(SsisNamespaces.Dts + "Name")?.Value, nameAttr, StringComparison.OrdinalIgnoreCase)).ToList();

                    var newPasswordEl = new XElement(
                        SsisNamespaces.Dts + "Password",
                        new XAttribute(SsisNamespaces.Dts + "Name", nameAttr),
                        new XAttribute("Sensitive", "1"),
                        secretValue);

                    if (existingNodes.Count > 0)
                    {
                        existingNodes[0].ReplaceWith(newPasswordEl);
                        for (var i = 1; i < existingNodes.Count; i++)
                        {
                            existingNodes[i].Remove();
                        }
                    }
                    else
                    {
                        cmEl.Add(newPasswordEl);
                    }
                }
            }
        }

        // 2. Sensitive password XML attributes on connection elements inside <DTS:ObjectData>
        //    (e.g., DTS:ServerPassword, DTS:ProxyPassword, DTS:FtpPassword, DTS:SmtpPassword on
        //    <DTS:FtpConnection>, <DTS:HttpConnection>, <DTS:SmtpConnection>, or custom elements).
        foreach (var cmContainer in root.DescendantsAndSelf(SsisNamespaces.Dts + "ConnectionManager"))
        {
            var objectData = cmContainer.Element(SsisNamespaces.Dts + "ObjectData");
            if (objectData is null)
            {
                continue;
            }

            foreach (var el in objectData.Descendants())
            {
                if (IsEncryptedDataElement(el))
                {
                    continue;
                }

                var sensitiveAttrs = el.Attributes()
                    .Where(a => !a.IsNamespaceDeclaration
                        && !a.Name.LocalName.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase)
                        && ConnectionStringSanitizer.IsSensitiveConnectionKey(a.Name.LocalName))
                    .ToList();

                foreach (var attr in sensitiveAttrs)
                {
                    var localName = attr.Name.LocalName;
                    var secretVal = attr.Value;
                    attr.Remove();

                    if (string.IsNullOrEmpty(secretVal))
                    {
                        continue;
                    }

                    var canonicalElementLocalName =
                        localName.Equals("Password", StringComparison.OrdinalIgnoreCase) ? "Password" :
                        localName.Equals("ServerPassword", StringComparison.OrdinalIgnoreCase) ? "ServerPassword" :
                        localName.Equals("ProxyPassword", StringComparison.OrdinalIgnoreCase) ? "ProxyPassword" :
                        localName.Equals("FtpPassword", StringComparison.OrdinalIgnoreCase) ? "FtpPassword" :
                        localName.Equals("SmtpPassword", StringComparison.OrdinalIgnoreCase) ? "SmtpPassword" :
                        "Password";
                    var targetElemName = SsisNamespaces.Dts + canonicalElementLocalName;
                    var isPrimaryAttr = localName.Equals("Password", StringComparison.OrdinalIgnoreCase)
                        || localName.Equals("Pwd", StringComparison.OrdinalIgnoreCase);
                    var existingChildren = isPrimaryAttr
                        ? el.Elements().Where(c =>
                            c.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase)
                            && (c.Attribute(SsisNamespaces.Dts + "Name") is null
                                || string.Equals(c.Attribute(SsisNamespaces.Dts + "Name")!.Value, "Password", StringComparison.OrdinalIgnoreCase)
                                || string.Equals(c.Attribute(SsisNamespaces.Dts + "Name")!.Value, "Pwd", StringComparison.OrdinalIgnoreCase))).ToList()
                        : el.Elements().Where(c =>
                            c.Name.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase)
                            || (c.Name == SsisNamespaces.Dts + "Password"
                                && string.Equals(c.Attribute(SsisNamespaces.Dts + "Name")?.Value, localName, StringComparison.OrdinalIgnoreCase))).ToList();

                    var newChild = new XElement(
                        targetElemName,
                        new XAttribute(SsisNamespaces.Dts + "Name", localName),
                        new XAttribute("Sensitive", "1"),
                        secretVal);

                    if (existingChildren.Count > 0)
                    {
                        existingChildren[0].ReplaceWith(newChild);
                        for (var i = 1; i < existingChildren.Count; i++)
                        {
                            existingChildren[i].Remove();
                        }
                    }
                    else
                    {
                        el.Add(newChild);
                    }
                }
            }
        }
    }

    private static XElement CloneStandaloneElement(XElement element)
    {
        var clone = new XElement(element);
        var usedNamespaces = new HashSet<XNamespace>();
        foreach (var el in clone.DescendantsAndSelf())
        {
            if (el.Name.Namespace != XNamespace.None)
            {
                usedNamespaces.Add(el.Name.Namespace);
            }
            foreach (var attr in el.Attributes())
            {
                if (!attr.IsNamespaceDeclaration && attr.Name.Namespace != XNamespace.None && attr.Name.Namespace != XNamespace.Xml)
                {
                    usedNamespaces.Add(attr.Name.Namespace);
                }
            }
        }

        foreach (var ns in usedNamespaces)
        {
            var prefix = element.GetPrefixOfNamespace(ns);
            if (!string.IsNullOrEmpty(prefix))
            {
                var declName = XNamespace.Xmlns + prefix;
                if (clone.Attribute(declName) is null)
                {
                    clone.Add(new XAttribute(declName, ns.NamespaceName));
                }
            }
        }

        return clone;
    }

    private static void StripRedundantNamespaceDeclarations(XElement element, XElement? targetParent)
    {
        if (targetParent is null)
        {
            return;
        }

        var redundant = element.Attributes()
            .Where(a => a.IsNamespaceDeclaration
                && a.Name.Namespace == XNamespace.Xmlns
                && string.Equals(targetParent.GetNamespaceOfPrefix(a.Name.LocalName)?.NamespaceName, a.Value, StringComparison.Ordinal))
            .ToList();

        foreach (var attr in redundant)
        {
            attr.Remove();
        }
    }

    private static void SetSsisEncryptionAttributes(XElement element, SsisEncryptedValue encrypted, SsisCipherAlgorithm algorithm)
    {
        RemoveSsisEncryptionAttributes(element);
        if (element.GetPrefixOfNamespace(SsisNamespaces.Ssis) is null && element.Attribute(XNamespace.Xmlns + "SSIS") is null)
        {
            element.Add(new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName));
        }

        element.SetAttributeValue(SsisNamespaces.Ssis + "Salt", encrypted.SaltBase64);
        element.SetAttributeValue(SsisNamespaces.Ssis + "IV", encrypted.IvBase64);
        if (algorithm == SsisCipherAlgorithm.Aes256Cbc)
        {
            element.SetAttributeValue(SsisNamespaces.Ssis + "Algorithm", SsisCryptoPrimitives.Aes256CbcAlgorithmUri);
        }
    }

    private static void RemoveSsisEncryptionAttributes(XElement element)
    {
        foreach (var attr in element.Attributes()
            .Where(a => a.Name.LocalName is "Salt" or "IV" or "Algorithm")
            .ToList())
        {
            attr.Remove();
        }
    }

    private static void ValidatePasswordProtectionLevel(SsisProtectionLevel protectionLevel)
    {
        if (protectionLevel is not (SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword))
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "Password encryption requires EncryptSensitiveWithPassword or EncryptAllWithPassword.");
        }
    }

    private static void RejectUnsupportedPackageProtection(XElement root, ReadOnlySpan<byte> passwordUtf8)
    {
        if (HasDpapiEncryptedMarker(root))
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "Package uses DPAPI UserKey encryption, which is not supported by password crypto.");
        }

        var protAttr = root.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value;
        if (protAttr is not null && SsisEnumParsing.TryParseProtectionLevel(protAttr, out var parsed))
        {
            if (parsed is SsisProtectionLevel.EncryptSensitiveWithUserKey
                or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Package protection level is not password-based.");
            }
            if (passwordUtf8.IsEmpty
                && parsed is SsisProtectionLevel.EncryptSensitiveWithPassword
                    or SsisProtectionLevel.EncryptAllWithPassword)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.InvalidPassword,
                    "SSIS protection password cannot be empty.");
            }
        }
    }

    private static bool HasDpapiEncryptedMarker(XElement root) =>
        root.DescendantsAndSelf().Any(el =>
            el.Attributes().Any(a => SsisCiphertext.IsMark(a.Name, a.Value))
            && !IsEncryptedDataElement(el)
            && !HasSsisEncryptionAttributes(el));

    private static bool HasPasswordEncryptedContent(XElement root) =>
        root.DescendantsAndSelf().Any(el => IsEncryptedDataElement(el) || HasSsisEncryptionAttributes(el));

    private static bool IsEncryptedDataElement(XElement element) =>
        element.Name == SsisNamespaces.XmlEnc + "EncryptedData";

    private static bool HasSsisEncryptionAttributes(XElement element) =>
        FindLocalAttribute(element, "Salt") is not null || FindLocalAttribute(element, "IV") is not null;

    private static bool IsSensitivePackageLeafToEncrypt(XElement element)
    {
        if (element.Name == SsisNamespaces.Dts + "PackageParameter"
            || element.Name == SsisNamespaces.Dts + "Variable")
        {
            return false;
        }

        if (element.Parent?.Name == SsisNamespaces.Dts + "PackageParameter"
            && element.Name == SsisNamespaces.Dts + "Property"
            && element.Attribute(SsisNamespaces.Dts + "Name")?.Value == "ParameterValue")
        {
            return false;
        }

        if (element.Parent?.Name == SsisNamespaces.Dts + "Variable"
            && element.Name == SsisNamespaces.Dts + "VariableValue")
        {
            return false;
        }

        if (element.Name == SsisNamespaces.Dts + "Password"
            || element.Name == SsisNamespaces.Dts + "ServerPassword"
            || element.Name == SsisNamespaces.Dts + "ProxyPassword"
            || element.Name == SsisNamespaces.Dts + "FtpPassword"
            || element.Name == SsisNamespaces.Dts + "SmtpPassword")
        {
            return !string.IsNullOrEmpty(element.Value);
        }

        return IsExplicitlySensitiveLeaf(element) && !string.IsNullOrEmpty(element.Value);
    }

    private static bool IsExplicitlySensitiveLeaf(XElement element)
    {
        if (element.HasElements)
        {
            return false;
        }

        return element.Attributes().Any(a =>
            a.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase) && IsSensitiveTrue(a.Value));
    }

    private static bool IsSensitiveTrue(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var trimmed = value.Trim();
        return trimmed is "1" or "-1" || trimmed.Equals("True", StringComparison.OrdinalIgnoreCase);
    }

    private static string? FindLocalAttribute(XElement element, string localName) =>
        element.Attributes().FirstOrDefault(a => a.Name.LocalName == localName)?.Value;

    private static XElement? FindEmbeddedSsisProject(XElement dtprojRoot)
    {
        var modelSpecific = dtprojRoot.Elements().FirstOrDefault(e => e.Name.LocalName == "DeploymentModelSpecificContent");
        var manifest = modelSpecific?.Elements().FirstOrDefault(e => e.Name.LocalName == "Manifest");
        return manifest?.Elements().FirstOrDefault(e => e.Name.LocalName == "Project");
    }

    private static void ValidateXml10Characters(ReadOnlySpan<char> value)
    {
        for (var i = 0; i < value.Length; i++)
        {
            var ch = value[i];
            if (char.IsHighSurrogate(ch))
            {
                if (i + 1 >= value.Length || !char.IsLowSurrogate(value[i + 1]))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Sensitive value contains characters that are not valid in XML 1.0.");
                }
                i++;
                continue;
            }
            if (char.IsLowSurrogate(ch) || !XmlConvert.IsXmlChar(ch))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Sensitive value contains characters that are not valid in XML 1.0.");
            }
        }
    }

    private static void ValidateArchiveBounds(ZipArchive archive)
    {
        if (archive.Entries.Count > MaxIspacEntries)
        {
            throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, "SSIS .ispac archive exceeds the maximum entry count.");
        }

        long totalDeclared = 0;
        foreach (var entry in archive.Entries)
        {
            if (entry.Length < 0)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac entry has an invalid negative size.");
            }
            if (entry.Length > MaxIspacSingleEntryBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, "SSIS .ispac entry exceeds the maximum allowed size.");
            }
            totalDeclared += entry.Length;
            if (totalDeclared > MaxIspacTotalUncompressedBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, "SSIS .ispac archive exceeds the maximum total uncompressed size.");
            }
        }
    }

    private static string NormalizeAndValidateZipEntryName(string entryName)
    {
        if (string.IsNullOrWhiteSpace(entryName))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "SSIS .ispac contains an unsafe entry path.");
        }

        // Reject percent-encoded null/separators/colons before URI-unescaping OPC entry names.
        if (entryName.Contains("%00", StringComparison.OrdinalIgnoreCase)
            || entryName.Contains("%2f", StringComparison.OrdinalIgnoreCase)
            || entryName.Contains("%5c", StringComparison.OrdinalIgnoreCase)
            || entryName.Contains("%3a", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "SSIS .ispac entry name contains prohibited percent-encoded path characters.");
        }

        var unescaped = entryName.Contains('%') ? Uri.UnescapeDataString(entryName) : entryName;
        foreach (var ch in unescaped)
        {
            if (ch == '\0' || char.IsControl(ch))
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "SSIS .ispac entry name contains prohibited control characters.");
            }
        }

        var normalized = unescaped.Replace('\\', '/');
        if (normalized.StartsWith('/') || normalized.EndsWith('/'))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "SSIS .ispac contains an unsafe entry path.");
        }

        foreach (var seg in normalized.Split('/'))
        {
            if (seg.Length == 0 || seg == ".")
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "SSIS .ispac contains an empty or '.' path segment.");
            }
        }

        // Delegate segment/reserved-name/wildcard/ADS/traversal validation to SsisPathGuard for full parity.
        return SsisPathGuard.NormalizeRelativeSsisPath(normalized);
    }

    private static void WriteArchiveEntry(ZipArchive archive, string entryName, string content)
    {
        var outEntry = archive.CreateEntry(entryName, CompressionLevel.Optimal);
        using var stream = outEntry.Open();
        using var writer = new StreamWriter(stream, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        writer.Write(content);
    }

    private static string ReadBoundedEntryText(ZipArchiveEntry entry, ref long totalReadAcrossArchive)
    {
        using var stream = entry.Open();
        using var ms = new MemoryStream();
        var buffer = new byte[16 * 1024];
        try
        {
            long entryRead = 0;
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                entryRead += read;
                totalReadAcrossArchive += read;
                if (entryRead > MaxIspacSingleEntryBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, "SSIS .ispac entry exceeds the maximum allowed uncompressed size.");
                }
                if (totalReadAcrossArchive > MaxIspacTotalUncompressedBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.XmlTooLarge, "SSIS .ispac archive exceeds the maximum total uncompressed size.");
                }
                ms.Write(buffer, 0, read);
            }

            ms.Position = 0;
            using var reader = new StreamReader(ms, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
            return reader.ReadToEnd();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(buffer);
            if (ms.TryGetBuffer(out var segment) && segment.Array is not null)
            {
                CryptographicOperations.ZeroMemory(segment.Array);
            }
        }
    }
}
