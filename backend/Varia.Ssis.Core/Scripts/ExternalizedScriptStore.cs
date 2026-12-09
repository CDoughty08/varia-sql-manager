using System.Text;
using System.Text.RegularExpressions;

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
    VariaScriptBinding? Binding = null,
    bool Initialized = true);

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

public sealed record SsisScriptTargetInspection(
    SsisScriptKind Kind,
    string TargetId,
    string DisplayName,
    string VstaProjectName,
    string Language,
    string EntryPoint,
    string SourcePath,
    bool Externalized,
    bool HasBinary,
    bool IsLinked,
    string Tier,
    string? TargetFramework,
    string? ProxyDeliveryMode,
    string? RuntimeDeployment,
    int? BatchSize,
    IReadOnlyList<string> ReadOnlyVariables,
    IReadOnlyList<string> ReadWriteVariables,
    IReadOnlyList<ScriptNuGetPackageRef> Packages,
    IReadOnlyList<ScriptSharedLibraryRef> SharedLibraries,
    bool Initialized,
    string? DataFlowRefId = null,
    string? Role = null);

public sealed record SsisScriptEnsureExternalizedResult(
    string SourcePath,
    string VstaProjectName,
    bool Created,
    bool Extracted,
    IReadOnlyList<string> WrittenFiles,
    bool StrippedSourceBinary,
    string Tier,
    SsisScriptKind Kind,
    bool IsLinked,
    bool PackageModified = false);

public sealed record SsisScriptUpdateConfigResult(
    string TargetId,
    string VstaProjectName,
    string Language,
    string EntryPoint,
    IReadOnlyList<string> ReadOnlyVariables,
    IReadOnlyList<string> ReadWriteVariables,
    bool SyncedManifest,
    bool SyncedWrappers);

public sealed record SsisScriptSyncWrappersResult(
    string SourcePath,
    IReadOnlyList<string> WrittenFiles);

public sealed record SsisScriptLinkSharedResult(
    string TargetId,
    string VstaProjectName,
    string SourcePath,
    string Tier,
    bool IsLinked,
    bool PackageModified = false);

public sealed record SsisScriptPromoteToSharedResult(
    string TargetId,
    string VstaProjectName,
    string NewSourcePath,
    string PreviousSourcePath,
    IReadOnlyList<string> CopiedFiles,
    bool RemovedLocalFolder,
    string Tier,
    bool PackageModified = false);

