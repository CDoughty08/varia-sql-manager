using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.Ssis.Core.Blueprints;

/// <summary>
/// Manages solution-contained Control Flow and Data Flow Blueprint folders under <c>blueprints/&lt;Name&gt;/</c>.
/// Every path is strictly contained under <c>blueprints/&lt;Name&gt;/</c> via <see cref="SsisPathGuard"/>,
/// reads enforce pre-read byte caps + bounded stream reads + UTF-8 BOM stripping + <c>JsonDocumentOptions { MaxDepth = 16 }</c>,
/// and writes are atomic UTF-8 (no BOM) LF-normalized files.
/// </summary>
public static class BlueprintStore
{
    public const string BlueprintsFolderName = "blueprints";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private static readonly JsonDocumentOptions BoundedDocOptions = new()
    {
        MaxDepth = BlueprintLimits.MaxJsonDepth,
        AllowTrailingCommas = false,
        CommentHandling = JsonCommentHandling.Disallow,
    };

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = true,
        NewLine = "\n",
        MaxDepth = BlueprintLimits.MaxJsonDepth,
    };

    public static string ValidateBlueprintName(string name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint name must not be empty.");
        }

        if (name.Length > BlueprintLimits.MaxNameChars)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint name exceeds maximum length of {BlueprintLimits.MaxNameChars} characters.");
        }

        if (name.IndexOfAny(['/', '\\']) >= 0)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Blueprint name must be a single folder segment without path separators.");
        }

        if (name.StartsWith(' ') || name.EndsWith(' ') || name.EndsWith('.'))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Blueprint name must not start or end with a space or end with a dot.");
        }

        // Delegate segment validation (traversal '..', ADS ':', wildcards, reserved Windows names, trailing dot/space, .git) to SsisPathGuard.
        var normalized = SsisPathGuard.NormalizeRelativeSsisPath($"{BlueprintsFolderName}/{name}");
        var segments = normalized.Split('/');
        if (segments.Length != 2 || !segments[0].Equals(BlueprintsFolderName, StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Blueprint name resolves outside 'blueprints/<Name>/'.");
        }

        return segments[1];
    }

    public static string GetBlueprintRelativePath(string name)
    {
        var safeName = ValidateBlueprintName(name);
        return $"{BlueprintsFolderName}/{safeName}";
    }

    public static string ResolveBlueprintDirectory(string solutionRoot, string name)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var relPath = GetBlueprintRelativePath(name);
        var blueprintsRoot = SsisPathGuard.ResolveContainedPath(canonicalRoot, BlueprintsFolderName);
        var resolvedDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, relPath);

        // Double-check containment specifically beneath <canonicalRoot>/blueprints/ (guards against symlinks inside blueprints/).
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        var expectedPrefix = blueprintsRoot.EndsWith(Path.DirectorySeparatorChar)
            ? blueprintsRoot
            : blueprintsRoot + Path.DirectorySeparatorChar;
        if (!resolvedDir.StartsWith(expectedPrefix, comparison))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Blueprint directory escapes 'blueprints/' containment.");
        }

        return resolvedDir;
    }

    public static IReadOnlyList<BlueprintSummary> ListBlueprints(string solutionRoot)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);

        if (!SsisPathGuard.TryResolveContainedPath(canonicalRoot, BlueprintsFolderName, out var blueprintsRoot, out _)
            || !Directory.Exists(blueprintsRoot))
        {
            return [];
        }

        var results = new List<BlueprintSummary>();
        foreach (var entry in Directory.EnumerateDirectories(blueprintsRoot).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
        {
            if (results.Count >= BlueprintLimits.MaxBlueprints)
            {
                break;
            }

            var folderName = Path.GetFileName(entry);
            try
            {
                var safeName = ValidateBlueprintName(folderName);
                var resolvedDir = ResolveBlueprintDirectory(canonicalRoot, safeName);
                var manifestPath = SsisPathGuard.ResolveContainedPath(resolvedDir, BlueprintManifest.ManifestFileName);
                if (!File.Exists(manifestPath))
                {
                    continue;
                }

                var manifestJson = ReadBoundedUtf8Text(manifestPath, BlueprintLimits.MaxManifestBytes, "blueprint.json");
                var manifest = ParseManifestJson(manifestJson);
                results.Add(ToSummary(manifest, $"{BlueprintsFolderName}/{safeName}"));
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                // Skip invalid or escaped folders rather than failing the whole catalog.
            }
        }

        return results;
    }

    public static BlueprintPackage LoadBlueprint(string solutionRoot, string name)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var safeName = ValidateBlueprintName(name);
        var blueprintDir = ResolveBlueprintDirectory(canonicalRoot, safeName);

        if (!Directory.Exists(blueprintDir))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint '{safeName}' was not found.");
        }

        var manifestPath = SsisPathGuard.ResolveContainedPath(blueprintDir, BlueprintManifest.ManifestFileName);
        if (!File.Exists(manifestPath))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint '{safeName}' is missing '{BlueprintManifest.ManifestFileName}'.");
        }

        var manifestJson = ReadBoundedUtf8Text(manifestPath, BlueprintLimits.MaxManifestBytes, BlueprintManifest.ManifestFileName);
        var manifest = ParseManifestJson(manifestJson);

        var graphRel = SsisPathGuard.NormalizeRelativeSsisPath(manifest.GraphFile);
        var graphPath = SsisPathGuard.ResolveContainedPath(blueprintDir, graphRel);
        if (!File.Exists(graphPath))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint '{safeName}' is missing graph file '{graphRel}'.");
        }
        var fragmentXml = ReadBoundedUtf8Text(graphPath, BlueprintLimits.MaxFragmentBytes, graphRel);

        var layout = new BlueprintLayoutDocument();
        if (!string.IsNullOrWhiteSpace(manifest.LayoutFile))
        {
            var layoutRel = SsisPathGuard.NormalizeRelativeSsisPath(manifest.LayoutFile);
            var layoutPath = SsisPathGuard.ResolveContainedPath(blueprintDir, layoutRel);
            if (File.Exists(layoutPath))
            {
                var layoutJson = ReadBoundedUtf8Text(layoutPath, BlueprintLimits.MaxLayoutBytes, layoutRel);
                layout = ParseLayoutJson(layoutJson);
            }
        }

        var embeddedScripts = new Dictionary<string, string>(StringComparer.Ordinal);
        if (manifest.Scripts is { Count: > 0 })
        {
            foreach (var scriptRef in manifest.Scripts)
            {
                if (string.IsNullOrWhiteSpace(scriptRef.EmbeddedFolder))
                {
                    continue;
                }
                var embeddedRel = SsisPathGuard.NormalizeRelativeSsisPath(scriptRef.EmbeddedFolder);
                var embeddedDir = SsisPathGuard.ResolveContainedPath(blueprintDir, embeddedRel);
                if (!Directory.Exists(embeddedDir))
                {
                    continue;
                }
                CollectEmbeddedScriptFiles(blueprintDir, embeddedDir, embeddedScripts);
            }
        }

        return new BlueprintPackage(
            Manifest: manifest,
            RelativePath: $"{BlueprintsFolderName}/{safeName}",
            FragmentXml: fragmentXml,
            Layout: layout,
            EmbeddedScriptFiles: embeddedScripts);
    }

    public static BlueprintSummary SaveBlueprint(
        string solutionRoot,
        BlueprintManifest manifest,
        string fragmentXml,
        BlueprintLayoutDocument? layout = null,
        IReadOnlyDictionary<string, string>? embeddedScriptFiles = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        ArgumentNullException.ThrowIfNull(manifest);
        ArgumentException.ThrowIfNullOrWhiteSpace(fragmentXml);

        ValidateManifest(manifest);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var safeName = ValidateBlueprintName(manifest.Name);
        manifest.Name = safeName;

        var blueprintsRoot = SsisPathGuard.ResolveContainedPath(canonicalRoot, BlueprintsFolderName);
        Directory.CreateDirectory(blueprintsRoot);

        var blueprintDir = ResolveBlueprintDirectory(canonicalRoot, safeName);
        Directory.CreateDirectory(blueprintDir);

        var normalizedFragment = fragmentXml.Replace("\r\n", "\n");
        if (!normalizedFragment.EndsWith('\n')) normalizedFragment += "\n";
        if (Encoding.UTF8.GetByteCount(normalizedFragment) > BlueprintLimits.MaxFragmentBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint XML fragment exceeds maximum size of {BlueprintLimits.MaxFragmentBytes} bytes.");
        }

        var graphRel = SsisPathGuard.NormalizeRelativeSsisPath(manifest.GraphFile);
        var graphPath = SsisPathGuard.ResolveContainedPath(blueprintDir, graphRel);
        WriteTextAtomic(blueprintDir, graphPath, normalizedFragment);

        var layoutRel = SsisPathGuard.NormalizeRelativeSsisPath(
            string.IsNullOrWhiteSpace(manifest.LayoutFile) ? BlueprintManifest.DefaultLayoutFileName : manifest.LayoutFile);
        manifest.LayoutFile = layoutRel;
        var layoutJson = WriteLayoutJson(layout ?? new BlueprintLayoutDocument());
        if (Encoding.UTF8.GetByteCount(layoutJson) > BlueprintLimits.MaxLayoutBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint layout exceeds maximum size of {BlueprintLimits.MaxLayoutBytes} bytes.");
        }
        var layoutPath = SsisPathGuard.ResolveContainedPath(blueprintDir, layoutRel);
        WriteTextAtomic(blueprintDir, layoutPath, layoutJson);

        if (embeddedScriptFiles is { Count: > 0 })
        {
            if (embeddedScriptFiles.Count > BlueprintLimits.MaxEmbeddedScriptFiles)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint embedded scripts exceed maximum of {BlueprintLimits.MaxEmbeddedScriptFiles} files.");
            }
            foreach (var (relFile, content) in embeddedScriptFiles)
            {
                var safeRel = SsisPathGuard.NormalizeRelativeSsisPath(relFile);
                var safeFile = SsisPathGuard.ResolveContainedPath(blueprintDir, safeRel);
                var normalizedContent = content.Replace("\r\n", "\n");
                if (Encoding.UTF8.GetByteCount(normalizedContent) > BlueprintLimits.MaxEmbeddedScriptFileBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint embedded script file '{safeRel}' exceeds maximum size.");
                }
                WriteTextAtomic(blueprintDir, safeFile, normalizedContent);
            }
        }

        var manifestJson = WriteManifestJson(manifest);
        if (Encoding.UTF8.GetByteCount(manifestJson) > BlueprintLimits.MaxManifestBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint manifest exceeds maximum size of {BlueprintLimits.MaxManifestBytes} bytes.");
        }
        var manifestPath = SsisPathGuard.ResolveContainedPath(blueprintDir, BlueprintManifest.ManifestFileName);
        WriteTextAtomic(blueprintDir, manifestPath, manifestJson);

        return ToSummary(manifest, $"{BlueprintsFolderName}/{safeName}");
    }

    public static bool DeleteBlueprint(string solutionRoot, string name)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var safeName = ValidateBlueprintName(name);
        var blueprintDir = ResolveBlueprintDirectory(canonicalRoot, safeName);

        if (!Directory.Exists(blueprintDir))
        {
            return false;
        }

        // Refuse deleting a symlinked directory target directly.
        var dirInfo = new DirectoryInfo(blueprintDir);
        if ((dirInfo.Attributes & FileAttributes.ReparsePoint) != 0 || dirInfo.LinkTarget is not null)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Refusing to delete a symbolic link or reparse point blueprint folder.");
        }

        Directory.Delete(blueprintDir, recursive: true);
        return true;
    }

    public static BlueprintManifest ParseManifestJson(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        var stripped = StripUtf8Bom(json);
        try
        {
            using var doc = JsonDocument.Parse(stripped, BoundedDocOptions);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint manifest must be a JSON object.");
            }
            var manifest = JsonSerializer.Deserialize<BlueprintManifest>(stripped, JsonOptions)
                ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint manifest is empty.");
            ValidateManifest(manifest);
            return manifest;
        }
        catch (JsonException error)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint manifest JSON is malformed: " + error.Message, error);
        }
    }

    public static string WriteManifestJson(BlueprintManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        ValidateManifest(manifest);
        var serialized = JsonSerializer.Serialize(manifest, JsonOptions).Replace("\r\n", "\n");
        return serialized.EndsWith('\n') ? serialized : serialized + "\n";
    }

    public static BlueprintLayoutDocument ParseLayoutJson(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        var stripped = StripUtf8Bom(json);
        try
        {
            using var doc = JsonDocument.Parse(stripped, BoundedDocOptions);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint layout must be a JSON object.");
            }
            var layout = JsonSerializer.Deserialize<BlueprintLayoutDocument>(stripped, JsonOptions)
                ?? new BlueprintLayoutDocument();
            if (layout.Nodes.Count > BlueprintLimits.MaxLayoutNodes)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint layout exceeds maximum of {BlueprintLimits.MaxLayoutNodes} nodes.");
            }
            return layout;
        }
        catch (JsonException error)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint layout JSON is malformed: " + error.Message, error);
        }
    }

    public static string WriteLayoutJson(BlueprintLayoutDocument layout)
    {
        ArgumentNullException.ThrowIfNull(layout);
        var serialized = JsonSerializer.Serialize(layout, JsonOptions).Replace("\r\n", "\n");
        return serialized.EndsWith('\n') ? serialized : serialized + "\n";
    }

    public static BlueprintSummary ToSummary(BlueprintManifest manifest, string relativePath) => new(
        Name: manifest.Name,
        RelativePath: relativePath,
        Description: manifest.Description,
        Kind: manifest.Kind,
        Version: manifest.Version,
        NodeCount: manifest.NodeCount,
        EdgeCount: manifest.EdgeCount,
        Slots: manifest.Slots,
        Scripts: manifest.Scripts ?? []);

    internal static string ReadBoundedUtf8Text(string resolvedPath, long maxBytes, string label)
    {
        var info = new FileInfo(resolvedPath);
        if (!info.Exists || (info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Blueprint file '{label}' is not a regular file.");
        }
        if (info.Length > maxBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint file '{label}' exceeds maximum allowed size of {maxBytes} bytes.");
        }

        using var stream = new FileStream(resolvedPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var buffer = new byte[Math.Min((int)maxBytes + 1, (int)Math.Max(info.Length + 1, 256))];
        using var ms = new MemoryStream();
        long total = 0;
        while (true)
        {
            var read = stream.Read(buffer, 0, buffer.Length);
            if (read <= 0) break;
            total += read;
            if (total > maxBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint file '{label}' exceeds maximum allowed size of {maxBytes} bytes.");
            }
            ms.Write(buffer, 0, read);
        }

        var raw = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
        return StripUtf8Bom(raw);
    }

    internal static string StripUtf8Bom(string text) =>
        text.Length > 0 && text[0] == '\uFEFF' ? text[1..] : text;

    private static void ValidateManifest(BlueprintManifest manifest)
    {
        if (manifest.SchemaVersion != BlueprintLimits.CurrentSchemaVersion)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Unsupported blueprint schemaVersion '{manifest.SchemaVersion}'.");
        }
        _ = ValidateBlueprintName(manifest.Name);
        if (!BlueprintKinds.IsValid(manifest.Kind))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint kind must be '{BlueprintKinds.ControlFlow}' or '{BlueprintKinds.DataFlow}'.");
        }
        if (manifest.Description.Length > BlueprintLimits.MaxDescriptionChars)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint description exceeds maximum of {BlueprintLimits.MaxDescriptionChars} characters.");
        }
        if (string.IsNullOrWhiteSpace(manifest.Version) || manifest.Version.Length > BlueprintLimits.MaxVersionChars)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Blueprint version is invalid.");
        }
        _ = SsisPathGuard.NormalizeRelativeSsisPath(manifest.GraphFile);
        if (!string.IsNullOrWhiteSpace(manifest.LayoutFile))
        {
            _ = SsisPathGuard.NormalizeRelativeSsisPath(manifest.LayoutFile);
        }
        if (manifest.Slots.Connections.Count > BlueprintLimits.MaxSlotsPerCategory
            || manifest.Slots.Parameters.Count > BlueprintLimits.MaxSlotsPerCategory
            || manifest.Slots.Variables.Count > BlueprintLimits.MaxSlotsPerCategory
            || manifest.Slots.InputColumns.Count > BlueprintLimits.MaxSlotsPerCategory)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint exceeds maximum of {BlueprintLimits.MaxSlotsPerCategory} slots per category.");
        }
        foreach (var s in manifest.Slots.Connections) ValidateSlotName(s.Name, "connection");
        foreach (var s in manifest.Slots.Parameters) ValidateSlotName(s.Name, "parameter");
        foreach (var s in manifest.Slots.Variables) ValidateSlotName(s.Name, "variable");
        foreach (var s in manifest.Slots.InputColumns) ValidateSlotName(s.Name, "inputColumn");

        if (manifest.Scripts is not null)
        {
            foreach (var scriptRef in manifest.Scripts)
            {
                if (!string.IsNullOrWhiteSpace(scriptRef.SharedSourcePath))
                {
                    _ = SsisPathGuard.NormalizeRelativeSsisPath(scriptRef.SharedSourcePath);
                }
                if (!string.IsNullOrWhiteSpace(scriptRef.EmbeddedFolder))
                {
                    _ = SsisPathGuard.NormalizeRelativeSsisPath(scriptRef.EmbeddedFolder);
                }
            }
        }
    }

    private static void ValidateSlotName(string? name, string kind)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > BlueprintLimits.MaxSlotNameChars || name.Contains('\0'))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint {kind} slot name is invalid.");
        }
    }

    private const int MaxEmbeddedDirDepth = 8;
    private const int MaxEmbeddedVisitedDirs = 128;

    private static void CollectEmbeddedScriptFiles(
        string blueprintDir,
        string currentDir,
        Dictionary<string, string> output)
    {
        if (!SsisPathGuard.TryResolveContainedPath(blueprintDir, currentDir, out var safeStartDir, out _, allowRoot: false))
        {
            return;
        }

        var pathComparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
        var visitedDirs = new HashSet<string>(pathComparer) { safeStartDir };
        var stack = new Stack<(string Dir, int Depth)>();
        stack.Push((safeStartDir, 0));

        while (stack.Count > 0 && output.Count < BlueprintLimits.MaxEmbeddedScriptFiles)
        {
            var (dir, depth) = stack.Pop();

            IEnumerable<string> files;
            try
            {
                files = Directory.EnumerateFiles(dir, "*", SearchOption.TopDirectoryOnly);
            }
            catch (IOException)
            {
                continue;
            }
            catch (UnauthorizedAccessException)
            {
                continue;
            }

            foreach (var file in files)
            {
                if (output.Count >= BlueprintLimits.MaxEmbeddedScriptFiles)
                {
                    break;
                }
                if (!SsisPathGuard.TryResolveContainedPath(blueprintDir, file, out var safeFile, out _))
                {
                    continue;
                }
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(blueprintDir, safeFile));
                output[rel] = ReadBoundedUtf8Text(safeFile, BlueprintLimits.MaxEmbeddedScriptFileBytes, rel);
            }

            if (depth >= MaxEmbeddedDirDepth || visitedDirs.Count >= MaxEmbeddedVisitedDirs)
            {
                continue;
            }

            IEnumerable<string> subDirs;
            try
            {
                subDirs = Directory.EnumerateDirectories(dir, "*", SearchOption.TopDirectoryOnly);
            }
            catch (IOException)
            {
                continue;
            }
            catch (UnauthorizedAccessException)
            {
                continue;
            }

            foreach (var subDir in subDirs)
            {
                if (visitedDirs.Count >= MaxEmbeddedVisitedDirs)
                {
                    break;
                }
                if (!SsisPathGuard.TryResolveContainedPath(blueprintDir, subDir, out var safeSubDir, out _, allowRoot: false))
                {
                    continue;
                }
                if (visitedDirs.Add(safeSubDir))
                {
                    stack.Push((safeSubDir, depth + 1));
                }
            }
        }
    }

    private static void WriteTextAtomic(string containmentRoot, string resolvedTarget, string content)
    {
        var safeTarget = SsisPathGuard.ResolveContainedPath(containmentRoot, resolvedTarget);
        var dir = Path.GetDirectoryName(safeTarget);
        if (!string.IsNullOrEmpty(dir))
        {
            var safeDir = SsisPathGuard.ResolveContainedPath(containmentRoot, dir, allowRoot: true);
            Directory.CreateDirectory(safeDir);
        }
        var tempPath = safeTarget + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(tempPath, content, Utf8NoBom);
            File.Move(tempPath, safeTarget, overwrite: true);
        }
        finally
        {
            if (File.Exists(tempPath))
            {
                try { File.Delete(tempPath); } catch (IOException) { }
            }
        }
    }
}
