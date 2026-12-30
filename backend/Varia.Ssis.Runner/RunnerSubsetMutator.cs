using System.IO.Compression;
using System.Text;
using System.Xml;
using Varia.Ssis.Core;

namespace Varia.Ssis.Runner;

public sealed record RunnerSubsetResult(
    string EffectiveXml,
    IReadOnlyList<string> SelectedExecutableIds,
    IReadOnlyList<string> SkippedExecutableIds);

/// <summary>
/// In-memory package XML encryption guards (fail-closed DPAPI UserKey 1/4 &amp; missing password 2/3)
/// and partial subset / single-container mutator matching <c>Varia.SsisHost</c>.
/// </summary>
public static class RunnerSubsetMutator
{
    private const string DtsNamespace = "www.microsoft.com/SqlServer/Dts";
    private const int MaxDepth = 64;
    private const long MaxDocumentChars = 64L * 1024 * 1024;
    private const int MaxIspacEntries = 512;
    private const int MaxEntryNameChars = 260;
    private const long MaxIspacUncompressedBytes = 128L * 1024 * 1024;
    private const int MaxCompressionRatio = 100;
    private const long CompressionRatioCheckThresholdBytes = 1024L * 1024L;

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

        // ProtectionLevel=3 (EncryptAllWithPassword) and ProtectionLevel=4 (EncryptAllWithUserKey)
        // wrap the entire .dtsx in a root <EncryptedData> element instead of <DTS:Executable>.
        if (string.Equals(root.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase))
        {
            var hasPasswordMarkers = HasSaltAndIvAttributes(root);
            if (!hasPasswordMarkers)
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.UnsupportedProtectionLevel,
                    "ProtectionLevel 'EncryptAllWithUserKey' (DPAPI UserKey) is unsupported. Re-save the package with EncryptAllWithPassword, EncryptSensitiveWithPassword, or DontSaveSensitive.");
            }
            if (string.IsNullOrEmpty(packagePassword))
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.PasswordRequired,
                    "Package uses ProtectionLevel 'EncryptAllWithPassword' and requires a password to unlock.");
            }
            return;
        }

        var hasExplicitProt = TryReadProtectionLevel(root, out var prot);
        if (prot is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RunnerRequestException(
                RunnerErrorCodes.UnsupportedProtectionLevel,
                $"ProtectionLevel '{prot}' (DPAPI UserKey) is unsupported. Re-save the package with EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        var (hasAnyEncrypted, hasUserKeyEncrypted) = InspectEncryptedNodes(doc);
        if (hasUserKeyEncrypted)
        {
            throw new RunnerRequestException(
                RunnerErrorCodes.UnsupportedProtectionLevel,
                "Package contains DPAPI UserKey encrypted elements which are unsupported. Re-save with EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        if (hasAnyEncrypted)
        {
            if (prot is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage)
            {
                if (string.IsNullOrEmpty(packagePassword))
                {
                    throw new RunnerRequestException(
                        RunnerErrorCodes.PasswordRequired,
                        hasExplicitProt
                            ? $"Package declares ProtectionLevel '{prot}' but contains unexpected encrypted content. Re-save the package cleanly with EncryptSensitiveWithPassword or DontSaveSensitive."
                            : "Package omits ProtectionLevel and contains encrypted content. Provide the package password or re-save with an explicit ProtectionLevel.");
                }
                throw new RunnerRequestException(
                    RunnerErrorCodes.UnsupportedProtectionLevel,
                    hasExplicitProt
                        ? $"Package declares ProtectionLevel '{prot}' but contains unexpected encrypted elements. Re-save with EncryptSensitiveWithPassword or DontSaveSensitive."
                        : "Package omits ProtectionLevel but contains encrypted elements. Re-save with EncryptSensitiveWithPassword or DontSaveSensitive.");
            }

            if (string.IsNullOrEmpty(packagePassword))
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
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "The .ispac archive exceeds the maximum allowed entry count (512).");

            long totalRead = 0;
            var matchedEntry = false;

            foreach (var entry in archive.Entries)
            {
                ValidateZipEntryName(entry.FullName);

                if (entry.FullName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
                {
                    var isTarget = string.IsNullOrEmpty(packageEntryName)
                        || string.Equals(entry.FullName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                        || string.Equals(Path.GetFileName(entry.FullName), Path.GetFileName(packageEntryName), StringComparison.OrdinalIgnoreCase);
                    if (!isTarget) continue;

                    matchedEntry = true;
                    var xml = ReadBoundedEntryUtf8(entry, ref totalRead);
                    ValidatePackageEncryptionFailClosed(xml, packagePassword);
                    continue;
                }

                // Also validate Project.params, *.conmgr, and @Project.manifest for DPAPI UserKey markers.
                var fileName = Path.GetFileName(entry.FullName);
                if (string.Equals(fileName, "Project.params", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(fileName, "@Project.manifest", StringComparison.OrdinalIgnoreCase)
                    || fileName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase))
                {
                    var auxXml = ReadBoundedEntryUtf8(entry, ref totalRead);
                    ValidateAuxiliaryXmlEncryptionFailClosed(auxXml, fileName, packagePassword);
                }
            }

            if (!string.IsNullOrEmpty(packageEntryName) && !matchedEntry)
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.NotFound,
                    $"Package entry '{packageEntryName}' was not found inside the .ispac archive.");
            }
        }
    }

    public static void ValidateAuxiliaryXmlEncryptionFailClosed(string xml, string entryName, string? packagePassword)
    {
        if (string.IsNullOrWhiteSpace(xml)) return;
        var doc = LoadHardenedXml(xml);
        var root = doc.DocumentElement;
        if (root is null) return;

        if (string.Equals(root.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase))
        {
            if (!HasSaltAndIvAttributes(root))
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.UnsupportedProtectionLevel,
                    $"Project entry '{entryName}' uses DPAPI UserKey encryption, which is unsupported.");
            }
            if (string.IsNullOrEmpty(packagePassword))
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.PasswordRequired,
                    $"Project entry '{entryName}' is encrypted with a password. Provide the project password to unlock it.");
            }
            return;
        }

        var hasExplicitProt = TryReadProtectionLevel(root, out var prot);
        if (prot is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RunnerRequestException(
                RunnerErrorCodes.UnsupportedProtectionLevel,
                $"Project entry '{entryName}' uses ProtectionLevel '{prot}' (DPAPI UserKey), which is unsupported.");
        }

        var (hasAnyEncrypted, hasUserKeyEncrypted) = InspectEncryptedNodes(doc);
        if (hasUserKeyEncrypted)
        {
            throw new RunnerRequestException(
                RunnerErrorCodes.UnsupportedProtectionLevel,
                $"Project entry '{entryName}' contains DPAPI UserKey encrypted elements, which are unsupported.");
        }
        if (hasAnyEncrypted)
        {
            if (string.IsNullOrEmpty(packagePassword))
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.PasswordRequired,
                    $"Project entry '{entryName}' contains encrypted elements and requires a password.");
            }
            if (hasExplicitProt && prot is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage)
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.UnsupportedProtectionLevel,
                    $"Project entry '{entryName}' declares ProtectionLevel '{prot}' but contains unexpected encrypted elements.");
            }
        }
    }

    private static void ValidateZipEntryName(string fullName)
    {
        if (string.IsNullOrWhiteSpace(fullName) || fullName.Length > MaxEntryNameChars)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Invalid .ispac entry name length.");
        if (fullName.Contains('\0')
            || fullName.StartsWith('/')
            || fullName.StartsWith('\\')
            || fullName.Contains(':'))
        {
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Unsafe .ispac entry path.");
        }
        var segments = fullName.Split(['/', '\\']);
        foreach (var seg in segments)
        {
            if (seg == "..")
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Path traversal segment '..' is forbidden in .ispac entries.");
        }
    }

    private static bool HasSaltAndIvAttributes(XmlElement el) =>
        !string.IsNullOrEmpty(GetDtsAttr(el, "Salt")) && !string.IsNullOrEmpty(GetDtsAttr(el, "IV"));

    private static (bool HasAnyEncrypted, bool HasUserKeyEncrypted) InspectEncryptedNodes(XmlDocument doc)
    {
        var hasAny = false;
        var hasUserKey = false;
        foreach (XmlNode node in doc.GetElementsByTagName("*"))
        {
            if (node is not XmlElement el) continue;
            if (string.Equals(el.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase))
            {
                hasAny = true;
                if (!HasSaltAndIvAttributes(el)) hasUserKey = true;
            }
            else if (HasSaltAndIvAttributes(el))
            {
                // SSIS ProtectionLevel=2 can encrypt sensitive attributes/values inline with Salt/IV attributes.
                hasAny = true;
            }
        }
        return (hasAny, hasUserKey);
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
        long entryRead = 0;
        var compressedLen = entry.CompressedLength;
        while (true)
        {
            var n = stream.Read(buf, 0, buf.Length);
            if (n == 0) break;
            entryRead += n;
            totalRead += n;
            if (totalRead > MaxIspacUncompressedBytes)
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "Decompressed .ispac content exceeds the safety limit.");
            if (entryRead > CompressionRatioCheckThresholdBytes && compressedLen > 0 && entryRead / compressedLen > MaxCompressionRatio)
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "Suspicious .ispac compression ratio exceeded safety limit.");
            ms.Write(buf, 0, n);
        }
        var text = Encoding.UTF8.GetString(ms.ToArray());
        return text.Length > 0 && text[0] == '\uFEFF' ? text[1..] : text;
    }

    private static bool TryReadProtectionLevel(XmlElement root, out SsisProtectionLevel level)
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
        {
            level = (SsisProtectionLevel)code;
            return true;
        }
        if (!string.IsNullOrWhiteSpace(raw) && Enum.TryParse<SsisProtectionLevel>(raw, ignoreCase: true, out var parsed))
        {
            level = parsed;
            return true;
        }
        level = SsisProtectionLevel.DontSaveSensitive;
        return false;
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
