using System.Xml.Linq;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Search;

namespace Varia.Ssis.Core;

/// <summary>Offline inspection only reads visible XML, including when a sensitive ancestor wraps a task.</summary>
internal static class SsisInspectionXml
{
    internal static IEnumerable<(string Name, string Label)> ExecuteSqlBindings(XElement task)
    {
        var parameters = 0;
        var results = 0;
        foreach (var binding in task.Elements())
        {
            if (IsSensitiveElement(binding)) continue;
            string label;
            if (binding.Name.LocalName.Equals("ParameterBinding", StringComparison.OrdinalIgnoreCase))
                label = $"Parameter binding {++parameters}";
            else if (binding.Name.LocalName.Equals("ResultBinding", StringComparison.OrdinalIgnoreCase))
                label = $"Result binding {++results}";
            else continue;

            // Only the bound name belongs in the search index and in diagnostics, never the data it holds.
            var name = GetAttrByLocalName(binding, "DtsVariableName")?.Trim();
            if (string.IsNullOrEmpty(name) || name.Length > 2 * SsisDesignValidation.MaxNameChars + 5
                || SsisSolutionSearchEngine.RedactInlineConnectionSecrets(name) != name) continue;
            yield return (name, label);
        }
    }

    internal static string? GetAttrByLocalName(XElement element, string localName) =>
        element.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))?.Value;

    internal static IEnumerable<XElement> EnumerateNonSensitiveElements(XElement root)
    {
        var stack = new Stack<XElement>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var current = stack.Pop();
            if (IsSensitiveElement(current)) continue;
            yield return current;
            foreach (var child in current.Elements().Reverse())
            {
                stack.Push(child);
            }
        }
    }

    internal static bool IsSensitiveElement(XElement element)
    {
        if (element.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
            || element.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        var hasSalt = false;
        var hasIv = false;
        foreach (var attr in element.Attributes())
        {
            if (attr.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                && (attr.Value.Trim() is "1" or "-1" || attr.Value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
            if (attr.Name.LocalName.Equals("state", StringComparison.OrdinalIgnoreCase)
                && attr.Value.Equals("encrypted", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (attr.Name.LocalName.Equals("Salt", StringComparison.Ordinal)) hasSalt = true;
            else if (attr.Name.LocalName.Equals("IV", StringComparison.Ordinal)) hasIv = true;
        }
        return hasSalt && hasIv;
    }
}
