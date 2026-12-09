using System.Text;

namespace Varia.Ssis.Core.Scripts;

public sealed record SharedScriptProjectDescriptor(
    string ProjectId,
    string ProjectName,
    string ProjectDirectoryPath);

public sealed record SharedScriptUsage(
    string ProjectId,
    string ProjectName,
    string PackageName,
    string PackageRelativePath,
    string TargetId,
    string TargetName,
    string VstaProjectName,
    string Kind,
    bool IsLinked,
    IReadOnlyDictionary<string, string> VariableBindings,
    IReadOnlyDictionary<string, string> InputColumnBindings,
    IReadOnlyDictionary<string, string> OutputColumnBindings);

public sealed record SharedScriptIndexEntry(
    string Name,
    string SourcePath,
    string Kind,
    string Tier,
    bool ManifestIsShared,
    int PackageCount,
    int ProjectCount,
    string UsageSummary,
    SsisScriptContract Contract,
    IReadOnlyList<SharedScriptUsage> Usages);

public sealed record SharedScriptIndexResult(
    IReadOnlyList<SharedScriptIndexEntry> SharedScripts,
    int TotalUsages,
    bool Truncated);

/// <summary>
/// Scans loaded SSIS projects' <c>.varia/*.varia.json</c> sidecars and solution-level
/// <c>shared-scripts/&lt;Name&gt;/</c> &amp; <c>scripts/_shared/&lt;Name&gt;/</c> folders (strictly contained
/// inside the canonical solution root via <see cref="SsisPathGuard"/>) to compute live cross-package
/// and cross-project reference counts ("Used by N packages across M projects").
/// </summary>
public static class SharedScriptIndex
{
    public const int MaxProjects = 128;
    public const int MaxSidecarsPerProject = 512;
    public const int MaxTotalSidecars = 2_048;
    public const int MaxSharedScripts = 256;

    public static string FormatUsageSummary(int packageCount, int projectCount)
    {
        if (packageCount <= 0)
        {
            return "Unused shared script";
        }
        var pkgWord = packageCount == 1 ? "package" : "packages";
        var projWord = projectCount == 1 ? "project" : "projects";
        return $"Used by {packageCount} {pkgWord} across {projectCount} {projWord}";
    }

    public static SharedScriptIndexResult Build(
        string solutionRoot,
        IReadOnlyList<SharedScriptProjectDescriptor> projects)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        ArgumentNullException.ThrowIfNull(projects);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var usagesBySourcePath = new Dictionary<string, List<SharedScriptUsage>>(StringComparer.OrdinalIgnoreCase);
        var discoveredSharedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var truncated = false;

        // 1. Discover solution-level shared script folders under shared-scripts/<Name>/ and scripts/_shared/<Name>/.
        DiscoverSharedFolders(canonicalRoot, "shared-scripts", discoveredSharedPaths, ref truncated);
        DiscoverSharedFolders(canonicalRoot, "scripts/_shared", discoveredSharedPaths, ref truncated);

        // 2. Scan each loaded project's .varia/*.varia.json sidecars (bounded by root containment and file limits).
        var totalSidecars = 0;
        var visitedDirs = new HashSet<string>(OperatingSystem.IsLinux() ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase);
        var projectLimit = Math.Min(projects.Count, MaxProjects);
        if (projects.Count > MaxProjects)
        {
            truncated = true;
        }

