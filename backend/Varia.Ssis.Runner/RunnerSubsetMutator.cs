using System.IO.Compression;
using System.Text;
using System.Xml;
using Varia.Ssis.Core;

namespace Varia.Ssis.Runner;

internal sealed record RunnerSubsetResult(
    string EffectiveXml,
    IReadOnlyList<string> SelectedExecutableIds,
    IReadOnlyList<string> SkippedExecutableIds);

/// <summary>
/// In-memory package XML encryption guards (fail-closed DPAPI UserKey 1/4 &amp; missing password 2/3)
/// and partial subset / single-container mutator matching <c>Varia.SsisHost</c>.
/// </summary>
internal static class RunnerSubsetMutator
{
    private const string DtsNamespace = "www.microsoft.com/SqlServer/Dts";
    private const int MaxDepth = 64;
    private const long MaxDocumentChars = 64L * 1024 * 1024;
    private const int MaxIspacEntries = 1_024;
    private const long MaxIspacUncompressedBytes = 128L * 1024 * 1024;

    private sealed class ExecNode(XmlElement element, ExecNode? parent, string? dtsId, string? refId, string? objectName)
    {
        public XmlElement Element { get; } = element;
        public ExecNode? Parent { get; } = parent;
        public string? DtsId { get; } = dtsId;
        public string? RefId { get; } = refId;
        public string? ObjectName { get; } = objectName;
        public List<ExecNode> Children { get; } = [];
        public bool KeepEnabled { get; set; }
        public bool SelectedDirectly { get; set; }

        public string PrimaryId => !string.IsNullOrEmpty(DtsId)
            ? DtsId!
            : !string.IsNullOrEmpty(RefId)
                ? RefId!
                : ObjectName ?? string.Empty;
    }

    public static void ValidatePackageEncryptionFailClosed(string packageXml, string? packagePassword)
    {
        if (string.IsNullOrWhiteSpace(packageXml))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Package XML must not be empty.");

        var doc = LoadHardenedXml(packageXml);
        var root = doc.DocumentElement;
        if (root is null)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Package XML has no root element.");

        var prot = ReadProtectionLevel(root);
        if (prot is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RunnerRequestException(
                RunnerErrorCodes.UnsupportedProtectionLevel,
                $"ProtectionLevel '{prot}' (DPAPI UserKey) is unsupported. Re-save the package with EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        if (prot is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword)
        {
            var hasEncryptedData = doc.GetElementsByTagName("EncryptedData").Count > 0;
            if (hasEncryptedData && string.IsNullOrEmpty(packagePassword))
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.PasswordRequired,
                    $"Package uses ProtectionLevel '{prot}' and contains encrypted content. Provide the package password to unlock it.");
            }
        }
    }

