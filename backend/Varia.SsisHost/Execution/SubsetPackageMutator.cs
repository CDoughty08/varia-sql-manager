using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using System.Xml;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Execution;

internal sealed class SubsetMutationResult
{
    public SubsetMutationResult(
        string effectiveXml,
        IReadOnlyList<string> selectedExecutableIds,
        IReadOnlyList<string> skippedExecutableIds)
    {
        EffectiveXml = effectiveXml;
        SelectedExecutableIds = selectedExecutableIds;
        SkippedExecutableIds = skippedExecutableIds;
    }

    public string EffectiveXml { get; }
    public IReadOnlyList<string> SelectedExecutableIds { get; }
    public IReadOnlyList<string> SkippedExecutableIds { get; }
}

/// <summary>
/// Clones and mutates package XML strictly in memory for Ctrl+Click partial subset execution:
/// disables unselected executables while preserving ALL package variables, project/package parameters,
/// connection managers, ancestor containers of selected tasks, and descendants of selected containers.
/// Never touches .dtsx files on disk.
/// </summary>
internal static class SubsetPackageMutator
{
    private const string DtsNamespace = "www.microsoft.com/SqlServer/Dts";
    private const int MaxDepth = 64;
    private const long MaxDocumentChars = 64L * 1024 * 1024;

    private sealed class ExecNode
    {
        public ExecNode(XmlElement element, ExecNode? parent, string? dtsId, string? refId, string? objectName)
        {
            Element = element;
            Parent = parent;
            DtsId = dtsId;
            RefId = refId;
            ObjectName = objectName;
        }

        public XmlElement Element { get; }
        public ExecNode? Parent { get; }
        public string? DtsId { get; }
        public string? RefId { get; }
        public string? ObjectName { get; }
        public List<ExecNode> Children { get; } = new();
        public bool KeepEnabled { get; set; }
        public bool SelectedDirectly { get; set; }

        public string PrimaryId => !string.IsNullOrEmpty(DtsId)
            ? DtsId!
            : !string.IsNullOrEmpty(RefId)
                ? RefId!
                : ObjectName ?? string.Empty;
    }

    public static SubsetMutationResult MutateForSubset(string packageXml, IReadOnlyList<string> selectedIds)
    {
        if (string.IsNullOrWhiteSpace(packageXml))
            throw new RequestException("INVALID_PARAMS", "Package XML must not be empty.");
        if (selectedIds is null || selectedIds.Count == 0)
            throw new RequestException("INVALID_PARAMS", "Partial subset execution requires at least one selected executable.");

        var doc = LoadHardenedXml(packageXml);
        var root = doc.DocumentElement;
        if (root is null || !string.Equals(root.LocalName, "Executable", StringComparison.Ordinal))
            throw new RequestException("INVALID_PARAMS", "Package XML root element must be DTS:Executable.");

        var allNodes = new List<ExecNode>();
        CollectControlFlowExecutables(root, parent: null, allNodes, depth: 0);
        if (allNodes.Count == 0)
            throw new RequestException("NOT_FOUND", "The package contains no control flow executables to run.");

        var matched = new HashSet<ExecNode>();
        foreach (var rawTarget in selectedIds)
        {
            var target = rawTarget?.Trim();
            if (string.IsNullOrEmpty(target)) continue;
            var hit = ResolveNodeWithPriority(allNodes, target!);
            if (hit is not null)
            {
                matched.Add(hit);
                hit.SelectedDirectly = true;
            }
        }

        if (matched.Count == 0)
            throw new RequestException("NOT_FOUND", "None of the selected executables were found in the package.");

        // Mark every selected node, all of its ancestor containers, and all of its descendants as kept.
        foreach (var node in matched)
        {
            MarkAncestors(node);
            MarkDescendants(node);
        }

        var selectedOut = new List<string>(matched.Count);
        var skippedOut = new List<string>();

        foreach (var node in allNodes)
        {
            if (node.KeepEnabled)
            {
                if (node.SelectedDirectly)
                    selectedOut.Add(node.PrimaryId);

                // Ensure selected nodes and their ancestor containers are not blocked by a parent Disable flag.
                // Descendants that were already explicitly disabled in the source package remain untouched.
                if (node.SelectedDirectly || IsAncestorOfSelected(node))
                    SetDisabled(node.Element, disabled: false);
            }
            else
            {
                SetDisabled(node.Element, disabled: true);
                if (!string.IsNullOrEmpty(node.PrimaryId))
                    skippedOut.Add(node.PrimaryId);
            }
        }

        var settings = new XmlWriterSettings
        {
            Encoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            Indent = false,
            OmitXmlDeclaration = !packageXml.TrimStart().StartsWith("<?xml", StringComparison.OrdinalIgnoreCase),
            CloseOutput = false
        };
        var sb = new StringBuilder(packageXml.Length + 256);
        using (var sw = new Utf8StringWriter(sb))
        using (var writer = XmlWriter.Create(sw, settings))
        {
            doc.Save(writer);
        }

        return new SubsetMutationResult(sb.ToString(), selectedOut, skippedOut);
    }

