using System.Xml.Linq;

namespace Varia.Ssis.Core;

internal static class SsisCiphertext
{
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