        for (var i = 0; i < projectLimit; i++)
        {
            var project = projects[i];
            if (totalSidecars >= MaxTotalSidecars)
            {
                truncated = true;
                break;
            }

            if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, project.ProjectDirectoryPath, out var canonicalProjDir, out _, allowRoot: true, canonicalizeRegularSegments: false)
                || !Directory.Exists(canonicalProjDir))
            {
                continue;
            }

            var projectSidecarCount = 0;
            foreach (var sidecarFile in EnumerateVariaSidecars(canonicalRoot, canonicalProjDir, depth: 0, visitedDirs))
            {
                if (projectSidecarCount >= MaxSidecarsPerProject || totalSidecars >= MaxTotalSidecars)
                {
                    truncated = true;
                    break;
                }
                projectSidecarCount++;
                totalSidecars++;

                VariaLayoutSidecar? sidecar = TryReadSidecar(sidecarFile);
                if (sidecar is null || sidecar.Scripts.Count == 0)
                {
                    continue;
                }

                var packageRelativePath = DerivePackageRelativePath(canonicalRoot, sidecarFile, sidecar.PackageName);
                foreach (var (bindingKey, binding) in sidecar.Scripts)
                {
                    if (binding is null || string.IsNullOrWhiteSpace(binding.SourcePath))
                    {
                        continue;
                    }

                    string normalizedSource;
                    try
                    {
                        normalizedSource = SsisPathGuard.NormalizeRelativeSsisPath(binding.SourcePath);
                    }
                    catch (SsisCoreException)
                    {
                        continue;
                    }

                    var isLinked = binding.IsLinked == true || VariaLayoutSerializer.IsSharedScriptPath(normalizedSource);
                    if (!isLinked)
                    {
                        continue;
                    }

                    // Enforce canonical containment within solution root before indexing.
                    if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, normalizedSource, out _, out _, canonicalizeRegularSegments: false))
                    {
                        continue;
                    }

                    if (!usagesBySourcePath.TryGetValue(normalizedSource, out var list))
                    {
                        list = [];
                        usagesBySourcePath[normalizedSource] = list;
                    }

                    discoveredSharedPaths.Add(normalizedSource);
                    list.Add(new SharedScriptUsage(
                        ProjectId: project.ProjectId,
                        ProjectName: project.ProjectName,
                        PackageName: sidecar.PackageName,
                        PackageRelativePath: packageRelativePath,
                        TargetId: string.IsNullOrWhiteSpace(binding.TargetId) ? bindingKey : binding.TargetId,
                        TargetName: DeriveTargetDisplayName(binding.TargetId, bindingKey, binding.ProjectName),
                        VstaProjectName: binding.ProjectName,
                        Kind: binding.Kind,
                        IsLinked: true,
                        VariableBindings: binding.VariableBindings is null
                            ? new Dictionary<string, string>(StringComparer.Ordinal)
                            : new Dictionary<string, string>(binding.VariableBindings, StringComparer.Ordinal),
                        InputColumnBindings: binding.InputColumnBindings is null
                            ? new Dictionary<string, string>(StringComparer.Ordinal)
                            : new Dictionary<string, string>(binding.InputColumnBindings, StringComparer.Ordinal),
                        OutputColumnBindings: binding.OutputColumnBindings is null
                            ? new Dictionary<string, string>(StringComparer.Ordinal)
                            : new Dictionary<string, string>(binding.OutputColumnBindings, StringComparer.Ordinal)));
                }
            }
        }

        // 3. Build deterministic sorted index entries with scanned contracts & distinct package/project counts.
        var entries = new List<SharedScriptIndexEntry>();
        var totalUsages = 0;

        foreach (var sourcePath in discoveredSharedPaths.OrderBy(p => p, StringComparer.OrdinalIgnoreCase))
        {
            if (entries.Count >= MaxSharedScripts)
            {
                truncated = true;
                break;
            }

            var usages = usagesBySourcePath.TryGetValue(sourcePath, out var found)
                ? found
                    .OrderBy(u => u.ProjectName, StringComparer.OrdinalIgnoreCase)
                    .ThenBy(u => u.PackageName, StringComparer.OrdinalIgnoreCase)
                    .ThenBy(u => u.TargetId, StringComparer.OrdinalIgnoreCase)
                    .ToList()
                : [];
            totalUsages += usages.Count;

            var distinctPackages = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var distinctProjects = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var u in usages)
            {
                distinctPackages.Add($"{u.ProjectId}::{u.PackageRelativePath}");
                distinctProjects.Add(u.ProjectId);
            }

            var kind = usages.FirstOrDefault()?.Kind ?? "scriptTask";
            var tier = "tierA";
            var manifestIsShared = VariaLayoutSerializer.IsSharedScriptPath(sourcePath);
            var contract = new SsisScriptContract();

            try
            {
                var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, sourcePath);
                kind = manifest.Kind;
                tier = manifest.Tier;
                manifestIsShared = manifest.IsShared;
                contract = ScriptContractScanner.Scan(manifest, sources).Contract;
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                // Keep entry visible even if manifest is missing or unreadable so users see broken link diagnostics.
            }

            var name = Path.GetFileName(sourcePath.TrimEnd('/'));
            entries.Add(new SharedScriptIndexEntry(
                Name: string.IsNullOrWhiteSpace(name) ? sourcePath : name,
                SourcePath: sourcePath,
                Kind: kind,
                Tier: tier,
                ManifestIsShared: manifestIsShared,
                PackageCount: distinctPackages.Count,
                ProjectCount: distinctProjects.Count,
                UsageSummary: FormatUsageSummary(distinctPackages.Count, distinctProjects.Count),
                Contract: contract,
                Usages: usages));
        }

        return new SharedScriptIndexResult(entries, totalUsages, truncated);
    }

    private static void DiscoverSharedFolders(
        string canonicalRoot,
        string relativeBase,
        HashSet<string> target,
        ref bool truncated)
    {
        if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, relativeBase, out var baseDir, out _, canonicalizeRegularSegments: false)
            || !Directory.Exists(baseDir))
        {
            return;
        }

        foreach (var entry in Directory.EnumerateDirectories(baseDir).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
        {
            if (target.Count >= MaxSharedScripts)
            {
                truncated = true;
                break;
            }

            var name = Path.GetFileName(entry);
            if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                || name.Equals("obj", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var relEntry = Path.GetRelativePath(canonicalRoot, entry).Replace('\\', '/');
            if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, relEntry, out var resolvedDir, out _, canonicalizeRegularSegments: false))
            {
                continue;
            }

            // Include if it contains varia.script.json or at least one .cs file.
            var hasManifest = SsisPathGuard.TryResolveContainedFromCanonicalRoot(resolvedDir, SsisScriptManifest.FileName, out var manifestPath, out _, canonicalizeRegularSegments: false)
                && File.Exists(manifestPath);
            var hasCs = hasManifest || Directory.EnumerateFiles(resolvedDir, "*.cs", SearchOption.TopDirectoryOnly).Any();
            if (!hasCs)
            {
                continue;
            }

            var rel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalRoot, resolvedDir));
            target.Add(rel);
        }
    }

    public const int MaxVisitedDirectories = 4_096;

    private static IEnumerable<string> EnumerateVariaSidecars(
        string canonicalRoot,
        string currentDir,
        int depth,
        HashSet<string> visitedDirs)
    {
        if (depth > ExternalizedScriptStore.MaxDirectoryDepth || visitedDirs.Count >= MaxVisitedDirectories)
        {
            yield break;
        }
        if (!visitedDirs.Add(currentDir))
        {
            yield break;
        }

        IEnumerable<string> subdirs;
        try
        {
            subdirs = Directory.EnumerateDirectories(currentDir);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            yield break;
        }

        foreach (var sub in subdirs.OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
        {
            if (visitedDirs.Count >= MaxVisitedDirectories)
            {
                yield break;
            }
            var name = Path.GetFileName(sub);
            if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                || name.Equals("obj", StringComparison.OrdinalIgnoreCase)
                || name.Equals("node_modules", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var relSub = Path.GetRelativePath(canonicalRoot, sub).Replace('\\', '/');
            if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, relSub, out var safeSub, out _, canonicalizeRegularSegments: false))
            {
                continue;
            }

            if (name.Equals(".varia", StringComparison.OrdinalIgnoreCase))
            {
                if (!visitedDirs.Add(safeSub))
                {
                    continue;
                }
                IEnumerable<string> files;
                try
                {
                    files = Directory.EnumerateFiles(safeSub, "*.varia.json", SearchOption.TopDirectoryOnly);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    continue;
                }

                foreach (var file in files.OrderBy(f => f, StringComparer.OrdinalIgnoreCase))
                {
                    var relFile = Path.GetRelativePath(canonicalRoot, file).Replace('\\', '/');
                    if (SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, relFile, out var safeFile, out _, canonicalizeRegularSegments: false))
                    {
                        yield return safeFile;
                    }
                }
            }
            else
            {
                foreach (var nested in EnumerateVariaSidecars(canonicalRoot, safeSub, depth + 1, visitedDirs))
                {
                    yield return nested;
                }
            }
        }
    }

    private static VariaLayoutSidecar? TryReadSidecar(string sidecarPath)
    {
        try
        {
            // TOCTOU-free bounded read: stream at most MaxSidecarBytes + 1 bytes directly from the open handle.
            using var stream = new FileStream(sidecarPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            var cap = VariaLayoutSerializer.MaxSidecarBytes;
            var buffer = new byte[Math.Min(cap + 1, 65_536)];
            using var ms = new MemoryStream();
            long total = 0;
            int read;
            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                total += read;
                if (total > cap)
                {
                    return null;
                }
                ms.Write(buffer, 0, read);
            }
            var json = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            if (json.Length > 0 && json[0] == '\uFEFF')
            {
                json = json[1..];
            }
            return VariaLayoutSerializer.ParseJson(json);
        }
        catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static string DerivePackageRelativePath(string canonicalRoot, string sidecarFile, string fallbackPackageName)
    {
        var variaDir = Path.GetDirectoryName(sidecarFile);
        var pkgDir = variaDir is not null ? Path.GetDirectoryName(variaDir) : null;
        var fileName = Path.GetFileName(sidecarFile);
        var pkgFileName = fileName.EndsWith(".varia.json", StringComparison.OrdinalIgnoreCase)
            ? fileName[..^".varia.json".Length]
            : fallbackPackageName + ".dtsx";

        if (!string.IsNullOrEmpty(pkgDir))
        {
            var candidate = Path.Combine(pkgDir, pkgFileName);
            if (SsisPathGuard.TryResolveContainedPath(canonicalRoot, candidate, out var resolved, out _))
            {
                return Path.GetRelativePath(canonicalRoot, resolved).Replace('\\', '/');
            }
        }

        return pkgFileName;
    }

    private static string DeriveTargetDisplayName(string targetId, string bindingKey, string projectName)
    {
        var raw = !string.IsNullOrWhiteSpace(targetId) ? targetId : bindingKey;
        var slashIdx = raw.LastIndexOf('\\');
        if (slashIdx >= 0 && slashIdx + 1 < raw.Length)
        {
            return raw[(slashIdx + 1)..];
        }
        return !string.IsNullOrWhiteSpace(raw) ? raw : projectName;
    }
}