    internal static IEnumerable<(object Exec, object? Parent, string? Id, string? RefId, string? Name)> RuntimeExecutables(
        object container, int depth = 0)
    {
        if (depth > MaxDepth) yield break;
        var execs = container.GetType().GetProperty("Executables")?.GetValue(container) as IEnumerable;
        if (execs is null) yield break;
        foreach (var item in execs)
        {
            if (item is null) continue;
            var t = item.GetType();
            var id = t.GetProperty("ID")?.GetValue(item)?.ToString();
            var refId = t.GetProperty("RefId")?.GetValue(item)?.ToString()
                ?? t.GetProperty("PackagePath")?.GetValue(item)?.ToString();
            var name = t.GetProperty("Name")?.GetValue(item)?.ToString();
            yield return (item, depth == 0 ? null : container, id, refId, name);
            foreach (var child in RuntimeExecutables(item, depth + 1))
                yield return child;
        }
    }

    /// <summary>
    /// Applies partial subset disabling directly to a runtime ManagedDTS Package object (used for in-memory
    /// Project.OpenProject(MemoryStream) runs where the package was not loaded via LoadFromXml).
    /// </summary>
    public static (IReadOnlyList<string> SelectedIds, IReadOnlyList<string> SkippedIds) ApplyToRuntimePackage(
        object package,
        IReadOnlyList<string> selectedIds)
    {
        if (package is null) throw new ArgumentNullException(nameof(package));
        if (selectedIds is null || selectedIds.Count == 0)
            throw new RequestException("INVALID_PARAMS", "Partial subset execution requires at least one selected executable.");

        var all = RuntimeExecutables(package).ToList();
        var refComparer = ReferenceEqualityComparer.Instance;
        var parentMap = new Dictionary<object, object?>(refComparer);
        var childrenMap = new Dictionary<object, List<object>>(refComparer);

        foreach (var (item, parentExec, _, _, _) in all)
        {
            parentMap[item] = parentExec;
            if (parentExec is not null)
            {
                if (!childrenMap.TryGetValue(parentExec, out var kids))
                {
                    kids = new List<object>();
                    childrenMap[parentExec] = kids;
                }
                kids.Add(item);
            }
        }

        if (all.Count == 0)
            throw new RequestException("NOT_FOUND", "The package contains no control flow executables to run.");

        var matched = new HashSet<object>(refComparer);
        foreach (var rawTarget in selectedIds)
        {
            var target = rawTarget?.Trim();
            if (string.IsNullOrEmpty(target)) continue;

            object? found = null;
            foreach (var entry in all) { if (MatchesIdentifier(entry.Id, target!)) { found = entry.Exec; break; } }
            if (found is null)
                foreach (var entry in all) { if (MatchesIdentifier(entry.RefId, target!)) { found = entry.Exec; break; } }
            if (found is null)
                foreach (var entry in all) { if (MatchesIdentifier(entry.Name, target!)) { found = entry.Exec; break; } }
            if (found is not null) matched.Add(found);
        }

        if (matched.Count == 0)
            throw new RequestException("NOT_FOUND", "None of the selected executables were found in the package.");

        var keep = new HashSet<object>(refComparer);
        var ancestors = new HashSet<object>(refComparer);
        void AddDescendants(object node)
        {
            keep.Add(node);
            if (!childrenMap.TryGetValue(node, out var kids)) return;
            foreach (var kid in kids) AddDescendants(kid);
        }

        foreach (var node in matched)
        {
            keep.Add(node);
            if (parentMap.TryGetValue(node, out var cur))
            {
                while (cur is not null)
                {
                    keep.Add(cur);
                    ancestors.Add(cur);
                    parentMap.TryGetValue(cur, out cur);
                }
            }
            AddDescendants(node);
        }

        var selectedOut = new List<string>(matched.Count);
        var skippedOut = new List<string>();

        foreach (var entry in all)
        {
            var primary = entry.Id ?? entry.RefId ?? entry.Name ?? string.Empty;
            var disableProp = entry.Exec.GetType().GetProperty("Disable");
            if (keep.Contains(entry.Exec))
            {
                // Re-enable matched executables and their ancestor containers (matching MutateForSubset),
                // while preserving explicitly disabled descendants inside a selected container.
                var isMatched = matched.Contains(entry.Exec);
                if (isMatched || ancestors.Contains(entry.Exec))
                {
                    if (disableProp?.CanWrite == true)
                        disableProp.SetValue(entry.Exec, false);
                    ClearRuntimeDisableExpression(entry.Exec);
                }
                if (isMatched)
                {
                    selectedOut.Add(primary);
                }
            }
            else
            {
                if (disableProp?.CanWrite == true) disableProp.SetValue(entry.Exec, true);
                ClearRuntimeDisableExpression(entry.Exec);
                if (!string.IsNullOrEmpty(primary)) skippedOut.Add(primary);
            }
        }

        return (selectedOut, skippedOut);
    }

