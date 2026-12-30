using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;

namespace Varia.Ssis.Core;

public static class SsisCiphertext
{
    /// <summary>
    /// Whether the file is encrypted as a whole, with a password or a user key, so that nothing in it can be read, not even which
    /// values are sensitive. It then parses as an empty document, which must not be written back. Only the root and its children
    /// count: a file whose sensitive values alone are encrypted has its marks further down. Text in a root without elements counts
    /// too, since only ciphertext stands there.
    /// </summary>
    public static bool IsWholeFile(XElement? root) => root is not null
        && (IsEncryptedData(root)
            || root.Elements().Any(IsEncryptedData)
            || root.Attributes().Any(attribute => attribute.Name.LocalName is "Salt" or "IV" || IsMark(attribute.Name, attribute.Value))
            || (!root.HasElements && !string.IsNullOrWhiteSpace(root.Value)));

    /// <summary>Throws for a file that <see cref="IsWholeFile"/> says cannot be read. Call it on what is to be parsed, after any decryption.</summary>
    public static void RequireReadable(XDocument document, string fileName)
    {
        if (IsWholeFile(document.Root)) throw Unreadable(fileName);
    }

    public static SsisCoreException Unreadable(string fileName) => new(
        SsisCryptoErrorCodes.UnsupportedProtectionLevel,
        $"{fileName} is encrypted as a whole and Varia cannot decrypt it, so it can be neither read nor changed here. If it is encrypted with a user key, open it in Visual Studio as the Windows user who encrypted it.");

    private static bool IsEncryptedData(XElement element) => element.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Whether a sensitive value read from a file is still ciphertext: a nested encrypted element, or a password's salt or IV,
    /// or the <c>Encrypted</c> mark, which is all that UserKey (DPAPI) protection leaves.
    /// </summary>
    internal static bool Is(XElement? encryptedElement, string? salt, string? iv, IReadOnlyDictionary<XName, string> otherAttributes) =>
        encryptedElement is not null || !string.IsNullOrEmpty(salt) || !string.IsNullOrEmpty(iv)
        || otherAttributes.Any(attribute => IsMark(attribute.Key, attribute.Value));

    internal static bool IsMark(XName name, string value) =>
        name.LocalName.Equals("Encrypted", StringComparison.OrdinalIgnoreCase)
        && value.Trim() is var text && (text is "1" or "-1" || text.Equals("True", StringComparison.OrdinalIgnoreCase));
}