/// <summary>
/// Manages Git-friendly externalized script folders referenced via a Phase-6-ready solution-relative
/// <c>sourcePath</c> pointer in <c>.varia/&lt;Package&gt;.dtsx.varia.json</c> (defaulting to
/// <c>scripts/&lt;Package&gt;/&lt;Task&gt;/</c> and supporting <c>shared-scripts/&lt;Name&gt;/</c> identically).
/// Every path is strictly validated through <see cref="SsisPathGuard"/>.
/// </summary>
public static partial class ExternalizedScriptStore
{
    public const int MaxDirectoryDepth = 32;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
    private static readonly Regex SafeSharedScriptNameRegex = CreateSafeSharedScriptNameRegex();

    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,64}$", RegexOptions.CultureInvariant)]
    private static partial Regex CreateSafeSharedScriptNameRegex();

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
    /// Inspects a single Control Flow Script Task or Data Flow Script Component, returning lightweight
    /// structured metadata without shipping inline base64 payloads. Never throws on uninitialized nodes.
    /// </summary>
    public static SsisScriptTargetInspection InspectTarget(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);

        var (exec, comp, dataFlowRefId, _) = LocateScriptTargetDetailed(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        if (comp is not null)
        {
            var initialized = ScriptComponentCodec.TryRead(comp, out var project);
            var vstaName = initialized ? project!.VstaProjectName : string.Empty;
            var language = initialized ? project!.Language : "CSharp";
            var resolvedTargetId = !string.IsNullOrWhiteSpace(comp.RefId)
                ? comp.RefId
                : !string.IsNullOrWhiteSpace(vstaName)
                    ? vstaName
                    : comp.Id;
            var binding = FindBinding(sidecar, targetId, resolvedTargetId, comp.Id, vstaName);
            var (sourcePath, externalized, manifest) = ResolveOwnedExternalScript(
                canonicalRoot, sidecar, binding, resolvedTargetId, vstaName, package.ObjectName, comp.Name);
            var isLinked = binding?.IsLinked == true || (externalized && (VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true));
            var role = ScriptScaffoldTemplates.FormatRole(ScriptScaffoldTemplates.InferComponentRole(comp));

            return new SsisScriptTargetInspection(
                Kind: SsisScriptKind.ScriptComponent,
                TargetId: resolvedTargetId,
                DisplayName: comp.Name,
                VstaProjectName: vstaName,
                Language: language,
                EntryPoint: "Main",
                SourcePath: sourcePath,
                Externalized: externalized,
                HasBinary: initialized && project!.BinaryItems.Count > 0,
                IsLinked: isLinked,
                Tier: manifest?.Tier ?? binding?.Tier ?? "tierA",
                TargetFramework: manifest?.TargetFramework,
                ProxyDeliveryMode: manifest?.ProxyDeliveryMode,
                RuntimeDeployment: manifest?.RuntimeDeployment,
                BatchSize: manifest?.BatchSize,
                ReadOnlyVariables: initialized ? project!.ReadOnlyVariables : [],
                ReadWriteVariables: initialized ? project!.ReadWriteVariables : [],
                Packages: manifest?.Packages ?? [],
                SharedLibraries: manifest?.SharedLibraries ?? [],
                Initialized: initialized,
                DataFlowRefId: dataFlowRefId,
                Role: role);
        }
        else
        {
            var task = exec!;
            var initialized = ScriptTaskProjectCodec.TryRead(task, out var project);
            var vstaName = initialized ? project!.ProjectName : string.Empty;
            var language = initialized ? project!.Language : "CSharp";
            var entryPoint = initialized ? project!.EntryPoint : "Main";
            var resolvedTargetId = !string.IsNullOrWhiteSpace(task.DtsId) ? task.DtsId : task.RefId;
            var binding = FindBinding(sidecar, targetId, resolvedTargetId, task.RefId, vstaName);
            var (sourcePath, externalized, manifest) = ResolveOwnedExternalScript(
                canonicalRoot, sidecar, binding, resolvedTargetId, vstaName, package.ObjectName, task.ObjectName);
            var isLinked = binding?.IsLinked == true || (externalized && (VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true));

            return new SsisScriptTargetInspection(
                Kind: SsisScriptKind.ScriptTask,
                TargetId: resolvedTargetId,
                DisplayName: task.ObjectName,
                VstaProjectName: vstaName,
                Language: language,
                EntryPoint: entryPoint,
                SourcePath: sourcePath,
                Externalized: externalized,
                HasBinary: initialized && project!.BinaryItems.Count > 0,
                IsLinked: isLinked,
                Tier: manifest?.Tier ?? binding?.Tier ?? "tierA",
                TargetFramework: manifest?.TargetFramework,
                ProxyDeliveryMode: manifest?.ProxyDeliveryMode,
                RuntimeDeployment: manifest?.RuntimeDeployment,
                BatchSize: manifest?.BatchSize,
                ReadOnlyVariables: initialized ? project!.ReadOnlyVariables : [],
                ReadWriteVariables: initialized ? project!.ReadWriteVariables : [],
                Packages: manifest?.Packages ?? [],
                SharedLibraries: manifest?.SharedLibraries ?? [],
                Initialized: initialized,
                DataFlowRefId: null,
                Role: null);
        }
    }

    /// <summary>
    /// Idempotently ensures a Script Task or Script Component has an externalized folder and
    /// <c>varia.script.json</c> manifest: refreshes variables &amp; wrappers if already externalized,
    /// extracts inline VSTA sources if present, or scaffolds compiling starter files if newly created/empty.
    /// Allocates a collision-safe folder (<c>scripts/&lt;Package&gt;/&lt;Task&gt;_2</c>) if the default
    /// folder already belongs to a different script.
    /// </summary>
    public static SsisScriptEnsureExternalizedResult EnsureExternalized(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        SsisTargetServerVersion targetServerVersion = SsisTargetServerVersion.SqlServer2022,
        string? tier = null,
        string? role = null,
        IReadOnlyList<ScriptNuGetPackageRef>? initialPackages = null,
        IReadOnlyList<ScriptSharedLibraryRef>? initialSharedLibraries = null,
        bool stripSourceBinaries = true)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        if (!string.IsNullOrWhiteSpace(tier)
            && !tier.Equals("tierA", StringComparison.Ordinal)
            && !tier.Equals("tierB", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script tier '{tier}'.");
        }

        ScriptComponentRole? parsedRole = null;
        if (!string.IsNullOrWhiteSpace(role))
        {
            if (!ScriptScaffoldTemplates.TryParseRole(role, out var r))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script component role '{role}'.");
            }
            parsedRole = r;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);

        var (exec, comp, availableVars) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        var isComponent = comp is not null;
        var kind = isComponent ? SsisScriptKind.ScriptComponent : SsisScriptKind.ScriptTask;
        var kindString = isComponent ? "scriptComponent" : "scriptTask";
        var packageModified = false;

        ScriptComponentProject? scProject = null;
        ScriptTaskProject? stProject = null;
        string vstaProjectName;
        string language;
        string entryPoint;
        string displayName;
        string bindingKey;
        IReadOnlyList<string> roVars;
        IReadOnlyList<string> rwVars;
        IReadOnlyList<SsisScriptSourceItem> inlineItems;

        if (isComponent)
        {
            if (!ScriptComponentCodec.TryRead(comp!, out scProject))
            {
                var freshName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptComponent);
                scProject = new ScriptComponentProject
                {
                    VstaProjectName = freshName,
                    Language = "CSharp",
                };
                if (parsedRole.HasValue && comp!.Inputs.Count == 0 && comp.Outputs.Count == 0)
                {
                    SeedDefaultComponentEndpoints(comp, parsedRole.Value);
                }
                ScriptComponentCodec.Write(comp!, scProject, includeBinaries: false);
                packageModified = true;
            }

            vstaProjectName = scProject.VstaProjectName;
            language = scProject.Language;
            entryPoint = "Main";
            displayName = comp!.Name;
            bindingKey = ResolveBindingKey(sidecar, targetId, comp.RefId, comp.Id, vstaProjectName);
            roVars = scProject.ReadOnlyVariables;
            rwVars = scProject.ReadWriteVariables;
            inlineItems = scProject.SourceItems;
        }
        else
        {
            var task = exec!;
            if (!ScriptTaskProjectCodec.TryRead(task, out stProject))
            {
                var freshName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptTask);
                stProject = new ScriptTaskProject
                {
                    ProjectName = freshName,
                    Language = "CSharp",
                    EntryPoint = "Main",
                };
                ScriptTaskProjectCodec.Write(task, stProject, includeBinaries: false);
                packageModified = true;
            }

            vstaProjectName = stProject.ProjectName;
            language = stProject.Language;
            entryPoint = stProject.EntryPoint;
            displayName = task.ObjectName;
            bindingKey = ResolveBindingKey(sidecar, targetId, task.DtsId, task.RefId, vstaProjectName);
            roVars = stProject.ReadOnlyVariables;
            rwVars = stProject.ReadWriteVariables;
            inlineItems = stProject.ProjectItems;
        }

        sidecar.Scripts.TryGetValue(bindingKey, out var existingBinding);
        var sourcePath = !string.IsNullOrWhiteSpace(existingBinding?.SourcePath)
            ? SsisPathGuard.NormalizeRelativeSsisPath(existingBinding.SourcePath)
            : AllocateCollisionSafeLocalSourcePath(canonicalRoot, sidecar, bindingKey, vstaProjectName, package.ObjectName, displayName);

        var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
        var (alreadyExternalized, existingManifest) = ProbeExternalManifest(canonicalRoot, sourcePath);
        var isShared = existingBinding?.IsLinked == true
            || VariaLayoutSerializer.IsSharedScriptPath(sourcePath)
            || existingManifest?.IsShared == true;

        var written = new List<string>();
        var created = false;
        var extracted = false;
        SsisScriptManifest effectiveManifest;

        if (alreadyExternalized && existingManifest is not null)
        {
            effectiveManifest = existingManifest;
            if (!isShared)
            {
                effectiveManifest.ReadOnlyVariables.Clear();
                effectiveManifest.ReadOnlyVariables.AddRange(roVars);
                effectiveManifest.ReadWriteVariables.Clear();
                effectiveManifest.ReadWriteVariables.AddRange(rwVars);
                effectiveManifest.VstaProjectName = vstaProjectName;
                effectiveManifest.Language = language;
                effectiveManifest.EntryPoint = entryPoint;

                var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
                WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(effectiveManifest));
                written.Add(SsisScriptManifest.FileName);

                if (effectiveManifest.Language.Equals("CSharp", StringComparison.OrdinalIgnoreCase)
                    && !effectiveManifest.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
                {
                    WriteLocalTierAWrappers(scriptDir, isComponent, comp, scProject, availableVars, roVars, rwVars, vstaProjectName, written);
                }
            }
        }
        else
        {
            var effectiveTier = string.IsNullOrWhiteSpace(tier) ? "tierA" : tier;
            var hasInlineCode = inlineItems.Any(item =>
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                return IsEditableCodeFile(rel) && !IsLegacySsdtWrapperFile(rel);
            });

            if (!hasInlineCode && !language.Equals("CSharp", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.ScriptFormatError,
                    $"Scaffolding starter templates is only supported for CSharp scripts (found '{language}').");
            }

            effectiveManifest = CreateNewManifest(
                kind: kindString,
                vstaProjectName: vstaProjectName,
                language: language,
                targetServerVersion: targetServerVersion,
                entryPoint: entryPoint,
                tier: effectiveTier,
                readOnlyVariables: roVars,
                readWriteVariables: rwVars,
                initialPackages: initialPackages,
                initialSharedLibraries: initialSharedLibraries,
                isShared: isShared);

            // Validate manifest and shared library containment/non-overlap before creating directory or writing files on disk.
            if (initialSharedLibraries is { Count: > 0 })
            {
                ValidateInitialSharedLibraries(canonicalRoot, scriptDir, sourcePath, initialSharedLibraries);
            }
            var serializedManifest = SsisScriptManifestSerializer.Write(effectiveManifest);

            Directory.CreateDirectory(scriptDir);

            if (hasInlineCode)
            {
                extracted = true;
                foreach (var item in inlineItems)
                {
                    var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                    if (isComponent && IsLegacySsdtWrapperFile(rel))
                    {
                        continue;
                    }
                    if (isShared && rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
                    WriteUtf8Atomic(full, item.Content.Replace("\r\n", "\n"));
                    written.Add(rel);
                }
            }
            else
            {
                created = true;
                var starterItems = isComponent
                    ? ScriptScaffoldTemplates.GenerateScriptComponentStarter(vstaProjectName, comp!, effectiveTier, parsedRole)
                    : ScriptScaffoldTemplates.GenerateScriptTaskStarter(
                        vstaProjectName,
                        effectiveTier,
                        entryPoint,
                        hasVariables: roVars.Count > 0 || rwVars.Count > 0);

                foreach (var item in starterItems)
                {
                    var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                    var full = SsisPathGuard.ResolveContainedPath(scriptDir, rel);
                    WriteUtf8Atomic(full, item.Content.Replace("\r\n", "\n"));
                    written.Add(rel);
                }
            }

            if (!isShared
                && effectiveManifest.Language.Equals("CSharp", StringComparison.OrdinalIgnoreCase)
                && !effectiveManifest.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
            {
                WriteLocalTierAWrappers(scriptDir, isComponent, comp, scProject, availableVars, roVars, rwVars, vstaProjectName, written);
            }

            var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
            WriteUtf8Atomic(manifestPath, serializedManifest);
            written.Add(SsisScriptManifest.FileName);
        }

        var stripped = stripSourceBinaries
            && (isComponent ? ScriptComponentCodec.StripBinaries(comp!) : ScriptTaskProjectCodec.StripBinaries(exec!));
        if (stripped)
        {
            packageModified = true;
        }

        sidecar.Scripts[bindingKey] = new VariaScriptBinding(
            Kind: kindString,
            TargetId: bindingKey,
            ProjectName: vstaProjectName,
            SourcePath: sourcePath,
            Tier: effectiveManifest.Tier,
            SyncBinaryToSourceDtsx: !stripSourceBinaries,
            IsLinked: isShared ? true : existingBinding?.IsLinked,
            VariableBindings: existingBinding?.VariableBindings,
            InputColumnBindings: existingBinding?.InputColumnBindings,
            OutputColumnBindings: existingBinding?.OutputColumnBindings);
        VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);

        return new SsisScriptEnsureExternalizedResult(
            SourcePath: sourcePath,
            VstaProjectName: vstaProjectName,
            Created: created,
            Extracted: extracted,
            WrittenFiles: written.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList(),
            StrippedSourceBinary: stripped,
            Tier: effectiveManifest.Tier,
            Kind: kind,
            IsLinked: isShared,
            PackageModified: packageModified);
    }

    /// <summary>
    /// Updates configuration metadata (language, entry point, read-only and read-write variables) on a
    /// Script Task or Script Component in <paramref name="package"/>, syncing local <c>varia.script.json</c>
    /// and regenerating Tier A <c>*.g.cs</c> wrappers when externalized locally.
    /// </summary>
    public static SsisScriptUpdateConfigResult UpdateConfig(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        string? language = null,
        string? entryPoint = null,
        IReadOnlyList<string>? readOnlyVariables = null,
        IReadOnlyList<string>? readWriteVariables = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        if (language is not null && language is not ("CSharp" or "VisualBasic"))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script language '{language}'.");
        }
        if (entryPoint is not null)
        {
            var probe = new SsisScriptManifest
            {
                Kind = "scriptTask",
                IsShared = true,
                EntryPoint = entryPoint,
            };
            SsisScriptManifestSerializer.Validate(probe);
        }
        ValidateVariableList(readOnlyVariables, readWriteVariables);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);

        var (exec, comp, availableVars) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        var isComponent = comp is not null;
        string resolvedTargetId;
        string vstaProjectName;
        string finalLanguage;
        string finalEntryPoint;
        string displayName;
        string bindingKey;
        List<string> finalRo;
        List<string> finalRw;
        ScriptComponentProject? scProject = null;

        if (isComponent)
        {
            if (!ScriptComponentCodec.TryRead(comp!, out scProject))
            {
                scProject = new ScriptComponentProject
                {
                    VstaProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptComponent),
                    Language = "CSharp",
                };
            }
            if (language is not null) scProject.Language = language;
            if (readOnlyVariables is not null)
            {
                scProject.ReadOnlyVariables.Clear();
                scProject.ReadOnlyVariables.AddRange(NormalizeVariableList(readOnlyVariables));
            }
            if (readWriteVariables is not null)
            {
                scProject.ReadWriteVariables.Clear();
                scProject.ReadWriteVariables.AddRange(NormalizeVariableList(readWriteVariables));
            }
            ScriptComponentCodec.Write(comp!, scProject, includeBinaries: scProject.BinaryItems.Count > 0);

            vstaProjectName = scProject.VstaProjectName;
            finalLanguage = scProject.Language;
            finalEntryPoint = "Main";
            displayName = comp!.Name;
            resolvedTargetId = !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : vstaProjectName;
            bindingKey = ResolveBindingKey(sidecar, targetId, comp.RefId, comp.Id, vstaProjectName);
            finalRo = [.. scProject.ReadOnlyVariables];
            finalRw = [.. scProject.ReadWriteVariables];
        }
        else
        {
            var task = exec!;
            if (!ScriptTaskProjectCodec.TryRead(task, out var stProject))
            {
                stProject = new ScriptTaskProject
                {
                    ProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptTask),
                    Language = "CSharp",
                    EntryPoint = "Main",
                };
            }
            if (language is not null) stProject.Language = language;
            if (entryPoint is not null) stProject.EntryPoint = entryPoint;
            if (readOnlyVariables is not null)
            {
                stProject.ReadOnlyVariables.Clear();
                stProject.ReadOnlyVariables.AddRange(NormalizeVariableList(readOnlyVariables));
            }
            if (readWriteVariables is not null)
            {
                stProject.ReadWriteVariables.Clear();
                stProject.ReadWriteVariables.AddRange(NormalizeVariableList(readWriteVariables));
            }
            ScriptTaskProjectCodec.Write(task, stProject, includeBinaries: stProject.BinaryItems.Count > 0);

            vstaProjectName = stProject.ProjectName;
            finalLanguage = stProject.Language;
            finalEntryPoint = stProject.EntryPoint;
            displayName = task.ObjectName;
            resolvedTargetId = !string.IsNullOrWhiteSpace(task.DtsId) ? task.DtsId : task.RefId;
            bindingKey = ResolveBindingKey(sidecar, targetId, task.DtsId, task.RefId, vstaProjectName);
            finalRo = [.. stProject.ReadOnlyVariables];
            finalRw = [.. stProject.ReadWriteVariables];
        }

        var binding = FindBinding(sidecar, bindingKey, targetId, resolvedTargetId, vstaProjectName);
        var (sourcePath, externalized, manifest) = ResolveOwnedExternalScript(
            canonicalRoot, sidecar, binding, bindingKey, vstaProjectName, package.ObjectName, displayName);
        var isShared = binding?.IsLinked == true
            || (externalized && (VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true));

        var syncedManifest = false;
        var syncedWrappers = false;
        if (externalized && manifest is not null && !isShared)
        {
            var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
            manifest.Language = finalLanguage;
            manifest.EntryPoint = finalEntryPoint;
            manifest.VstaProjectName = vstaProjectName;
            manifest.ReadOnlyVariables.Clear();
            manifest.ReadOnlyVariables.AddRange(finalRo);
            manifest.ReadWriteVariables.Clear();
            manifest.ReadWriteVariables.AddRange(finalRw);

            var manifestPath = SsisPathGuard.ResolveContainedPath(scriptDir, SsisScriptManifest.FileName);
            WriteUtf8Atomic(manifestPath, SsisScriptManifestSerializer.Write(manifest));
            syncedManifest = true;

            if (finalLanguage.Equals("CSharp", StringComparison.OrdinalIgnoreCase)
                && !manifest.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
            {
                var written = new List<string>();
                WriteLocalTierAWrappers(scriptDir, isComponent, comp, scProject, availableVars, finalRo, finalRw, vstaProjectName, written);
                syncedWrappers = written.Count > 0;
            }
        }

        return new SsisScriptUpdateConfigResult(
            TargetId: resolvedTargetId,
            VstaProjectName: vstaProjectName,
            Language: finalLanguage,
            EntryPoint: finalEntryPoint,
            ReadOnlyVariables: finalRo,
            ReadWriteVariables: finalRw,
            SyncedManifest: syncedManifest,
            SyncedWrappers: syncedWrappers);
    }

    /// <summary>
    /// Regenerates <c>DtsVariables.g.cs</c> (and <c>BufferWrapper.g.cs</c>/<c>ComponentWrapper.g.cs</c> for
    /// Data Flow Script Components) from current package metadata. Never writes <c>*.g.cs</c> into shared folders.
    /// </summary>
    public static SsisScriptSyncWrappersResult SyncWrappers(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId)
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
        string displayName;
        string? vstaName;
        IReadOnlyList<string> roVars;
        IReadOnlyList<string> rwVars;
        VariaScriptBinding? binding;
        ScriptComponentProject? scProject = null;

        if (isComponent)
        {
            var hasProj = ScriptComponentCodec.TryRead(comp!, out scProject);
            vstaName = hasProj ? scProject!.VstaProjectName : null;
            roVars = hasProj ? scProject!.ReadOnlyVariables : [];
            rwVars = hasProj ? scProject!.ReadWriteVariables : [];
            displayName = comp!.Name;
            binding = FindBinding(sidecar, targetId, comp.RefId, comp.Id, vstaName);
        }
        else
        {
            var task = exec!;
            var hasProj = ScriptTaskProjectCodec.TryRead(task, out var stProject);
            vstaName = hasProj ? stProject!.ProjectName : null;
            roVars = hasProj ? stProject!.ReadOnlyVariables : [];
            rwVars = hasProj ? stProject!.ReadWriteVariables : [];
            displayName = task.ObjectName;
            binding = FindBinding(sidecar, targetId, task.DtsId, task.RefId, vstaName);
        }

        var syncBindingKey = isComponent
            ? ResolveBindingKey(sidecar, targetId, comp!.RefId, comp.Id, vstaName)
            : ResolveBindingKey(sidecar, targetId, exec!.DtsId, exec.RefId, vstaName);
        var (sourcePath, externalized, manifest) = ResolveOwnedExternalScript(
            canonicalRoot, sidecar, binding, syncBindingKey, vstaName ?? string.Empty, package.ObjectName, displayName);
        if (!externalized || manifest is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script target '{targetId}' is not externalized at '{sourcePath}'.");
        }

        var isShared = binding?.IsLinked == true
            || VariaLayoutSerializer.IsSharedScriptPath(sourcePath)
            || manifest.IsShared;
        if (isShared
            || !manifest.Language.Equals("CSharp", StringComparison.OrdinalIgnoreCase)
            || manifest.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
        {
            return new SsisScriptSyncWrappersResult(sourcePath, []);
        }

        var effectiveVsta = !string.IsNullOrWhiteSpace(vstaName)
            ? vstaName!
            : !string.IsNullOrWhiteSpace(manifest.VstaProjectName)
                ? manifest.VstaProjectName!
                : binding?.ProjectName ?? "VariaScript";
        var scriptDir = ResolveScriptFolder(canonicalRoot, sourcePath);
        var written = new List<string>();
        scProject ??= isComponent
            ? new ScriptComponentProject
            {
                VstaProjectName = effectiveVsta,
                Language = manifest.Language,
                ReadOnlyVariables = [.. roVars],
                ReadWriteVariables = [.. rwVars],
            }
            : null;
        WriteLocalTierAWrappers(scriptDir, isComponent, comp, scProject, availableVars, roVars, rwVars, effectiveVsta, written);

        return new SsisScriptSyncWrappersResult(
            sourcePath,
            written.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList());
    }

    /// <summary>
    /// Links an existing Control Flow Script Task or Data Flow Script Component to a shared script folder
    /// under <c>shared-scripts/&lt;Name&gt;/</c> (<c>IsLinked = true</c>), ensuring the package node carries
    /// a valid <c>VSTAProjectName</c>.
    /// </summary>
    public static SsisScriptLinkSharedResult LinkToSharedScript(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        string sharedSourcePath)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);
        ArgumentException.ThrowIfNullOrWhiteSpace(sharedSourcePath);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var normalizedSharedPath = SsisPathGuard.NormalizeRelativeSsisPath(sharedSourcePath);
        var (manifest, _) = ReadExternalFolder(canonicalRoot, normalizedSharedPath);
        if (!VariaLayoutSerializer.IsSharedScriptPath(normalizedSharedPath) && !manifest.IsShared)
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Script folder '{normalizedSharedPath}' is not a shared script folder.");
        }

        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);
        var (exec, comp, _) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        var isComponent = comp is not null;
        var expectedKind = isComponent ? "scriptComponent" : "scriptTask";
        if (!manifest.Kind.Equals(expectedKind, StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Shared script '{normalizedSharedPath}' has kind '{manifest.Kind}' and cannot be linked to a '{expectedKind}'.");
        }

        var packageModified = false;
        string vstaProjectName;
        string bindingKey;
        string resolvedTargetId;

        if (isComponent)
        {
            if (!ScriptComponentCodec.TryRead(comp!, out var scProject))
            {
                scProject = new ScriptComponentProject
                {
                    VstaProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptComponent),
                    Language = manifest.Language,
                };
                ScriptComponentCodec.Write(comp!, scProject, includeBinaries: false);
                packageModified = true;
            }
            vstaProjectName = scProject.VstaProjectName;
            resolvedTargetId = !string.IsNullOrWhiteSpace(comp!.RefId) ? comp.RefId : vstaProjectName;
            bindingKey = ResolveBindingKey(sidecar, targetId, comp.RefId, comp.Id, vstaProjectName);
        }
        else
        {
            var task = exec!;
            if (!ScriptTaskProjectCodec.TryRead(task, out var stProject))
            {
                stProject = new ScriptTaskProject
                {
                    ProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptTask),
                    Language = manifest.Language,
                    EntryPoint = manifest.EntryPoint,
                };
                ScriptTaskProjectCodec.Write(task, stProject, includeBinaries: false);
                packageModified = true;
            }
            vstaProjectName = stProject.ProjectName;
            resolvedTargetId = !string.IsNullOrWhiteSpace(task.DtsId) ? task.DtsId : task.RefId;
            bindingKey = ResolveBindingKey(sidecar, targetId, task.DtsId, task.RefId, vstaProjectName);
        }

        sidecar.Scripts.TryGetValue(bindingKey, out var existingBinding);
        sidecar.Scripts[bindingKey] = new VariaScriptBinding(
            Kind: expectedKind,
            TargetId: bindingKey,
            ProjectName: vstaProjectName,
            SourcePath: normalizedSharedPath,
            Tier: manifest.Tier,
            SyncBinaryToSourceDtsx: existingBinding?.SyncBinaryToSourceDtsx ?? false,
            IsLinked: true,
            VariableBindings: existingBinding?.VariableBindings,
            InputColumnBindings: existingBinding?.InputColumnBindings,
            OutputColumnBindings: existingBinding?.OutputColumnBindings);
        VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);

        return new SsisScriptLinkSharedResult(
            TargetId: resolvedTargetId,
            VstaProjectName: vstaProjectName,
            SourcePath: normalizedSharedPath,
            Tier: manifest.Tier,
            IsLinked: true,
            PackageModified: packageModified);
    }

    /// <summary>
    /// Promotes a package-local externalized script into a new <c>shared-scripts/&lt;Name&gt;/</c> folder:
    /// validates <paramref name="sharedName"/> (<c>^[A-Za-z0-9_-]{1,64}$</c>), fails closed with
    /// <c>ALREADY_EXISTS</c> if the target folder already exists, copies portable <c>.cs</c> files +
    /// portable <c>varia.script.json</c> (<c>isShared: true</c>, keeping packages/sharedLibraries/tier/contract,
    /// omitting <c>vstaProjectName</c>/<c>targetServerVersion</c>/<c>*.g.cs</c>), updates <c>.varia.json</c>
    /// (<c>IsLinked = true</c>), and optionally deletes the superseded local folder ONLY after binding succeeds.
    /// </summary>
    public static SsisScriptPromoteToSharedResult PromoteToSharedScript(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        string targetId,
        string sharedName,
        bool removeLocalFolder = false)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetId);

        if (string.IsNullOrWhiteSpace(sharedName) || !SafeSharedScriptNameRegex.IsMatch(sharedName))
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                "Shared script name must match ^[A-Za-z0-9_-]{1,64}$.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var newSourcePath = SsisPathGuard.NormalizeRelativeSsisPath($"shared-scripts/{sharedName}");
        var newScriptDir = ResolveScriptFolder(canonicalRoot, newSourcePath);
        if (Directory.Exists(newScriptDir) || File.Exists(newScriptDir))
        {
            throw new SsisCoreException(
                "ALREADY_EXISTS",
                $"Shared script folder '{newSourcePath}' already exists.");
        }

        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, packagePath, package, persistIfSeeded: false);
        var (exec, comp, _) = LocateScriptTarget(package, targetId);
        if (exec is null && comp is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"No Script Task or Script Component found matching target '{targetId}'.");
        }

        var isComponent = comp is not null;
        var kindString = isComponent ? "scriptComponent" : "scriptTask";
        var packageModified = false;
        string vstaProjectName;
        string displayName;
        string bindingKey;
        string resolvedTargetId;

        if (isComponent)
        {
            if (!ScriptComponentCodec.TryRead(comp!, out var scProject))
            {
                scProject = new ScriptComponentProject
                {
                    VstaProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptComponent),
                    Language = "CSharp",
                };
                ScriptComponentCodec.Write(comp!, scProject, includeBinaries: false);
                packageModified = true;
            }
            vstaProjectName = scProject.VstaProjectName;
            displayName = comp!.Name;
            resolvedTargetId = !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : vstaProjectName;
            bindingKey = ResolveBindingKey(sidecar, targetId, comp.RefId, comp.Id, vstaProjectName);
        }
        else
        {
            var task = exec!;
            if (!ScriptTaskProjectCodec.TryRead(task, out var stProject))
            {
                stProject = new ScriptTaskProject
                {
                    ProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptTask),
                    Language = "CSharp",
                    EntryPoint = "Main",
                };
                ScriptTaskProjectCodec.Write(task, stProject, includeBinaries: false);
                packageModified = true;
            }
            vstaProjectName = stProject.ProjectName;
            displayName = task.ObjectName;
            resolvedTargetId = !string.IsNullOrWhiteSpace(task.DtsId) ? task.DtsId : task.RefId;
            bindingKey = ResolveBindingKey(sidecar, targetId, task.DtsId, task.RefId, vstaProjectName);
        }

        sidecar.Scripts.TryGetValue(bindingKey, out var existingBinding);
        var (previousSourcePath, isExternalized, _) = ResolveOwnedExternalScript(
            canonicalRoot, sidecar, existingBinding, bindingKey, vstaProjectName, package.ObjectName, displayName);
        if (!isExternalized)
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Script target '{targetId}' is not externalized at '{previousSourcePath}'.");
        }

        var (sourceManifest, sourceFiles) = ReadExternalFolder(canonicalRoot, previousSourcePath);
        if (!sourceManifest.Language.Equals("CSharp", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Promoting to a shared script is only supported for CSharp scripts (found '{sourceManifest.Language}').");
        }

        var sharedManifest = new SsisScriptManifest
        {
            SchemaVersion = SsisScriptManifest.CurrentSchemaVersion,
            Kind = kindString,
            IsShared = true,
            VstaProjectName = null,
            Language = sourceManifest.Language,
            TargetServerVersion = null,
            Tier = sourceManifest.Tier,
            TargetFramework = sourceManifest.TargetFramework,
            ProxyDeliveryMode = sourceManifest.ProxyDeliveryMode,
            ProxyPathParameter = sourceManifest.ProxyPathParameter,
            RuntimeDeployment = sourceManifest.RuntimeDeployment,
            BatchSize = sourceManifest.BatchSize,
            EntryPoint = sourceManifest.EntryPoint,
            Contract = sourceManifest.Contract,
            UseILRepackIfCached = sourceManifest.UseILRepackIfCached,
        };
        sharedManifest.Packages.AddRange(sourceManifest.Packages);
        sharedManifest.SharedLibraries.AddRange(sourceManifest.SharedLibraries);

        var serializedSharedManifest = SsisScriptManifestSerializer.Write(sharedManifest);

        var copiedFiles = new List<string>();
        var createdNewDir = false;
        try
        {
            Directory.CreateDirectory(newScriptDir);
            createdNewDir = true;

            foreach (var item in sourceFiles)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
                if (rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase) || IsLegacySsdtWrapperFile(rel))
                {
                    continue;
                }
                if (!rel.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                var dest = SsisPathGuard.ResolveContainedPath(newScriptDir, rel);
                WriteUtf8Atomic(dest, item.Content.Replace("\r\n", "\n"));
                copiedFiles.Add(rel);
            }

            var manifestDest = SsisPathGuard.ResolveContainedPath(newScriptDir, SsisScriptManifest.FileName);
            WriteUtf8Atomic(manifestDest, serializedSharedManifest);
            copiedFiles.Add(SsisScriptManifest.FileName);

            sidecar.Scripts[bindingKey] = new VariaScriptBinding(
                Kind: kindString,
                TargetId: bindingKey,
                ProjectName: vstaProjectName,
                SourcePath: newSourcePath,
                Tier: sharedManifest.Tier,
                SyncBinaryToSourceDtsx: existingBinding?.SyncBinaryToSourceDtsx ?? false,
                IsLinked: true,
                VariableBindings: existingBinding?.VariableBindings,
                InputColumnBindings: existingBinding?.InputColumnBindings,
                OutputColumnBindings: existingBinding?.OutputColumnBindings);
            VariaLayoutSerializer.SaveFile(canonicalRoot, packagePath, sidecar);
        }
        catch
        {
            if (createdNewDir && Directory.Exists(newScriptDir))
            {
                try { Directory.Delete(newScriptDir, recursive: true); } catch { }
            }
            throw;
        }

        var removedLocalFolder = false;
        if (removeLocalFolder
            && !VariaLayoutSerializer.IsSharedScriptPath(previousSourcePath)
            && !sourceManifest.IsShared
            && !previousSourcePath.Equals(newSourcePath, StringComparison.OrdinalIgnoreCase)
            && previousSourcePath.StartsWith("scripts/", StringComparison.OrdinalIgnoreCase))
        {
            var stillReferenced = sidecar.Scripts.Values.Any(b =>
                !string.IsNullOrWhiteSpace(b.SourcePath)
                && SsisPathGuard.NormalizeRelativeSsisPath(b.SourcePath).Equals(previousSourcePath, StringComparison.OrdinalIgnoreCase));
            if (!stillReferenced)
            {
                var previousDir = ResolveScriptFolder(canonicalRoot, previousSourcePath);
                if (Directory.Exists(previousDir))
                {
                    Directory.Delete(previousDir, recursive: true);
                    removedLocalFolder = true;
                }
            }
        }

        return new SsisScriptPromoteToSharedResult(
            TargetId: resolvedTargetId,
            VstaProjectName: vstaProjectName,
            NewSourcePath: newSourcePath,
            PreviousSourcePath: previousSourcePath,
            CopiedFiles: copiedFiles.Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(x => x, StringComparer.Ordinal).ToList(),
            RemovedLocalFolder: removedLocalFolder,
            Tier: sharedManifest.Tier,
            PackageModified: packageModified);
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
            var vstaName = ScriptComponentCodec.TryRead(comp, out var scProject) ? scProject.VstaProjectName : null;
            return FindBinding(sidecar, targetId, comp.RefId, comp.Id, vstaName);
        }
        if (exec is not null)
        {
            var projectName = ScriptTaskProjectCodec.TryRead(exec, out var stProject) ? stProject.ProjectName : null;
            return FindBinding(sidecar, targetId, exec.DtsId, exec.RefId, projectName);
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

    private static string AllocateCollisionSafeLocalSourcePath(
        string canonicalRoot,
        VariaLayoutSidecar sidecar,
        string bindingKey,
        string vstaProjectName,
        string packageName,
        string taskName)
    {
        var basePath = GetDefaultSourcePath(packageName, taskName);
        var candidate = basePath;
        for (var suffix = 2; suffix <= 1000; suffix++)
        {
            if (!IsFolderClaimedByDifferentScript(canonicalRoot, sidecar, bindingKey, vstaProjectName, candidate))
            {
                return candidate;
            }
            candidate = SsisPathGuard.NormalizeRelativeSsisPath($"{basePath}_{suffix}");
        }
        return SsisPathGuard.NormalizeRelativeSsisPath($"{basePath}_{Guid.NewGuid():N}");
    }

    private static bool IsFolderClaimedByDifferentScript(
        string canonicalRoot,
        VariaLayoutSidecar sidecar,
        string bindingKey,
        string vstaProjectName,
        string candidateSourcePath)
    {
        foreach (var (key, binding) in sidecar.Scripts)
        {
            if (key.Equals(bindingKey, StringComparison.OrdinalIgnoreCase)
                || binding.TargetId.Equals(bindingKey, StringComparison.OrdinalIgnoreCase)
                || (!string.IsNullOrWhiteSpace(vstaProjectName) && binding.ProjectName.Equals(vstaProjectName, StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }
            if (!string.IsNullOrWhiteSpace(binding.SourcePath)
                && SsisPathGuard.NormalizeRelativeSsisPath(binding.SourcePath).Equals(candidateSourcePath, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        var resolved = ResolveScriptFolder(canonicalRoot, candidateSourcePath);
        if (File.Exists(resolved))
        {
            return true;
        }
        if (!Directory.Exists(resolved))
        {
            return false;
        }

        var (hasManifest, manifest) = ProbeExternalManifest(canonicalRoot, candidateSourcePath);
        if (hasManifest && manifest is not null)
        {
            if (manifest.IsShared)
            {
                return true;
            }
            if (!string.IsNullOrWhiteSpace(manifest.VstaProjectName)
                && !manifest.VstaProjectName.Equals(vstaProjectName, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            return false;
        }

        // Unmanaged non-empty directory without varia.script.json: treat as collision so we never overwrite unrelated files.
        return Directory.EnumerateFileSystemEntries(resolved).Any();
    }

    private static (string SourcePath, bool Externalized, SsisScriptManifest? Manifest) ResolveOwnedExternalScript(
        string canonicalRoot,
        VariaLayoutSidecar sidecar,
        VariaScriptBinding? binding,
        string bindingKey,
        string vstaProjectName,
        string packageName,
        string displayName)
    {
        if (!string.IsNullOrWhiteSpace(binding?.SourcePath))
        {
            var boundPath = SsisPathGuard.NormalizeRelativeSsisPath(binding.SourcePath);
            var (ext, manifest) = ProbeExternalManifest(canonicalRoot, boundPath);
            return (boundPath, ext, manifest);
        }

        var defaultPath = GetDefaultSourcePath(packageName, displayName);
        if (IsFolderClaimedByDifferentScript(canonicalRoot, sidecar, bindingKey, vstaProjectName, defaultPath))
        {
            var collisionSafe = AllocateCollisionSafeLocalSourcePath(canonicalRoot, sidecar, bindingKey, vstaProjectName, packageName, displayName);
            return (collisionSafe, false, null);
        }

        var (defaultExt, defaultManifest) = ProbeExternalManifest(canonicalRoot, defaultPath);
        return (defaultPath, defaultExt, defaultManifest);
    }

    private static void ValidateInitialSharedLibraries(
        string canonicalRoot,
        string scriptDir,
        string sourcePath,
        IReadOnlyList<ScriptSharedLibraryRef> libraries)
    {
        foreach (var lib in libraries)
        {
            var normalized = SsisPathGuard.NormalizeRelativeSsisPath(lib.Path);
            var resolved = SsisPathGuard.ResolveContainedPath(canonicalRoot, normalized);
            var isDir = Directory.Exists(resolved);
            var isFile = !isDir && File.Exists(resolved);
            if (!isDir && !isFile)
            {
                throw new SsisCoreException(
                    SsisErrorCodes.PathViolation,
                    $"Shared library '{normalized}' does not exist inside the workspace.");
            }
            var libDir = isDir ? resolved : (Path.GetDirectoryName(resolved) ?? resolved);
            if (PathsOverlap(libDir, scriptDir))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.PathViolation,
                    $"Shared library '{normalized}' overlaps the script directory '{sourcePath}' and cannot be referenced.");
            }
        }
    }

    private static bool PathsOverlap(string dirA, string dirB)
    {
        var fullA = Path.GetFullPath(dirA).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var fullB = Path.GetFullPath(dirB).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        if (string.Equals(fullA, fullB, comparison))
        {
            return true;
        }
        var sep = Path.DirectorySeparatorChar;
        return fullA.StartsWith(fullB + sep, comparison)
            || fullB.StartsWith(fullA + sep, comparison);
    }

    private static SsisScriptManifest CreateNewManifest(
        string kind,
        string vstaProjectName,
        string language,
        SsisTargetServerVersion targetServerVersion,
        string entryPoint,
        string tier,
        IReadOnlyList<string> readOnlyVariables,
        IReadOnlyList<string> readWriteVariables,
        IReadOnlyList<ScriptNuGetPackageRef>? initialPackages,
        IReadOnlyList<ScriptSharedLibraryRef>? initialSharedLibraries,
        bool isShared)
    {
        var isTierB = tier.Equals("tierB", StringComparison.OrdinalIgnoreCase);
        var manifest = new SsisScriptManifest
        {
            SchemaVersion = SsisScriptManifest.CurrentSchemaVersion,
            Kind = kind,
            IsShared = isShared,
            VstaProjectName = isShared ? null : vstaProjectName,
            Language = language,
            TargetServerVersion = isShared ? null : targetServerVersion.ToDtprojString(),
            Tier = isTierB ? "tierB" : "tierA",
            TargetFramework = isTierB ? TierBProjectStager.DefaultWorkerTargetFramework : null,
            ProxyDeliveryMode = isTierB ? "proxyPath" : null,
            RuntimeDeployment = isTierB ? "frameworkDependent" : null,
            BatchSize = isTierB && kind.Equals("scriptComponent", StringComparison.OrdinalIgnoreCase)
                ? TierBProjectStager.DefaultBatchSize
                : null,
            EntryPoint = entryPoint,
        };

        if (!isShared)
        {
            manifest.ReadOnlyVariables.AddRange(readOnlyVariables);
            manifest.ReadWriteVariables.AddRange(readWriteVariables);
        }

        if (initialPackages is { Count: > 0 })
        {
            var seenIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var pkg in initialPackages)
            {
                var id = pkg.Id?.Trim() ?? string.Empty;
                var ver = pkg.Version?.Trim() ?? string.Empty;
                if (seenIds.Add(id))
                {
                    manifest.Packages.Add(new ScriptNuGetPackageRef(id, ver));
                }
            }
        }

        if (initialSharedLibraries is { Count: > 0 })
        {
            var seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var lib in initialSharedLibraries)
            {
                var normalizedPath = SsisPathGuard.NormalizeRelativeSsisPath(lib.Path);
                if (seenPaths.Add(normalizedPath))
                {
                    var tfm = string.IsNullOrWhiteSpace(lib.TargetFramework) ? null : lib.TargetFramework.Trim();
                    manifest.SharedLibraries.Add(new ScriptSharedLibraryRef(normalizedPath, tfm));
                }
            }
        }

        return manifest;
    }

    private static void WriteLocalTierAWrappers(
        string scriptDir,
        bool isComponent,
        DtsxPipelineComponent? comp,
        ScriptComponentProject? scProject,
        List<DtsxVariable> availableVars,
        IReadOnlyList<string> roVars,
        IReadOnlyList<string> rwVars,
        string vstaProjectName,
        List<string> written)
    {
        var dtsVarsFile = WrapperGenerator.GenerateDtsVariables(
            availableVars,
            roVars,
            rwVars,
            vstaProjectName,
            isScriptComponent: isComponent);
        WriteGeneratedFile(scriptDir, dtsVarsFile, written);

        if (isComponent && comp is not null && scProject is not null)
        {
            foreach (var wrapper in WrapperGenerator.GenerateScriptComponentWrappers(comp, availableVars, scProject))
            {
                WriteGeneratedFile(scriptDir, wrapper, written);
            }
        }
    }

    private static void SeedDefaultComponentEndpoints(DtsxPipelineComponent component, ScriptComponentRole role)
    {
        var refBase = !string.IsNullOrWhiteSpace(component.RefId) ? component.RefId : component.Name;
        var idBase = !string.IsNullOrWhiteSpace(component.Id) ? component.Id : "1";

        if (role == ScriptComponentRole.Source)
        {
            component.Outputs.Add(new DtsxComponentOutput
            {
                Id = $"{idBase}_out0",
                RefId = $"{refBase}.Outputs[Output 0]",
                Name = "Output 0",
                SynchronousInputId = null,
            });
            return;
        }

        var inputId = $"{idBase}_in0";
        var inputRefId = $"{refBase}.Inputs[Input 0]";
        component.Inputs.Add(new DtsxComponentInput
        {
            Id = inputId,
            RefId = inputRefId,
            Name = "Input 0",
        });

        if (role == ScriptComponentRole.Transform)
        {
            component.Outputs.Add(new DtsxComponentOutput
            {
                Id = $"{idBase}_out0",
                RefId = $"{refBase}.Outputs[Output 0]",
                Name = "Output 0",
                SynchronousInputId = inputId,
            });
        }
    }

    private static void ValidateVariableList(IReadOnlyList<string>? roVars, IReadOnlyList<string>? rwVars)
    {
        var roCount = roVars?.Count ?? 0;
        var rwCount = rwVars?.Count ?? 0;
        if (roCount > SsisScriptLimits.MaxVariables
            || rwCount > SsisScriptLimits.MaxVariables
            || roCount + rwCount > SsisScriptLimits.MaxVariables)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Variable bindings exceed maximum of {SsisScriptLimits.MaxVariables}.");
        }

        foreach (var raw in (roVars ?? []).Concat(rwVars ?? []))
        {
            if (string.IsNullOrWhiteSpace(raw) || raw.Length > 256 || raw.IndexOfAny(['\0', '\r', '\n', '\u0085', '\u2028', '\u2029']) >= 0)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script variable binding name is invalid or exceeds 256 characters.");
            }
        }
    }

    private static List<string> NormalizeVariableList(IReadOnlyList<string> vars)
    {
        var result = new List<string>(vars.Count);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in vars)
        {
            var trimmed = raw.Trim();
            if (trimmed.Length > 0 && seen.Add(trimmed))
            {
                result.Add(trimmed);
            }
        }
        return result;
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
        var (task, comp, _, vars) = LocateScriptTargetDetailed(package, targetId);
        return (task, comp, vars);
    }

    private static (DtsxExecutable? ScriptTask, DtsxPipelineComponent? ScriptComponent, string? DataFlowRefId, List<DtsxVariable> AvailableVariables) LocateScriptTargetDetailed(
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

        return (null, null, null, packageVars);
    }

    private static (DtsxExecutable? ScriptTask, DtsxPipelineComponent? ScriptComponent, string? DataFlowRefId, List<DtsxVariable> AvailableVariables) FindInExecutables(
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
                    return (exec, null, null, scopedVars);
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
                        return (null, comp, exec.RefId, scopedVars);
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

        return (null, null, null, inheritedVars);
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
                var hasProject = ScriptTaskProjectCodec.TryRead(exec, out var project);
                var targetId = !string.IsNullOrWhiteSpace(exec.DtsId) ? exec.DtsId : exec.RefId;
                var vstaProjectName = hasProject ? project!.ProjectName : string.Empty;
                var language = hasProject ? project!.Language : "CSharp";
                var binding = FindBinding(sidecar, targetId, exec.RefId, vstaProjectName);
                var (sourcePath, externalized, manifest) = ResolveOwnedExternalScript(
                    canonicalRoot, sidecar, binding, targetId, vstaProjectName, packageName, exec.ObjectName);
                var isLinked = binding?.IsLinked == true || (externalized && (VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true));

                entries.Add(new SsisPackageScriptEntry(
                    SsisScriptKind.ScriptTask,
                    targetId,
                    exec.ObjectName,
                    vstaProjectName,
                    language,
                    sourcePath,
                    externalized,
                    hasProject && project!.BinaryItems.Count > 0,
                    DataFlowRefId: null,
                    hasProject ? project!.ReadOnlyVariables : [],
                    hasProject ? project!.ReadWriteVariables : [],
                    manifest,
                    isLinked,
                    binding,
                    Initialized: hasProject));
            }

            if (exec.DataFlow is not null)
            {
                foreach (var comp in exec.DataFlow.Components)
                {
                    if (!ScriptComponentCodec.IsScriptComponent(comp))
                    {
                        continue;
                    }
                    var hasProject = ScriptComponentCodec.TryRead(comp, out var project);
                    var vstaProjectName = hasProject ? project!.VstaProjectName : string.Empty;
                    var language = hasProject ? project!.Language : "CSharp";
                    var targetId = !string.IsNullOrWhiteSpace(comp.RefId)
                        ? comp.RefId
                        : !string.IsNullOrWhiteSpace(vstaProjectName)
                            ? vstaProjectName
                            : comp.Id;
                    var binding = FindBinding(sidecar, targetId, comp.Id, vstaProjectName);
                    var (sourcePath, externalized, manifest) = ResolveOwnedExternalScript(
                        canonicalRoot, sidecar, binding, targetId, vstaProjectName, packageName, comp.Name);
                    var isLinked = binding?.IsLinked == true || (externalized && (VariaLayoutSerializer.IsSharedScriptPath(sourcePath) || manifest?.IsShared == true));

                    entries.Add(new SsisPackageScriptEntry(
                        SsisScriptKind.ScriptComponent,
                        targetId,
                        comp.Name,
                        vstaProjectName,
                        language,
                        sourcePath,
                        externalized,
                        hasProject && project!.BinaryItems.Count > 0,
                        DataFlowRefId: exec.RefId,
                        hasProject ? project!.ReadOnlyVariables : [],
                        hasProject ? project!.ReadWriteVariables : [],
                        manifest,
                        isLinked,
                        binding,
                        Initialized: hasProject));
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