    public static void ValidateIspacEncryptionFailClosed(byte[] ispacBytes, string? packageEntryName, string? packagePassword)
    {
        using var ms = new MemoryStream(ispacBytes, writable: false);
        ZipArchive archive;
        try
        {
            archive = new ZipArchive(ms, ZipArchiveMode.Read, leaveOpen: true);
        }
        catch (InvalidDataException ex)
        {
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Invalid .ispac archive: " + ex.Message, ex);
        }

        using (archive)
        {
            if (archive.Entries.Count > MaxIspacEntries)
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "The .ispac archive exceeds the maximum allowed entry count.");

            long totalRead = 0;
            var matchedEntry = false;

            foreach (var entry in archive.Entries)
            {
                if (!entry.FullName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase)) continue;
                var isTarget = string.IsNullOrEmpty(packageEntryName)
                    || string.Equals(entry.FullName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(Path.GetFileName(entry.FullName), Path.GetFileName(packageEntryName), StringComparison.OrdinalIgnoreCase);
                if (!isTarget) continue;

                matchedEntry = true;
                var xml = ReadBoundedEntryUtf8(entry, ref totalRead);
                ValidatePackageEncryptionFailClosed(xml, packagePassword);
            }

            if (!string.IsNullOrEmpty(packageEntryName) && !matchedEntry)
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.NotFound,
                    $"Package entry '{packageEntryName}' was not found inside the .ispac archive.");
            }
        }
    }

    public static RunnerSubsetResult MutateForSubset(string packageXml, IReadOnlyList<string> selectedIds)
    {
        if (string.IsNullOrWhiteSpace(packageXml))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Package XML must not be empty.");
        if (selectedIds is null || selectedIds.Count == 0)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Partial subset execution requires at least one selected executable.");

        var doc = LoadHardenedXml(packageXml);
        var root = doc.DocumentElement;
        if (root is null || !string.Equals(root.LocalName, "Executable", StringComparison.Ordinal))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Package XML root element must be DTS:Executable.");

        var allNodes = new List<ExecNode>();
        CollectControlFlowExecutables(root, parent: null, allNodes, depth: 0);
        if (allNodes.Count == 0)
            throw new RunnerRequestException(RunnerErrorCodes.NotFound, "The package contains no control flow executables to run.");

        var matched = new HashSet<ExecNode>();
        foreach (var rawTarget in selectedIds)
        {
            var target = rawTarget?.Trim();
            if (string.IsNullOrEmpty(target)) continue;
            var hit = ResolveNodeWithPriority(allNodes, target);
            if (hit is not null)
            {
                matched.Add(hit);
                hit.SelectedDirectly = true;
            }
        }

        if (matched.Count == 0)
            throw new RunnerRequestException(RunnerErrorCodes.NotFound, "None of the selected executables were found in the package.");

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
            CloseOutput = false,
        };
        var sb = new StringBuilder(packageXml.Length + 256);
        using (var sw = new StringWriter(sb))
        using (var writer = XmlWriter.Create(sw, settings))
        {
            doc.Save(writer);
        }

        return new RunnerSubsetResult(sb.ToString(), selectedOut, skippedOut);
    }

    public static (IReadOnlyList<string> SelectedIds, IReadOnlyList<string> SkippedIds) ApplySubsetToModel(
        DtsxPackage package,
        IReadOnlyList<string> selectedIds)
    {
        var all = new List<(DtsxExecutable Exec, DtsxExecutable? Parent)>();
        var parentMap = new Dictionary<DtsxExecutable, DtsxExecutable?>(ReferenceEqualityComparer.Instance);
        var childrenMap = new Dictionary<DtsxExecutable, List<DtsxExecutable>>(ReferenceEqualityComparer.Instance);

        void Walk(IReadOnlyList<DtsxExecutable> list, DtsxExecutable? parent, int depth)
        {
            if (depth > MaxDepth) return;
            foreach (var item in list)
            {
                all.Add((item, parent));
                parentMap[item] = parent;
                if (parent is not null)
                {
                    if (!childrenMap.TryGetValue(parent, out var kids))
                    {
                        kids = [];
                        childrenMap[parent] = kids;
                    }
                    kids.Add(item);
                }
                Walk(item.Executables, item, depth + 1);
            }
        }

        Walk(package.Executables, null, 0);
        if (all.Count == 0)
            throw new RunnerRequestException(RunnerErrorCodes.NotFound, "The package contains no control flow executables to run.");

        var matched = new HashSet<DtsxExecutable>(ReferenceEqualityComparer.Instance);
        foreach (var rawTarget in selectedIds)
        {
            var target = rawTarget?.Trim();
            if (string.IsNullOrEmpty(target)) continue;
            var hit = all.FirstOrDefault(e => MatchesIdentifier(e.Exec.DtsId, target)).Exec
                ?? all.FirstOrDefault(e => MatchesIdentifier(e.Exec.RefId, target)).Exec
                ?? all.FirstOrDefault(e => MatchesIdentifier(e.Exec.ObjectName, target)).Exec;
            if (hit is not null) matched.Add(hit);
        }

        if (matched.Count == 0)
            throw new RunnerRequestException(RunnerErrorCodes.NotFound, "None of the selected executables were found in the package.");

        var keep = new HashSet<DtsxExecutable>(ReferenceEqualityComparer.Instance);
        var ancestors = new HashSet<DtsxExecutable>(ReferenceEqualityComparer.Instance);

        void MarkDown(DtsxExecutable node)
        {
            keep.Add(node);
            if (!childrenMap.TryGetValue(node, out var kids)) return;
            foreach (var kid in kids) MarkDown(kid);
        }

        foreach (var node in matched)
        {
            keep.Add(node);
            var cur = parentMap.GetValueOrDefault(node);
            while (cur is not null)
            {
                keep.Add(cur);
                ancestors.Add(cur);
                cur = parentMap.GetValueOrDefault(cur);
            }
            MarkDown(node);
        }

        var selectedOut = new List<string>(matched.Count);
        var skippedOut = new List<string>();
        foreach (var (exec, _) in all)
        {
            var primary = !string.IsNullOrEmpty(exec.DtsId)
                ? exec.DtsId
                : !string.IsNullOrEmpty(exec.RefId)
                    ? exec.RefId
                    : exec.ObjectName;
            if (keep.Contains(exec))
            {
                if (matched.Contains(exec)) selectedOut.Add(primary);
                if (matched.Contains(exec) || ancestors.Contains(exec))
                    exec.Disabled = false;
            }
            else
            {
                exec.Disabled = true;
                if (!string.IsNullOrEmpty(primary)) skippedOut.Add(primary);
            }
        }

        return (selectedOut, skippedOut);
    }

    private static string ReadBoundedEntryUtf8(ZipArchiveEntry entry, ref long totalRead)
    {
        using var stream = entry.Open();
        using var ms = new MemoryStream();
        var buf = new byte[16 * 1024];
        while (true)
        {
            var n = stream.Read(buf, 0, buf.Length);
            if (n == 0) break;
            totalRead += n;
            if (totalRead > MaxIspacUncompressedBytes)
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "Decompressed .ispac content exceeds the safety limit.");
            ms.Write(buf, 0, n);
        }
        var text = Encoding.UTF8.GetString(ms.ToArray());
        return text.Length > 0 && text[0] == '\uFEFF' ? text[1..] : text;
    }

    private static SsisProtectionLevel ReadProtectionLevel(XmlElement root)
    {
        var raw = GetDtsAttr(root, "ProtectionLevel");
        if (string.IsNullOrWhiteSpace(raw))
        {
            foreach (XmlNode child in root.ChildNodes)
            {
                if (child is XmlElement el && el.LocalName == "Property"
                    && string.Equals(GetDtsAttr(el, "Name"), "ProtectionLevel", StringComparison.OrdinalIgnoreCase))
                {
                    raw = el.InnerText?.Trim();
                    break;
                }
            }
        }
        if (int.TryParse(raw, out var code) && Enum.IsDefined(typeof(SsisProtectionLevel), code))
            return (SsisProtectionLevel)code;
        if (!string.IsNullOrWhiteSpace(raw) && Enum.TryParse<SsisProtectionLevel>(raw, ignoreCase: true, out var parsed))
            return parsed;
        return SsisProtectionLevel.DontSaveSensitive;
    }

    private static XmlDocument LoadHardenedXml(string xml)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaxDocumentChars,
            MaxCharactersFromEntities = 0,
            IgnoreComments = false,
            IgnoreWhitespace = false,
        };
        var doc = new XmlDocument { XmlResolver = null, PreserveWhitespace = true };
        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            doc.Load(reader);
        }
        catch (XmlException ex)
        {
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Malformed package XML: " + ex.Message, ex);
        }
        return doc;
    }

    private static void CollectControlFlowExecutables(XmlElement container, ExecNode? parent, List<ExecNode> all, int depth)
    {
        if (depth > MaxDepth) return;
        foreach (XmlNode child in container.ChildNodes)
        {
            if (child is not XmlElement el) continue;
            if (el.LocalName == "Executables")
            {
                foreach (XmlNode grand in el.ChildNodes)
                {
                    if (grand is not XmlElement execEl || execEl.LocalName != "Executable") continue;
                    var node = new ExecNode(
                        execEl,
                        parent,
                        GetDtsAttr(execEl, "DTSID"),
                        GetDtsAttr(execEl, "refId"),
                        GetDtsAttr(execEl, "ObjectName"));
                    all.Add(node);
                    parent?.Children.Add(node);
                    CollectControlFlowExecutables(execEl, node, all, depth + 1);
                }
            }
            else if (el.LocalName == "Executable")
            {
                var node = new ExecNode(
                    el,
                    parent,
                    GetDtsAttr(el, "DTSID"),
                    GetDtsAttr(el, "refId"),
                    GetDtsAttr(el, "ObjectName"));
                all.Add(node);
                parent?.Children.Add(node);
                CollectControlFlowExecutables(el, node, all, depth + 1);
            }
        }
    }

    private static ExecNode? ResolveNodeWithPriority(List<ExecNode> all, string target)
    {
        foreach (var node in all) if (MatchesIdentifier(node.DtsId, target)) return node;
        foreach (var node in all) if (MatchesIdentifier(node.RefId, target)) return node;
        foreach (var node in all) if (MatchesIdentifier(node.ObjectName, target)) return node;
        return null;
    }

    private static bool MatchesIdentifier(string? candidate, string target)
    {
        if (string.IsNullOrWhiteSpace(candidate)) return false;
        var a = candidate.Trim();
        var b = target.Trim();
        if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
        return string.Equals(a.Trim('{', '}'), b.Trim('{', '}'), StringComparison.OrdinalIgnoreCase);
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
        foreach (var child in node.Children) MarkDescendants(child);
    }

    private static bool IsAncestorOfSelected(ExecNode node)
    {
        foreach (var child in node.Children)
        {
            if (child.SelectedDirectly || IsAncestorOfSelected(child)) return true;
        }
        return false;
    }

    private static string? GetDtsAttr(XmlElement el, string localName)
    {
        foreach (XmlAttribute attr in el.Attributes)
        {
            if (string.Equals(attr.LocalName, localName, StringComparison.OrdinalIgnoreCase))
            {
                return attr.Value;
            }
        }
        return null;
    }

    private static void SetDisabled(XmlElement el, bool disabled)
    {
        var value = disabled ? "True" : "False";
        foreach (XmlAttribute attr in el.Attributes)
        {
            if (string.Equals(attr.LocalName, "Disabled", StringComparison.OrdinalIgnoreCase))
            {
                attr.Value = value;
                return;
            }
        }
        var prefix = el.GetPrefixOfNamespace(DtsNamespace);
        var dtsAttr = el.OwnerDocument!.CreateAttribute(string.IsNullOrEmpty(prefix) ? "DTS" : prefix, "Disabled", DtsNamespace);
        dtsAttr.Value = value;
        el.Attributes.Append(dtsAttr);
    }
}
