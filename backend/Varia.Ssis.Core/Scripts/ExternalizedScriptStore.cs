using System.Text;

namespace Varia.Ssis.Core.Scripts;

public sealed record SsisPackageScriptEntry(
    SsisScriptKind Kind,
    string TargetId,
    string DisplayName,
    string VstaProjectName,
    string Language,
    string SourcePath,
    bool Externalized,
    bool HasBinary,
    string? DataFlowRefId,
    IReadOnlyList<string> ReadOnlyVariables,
    IReadOnlyList<string> ReadWriteVariables,
    SsisScriptManifest? Manifest);

public sealed record SsisScriptExtractResult(
    string SourcePath,
    string VstaProjectName,
    IReadOnlyList<string> WrittenFiles,
    bool StrippedSourceBinary);

/// <summary>
/// Manages Git-friendly externalized script folders referenced via a Phase-6-ready solution-relative
/// <c>sourcePath</c> pointer in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c> (defaulting to
/// <c>scripts/&lt;Package&gt;/&lt;Task&gt;/</c> and supporting <c>shared-scripts/&lt;Name&gt;/</c> identically).
/// Every path is strictly validated through <see cref="SsisPathGuard"/>.
/// </summary>
public static class ExternalizedScriptStore
{
    public const int MaxDirectoryDepth = 32;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    internal static bool IsLegacySsdtWrapperFile(string normalizedRelativePath) =>
        normalizedRelativePath.Equals("BufferWrapper.cs", StringComparison.OrdinalIgnoreCase)
        || normalizedRelativePath.Equals("ComponentWrapper.cs", StringComparison.OrdinalIgnoreCase);

    public static string GetDefaultSourcePath(string packageName, string taskOrComponentName)
    {
        var safePkg = SanitizeFolderSegment(packageName, "Package");
        var safeTask = SanitizeFolderSegment(taskOrComponentName, "Script");
        return SsisPathGuard.NormalizeRelativeSsisPath($"scripts/{safePkg}/{safeTask}");
    }

    public static string ResolveScriptFolder(string solutionRoot, string sourcePath)
    {
        var normalized = SsisPathGuard.NormalizeRelativeSsisPath(sourcePath);
        return SsisPathGuard.ResolveContainedPath(solutionRoot, normalized);
    }

    /// <summary>
    /// Inspects every Control Flow Script Task and Data Flow Script Component in <paramref name="package"/>,
    /// correlating them with any existing <c>.varia/&lt;Package&gt;.dtsx.varia.json</c> <c>sourcePath</c> bindings.
    /// </summary>
    public static IReadOnlyList<SsisPackageScriptEntry> InspectPackageScripts(
        string solutionRoot,
        string packagePath,
        DtsxPackage package)
    {
        ArgumentNullException.ThrowIfNull(package);
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);

