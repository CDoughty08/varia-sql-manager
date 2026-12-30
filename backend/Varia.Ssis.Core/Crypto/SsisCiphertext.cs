using System.Xml.Linq;

namespace Varia.Ssis.Core;

public static class SsisCiphertext
{
    /// <summary>
    /// Whether a sensitive value read from a file is still ciphertext: a nested encrypted element, or a password's salt or IV,
    /// or the <c>Encrypted</c> mark, which is all that UserKey (DPAPI) protection leaves.
    /// </summary>
    internal static bool Is(XElement? encryptedElement, string? salt, string? iv, IReadOnlyDictionary<XName, string> otherAttributes) =>
        encryptedElement is not null || !string.IsNullOrEmpty(salt) || !string.IsNullOrEmpty(iv)
        || otherAttributes.Any(attribute => IsMark(attribute.Key, attribute.Value));

    /// <summary>
    /// Whether the file is encrypted as a whole, so that nothing in it can be read, not even which values are sensitive.
    /// Only the root and its children count: a file whose sensitive values alone are encrypted has its marks further down.
    /// </summary>
    public static bool IsWholeFile(XElement? root)
    {
        if (root is null) return false;
        if (root.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal)
            || root.Elements().Any(element => element.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal))) return true;
        if (root.Attributes().Any(attribute => IsMark(attribute.Name, attribute.Value))) return true;
        bool Has(string name) => root.Attributes().Any(attribute => attribute.Name.LocalName.Equals(name, StringComparison.Ordinal));
        return Has("Salt") && Has("IV");
    }

    internal static bool IsMark(XName name, string value) =>
        name.LocalName.Equals("Encrypted", StringComparison.OrdinalIgnoreCase)
        && value.Trim() is var text && (text is "1" or "-1" || text.Equals("True", StringComparison.OrdinalIgnoreCase));
}
