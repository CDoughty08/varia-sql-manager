using System.Text;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Scripts;

public static partial class ExternalizedScriptStore
{
    /// <summary>Fork the editable scripts in a duplicate. Keep the package XML outside
    /// the affected script payloads untouched, including third-party components.</summary>
    public static VariaLayoutSidecar? CopyPackageScripts(
        string solutionRoot,
        XDocument document,
        VariaLayoutSidecar? original,
        string copyName,
        SsisTargetServerVersion targetVersion,
        ICollection<string> createdFolders,
        CancellationToken token)
    {
        if (original?.Scripts.Count is null or 0 && !document.Descendants().Any(e => e.Name.LocalName == "ScriptProject"
            || (string?)e.Attribute("name") == ScriptComponentCodec.VstaProjectNamePropertyName)) return original;

        var root = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var package = DtsxSerializer.ParseDocument(document);
        var sidecar = original ?? VariaLayoutSerializer.SeedFromDesignTimeProperties(package);
        var entries = new List<SsisPackageScriptEntry>();
        CollectFromExecutables(root, package.ObjectName, package.Executables, sidecar, entries);
        foreach (var handler in package.EventHandlers)
            CollectFromExecutables(root, package.ObjectName, handler.Executables, sidecar, entries);

        // Bind the copy by the actual task/component identity, including older
        // sidecars keyed by the previous project name. Never copy stale pointers.
        sidecar.Scripts.Clear();
        foreach (var entry in entries)
        {
            token.ThrowIfCancellationRequested();
            if (!entry.Initialized && entry.Binding is null) continue;
            if (!entry.Initialized || (!entry.Externalized && entry.Binding is not null))
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError,
                    $"Cannot duplicate '{entry.DisplayName}'. Restore its script project and source folder first.");

            var (task, component, variables) = LocateScriptTarget(package, entry.TargetId);
            var taskProject = task is null ? null : ScriptTaskProjectCodec.Read(task);
            var componentProject = component is null ? null : ScriptComponentCodec.Read(component);
            var inline = taskProject?.ProjectItems ?? componentProject?.SourceItems ?? [];
            // An opaque, binary-only VSTA project has no editable source to fork.
            if (!entry.Externalized && !inline.Any(item => IsUserSource(item.RelativePath))) continue;
            var newName = ScriptComponentCodec.GenerateVstaProjectName(entry.Kind);
            var targetId = component is not null && string.IsNullOrWhiteSpace(component.RefId) ? newName : entry.TargetId;
            var sourcePath = entry.SourcePath;
            var kind = component is null ? "scriptTask" : "scriptComponent";
            var binding = entry.Binding ?? new VariaScriptBinding(kind, targetId, newName, sourcePath, entry.Manifest?.Tier ?? "tierA");
            if (!entry.IsLinked)
            {
                var (manifest, sources) = entry.Externalized
                    ? ReadExternalFolder(root, entry.SourcePath)
                    : (CreateNewManifest(kind, newName, entry.Language, targetVersion, taskProject?.EntryPoint ?? "Main",
                        binding.Tier, entry.ReadOnlyVariables, entry.ReadWriteVariables, null, null, false), inline);
                if (!sources.Any(item => IsUserSource(item.RelativePath)))
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError,
                        $"Cannot duplicate '{entry.DisplayName}'. Restore the missing script source files first.");
                sourcePath = AllocateUniqueLocalSourcePath(root, copyName, entry.DisplayName);
                if (VariaLayoutSerializer.IsSharedScriptPath(sourcePath))
                    sourcePath = AllocateUniqueLocalSourcePath(root, copyName + "_Copy", entry.DisplayName);
                var folder = ResolveScriptFolder(root, sourcePath);
                if (entries.Any(other => other.Externalized && PathsOverlap(folder, ResolveScriptFolder(root, other.SourcePath))))
                    throw new SsisCoreException(SsisErrorCodes.PathViolation, "The copied script folder would overlap an original script.");
                var staging = SsisPathGuard.ResolveContainedPath(root, folder + "." + Guid.NewGuid().ToString("N") + ".tmp");
                Directory.CreateDirectory(staging);
                try
                {
                    foreach (var item in sources)
                    {
                        token.ThrowIfCancellationRequested();
                        if (!IsEditableCodeFile(item.RelativePath) || IsLegacySsdtWrapperFile(item.RelativePath)) continue;
                        var destination = SsisPathGuard.ResolveContainedPath(staging, item.RelativePath);
                        WriteUtf8Atomic(destination, CopySource(item.Content, entry, newName));
                    }
                    manifest.VstaProjectName = newName;
                    WriteUtf8Atomic(SsisPathGuard.ResolveContainedPath(staging, SsisScriptManifest.FileName),
                        SsisScriptManifestSerializer.Write(manifest));
                    if (componentProject is not null) componentProject.VstaProjectName = newName;
                    if (manifest.Language.Equals("CSharp", StringComparison.OrdinalIgnoreCase)
                        && !manifest.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
                        WriteLocalTierAWrappers(staging, component is not null, component, componentProject,
                            variables, entry.ReadOnlyVariables, entry.ReadWriteVariables, newName, []);
                    Directory.Move(staging, folder);
                    createdFolders.Add(folder);
                }
                finally
                {
                    if (Directory.Exists(staging)) Directory.Delete(SsisPathGuard.ResolveContainedPath(root, staging), recursive: true);
                }
            }

            ReplaceProjectIdentity(document, entry, newName, inline.Count);
            sidecar.Scripts.Add(targetId, binding with
            {
                TargetId = targetId,
                ProjectName = newName,
                SourcePath = sourcePath,
                IsLinked = entry.IsLinked
            });
        }
        return sidecar.Scripts.Count > 0 ? sidecar : original;
    }

    private static bool IsUserSource(string path) => IsEditableCodeFile(path)
        && !IsLegacySsdtWrapperFile(path) && !path.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase);

    // Generated classes share a namespace with user code. Rewrite identifiers
    // (including aliases and qualified names), never the contents of strings or
    // comments. Core cannot load Roslyn, which runs in the language host.
    private static string CopySource(string source, SsisPackageScriptEntry entry, string newName)
    {
        var oldNamespace = WrapperGenerator.SanitizeNamespace(entry.VstaProjectName);
        var vb = !entry.Language.Equals("CSharp", StringComparison.OrdinalIgnoreCase);
        var comparison = vb ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (oldNamespace.Length == 0 || !source.Contains(oldNamespace, comparison)) return source;
        var output = new StringBuilder(source.Length);
        var start = 0;
        var i = 0;
        ScanCode(0, 0);
        return output.Append(source, start, source.Length - start).ToString();

        int Run(char c)
        {
            var end = i;
            while (end < source.Length && source[end] == c) end++;
            return end - i;
        }

        void ScanCode(int closeBraces, int depth)
        {
            if (depth > 64)
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Cannot copy a script with deeply nested interpolated strings.");
            var braces = 0;
            while (i < source.Length)
            {
                var c = source[i];
                var next = i + 1 < source.Length ? source[i + 1] : '\0';
                if ((vb && c == '\'') || (!vb && c == '/' && next == '/'))
                {
                    while (i < source.Length && source[i] is not ('\n' or '\r')) i++;
                }
                else if (!vb && c == '/' && next == '*')
                {
                    var end = source.IndexOf("*/", i + 2, StringComparison.Ordinal);
                    i = end < 0 ? source.Length : end + 2;
                }
                else if (c == '"' || (!vb && c == '\''))
                {
                    var verbatim = vb || (i >= 1 && source[i - 1] == '@') || (i >= 2 && source[i - 2] == '@' && source[i - 1] == '$');
                    var prefix = i - (i >= 1 && source[i - 1] == '@' ? 1 : 0);
                    var dollars = 0;
                    while (prefix > 0 && source[--prefix] == '$') dollars++;
                    var quotes = !verbatim && c == '"' ? Run(c) : 1;
                    ScanString(c, verbatim, quotes >= 3 ? quotes : 1, dollars, depth);
                }
                else if (c == '}' && closeBraces > 0 && braces == 0 && Run(c) >= closeBraces)
                {
                    i += closeBraces;
                    return;
                }
                else if (char.IsLetterOrDigit(c) || c == '_')
                {
                    var token = i++;
                    while (i < source.Length && (char.IsLetterOrDigit(source[i]) || source[i] == '_')) i++;
                    if (!source.AsSpan(token, i - token).Equals(oldNamespace, comparison)) continue;
                    output.Append(source, start, token - start).Append(newName);
                    start = i;
                }
                else
                {
                    if (c == '{') braces++;
                    if (c == '}' && braces > 0) braces--;
                    i++;
                }
            }
        }

        void ScanString(char quote, bool verbatim, int quotes, int dollars, int depth)
        {
            i += quotes;
            while (i < source.Length)
            {
                var c = source[i];
                if (c == quote)
                {
                    var count = Run(quote);
                    if (verbatim && count >= 2)
                    {
                        i += count;
                        if (count % 2 == 1) return;
                        continue;
                    }
                    if (count >= quotes) { i += quotes; return; }
                    i += count;
                }
                else if (!verbatim && quotes == 1 && c == '\\') i = Math.Min(i + 2, source.Length);
                else if (c == '{' && dollars > 0)
                {
                    var count = Run(c);
                    i += count;
                    if (quotes == 1 ? count % 2 == 1 : count >= dollars)
                        ScanCode(dollars, depth + 1);
                }
                else i++;
            }
        }
    }

    private static void ReplaceProjectIdentity(XDocument document, SsisPackageScriptEntry entry, string newName, int sourceCount)
    {
        var dts = SsisNamespaces.Dts;
        if (entry.Kind == SsisScriptKind.ScriptTask)
        {
            var project = document.Descendants(dts + "Executable")
                .Where(e => MatchesTarget(entry.TargetId, (string?)e.Attribute(dts + "DTSID"), (string?)e.Attribute(dts + "refId")))
                .SelectMany(e => e.Element(dts + "ObjectData")?.Elements() ?? [])
                .Single(e => e.Name.LocalName == "ScriptProject" && (string?)e.Attribute("Name") == entry.VstaProjectName);
            project.SetAttributeValue("Name", newName);
            project.Elements().Where(e => e.Name.LocalName == "BinaryItem").Remove();
            foreach (var item in project.Elements().Where(e => e.Name.LocalName == "ProjectItem" && IsEditableCodeFile((string?)e.Attribute("Name") ?? "")))
                CopyEmbeddedSource(item);
            return;
        }

        var properties = document.Descendants("component")
            .Where(c => MatchesTarget(entry.TargetId, (string?)c.Attribute("refId"), (string?)c.Attribute("id"), entry.VstaProjectName))
            .SelectMany(c => c.Elements("properties"))
            .Single(p => p.Elements("property").Any(e => (string?)e.Attribute("name") == ScriptComponentCodec.VstaProjectNamePropertyName
                && e.Value == entry.VstaProjectName));
        foreach (var property in properties.Elements("property").ToArray())
        {
            switch ((string?)property.Attribute("name"))
            {
                case ScriptComponentCodec.VstaProjectNamePropertyName:
                    property.Value = newName;
                    break;
                case ScriptComponentCodec.BinaryCodePropertyName:
                    property.ReplaceNodes(new XElement("arrayElements", new XAttribute("arrayElementCount", 0)));
                    break;
                case ScriptComponentCodec.MetadataChecksum140PropertyName:
                    property.Remove();
                    break;
                case ScriptComponentCodec.SourceCodePropertyName when sourceCount > 0:
                    // ScriptComponentCodec.Read has validated the [path, (encoding,) code] array.
                    var elements = property.Descendants("arrayElement").ToArray();
                    var stride = elements.Length / sourceCount;
                    if (stride is not (2 or 3) || elements.Length != stride * sourceCount)
                        throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Cannot copy an invalid Script Component source array.");
                    for (var i = 0; i < sourceCount; i++)
                        if (IsEditableCodeFile(elements[i * stride].Value)) CopyEmbeddedSource(elements[(i + 1) * stride - 1]);
                    break;
            }
        }

        void CopyEmbeddedSource(XElement item)
        {
            var updated = CopySource(item.Value, entry, newName);
            if (updated == item.Value) return;
            item.RemoveNodes();
            ScriptTaskProjectCodec.AddCDataSafe(item, updated);
        }
    }
}