        var entries = new List<SsisPackageScriptEntry>();
        CollectFromExecutables(canonicalRoot, package.ObjectName, package.Executables, sidecar, entries);
        foreach (var eh in package.EventHandlers)
        {
            CollectFromExecutables(canonicalRoot, package.ObjectName, eh.Executables, sidecar, entries);
        }
        return entries;
    }

    /// <summary>
    /// Extracts a Script Task or Script Component from <paramref name="package"/> to its solution-relative
    /// <c>sourcePath</c> folder (defaulting to <c>scripts/&lt;Package&gt;/&lt;Task&gt;/</c>, or using
    /// <paramref name="explicitSourcePath"/> such as <c>shared-scripts/&lt;Name&gt;/</c>), persists
    /// <c>varia.script.json</c> + source files + generated <c>*.g.cs</c> wrappers, records the
    /// <see cref="VariaScriptBinding"/> in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c>, and optionally strips
    /// compiled binaries from the in-memory package.
    /// </summary>
    public static SsisScriptExtractResult ExtractToExternalFolder(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        SsisTargetServerVersion targetServerVersion = SsisTargetServerVersion.SqlServer2022,
        string? explicitSourcePath = null,
        bool stripSourceBinaries = true)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);

        var (exec, comp, availableVars) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        if (comp is not null)
        {
            var scProject = ScriptComponentCodec.Read(comp);
            var bindingKey = ResolveBindingKey(sidecar, targetId, comp.RefId, scProject.VstaProjectName);
            var sourcePath = ResolveTargetSourcePath(
                explicitSourcePath,
                sidecar.Scripts.TryGetValue(bindingKey, out var existingBinding) ? existingBinding.SourcePath : null,
                package.ObjectName,
                comp.Name);

            var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
            Directory.CreateDirectory(scriptDir);

            var written = new List<string>();
            foreach (var item in scProject.SourceItems)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                // Omit legacy SSDT-generated BufferWrapper.cs / ComponentWrapper.cs because Varia generates
                // BufferWrapper.g.cs / ComponentWrapper.g.cs, avoiding CS0101 duplicate type definitions.
                if (IsLegacySsdtWrapperFile(rel))
                {
                    continue;
                }
                var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
                WriteUtf8Atomic(full, item.Content.Replace("\r\n", "\n"));
                written.Add(rel);
            }

            // Auto-generate DtsVariables.g.cs + BufferWrapper.g.cs + ComponentWrapper.g.cs.
            var dtsVarsFile = WrapperGenerator.GenerateDtsVariables(
                availableVars,
                scProject.ReadOnlyVariables,
                scProject.ReadWriteVariables,
                scProject.VstaProjectName,
                isScriptComponent: true);
            WriteGeneratedFile(scriptDir, dtsVarsFile, written);

            foreach (var wrapper in WrapperGenerator.GenerateScriptComponentWrappers(comp, availableVars, scProject))
            {
                WriteGeneratedFile(scriptDir, wrapper, written);
            }

            var manifest = LoadExistingOrCreateManifest(
                scriptDir,
                kind: "scriptComponent",
                vstaProjectName: scProject.VstaProjectName,
                language: scProject.Language,
                targetServerVersion: targetServerVersion,
                entryPoint: "Main",
                readOnlyVariables: scProject.ReadOnlyVariables,
                readWriteVariables: scProject.ReadWriteVariables);

            var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
            WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(manifest));
            written.Add(SsisScriptManifest.FileName);

            var stripped = stripSourceBinaries && ScriptComponentCodec.StripBinaries(comp);

            sidecar.Scripts[bindingKey] = new VariaScriptBinding(
                Kind: "scriptComponent",
                TargetId: bindingKey,
                ProjectName: scProject.VstaProjectName,
                SourcePath: sourcePath,
                Tier: manifest.Tier,
                SyncBinaryToSourceDtsx: !stripSourceBinaries);
            VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);

            return new SsisScriptExtractResult(
                sourcePath,
                scProject.VstaProjectName,
                written.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList(),
                stripped);
        }
        else
        {
            var task = exec!;
            var stProject = ScriptTaskProjectCodec.Read(task);
            var bindingKey = ResolveBindingKey(sidecar, targetId, task.DtsId, task.RefId, stProject.ProjectName);
            var sourcePath = ResolveTargetSourcePath(
                explicitSourcePath,
                sidecar.Scripts.TryGetValue(bindingKey, out var existingBinding) ? existingBinding.SourcePath : null,
                package.ObjectName,
                task.ObjectName);

            var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
            Directory.CreateDirectory(scriptDir);

            var written = new List<string>();
            foreach (var item in stProject.ProjectItems)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
                WriteUtf8Atomic(full, item.Content.Replace("\r\n", "\n"));
                written.Add(rel);
            }

            var dtsVarsFile = WrapperGenerator.GenerateDtsVariables(
                availableVars,
                stProject.ReadOnlyVariables,
                stProject.ReadWriteVariables,
                stProject.ProjectName,
                isScriptComponent: false);
            WriteGeneratedFile(scriptDir, dtsVarsFile, written);

            var manifest = LoadExistingOrCreateManifest(
                scriptDir,
                kind: "scriptTask",
                vstaProjectName: stProject.ProjectName,
                language: stProject.Language,
                targetServerVersion: targetServerVersion,
                entryPoint: stProject.EntryPoint,
                readOnlyVariables: stProject.ReadOnlyVariables,
                readWriteVariables: stProject.ReadWriteVariables);

            var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
            WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(manifest));
            written.Add(SsisScriptManifest.FileName);

            var stripped = stripSourceBinaries && ScriptTaskProjectCodec.StripBinaries(task);

            sidecar.Scripts[bindingKey] = new VariaScriptBinding(
                Kind: "scriptTask",
                TargetId: bindingKey,
                ProjectName: stProject.ProjectName,
                SourcePath: sourcePath,
                Tier: manifest.Tier,
                SyncBinaryToSourceDtsx: !stripSourceBinaries);
            VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);

            return new SsisScriptExtractResult(
                sourcePath,
                stProject.ProjectName,
                written.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList(),
                stripped);
        }
    }

    /// <summary>
    /// Reads all user <c>.cs</c> source files from an externalized script folder (strictly contained within
    /// <paramref name="solutionRoot"/> via <see cref="SsisPathGuard"/>) and loads its <c>varia.script.json</c> manifest.
    /// </summary>
    public static (SsisScriptManifest Manifest, IReadOnlyList<SsisScriptSourceItem> Sources) ReadExternalFolder(
        string solutionRoot,
        string sourcePath)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
        if (!Directory.Exists(scriptDir))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"External script directory '{sourcePath}' does not exist.");
        }

        var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
        if (!File.Exists(manifestPath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script manifest '{SsisScriptManifest.FileName}' was not found in '{sourcePath}'.");
        }
        var manifestInfo = new FileInfo(manifestPath);
        if (manifestInfo.Length > SsisScriptLimits.MaxManifestBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script manifest exceeds maximum size.");
        }
        var manifest = SsisScriptManifestSerializer.Parse(File.ReadAllText(manifestPath, Encoding.UTF8));

        var sources = new List<SsisScriptSourceItem>();
        long totalChars = 0;

        foreach (var file in EnumerateSafeSourceFiles(scriptDir, scriptDir, depth: 0))
        {
            if (sources.Count >= SsisScriptLimits.MaxSourceItems)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"External script folder exceeds maximum of {SsisScriptLimits.MaxSourceItems} source files.");
            }
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(scriptDir, file));
            var content = File.ReadAllText(file, Encoding.UTF8).Replace("\r\n", "\n");
            if (content.Length > SsisScriptLimits.MaxSourceFileChars)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Source file '{rel}' exceeds maximum length.");
            }
            totalChars += content.Length;
            if (totalChars > SsisScriptLimits.MaxTotalSourceChars)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "External script source exceeds total character limit.");
            }
            sources.Add(new SsisScriptSourceItem(rel, content, "UTF8"));
        }

        return (manifest, sources.OrderBy(s => s.RelativePath, StringComparer.Ordinal).ToList());
    }

    /// <summary>
    /// Injects externalized source files and compiled assembly binary bytes back into the target
    /// Script Task or Script Component inside <paramref name="package"/>.
    /// </summary>
    public static void InjectCompiledScript(
        DtsxPackage package,
        string targetId,
        IReadOnlyList<SsisScriptSourceItem> sources,
        byte[]? compiledAssemblyBytes,
        string? assemblyName = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        var (exec, comp, _) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        if (comp is not null)
        {
            var project = ScriptComponentCodec.Read(comp);
            project.SourceItems.Clear();
            project.SourceItems.AddRange(sources);
            project.BinaryItems.Clear();
            if (compiledAssemblyBytes is { Length: > 0 })
            {
                // SQL Server ScriptComponentHost.GetBinaryCode(VSTAProjectName) looks up the exact
                // VSTAProjectName key (without "bin\\" prefix or ".dll" suffix).
                var binName = string.IsNullOrWhiteSpace(assemblyName) ? project.VstaProjectName : assemblyName;
                if (binName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
                {
                    binName = binName[..^4];
                }
                project.BinaryItems.Add(new SsisScriptBinaryItem(binName, compiledAssemblyBytes));
                // Clear any stale SSDT MetadataChecksum140 so freshly compiled binaries validate cleanly.
                project.MetadataChecksum140 = string.Empty;
            }
            ScriptComponentCodec.Write(comp, project, includeBinaries: compiledAssemblyBytes is { Length: > 0 });
        }
        else
        {
            var project = ScriptTaskProjectCodec.Read(exec!);
            project.ProjectItems.Clear();
            project.ProjectItems.AddRange(sources);
            project.BinaryItems.Clear();
            if (compiledAssemblyBytes is { Length: > 0 })
            {
                var binName = string.IsNullOrWhiteSpace(assemblyName) ? project.ProjectName : assemblyName;
                project.BinaryItems.Add(new SsisScriptBinaryItem(binName, compiledAssemblyBytes));
            }
            ScriptTaskProjectCodec.Write(exec!, project, includeBinaries: compiledAssemblyBytes is { Length: > 0 });
        }
    }

    internal static (DtsxExecutable? ScriptTask, DtsxPipelineComponent? ScriptComponent, List<DtsxVariable> AvailableVariables) LocateScriptTarget(
        DtsxPackage package,
        string targetId)
    {
        var packageVars = new List<DtsxVariable>(package.Variables);
        var found = FindInExecutables(package.Executables, targetId, packageVars);
        if (found.ScriptTask is not null || found.ScriptComponent is not null)
        {
            return found;
        }

        foreach (var eh in package.EventHandlers)
        {
            var ehVars = new List<DtsxVariable>(packageVars);
            ehVars.AddRange(eh.Variables);
            found = FindInExecutables(eh.Executables, targetId, ehVars);
            if (found.ScriptTask is not null || found.ScriptComponent is not null)
            {
                return found;
            }
        }

        return (null, null, packageVars);
    }

    private static (DtsxExecutable? ScriptTask, DtsxPipelineComponent? ScriptComponent, List<DtsxVariable> AvailableVariables) FindInExecutables(
        IEnumerable<DtsxExecutable> executables,
        string targetId,
        List<DtsxVariable> inheritedVars)
    {
        foreach (var exec in executables)
        {
            var scopedVars = new List<DtsxVariable>(inheritedVars);
            scopedVars.AddRange(exec.Variables);

            if (ScriptTaskProjectCodec.IsScriptTask(exec))
            {
                var projectName = TryReadTaskProjectName(exec);
                if (MatchesTarget(targetId, exec.DtsId, exec.RefId, exec.ObjectName, projectName))
                {
                    return (exec, null, scopedVars);
                }
            }

            if (exec.DataFlow is not null)
            {
                foreach (var comp in exec.DataFlow.Components)
                {
                    if (!ScriptComponentCodec.IsScriptComponent(comp))
                    {
                        continue;
                    }
                    var vstaName = comp.Properties
                        .FirstOrDefault(p => p.Name.Equals(ScriptComponentCodec.VstaProjectNamePropertyName, StringComparison.OrdinalIgnoreCase))
                        ?.Value;
                    if (MatchesTarget(targetId, comp.Id, comp.RefId, comp.Name, vstaName))
                    {
                        return (null, comp, scopedVars);
                    }
                }
            }

            if (exec.Executables.Count > 0)
            {
                var nested = FindInExecutables(exec.Executables, targetId, scopedVars);
                if (nested.ScriptTask is not null || nested.ScriptComponent is not null)
                {
                    return nested;
                }
            }
        }

        return (null, null, inheritedVars);
    }

    private static void CollectFromExecutables(
        string canonicalRoot,
        string packageName,
        IEnumerable<DtsxExecutable> executables,
        VariaLayoutSidecar sidecar,
        List<SsisPackageScriptEntry> entries)
    {
        foreach (var exec in executables)
        {
            if (ScriptTaskProjectCodec.IsScriptTask(exec))
            {
                var project = ScriptTaskProjectCodec.Read(exec);
                var targetId = !string.IsNullOrWhiteSpace(exec.DtsId) ? exec.DtsId : exec.RefId;
                var binding = FindBinding(sidecar, targetId, exec.RefId, project.ProjectName);
                var sourcePath = binding?.SourcePath ?? GetDefaultSourcePath(packageName, exec.ObjectName);
                var (externalized, manifest) = ProbeExternalManifest(canonicalRoot, sourcePath);

                entries.Add(new SsisPackageScriptEntry(
                    SsisScriptKind.ScriptTask,
                    targetId,
                    exec.ObjectName,
                    project.ProjectName,
                    project.Language,
                    sourcePath,
                    externalized,
                    project.BinaryItems.Count > 0,
                    DataFlowRefId: null,
                    project.ReadOnlyVariables,
                    project.ReadWriteVariables,
                    manifest));
            }

            if (exec.DataFlow is not null)
            {
                foreach (var comp in exec.DataFlow.Components)
                {
                    if (!ScriptComponentCodec.IsScriptComponent(comp))
                    {
                        continue;
                    }
                    var project = ScriptComponentCodec.Read(comp);
                    var targetId = !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : project.VstaProjectName;
                    var binding = FindBinding(sidecar, targetId, comp.Id, project.VstaProjectName);
                    var sourcePath = binding?.SourcePath ?? GetDefaultSourcePath(packageName, comp.Name);
                    var (externalized, manifest) = ProbeExternalManifest(canonicalRoot, sourcePath);

                    entries.Add(new SsisPackageScriptEntry(
                        SsisScriptKind.ScriptComponent,
                        targetId,
                        comp.Name,
                        project.VstaProjectName,
                        project.Language,
                        sourcePath,
                        externalized,
                        project.BinaryItems.Count > 0,
                        DataFlowRefId: exec.RefId,
                        project.ReadOnlyVariables,
                        project.ReadWriteVariables,
                        manifest));
                }
            }

            if (exec.Executables.Count > 0)
            {
                CollectFromExecutables(canonicalRoot, packageName, exec.Executables, sidecar, entries);
            }
        }
    }

    private static (bool Externalized, SsisScriptManifest? Manifest) ProbeExternalManifest(string canonicalRoot, string sourcePath)
    {
        try
        {
            var dir = ResolveScriptFolder(canonicalRoot, sourcePath);
            var manifestPath = SsisPathGuard.ResolveContainedPath(dir, SsisScriptManifest.FileName);
            if (!File.Exists(manifestPath))
            {
                return (false, null);
            }
            var info = new FileInfo(manifestPath);
            if (info.Length > SsisScriptLimits.MaxManifestBytes)
            {
                return (false, null);
            }
            var manifest = SsisScriptManifestSerializer.Parse(File.ReadAllText(manifestPath, Encoding.UTF8));
            return (true, manifest);
        }
        catch (Exception error) when (error is SsisCoreException or IOException or UnauthorizedAccessException)
        {
            return (false, null);
        }
    }

    private static SsisScriptManifest LoadExistingOrCreateManifest(
        string scriptDir,
        string kind,
        string vstaProjectName,
        string language,
        SsisTargetServerVersion targetServerVersion,
        string entryPoint,
        IReadOnlyList<string> readOnlyVariables,
        IReadOnlyList<string> readWriteVariables)
    {
        var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
        if (File.Exists(manifestPath))
        {
            var info = new FileInfo(manifestPath);
            if (info.Length > SsisScriptLimits.MaxManifestBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Existing script manifest exceeds maximum size.");
            }
            var existing = SsisScriptManifestSerializer.Parse(File.ReadAllText(manifestPath, Encoding.UTF8));
            existing.ReadOnlyVariables.Clear();
            existing.ReadOnlyVariables.AddRange(readOnlyVariables);
            existing.ReadWriteVariables.Clear();
            existing.ReadWriteVariables.AddRange(readWriteVariables);
            existing.VstaProjectName = vstaProjectName;
            existing.Language = language;
            existing.EntryPoint = entryPoint;
            return existing;
        }

        var created = new SsisScriptManifest
        {
            Kind = kind,
            VstaProjectName = vstaProjectName,
            Language = language,
            TargetServerVersion = targetServerVersion.ToDtprojString(),
            Tier = "tierA",
            EntryPoint = entryPoint,
        };
        created.ReadOnlyVariables.AddRange(readOnlyVariables);
        created.ReadWriteVariables.AddRange(readWriteVariables);
        return created;
    }

    private static IEnumerable<string> EnumerateSafeSourceFiles(string rootDir, string currentDir, int depth)
    {
        if (depth > MaxDirectoryDepth)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Script directory nesting exceeds maximum depth of {MaxDirectoryDepth}.");
        }

        foreach (var entry in Directory.EnumerateFileSystemEntries(currentDir))
        {
            var name = Path.GetFileName(entry);
            if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                || name.Equals("obj", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var resolved = SsisPathGuard.ResolveContainedPath(rootDir, entry);
            var attrs = File.GetAttributes(resolved);
            if ((attrs & FileAttributes.Directory) != 0)
            {
                foreach (var nested in EnumerateSafeSourceFiles(rootDir, resolved, depth + 1))
                {
                    yield return nested;
                }
            }
            else if (resolved.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            {
                yield return resolved;
            }
        }
    }

    private static void WriteGeneratedFile(string scriptDir, GeneratedScriptFile generated, List<string> written)
    {
        var rel = SsisPathGuard.NormalizeRelativeSsisPath(generated.RelativePath);
        var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
        WriteUtf8Atomic(full, generated.Content);
        written.Add(rel);
    }

    private static void WriteUtf8Atomic(string path, string content)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temp, content, Utf8NoBom);
            File.Move(temp, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temp))
            {
                try { File.Delete(temp); } catch (IOException) { }
            }
        }
    }

    private static string ResolveTargetSourcePath(string? explicitSourcePath, string? existingSourcePath, string packageName, string taskName)
    {
        if (!string.IsNullOrWhiteSpace(explicitSourcePath))
        {
            return SsisPathGuard.NormalizeRelativeSsisPath(explicitSourcePath);
        }
        if (!string.IsNullOrWhiteSpace(existingSourcePath))
        {
            return SsisPathGuard.NormalizeRelativeSsisPath(existingSourcePath);
        }
        return GetDefaultSourcePath(packageName, taskName);
    }

    private static string ResolveBindingKey(VariaLayoutSidecar sidecar, params string?[] candidates)
    {
        foreach (var candidate in candidates)
        {
            if (!string.IsNullOrWhiteSpace(candidate) && sidecar.Scripts.ContainsKey(candidate))
            {
                return candidate;
            }
        }
        foreach (var candidate in candidates)
        {
            if (!string.IsNullOrWhiteSpace(candidate))
            {
                return candidate;
            }
        }
        return "script";
    }

    private static VariaScriptBinding? FindBinding(VariaLayoutSidecar sidecar, params string?[] candidates)
    {
        foreach (var candidate in candidates)
        {
            if (!string.IsNullOrWhiteSpace(candidate) && sidecar.Scripts.TryGetValue(candidate, out var binding))
            {
                return binding;
            }
        }
        return null;
    }

    private static string? TryReadTaskProjectName(DtsxExecutable exec) =>
        exec.RawObjectData?.Elements()
            .FirstOrDefault(e => e.Name.LocalName == "ScriptProject")
            ?.Attribute("Name")?.Value;

    private static bool MatchesTarget(string targetId, params string?[] candidates) =>
        candidates.Any(c => !string.IsNullOrWhiteSpace(c) && c.Equals(targetId, StringComparison.OrdinalIgnoreCase));

    private static string SanitizeFolderSegment(string raw, string fallback)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return fallback;
        }
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw.Trim())
        {
            if (char.IsLetterOrDigit(ch) || ch is '-' or '_' or ' ')
            {
                sb.Append(ch);
            }
            else
            {
                sb.Append('_');
            }
        }
        var cleaned = sb.ToString().Trim().TrimEnd('.', ' ');
        if (cleaned.Length == 0 || cleaned.Equals(".git", StringComparison.OrdinalIgnoreCase))
        {
            return fallback;
        }
        try
        {
            return SsisPathGuard.NormalizeRelativeSsisPath(cleaned);
        }
        catch (SsisCoreException)
        {
            return fallback;
        }
    }
}
