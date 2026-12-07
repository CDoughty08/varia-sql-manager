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
    SsisScriptManifest? Manifest,
    bool IsLinked = false,
    VariaScriptBinding? Binding = null);

public sealed record SsisScriptExtractResult(
    string SourcePath,
    string VstaProjectName,
    IReadOnlyList<string> WrittenFiles,
    bool StrippedSourceBinary);

public sealed record SsisScriptDetachResult(
    string NewSourcePath,
    string PreviousSourcePath,
    string NewVstaProjectName,
    IReadOnlyList<string> CopiedFiles);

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
            var existingBinding = sidecar.Scripts.TryGetValue(bindingKey, out var foundBinding) ? foundBinding : null;
            var sourcePath = ResolveTargetSourcePath(
                explicitSourcePath,
                existingBinding?.SourcePath,
                package.ObjectName,
                comp.Name);

            var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
            Directory.CreateDirectory(scriptDir);

            var (_, existingManifest) = ProbeExternalManifest(canonicalRoot, sourcePath);
            var isShared = VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || existingManifest?.IsShared == true;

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
                // Never write package-specific *.g.cs files into a linked shared script folder.
                if (isShared && rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
                WriteUtf8Atomic(full, item.Content.Replace("\r\n", "\n"));
                written.Add(rel);
            }

            // Auto-generate DtsVariables.g.cs + BufferWrapper.g.cs + ComponentWrapper.g.cs ONLY for local scripts.
            if (!isShared)
            {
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
            }

            var manifest = LoadExistingOrCreateManifest(
                scriptDir,
                kind: "scriptComponent",
                vstaProjectName: scProject.VstaProjectName,
                language: scProject.Language,
                targetServerVersion: targetServerVersion,
                entryPoint: "Main",
                readOnlyVariables: scProject.ReadOnlyVariables,
                readWriteVariables: scProject.ReadWriteVariables,
                isShared: isShared,
                out var shouldWriteManifest);

            if (shouldWriteManifest)
            {
                var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
                WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(manifest));
                written.Add(SsisScriptManifest.FileName);
            }

            var stripped = stripSourceBinaries && ScriptComponentCodec.StripBinaries(comp);

            sidecar.Scripts[bindingKey] = new VariaScriptBinding(
                Kind: "scriptComponent",
                TargetId: bindingKey,
                ProjectName: scProject.VstaProjectName,
                SourcePath: sourcePath,
                Tier: manifest.Tier,
                SyncBinaryToSourceDtsx: !stripSourceBinaries,
                IsLinked: isShared ? true : existingBinding?.IsLinked,
                VariableBindings: existingBinding?.VariableBindings,
                InputColumnBindings: existingBinding?.InputColumnBindings,
                OutputColumnBindings: existingBinding?.OutputColumnBindings);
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
            var existingBinding = sidecar.Scripts.TryGetValue(bindingKey, out var foundBinding) ? foundBinding : null;
            var sourcePath = ResolveTargetSourcePath(
                explicitSourcePath,
                existingBinding?.SourcePath,
                package.ObjectName,
                task.ObjectName);

            var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
            Directory.CreateDirectory(scriptDir);

            var (_, existingManifest) = ProbeExternalManifest(canonicalRoot, sourcePath);
            var isShared = VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || existingManifest?.IsShared == true;

            var written = new List<string>();
            foreach (var item in stProject.ProjectItems)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                // Never write package-specific *.g.cs files into a linked shared script folder.
                if (isShared && rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
                WriteUtf8Atomic(full, item.Content.Replace("\r\n", "\n"));
                written.Add(rel);
            }

            if (!isShared)
            {
                var dtsVarsFile = WrapperGenerator.GenerateDtsVariables(
                    availableVars,
                    stProject.ReadOnlyVariables,
                    stProject.ReadWriteVariables,
                    stProject.ProjectName,
                    isScriptComponent: false);
                WriteGeneratedFile(scriptDir, dtsVarsFile, written);
            }

            var manifest = LoadExistingOrCreateManifest(
                scriptDir,
                kind: "scriptTask",
                vstaProjectName: stProject.ProjectName,
                language: stProject.Language,
                targetServerVersion: targetServerVersion,
                entryPoint: stProject.EntryPoint,
                readOnlyVariables: stProject.ReadOnlyVariables,
                readWriteVariables: stProject.ReadWriteVariables,
                isShared: isShared,
                out var shouldWriteManifest);

            if (shouldWriteManifest)
            {
                var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
                WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(manifest));
                written.Add(SsisScriptManifest.FileName);
            }

            var stripped = stripSourceBinaries && ScriptTaskProjectCodec.StripBinaries(task);

            sidecar.Scripts[bindingKey] = new VariaScriptBinding(
                Kind: "scriptTask",
                TargetId: bindingKey,
                ProjectName: stProject.ProjectName,
                SourcePath: sourcePath,
                Tier: manifest.Tier,
                SyncBinaryToSourceDtsx: !stripSourceBinaries,
                IsLinked: isShared ? true : existingBinding?.IsLinked,
                VariableBindings: existingBinding?.VariableBindings,
                InputColumnBindings: existingBinding?.InputColumnBindings,
                OutputColumnBindings: existingBinding?.OutputColumnBindings);
            VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);

            return new SsisScriptExtractResult(
                sourcePath,
                stProject.ProjectName,
                written.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList(),
                stripped);
        }
    }

    /// <summary>
    /// Detaches a linked shared script into a collision-safe package-local copy under
    /// <c>scripts/&lt;Package&gt;/&lt;Task&gt;/</c>, allocating a fresh <c>VSTAProjectName</c>
    /// (<c>ST_</c>/<c>SC_</c>), writing a local <c>varia.script.json</c> (<c>isShared: false</c>),
    /// regenerating local wrappers, and updating ONLY this package's <c>.varia.json</c> binding
    /// (clearing <c>IsLinked</c>) while leaving the shared folder and all other referencing packages untouched.
    /// </summary>
    public static SsisScriptDetachResult DetachToLocalCopy(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        SsisTargetServerVersion targetServerVersion = SsisTargetServerVersion.SqlServer2022)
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

        var isComponent = comp is not null;
        string bindingKey;
        string taskName;
        string currentVstaName;
        IReadOnlyList<string> roVars;
        IReadOnlyList<string> rwVars;

        if (isComponent)
        {
            var scProject = ScriptComponentCodec.Read(comp!);
            bindingKey = ResolveBindingKey(sidecar, targetId, comp!.RefId, scProject.VstaProjectName);
            taskName = comp.Name;
            currentVstaName = scProject.VstaProjectName;
            roVars = scProject.ReadOnlyVariables;
            rwVars = scProject.ReadWriteVariables;
        }
        else
        {
            var stProject = ScriptTaskProjectCodec.Read(exec!);
            bindingKey = ResolveBindingKey(sidecar, targetId, exec!.DtsId, exec.RefId, stProject.ProjectName);
            taskName = exec.ObjectName;
            currentVstaName = stProject.ProjectName;
            roVars = stProject.ReadOnlyVariables;
            rwVars = stProject.ReadWriteVariables;
        }

        if (!sidecar.Scripts.TryGetValue(bindingKey, out var existingBinding) || string.IsNullOrWhiteSpace(existingBinding.SourcePath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No linked script binding found for target '{targetId}'.");
        }

        var previousSourcePath = SsisPathGuard.NormalizeRelativeSsisPath(existingBinding.SourcePath);
        var (sharedManifest, sharedSources) = ReadExternalFolder(canonicalRoot, previousSourcePath);

        var newSourcePath = AllocateUniqueLocalSourcePath(canonicalRoot, package.ObjectName, taskName);
        var newScriptDir = ResolveScriptFolder(canonicalRoot, newSourcePath);
        Directory.CreateDirectory(newScriptDir);

        var newVstaName = ScriptComponentCodec.GenerateVstaProjectName(
            isComponent ? SsisScriptKind.ScriptComponent : SsisScriptKind.ScriptTask);

        var copiedFiles = new List<string>();
        foreach (var item in sharedSources)
        {
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
            // Skip stray *.g.cs or legacy SSDT wrappers from shared source folders.
            if (rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase) || IsLegacySsdtWrapperFile(rel))
            {
                continue;
            }
            var dest = SsisPathGuard.ResolveContainedPath(newScriptDir, rel);
            WriteUtf8Atomic(dest, item.Content.Replace("\r\n", "\n"));
            copiedFiles.Add(rel);
        }

        // Write local varia.script.json (isShared: false, fresh VSTAProjectName, project TargetServerVersion).
        var localManifest = new SsisScriptManifest
        {
            SchemaVersion = SsisScriptManifest.CurrentSchemaVersion,
            Kind = isComponent ? "scriptComponent" : "scriptTask",
            IsShared = false,
            VstaProjectName = newVstaName,
            Language = sharedManifest.Language,
            TargetServerVersion = targetServerVersion.ToDtprojString(),
            Tier = sharedManifest.Tier,
            TargetFramework = sharedManifest.TargetFramework,
            ProxyDeliveryMode = sharedManifest.ProxyDeliveryMode,
            ProxyPathParameter = sharedManifest.ProxyPathParameter,
            RuntimeDeployment = sharedManifest.RuntimeDeployment,
            BatchSize = sharedManifest.BatchSize,
            EntryPoint = sharedManifest.EntryPoint,
            Contract = sharedManifest.Contract,
            UseILRepackIfCached = sharedManifest.UseILRepackIfCached,
        };
        localManifest.ReadOnlyVariables.AddRange(roVars);
        localManifest.ReadWriteVariables.AddRange(rwVars);
        localManifest.Packages.AddRange(sharedManifest.Packages);
        localManifest.SharedLibraries.AddRange(sharedManifest.SharedLibraries);

        var manifestPath = SsisPathGuard.ResolveContainedPath(newScriptDir, SsisScriptManifest.FileName);
        WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(localManifest));
        copiedFiles.Add(SsisScriptManifest.FileName);

        // Update in-memory package VSTAProjectName & generate local wrappers.
        if (isComponent)
        {
            var scProject = ScriptComponentCodec.Read(comp!);
            scProject.VstaProjectName = newVstaName;
            ScriptComponentCodec.Write(comp!, scProject, includeBinaries: scProject.BinaryItems.Count > 0);

            WriteGeneratedFile(newScriptDir, WrapperGenerator.GenerateDtsVariables(availableVars, scProject.ReadOnlyVariables, scProject.ReadWriteVariables, newVstaName, isScriptComponent: true), copiedFiles);
            foreach (var w in WrapperGenerator.GenerateScriptComponentWrappers(comp!, availableVars, scProject))
            {
                WriteGeneratedFile(newScriptDir, w, copiedFiles);
            }
        }
        else
        {
            var stProject = ScriptTaskProjectCodec.Read(exec!);
            stProject.ProjectName = newVstaName;
            ScriptTaskProjectCodec.Write(exec!, stProject, includeBinaries: stProject.BinaryItems.Count > 0);

            WriteGeneratedFile(newScriptDir, WrapperGenerator.GenerateDtsVariables(availableVars, stProject.ReadOnlyVariables, stProject.ReadWriteVariables, newVstaName, isScriptComponent: false), copiedFiles);
        }

        // Update ONLY this package's .varia.json binding (clear IsLinked, update SourcePath & ProjectName).
        sidecar.Scripts[bindingKey] = existingBinding with
        {
            ProjectName = newVstaName,
            SourcePath = newSourcePath,
            IsLinked = false,
        };
        VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);

        _ = currentVstaName;
        return new SsisScriptDetachResult(
            newSourcePath,
            previousSourcePath,
            newVstaName,
            copiedFiles.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList());
    }

    /// <summary>
    /// Updates per-package variable and column contract bindings in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c>
    /// (never mutating shared <c>varia.script.json</c> or writing <c>*.g.cs</c> into <c>shared-scripts/</c>).
    /// </summary>
    public static VariaScriptBinding UpdateScriptBindings(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        IReadOnlyDictionary<string, string>? variableBindings = null,
        IReadOnlyDictionary<string, string>? inputColumnBindings = null,
        IReadOnlyDictionary<string, string>? outputColumnBindings = null,
        bool? isLinked = null,
        string? explicitSourcePath = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);

        var (exec, comp, _) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        string kind;
        string bindingKey;
        string projectName;
        string displayName;
        if (comp is not null)
        {
            var scProject = ScriptComponentCodec.Read(comp);
            kind = "scriptComponent";
            bindingKey = ResolveBindingKey(sidecar, targetId, comp.RefId, scProject.VstaProjectName);
            projectName = scProject.VstaProjectName;
            displayName = comp.Name;
        }
        else
        {
            var stProject = ScriptTaskProjectCodec.Read(exec!);
            kind = "scriptTask";
            bindingKey = ResolveBindingKey(sidecar, targetId, exec!.DtsId, exec.RefId, stProject.ProjectName);
            projectName = stProject.ProjectName;
            displayName = exec.ObjectName;
        }

        sidecar.Scripts.TryGetValue(bindingKey, out var existing);
        var resolvedSourcePath = ResolveTargetSourcePath(explicitSourcePath, existing?.SourcePath, package.ObjectName, displayName);
        // Verify sourcePath stays strictly contained inside canonicalRoot.
        _ = ResolveScriptFolder(canonicalRoot, resolvedSourcePath);

        var effectiveLinked = isLinked ?? existing?.IsLinked ?? VariaLayoutSerializer.IsSharedScriptPath(resolvedSourcePath);
        var nextVars = variableBindings is not null
            ? ToSortedBindingMap(variableBindings)
            : existing?.VariableBindings;
        var nextInCols = inputColumnBindings is not null
            ? ToSortedBindingMap(inputColumnBindings)
            : existing?.InputColumnBindings;
        var nextOutCols = outputColumnBindings is not null
            ? ToSortedBindingMap(outputColumnBindings)
            : existing?.OutputColumnBindings;

        var (_, manifest) = ProbeExternalManifest(canonicalRoot, resolvedSourcePath);
        var updated = new VariaScriptBinding(
            Kind: kind,
            TargetId: bindingKey,
            ProjectName: projectName,
            SourcePath: resolvedSourcePath,
            Tier: manifest?.Tier ?? existing?.Tier ?? "tierA",
            SyncBinaryToSourceDtsx: existing?.SyncBinaryToSourceDtsx ?? false,
            IsLinked: effectiveLinked,
            VariableBindings: nextVars,
            InputColumnBindings: nextInCols,
            OutputColumnBindings: nextOutCols);

        sidecar.Scripts[bindingKey] = updated;
        VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);
        return updated;
    }

    public static VariaScriptBinding? TryLoadScriptBinding(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId)
    {
        ArgumentNullException.ThrowIfNull(package);
        if (string.IsNullOrWhiteSpace(targetId)) return null;

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);
        var (exec, comp, _) = LocateScriptTarget(package, targetId);
        if (comp is not null)
        {
            var scProject = ScriptComponentCodec.Read(comp);
            return FindBinding(sidecar, targetId, comp.RefId, comp.Id, scProject.VstaProjectName);
        }
        if (exec is not null)
        {
            var stProject = ScriptTaskProjectCodec.Read(exec);
            return FindBinding(sidecar, targetId, exec.DtsId, exec.RefId, stProject.ProjectName);
        }
        return FindBinding(sidecar, targetId);
    }

    private static SortedDictionary<string, string>? ToSortedBindingMap(IReadOnlyDictionary<string, string> input)
    {
        var map = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var (k, v) in input)
        {
            if (string.IsNullOrWhiteSpace(k)) continue;
            var trimmedVal = v?.Trim() ?? string.Empty;
            if (trimmedVal.Length == 0) continue;
            map[k.Trim()] = trimmedVal;
        }
        return map.Count > 0 ? map : null;
    }

    private static string AllocateUniqueLocalSourcePath(string canonicalRoot, string packageName, string taskName)
    {
        var basePath = GetDefaultSourcePath(packageName, taskName);
        var candidate = basePath;
        for (var suffix = 2; suffix <= 1000; suffix++)
        {
            var resolved = ResolveScriptFolder(canonicalRoot, candidate);
            if (!Directory.Exists(resolved) && !File.Exists(resolved))
            {
                return candidate;
            }
            candidate = SsisPathGuard.NormalizeRelativeSsisPath($"{basePath}_{suffix}");
        }
        return SsisPathGuard.NormalizeRelativeSsisPath($"{basePath}_{Guid.NewGuid():N}");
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
            var content = ReadBoundedUtf8Text(file, SsisScriptLimits.MaxSourceFileChars, $"Source file '{rel}'").Replace("\r\n", "\n");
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
    /// Reads a UTF-8 text file with a strict pre-read byte ceiling and bounded streaming character limit
    /// so an oversized file is refused before allocating unbounded RAM.
    /// </summary>
    internal static string ReadBoundedUtf8Text(string filePath, int maxChars, string label)
    {
        var info = new FileInfo(filePath);
        // UTF-8 uses at most 4 bytes per char plus optional 3-byte BOM.
        var maxBytes = ((long)maxChars * 4L) + 3L;
        if (info.Length > maxBytes)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"{label} exceeds maximum length.");
        }

        using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var reader = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        var sb = new StringBuilder((int)Math.Min(info.Length, maxChars));
        var buffer = new char[8192];
        var totalRead = 0;
        int read;
        while ((read = reader.Read(buffer, 0, buffer.Length)) > 0)
        {
            totalRead += read;
            if (totalRead > maxChars)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"{label} exceeds maximum length.");
            }
            sb.Append(buffer, 0, read);
        }

        return sb.ToString();
    }

    private static bool IsEditableCodeFile(string relativePath) =>
        relativePath.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
        || relativePath.EndsWith(".vb", StringComparison.OrdinalIgnoreCase);

    private static void MergeInjectedSources(List<SsisScriptSourceItem> existingItems, IReadOnlyList<SsisScriptSourceItem> incomingSources)
    {
        var incomingPaths = new HashSet<string>(
            incomingSources.Select(s => SsisPathGuard.NormalizeRelativeSsisPath(s.RelativePath)),
            StringComparer.OrdinalIgnoreCase);

        // Preserve non-code VSTA project items (.csproj, .vbproj, .resx, .settings, etc.) so SSDT/VSTA
        // project loading remains intact while replacing externalized .cs/.vb source files cleanly.
        var preserved = existingItems
            .Where(item => !IsEditableCodeFile(item.RelativePath)
                && !incomingPaths.Contains(SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath)))
            .ToList();

        existingItems.Clear();
        existingItems.AddRange(preserved);
        existingItems.AddRange(incomingSources);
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
            MergeInjectedSources(project.SourceItems, sources);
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
            MergeInjectedSources(project.ProjectItems, sources);
            project.BinaryItems.Clear();
            if (compiledAssemblyBytes is { Length: > 0 })
            {
                var binName = string.IsNullOrWhiteSpace(assemblyName) ? project.ProjectName : assemblyName;
                project.BinaryItems.Add(new SsisScriptBinaryItem(binName, compiledAssemblyBytes));
            }
            ScriptTaskProjectCodec.Write(exec!, project, includeBinaries: compiledAssemblyBytes is { Length: > 0 });
        }
    }

    public static (DtsxExecutable? ScriptTask, DtsxPipelineComponent? ScriptComponent, List<DtsxVariable> AvailableVariables) LocateScriptTarget(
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
                var isLinked = binding?.IsLinked == true || VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true;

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
                    manifest,
                    isLinked,
                    binding));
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
                    var isLinked = binding?.IsLinked == true || VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true;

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
                        manifest,
                        isLinked,
                        binding));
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
        IReadOnlyList<string> readWriteVariables,
        bool isShared,
        out bool shouldWriteManifest)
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
            if (isShared || existing.IsShared)
            {
                // Guard against overwriting shared varia.script.json with package-specific VstaProjectName/variables/version.
                shouldWriteManifest = false;
                return existing;
            }
            existing.ReadOnlyVariables.Clear();
            existing.ReadOnlyVariables.AddRange(readOnlyVariables);
            existing.ReadWriteVariables.Clear();
            existing.ReadWriteVariables.AddRange(readWriteVariables);
            existing.VstaProjectName = vstaProjectName;
            existing.Language = language;
            existing.EntryPoint = entryPoint;
            shouldWriteManifest = true;
            return existing;
        }

        var created = new SsisScriptManifest
        {
            Kind = kind,
            IsShared = isShared,
            VstaProjectName = isShared ? null : vstaProjectName,
            Language = language,
            TargetServerVersion = isShared ? null : targetServerVersion.ToDtprojString(),
            Tier = "tierA",
            EntryPoint = entryPoint,
        };
        if (!isShared)
        {
            created.ReadOnlyVariables.AddRange(readOnlyVariables);
            created.ReadWriteVariables.AddRange(readWriteVariables);
        }
        shouldWriteManifest = true;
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
            else if (resolved.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                || resolved.EndsWith(".vb", StringComparison.OrdinalIgnoreCase))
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