    private sealed class ReferenceEqualityComparer : IEqualityComparer<object>
    {
        public static readonly ReferenceEqualityComparer Instance = new();
        public new bool Equals(object? x, object? y) => ReferenceEquals(x, y);
        public int GetHashCode(object obj) => RuntimeHelpers.GetHashCode(obj);
    }

    private static XmlDocument LoadHardenedXml(string xml)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxDocumentChars,
            IgnoreComments = false,
            IgnoreProcessingInstructions = false
        };
        var doc = new XmlDocument { XmlResolver = null, PreserveWhitespace = true };
        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            doc.Load(reader);
            return doc;
        }
        catch (XmlException ex)
        {
            throw new RequestException("INVALID_PARAMS", "Package XML is malformed: " + ex.Message);
        }
    }

    private static void CollectControlFlowExecutables(XmlElement containerElement, ExecNode? parent, List<ExecNode> output, int depth)
    {
        if (depth > MaxDepth) return;

        foreach (XmlNode child in containerElement.ChildNodes)
        {
            if (child is not XmlElement elem) continue;
            // Format v8 nests child executables under <DTS:Executables>.
            if (string.Equals(elem.LocalName, "Executables", StringComparison.Ordinal))
            {
                foreach (XmlNode grand in elem.ChildNodes)
                {
                    if (grand is XmlElement execElem && string.Equals(execElem.LocalName, "Executable", StringComparison.Ordinal))
                    {
                        AddExecutable(execElem, parent, output, depth + 1);
                    }
                }
            }
            // Legacy format v2/v6 nests child <DTS:Executable> directly under the parent executable.
            else if (string.Equals(elem.LocalName, "Executable", StringComparison.Ordinal))
            {
                AddExecutable(elem, parent, output, depth + 1);
            }
        }
    }

    private static void AddExecutable(XmlElement execElem, ExecNode? parent, List<ExecNode> output, int depth)
    {
        var dtsId = GetDtsValue(execElem, "DTSID");
        var refId = GetDtsValue(execElem, "refId");
        var objectName = GetDtsValue(execElem, "ObjectName");
        var node = new ExecNode(execElem, parent, dtsId, refId, objectName);
        output.Add(node);
        parent?.Children.Add(node);
        CollectControlFlowExecutables(execElem, node, output, depth);
    }

    private static ExecNode? ResolveNodeWithPriority(List<ExecNode> allNodes, string target)
    {
        foreach (var node in allNodes)
        {
            if (MatchesIdentifier(node.DtsId, target)) return node;
        }
        foreach (var node in allNodes)
        {
            if (MatchesIdentifier(node.RefId, target)) return node;
        }
        foreach (var node in allNodes)
        {
            if (MatchesIdentifier(node.ObjectName, target)) return node;
        }
        return null;
    }

    private static bool MatchesIdentifier(string? candidate, string target)
    {
        if (string.IsNullOrWhiteSpace(candidate)) return false;
        var a = candidate!.Trim();
        var b = target.Trim();
        if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
        // Tolerate braced vs unbraced GUIDs ({GUID} vs GUID).
        var aClean = a.Trim('{', '}');
        var bClean = b.Trim('{', '}');
        return aClean.Length >= 32 && string.Equals(aClean, bClean, StringComparison.OrdinalIgnoreCase);
    }

    private static void MarkAncestors(ExecNode node)
    {
        var cur = node;
        while (cur is not null)
        {
            cur.KeepEnabled = true;
            cur = cur.Parent;
        }
    }

    private static void MarkDescendants(ExecNode node)
    {
        node.KeepEnabled = true;
        foreach (var child in node.Children)
            MarkDescendants(child);
    }

    private static bool IsAncestorOfSelected(ExecNode node)
    {
        foreach (var child in node.Children)
        {
            if (child.SelectedDirectly || IsAncestorOfSelected(child))
                return true;
        }
        return false;
    }

    private static string? GetDtsValue(XmlElement element, string name)
    {
        var attr = element.GetAttribute(name, DtsNamespace);
        if (!string.IsNullOrEmpty(attr)) return attr;
        attr = element.GetAttribute("DTS:" + name);
        if (!string.IsNullOrEmpty(attr)) return attr;
        attr = element.GetAttribute(name);
        if (!string.IsNullOrEmpty(attr)) return attr;

        foreach (XmlNode child in element.ChildNodes)
        {
            if (child is not XmlElement prop || !string.Equals(prop.LocalName, "Property", StringComparison.Ordinal))
                continue;
            var propName = prop.GetAttribute("Name", DtsNamespace);
            if (string.IsNullOrEmpty(propName)) propName = prop.GetAttribute("DTS:Name");
            if (string.IsNullOrEmpty(propName)) propName = prop.GetAttribute("Name");
            if (string.Equals(propName, name, StringComparison.OrdinalIgnoreCase))
                return prop.InnerText?.Trim();
        }
        return null;
    }

    private static void ClearRuntimeDisableExpression(object executable)
    {
        var setExpr = executable.GetType().GetMethod(
            "SetExpression",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance,
            binder: null,
            types: new[] { typeof(string), typeof(string) },
            modifiers: null);
        if (setExpr is null) return;

        foreach (var propName in new[] { "Disable", "Disabled" })
        {
            try
            {
                setExpr.Invoke(executable, new object?[] { propName, null });
            }
            catch
            {
                try { setExpr.Invoke(executable, new object?[] { propName, string.Empty }); } catch { }
            }
        }
    }

    private static void RemoveDisablePropertyExpressions(XmlElement element)
    {
        List<XmlNode>? toRemove = null;
        foreach (XmlNode child in element.ChildNodes)
        {
            if (child is not XmlElement propExpr || !string.Equals(propExpr.LocalName, "PropertyExpression", StringComparison.Ordinal))
                continue;
            var propName = propExpr.GetAttribute("Name", DtsNamespace);
            if (string.IsNullOrEmpty(propName)) propName = propExpr.GetAttribute("DTS:Name");
            if (string.IsNullOrEmpty(propName)) propName = propExpr.GetAttribute("Name");
            if (string.Equals(propName, "Disable", StringComparison.OrdinalIgnoreCase)
                || string.Equals(propName, "Disabled", StringComparison.OrdinalIgnoreCase))
            {
                toRemove ??= new List<XmlNode>();
                toRemove.Add(propExpr);
            }
        }

        if (toRemove is not null)
        {
            for (var i = 0; i < toRemove.Count; i++)
                element.RemoveChild(toRemove[i]);
        }
    }

    private static void SetDisabled(XmlElement element, bool disabled)
    {
        // M-43: Always remove Disable/Disabled PropertyExpressions on mutated executables so runtime
        // expressions cannot re-disable subset-included tasks/containers or re-enable skipped tasks.
        RemoveDisablePropertyExpressions(element);

        // Check if legacy <DTS:Property DTS:Name="Disabled"> exists as a direct child.
        XmlElement? legacyProp = null;
        foreach (XmlNode child in element.ChildNodes)
        {
            if (child is XmlElement prop && string.Equals(prop.LocalName, "Property", StringComparison.Ordinal))
            {
                var propName = prop.GetAttribute("Name", DtsNamespace);
                if (string.IsNullOrEmpty(propName)) propName = prop.GetAttribute("DTS:Name");
                if (string.IsNullOrEmpty(propName)) propName = prop.GetAttribute("Name");
                if (string.Equals(propName, "Disabled", StringComparison.OrdinalIgnoreCase))
                {
                    legacyProp = prop;
                    break;
                }
            }
        }

        if (legacyProp is not null)
        {
            legacyProp.InnerText = disabled ? "-1" : "0";
            return;
        }

        // Format v8 uses DTS:Disabled="True" (or absent / "False" when enabled).
        var prefix = element.GetPrefixOfNamespace(DtsNamespace);
        if (string.IsNullOrEmpty(prefix))
            prefix = "DTS";

        if (disabled)
        {
            if (element.HasAttribute("Disabled", DtsNamespace))
                element.SetAttribute("Disabled", DtsNamespace, "True");
            else
            {
                var attr = element.OwnerDocument!.CreateAttribute(prefix, "Disabled", DtsNamespace);
                attr.Value = "True";
                element.Attributes.Append(attr);
            }
        }
        else
        {
            element.RemoveAttribute("Disabled", DtsNamespace);
            element.RemoveAttribute("DTS:Disabled");
            element.RemoveAttribute("Disabled");
        }
    }
}
