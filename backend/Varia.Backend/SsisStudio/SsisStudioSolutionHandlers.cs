using System.Text;
using System.Runtime.ExceptionServices;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

internal static class SsisStudioLimits
{
    public const int MaxPathChars = 4096;
    public const int MaxNameChars = 260;
    public const int MaxProjectsPerSolution = 128;
    public const int MaxPackagesPerProject = 512;
    public const int MaxConnectionsPerProject = 256;
    public const int MaxParamsPerProject = 512;
    public const int MaxScriptsPerProject = 512;
    public const int MaxLayoutsPerProject = 512;
    public const int MaxPasswordChars = 1024;
    public const int MaxSecretValueChars = 65_536;
    public const int MaxSecretSlotKeyChars = 256;

    public static void RequireBounded(string? value, string name, int maxChars, bool allowEmpty = false)
    {
        if (value is null || (!allowEmpty && string.IsNullOrWhiteSpace(value)))
            throw new RequestException("INVALID_PARAMS", $"{name} is required.");
        if (value.Length > maxChars)
            throw new RequestException("INVALID_PARAMS", $"{name} exceeds the maximum length of {maxChars} characters.");
        if (value.Contains('\0'))
            throw new RequestException("INVALID_PARAMS", $"{name} contains an invalid NUL character.");
    }

    public static T Deserialize<T>(JsonElement parameters, JsonSerializerOptions json)
    {
        try
        {
            return parameters.Deserialize<T>(json)
                ?? throw new RequestException("INVALID_PARAMS", "Invalid request parameters.");
        }
        catch (JsonException)
        {
            throw new RequestException("INVALID_PARAMS", "Invalid request parameters.");
        }
    }
}

internal static class SsisProjectInspector
{
    public static bool RequiresPassword(SsisProtectionLevel level) =>
        level is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword;

    public static SsisStudioProjectResult LoadProjectSummary(
        string sessionId,
        string rootPath,
        string projectPath,
        string projectKey,
        string? password,
        ISsisPasswordCrypto? crypto = null,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var activeCrypto = crypto ?? SsisPasswordCrypto.Default;
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalRoot, projectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

        var fallbackName = Path.GetFileNameWithoutExtension(resolvedDtproj);
        var dtprojDoc = SsisXml.LoadFileFromCanonicalRoot(canonicalRoot, resolvedDtproj);
        var project = SsisProjectSerializer.Parse(dtprojDoc, fallbackName);
        var projectDir = Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved.");
        var canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);

        var needsPassword = RequiresPassword(project.ProtectionLevel);
        var unlocked = !needsPassword || !string.IsNullOrEmpty(password);
        var passwordVerified = 0;
        var anyEncryptedPayload = 0;

        if (HasEncryptedXml(dtprojDoc))
        {
            anyEncryptedPayload = 1;
            if (unlocked && needsPassword && !string.IsNullOrEmpty(password))
            {
                if (activeCrypto is SsisPasswordCryptoProvider provider)
                {
                    var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);
                    provider.VerifyProjectPassword(dtprojXml, password.AsSpan());
                    var decryptedDtprojXml = provider.DecryptDtprojXml(dtprojXml, password.AsSpan());
                    project = SsisProjectSerializer.Parse(decryptedDtprojXml, fallbackName);
                    passwordVerified = 1;
                }
                else if (TryVerifyCustomCryptoElement(dtprojDoc, password, activeCrypto))
                {
                    passwordVerified = 1;
                }
            }
        }

        cancellationToken.ThrowIfCancellationRequested();

        // Load Project.params using hardened SsisXml.LoadFileFromCanonicalRoot (regular-file + byte/depth bounds).
        var paramsPath = Path.Combine(canonicalProjectDir, "Project.params");
        var hasParamsFile = File.Exists(paramsPath);
        ProjectParamsDocument? paramsDoc = null;
        if (hasParamsFile)
        {
            var safeParamsPath = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalProjectDir, "Project.params", canonicalizeRegularSegments: false);
            var paramsXmlDoc = SsisXml.LoadFileFromCanonicalRoot(canonicalProjectDir, safeParamsPath, canonicalizeRegularSegments: false);
            var paramsRootEncrypted = paramsXmlDoc.Root is not null && HasEncryptionMarker(paramsXmlDoc.Root);
            var paramsHasEncrypted = HasEncryptedXml(paramsXmlDoc);
            if (paramsHasEncrypted || paramsRootEncrypted) anyEncryptedPayload = 1;

            if (unlocked && needsPassword && !string.IsNullOrEmpty(password))
            {
                if (paramsHasEncrypted)
                {
                    if (activeCrypto is SsisPasswordCryptoProvider provider)
                    {
                        var paramsXml = SsisXml.WriteCanonical(paramsXmlDoc);
                        var decryptedParamsXml = provider.DecryptProjectParamsXml(paramsXml, password.AsSpan());
                        paramsDoc = ProjectParamsSerializer.Parse(decryptedParamsXml);
                        passwordVerified = 1;
                    }
                    else if (paramsRootEncrypted)
                    {
                        if (TryVerifyCustomCryptoElement(paramsXmlDoc, password, activeCrypto))
                        {
                            passwordVerified = 1;
                        }
                    }
                    else
                    {
                        paramsDoc = ProjectParamsSerializer.Parse(paramsXmlDoc);
                        if (VerifyCustomSensitiveParameters(paramsDoc, password, activeCrypto))
                        {
                            passwordVerified = 1;
                        }
                    }
                }
                else
                {
                    paramsDoc = ProjectParamsSerializer.Parse(paramsXmlDoc);
                    if (VerifyCustomSensitiveParameters(paramsDoc, password, activeCrypto))
                    {
                        passwordVerified = 1;
                    }
                }
            }
            else if (!paramsRootEncrypted)
            {
                paramsDoc = ProjectParamsSerializer.Parse(paramsXmlDoc);
            }
        }

        var packages = new List<SsisStudioPackageInfoDto>();
        var connections = new List<SsisStudioConnectionInfoDto>();
        var scripts = new List<SsisStudioScriptInfoDto>();
        var layouts = new List<SsisStudioLayoutInfoDto>();

        if (unlocked)
        {
            cancellationToken.ThrowIfCancellationRequested();

            // Scan .conmgr entries first (typically few files) so any project-level encrypted connection
            // verifies the password before the parallel .dtsx header scan.
            foreach (var conn in project.ConnectionManagers
                .OrderBy(static c => c.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static c => c.RelativePath, StringComparer.OrdinalIgnoreCase)
                .Take(SsisStudioLimits.MaxConnectionsPerProject))
            {
                cancellationToken.ThrowIfCancellationRequested();
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(conn.RelativePath);
                var resolvedConn = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalProjectDir, rel, canonicalizeRegularSegments: false);
                var creationName = "OLEDB";
                var hasSensitive = false;
                if (File.Exists(resolvedConn))
                {
                    var conmgrDocXml = SsisXml.LoadFileFromCanonicalRoot(canonicalProjectDir, resolvedConn, canonicalizeRegularSegments: false);
                    var conmgrEncrypted = HasEncryptedXml(conmgrDocXml);
                    if (conmgrEncrypted)
                    {
                        hasSensitive = true;
                        anyEncryptedPayload = 1;
                    }

                    if (conmgrEncrypted && needsPassword && !string.IsNullOrEmpty(password))
                    {
                        if (activeCrypto is SsisPasswordCryptoProvider provider)
                        {
                            var conmgrXml = SsisXml.WriteCanonical(conmgrDocXml);
                            conmgrXml = provider.DecryptConnectionManagerXml(conmgrXml, password.AsSpan());
                            conmgrDocXml = SsisXml.Parse(conmgrXml);
                            passwordVerified = 1;
                        }
                        else if (TryVerifyCustomCryptoElement(conmgrDocXml, password, activeCrypto))
                        {
                            passwordVerified = 1;
                        }
                    }

                    var rootEncrypted = conmgrDocXml.Root is not null && HasEncryptionMarker(conmgrDocXml.Root);
                    if (!rootEncrypted)
                    {
                        var doc = ConnectionManagerSerializer.Parse(conmgrDocXml);
                        creationName = string.IsNullOrWhiteSpace(doc.CreationName) ? "OLEDB" : doc.CreationName;
                        var stripped = doc.ConnectionString is not null
                            ? ConnectionStringSanitizer.StripSensitiveKeys(doc.ConnectionString)
                            : null;
                        hasSensitive = hasSensitive
                            || (doc.ConnectionString is not null && !string.Equals(doc.ConnectionString, stripped, StringComparison.Ordinal))
                            || (doc.RawObjectData is not null && doc.RawObjectData.DescendantsAndSelf().Any(e =>
                                e.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase)
                                || HasEncryptionMarker(e)
                                || e.Attributes().Any(a => a.Name.LocalName == "Sensitive" && (a.Value == "1" || a.Value.Equals("true", StringComparison.OrdinalIgnoreCase)))));
                    }
                    else
                    {
                        var rootCreation = conmgrDocXml.Root?.Attributes()
                            .FirstOrDefault(a => a.Name.LocalName == "CreationName")?.Value;
                        if (!string.IsNullOrWhiteSpace(rootCreation)) creationName = rootCreation;
                    }
                }
                connections.Add(new SsisStudioConnectionInfoDto(conn.Name, rel, creationName, hasSensitive));
            }

            cancellationToken.ThrowIfCancellationRequested();
            ScanExternalScripts(canonicalRoot, canonicalProjectDir, project.Packages, scripts, cancellationToken);
            ScanVariaLayouts(canonicalProjectDir, layouts, cancellationToken);

            // Build an O(1) lookup set of discovered .varia.json sidecars so the package loop avoids redundant
            // per-package SsisPathGuard + File.Exists syscalls (falling back only if ScanVariaLayouts hit its cap).
            var layoutPathComparer = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
                ? StringComparer.OrdinalIgnoreCase
                : StringComparer.Ordinal;
            var layoutsTruncated = layouts.Count >= SsisStudioLimits.MaxLayoutsPerProject;
            var layoutRelativePaths = new HashSet<string>(layouts.Count, layoutPathComparer);
            foreach (var layout in layouts)
            {
                layoutRelativePaths.Add(layout.RelativePath);
            }

            // Single-pass bounded-parallel streaming XmlReader scan over all packages (sorted case-insensitively before applying cap).
            var packageEntries = project.Packages
                .OrderBy(static p => p.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static p => p.RelativePath, StringComparer.OrdinalIgnoreCase)
                .Take(SsisStudioLimits.MaxPackagesPerProject)
                .ToArray();
            if (packageEntries.Length > 0)
            {
                var packageResults = new SsisStudioPackageInfoDto[packageEntries.Length];
                var parallelOptions = new ParallelOptions
                {
                    MaxDegreeOfParallelism = Math.Min(8, Math.Max(1, Environment.ProcessorCount)),
                    CancellationToken = cancellationToken
                };

                // Deterministically verify every package's encrypted elements in the single streaming pass
                // (never skipping verification based on another worker's passwordVerified flag).
                var scanOptions = new DtsxHeaderScanOptions(
                    ExtractConnections: false,
                    ScanNestedEncryption: needsPassword,
                    VerifyEncryptedElements: needsPassword && !string.IsNullOrEmpty(password),
                    Password: password,
                    Crypto: activeCrypto);

                try
                {
                    Parallel.For(0, packageEntries.Length, parallelOptions, i =>
                    {
                        var entry = packageEntries[i];
                        var rel = SsisPathGuard.NormalizeRelativeSsisPath(entry.RelativePath);
                        var resolvedPkg = SsisPathGuard.ResolveContainedFromCanonicalRoot(
                            canonicalProjectDir,
                            rel,
                            canonicalizeRegularSegments: false);
                        var protection = project.ProtectionLevel;
                        var execCount = 0;
                        string? dtsId = entry.DtsId;
                        var sidecarRel = VariaLayoutSerializer.GetSidecarRelativePath(rel);
                        var hasSidecar = layoutRelativePaths.Contains(sidecarRel)
                            || (layoutsTruncated && HasLayoutSidecar(canonicalProjectDir, rel));

                        if (File.Exists(resolvedPkg))
                        {
                            var header = DtsxHeaderScanner.ScanResolvedFile(resolvedPkg, scanOptions, cancellationToken);
                            if (header.HasEncryptedXml)
                            {
                                Interlocked.Exchange(ref anyEncryptedPayload, 1);
                            }

                            if (header.IsRootEncrypted)
                            {
                                if (needsPassword && !string.IsNullOrEmpty(password))
                                {
                                    var pkgDoc = SsisXml.LoadFileFromCanonicalRoot(canonicalProjectDir, resolvedPkg, canonicalizeRegularSegments: false);
                                    var pkgXml = SsisXml.WriteCanonical(pkgDoc);
                                    var decryptedXml = activeCrypto.DecryptPackageXml(pkgXml, password.AsSpan());
                                    Interlocked.Exchange(ref passwordVerified, 1);

                                    var decryptedHeader = DtsxHeaderScanner.ScanXml(
                                        decryptedXml,
                                        new DtsxHeaderScanOptions(ExtractConnections: false, ScanNestedEncryption: false),
                                        cancellationToken);
                                    if (!decryptedHeader.IsRootEncrypted && !decryptedHeader.HasEncryptedXml)
                                    {
                                        protection = decryptedHeader.ProtectionLevel;
                                        execCount = decryptedHeader.ExecutableCount;
                                        if (!string.IsNullOrWhiteSpace(decryptedHeader.DtsId)) dtsId = decryptedHeader.DtsId;
                                    }
                                }
                            }
                            else if (header.HasEncryptedXml)
                            {
                                if (needsPassword && !string.IsNullOrEmpty(password))
                                {
                                    if (header.PasswordVerified)
                                    {
                                        Interlocked.Exchange(ref passwordVerified, 1);
                                    }
                                    else
                                    {
                                        // Custom ISsisPasswordCrypto fallback: verify deterministically per package.
                                        var pkgDoc = SsisXml.LoadFileFromCanonicalRoot(canonicalProjectDir, resolvedPkg, canonicalizeRegularSegments: false);
                                        var pkgXml = SsisXml.WriteCanonical(pkgDoc);
                                        _ = activeCrypto.DecryptPackageXml(pkgXml, password.AsSpan());
                                        Interlocked.Exchange(ref passwordVerified, 1);
                                    }

                                    protection = header.ProtectionLevel;
                                    execCount = header.ExecutableCount;
                                    if (!string.IsNullOrWhiteSpace(header.DtsId)) dtsId = header.DtsId;
                                }
                                // Else: un-decrypted encrypted payload on an unlocked/no-password open preserves baseline
                                // (protection = project.ProtectionLevel, execCount = 0).
                            }
                            else
                            {
                                protection = header.ProtectionLevel;
                                execCount = header.ExecutableCount;
                                if (!string.IsNullOrWhiteSpace(header.DtsId)) dtsId = header.DtsId;
                            }
                        }

                        packageResults[i] = new SsisStudioPackageInfoDto(
                            entry.Name,
                            rel,
                            entry.EntryPoint,
                            dtsId,
                            protection.ToString(),
                            execCount,
                            hasSidecar);
                    });
                }
                catch (AggregateException ex)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    var flat = ex.Flatten().InnerExceptions;
                    var primary = flat.FirstOrDefault(e => e is SsisCoreException or RequestException or OperationCanceledException) ?? flat[0];
                    ExceptionDispatchInfo.Capture(primary).Throw();
                }

                packages.AddRange(packageResults);
            }

            // H-36: Package-Deployment EncryptSensitiveWithPassword projects legally have zero encrypted payloads
            // on disk when no sensitive values exist yet (unlike Project-Deployment, which stores PasswordVerifier
            // in .dtproj, or EncryptAllWithPassword, which wraps the entire file in <EncryptedData>).
            var allowZeroPayloadPackageEncryptSensitive =
                anyEncryptedPayload == 0
                && project.DeploymentModel == SsisDeploymentModel.Package
                && project.ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithPassword;
            if (needsPassword && !string.IsNullOrEmpty(password) && passwordVerified == 0 && !allowZeroPayloadPackageEncryptSensitive)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.InvalidEncryptedPayload,
                    "Encrypted SSIS project contains no verifiable password payload or PasswordVerifier.");
            }
        }

        // Redacted parameter counts ONLY — never return decrypted sensitive values over IPC.
        var paramCount = paramsDoc?.Parameters.Count ?? 0;
        var sensitiveCount = paramsDoc?.Parameters.Count(p => p.Sensitive) ?? 0;

        return new SsisStudioProjectResult(
            sessionId,
            projectKey,
            project.Name,
            project.DeploymentModel.ToString(),
            project.TargetServerVersion.ToDtprojString(),
            project.ProtectionLevel.ToString(),
            needsPassword,
            !unlocked,
            hasParamsFile,
            paramCount,
            sensitiveCount,
            packages,
            connections,
            scripts,
            layouts);
    }

    private static bool VerifyCustomSensitiveParameters(
        ProjectParamsDocument paramsDoc,
        string password,
        ISsisPasswordCrypto crypto)
    {
        var verified = false;
        foreach (var param in paramsDoc.Parameters)
        {
            if (!param.Sensitive) continue;
            var encryptedText = param.RawEncryptedValueElement?.ToString() ?? param.Value;
            if (string.IsNullOrEmpty(encryptedText)) continue;
            _ = crypto.DecryptSensitiveValue(encryptedText, password.AsSpan(), param.Salt, param.Iv);
            verified = true;
        }
        return verified;
    }

    private static bool TryVerifyCustomCryptoElement(
        XDocument doc,
        string password,
        ISsisPasswordCrypto crypto)
    {
        var root = doc.Root;
        if (root is null) return false;
        foreach (var element in root.DescendantsAndSelf())
        {
            if (!HasEncryptionMarker(element)) continue;
            var salt = element.Attributes().FirstOrDefault(a => a.Name.LocalName == "Salt")?.Value;
            var iv = element.Attributes().FirstOrDefault(a => a.Name.LocalName == "IV")?.Value;
            var payload = element.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal)
                ? element.ToString()
                : element.Value;
            if (string.IsNullOrEmpty(payload)) continue;
            _ = crypto.DecryptSensitiveValue(payload, password.AsSpan(), salt, iv);
            return true;
        }
        return false;
    }

    public static bool HasEncryptedXml(XDocument doc)
    {
        var root = doc.Root;
        if (root is null) return false;
        return root.DescendantsAndSelf().Any(HasEncryptionMarker);
    }

    private static bool HasEncryptionMarker(XElement element)
    {
        if (element.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal))
            return true;
        var hasSalt = false;
        var hasIv = false;
        foreach (var attr in element.Attributes())
        {
            if (attr.Name.LocalName.Equals("Salt", StringComparison.Ordinal)) hasSalt = true;
            else if (attr.Name.LocalName.Equals("IV", StringComparison.Ordinal)) hasIv = true;
            if (hasSalt && hasIv) return true;
        }
        return false;
    }

    private static readonly HashSet<string> SkippedScanDirectories = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git",
        "bin",
        "obj",
        "node_modules",
        ".vs"
    };

    private static bool HasLayoutSidecar(string canonicalProjectDir, string packageRelativePath)
    {
        var candidate = VariaLayoutSerializer.GetSidecarRelativePath(packageRelativePath);
        if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalProjectDir, candidate, out var resolved, out _, canonicalizeRegularSegments: false))
            return false;
        return File.Exists(resolved);
    }

    private static void ScanExternalScripts(
        string canonicalSolutionRoot,
        string canonicalProjectDir,
        IReadOnlyList<SsisProjectPackageEntry> projectPackages,
        List<SsisStudioScriptInfoDto> target,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var seenRelPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenCanonicalDirs = new HashSet<string>(
            OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

        // 1. Scan project-local scripts/ directory (unfiltered: all scripts inside projectDir/scripts belong to this project).
        ScanExternalScriptsRoot(
            baseRoot: canonicalProjectDir,
            allowedPackageNames: null,
            seenCanonicalDirs,
            seenRelPaths,
            target,
            cancellationToken);

        // 2. When the project sits inside a multi-project solution root, also scan solutionRoot/scripts/<PackageName>/
        //    filtered strictly to packages belonging to this project.
        var rootComparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        if (!string.Equals(canonicalSolutionRoot, canonicalProjectDir, rootComparison))
        {
            var packageFilter = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var pkg in projectPackages)
            {
                var stem = Path.GetFileNameWithoutExtension(pkg.Name);
                if (!string.IsNullOrWhiteSpace(stem))
                {
                    packageFilter.Add(stem);
                    var defaultPath = ExternalizedScriptStore.GetDefaultSourcePath(stem, "Script");
                    var segs = defaultPath.Split('/', StringSplitOptions.RemoveEmptyEntries);
                    if (segs.Length >= 2) packageFilter.Add(segs[1]);
                }
                var relStem = Path.GetFileNameWithoutExtension(pkg.RelativePath);
                if (!string.IsNullOrWhiteSpace(relStem))
                {
                    packageFilter.Add(relStem);
                }
            }

            if (packageFilter.Count > 0)
            {
                ScanExternalScriptsRoot(
                    baseRoot: canonicalSolutionRoot,
                    allowedPackageNames: packageFilter,
                    seenCanonicalDirs,
                    seenRelPaths,
                    target,
                    cancellationToken);
            }
        }

        target.Sort(static (a, b) =>
        {
            var cmp = StringComparer.OrdinalIgnoreCase.Compare(a.PackageName, b.PackageName);
            if (cmp != 0) return cmp;
            cmp = StringComparer.OrdinalIgnoreCase.Compare(a.TaskName, b.TaskName);
            if (cmp != 0) return cmp;
            return StringComparer.OrdinalIgnoreCase.Compare(a.RelativePath, b.RelativePath);
        });
    }

    private const int MaxVisitedScriptDirectories = 2048;

    private static void ScanExternalScriptsRoot(
        string baseRoot,
        HashSet<string>? allowedPackageNames,
        HashSet<string> seenCanonicalDirs,
        HashSet<string> seenRelPaths,
        List<SsisStudioScriptInfoDto> target,
        CancellationToken cancellationToken)
    {
        if (target.Count >= SsisStudioLimits.MaxScriptsPerProject)
        {
            return;
        }
        if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(baseRoot, "scripts", out var scriptsDir, out _, canonicalizeRegularSegments: false)
            || !Directory.Exists(scriptsDir))
        {
            return;
        }

        var dirComparer = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparer.OrdinalIgnoreCase
            : StringComparer.Ordinal;
        var visitedDirs = new HashSet<string>(dirComparer);
        var pending = new Queue<(string Dir, int Depth)>();
        visitedDirs.Add(scriptsDir);
        pending.Enqueue((scriptsDir, 0));

        while (pending.Count > 0 && target.Count < SsisStudioLimits.MaxScriptsPerProject)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var (currentDir, depth) = pending.Dequeue();
            if (depth > ExternalizedScriptStore.MaxDirectoryDepth)
            {
                continue;
            }

            var relCurrent = Path.GetRelativePath(baseRoot, currentDir).Replace('\\', '/');
            var parts = relCurrent.Split('/', StringSplitOptions.RemoveEmptyEntries);
            // Skip reserved shared folder under scripts/_shared when scanning package-local scripts.
            if (parts.Length >= 2 && parts[1].Equals("_shared", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            // Enforce package-name filter on solution-root scan (scripts/<PackageName>/...).
            if (allowedPackageNames is not null && parts.Length >= 2 && !allowedPackageNames.Contains(parts[1]))
            {
                continue;
            }

            // Primary discovery: folder containing varia.script.json is a single logical script node (never listing *.g.cs).
            if (depth > 0)
            {
                var manifestCandidate = Path.Combine(currentDir, SsisScriptManifest.FileName);
                if (File.Exists(manifestCandidate)
                    && SsisPathGuard.TryResolveContainedFromCanonicalRoot(baseRoot, relCurrent, out var safeDir, out _, canonicalizeRegularSegments: false))
                {
                    if (seenCanonicalDirs.Add(safeDir))
                    {
                        var normalizedRel = Path.GetRelativePath(baseRoot, safeDir).Replace('\\', '/');
                        if (seenRelPaths.Add(normalizedRel))
                        {
                            var segs = normalizedRel.Split('/', StringSplitOptions.RemoveEmptyEntries);
                            var packageName = segs.Length >= 2 ? segs[1] : string.Empty;
                            var taskName = segs.Length >= 3 ? segs[2] : Path.GetFileName(safeDir);
                            target.Add(new SsisStudioScriptInfoDto(taskName, normalizedRel, packageName, taskName));
                        }
                    }
                    // Do not recurse into a script folder's nested helper subdirectories as separate scripts.
                    continue;
                }
            }

            IEnumerable<string> subdirs;
            try
            {
                subdirs = Directory.EnumerateDirectories(currentDir);
            }
            catch
            {
                continue;
            }

            foreach (var sub in subdirs.OrderBy(static d => Path.GetFileName(d), StringComparer.OrdinalIgnoreCase).ThenBy(static d => d, StringComparer.OrdinalIgnoreCase))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (visitedDirs.Count >= MaxVisitedScriptDirectories) break;
                var name = Path.GetFileName(sub);
                if (SkippedScanDirectories.Contains(name)) continue;
                var relSub = Path.GetRelativePath(baseRoot, sub).Replace('\\', '/');
                if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(baseRoot, relSub, out var safeSub, out _, canonicalizeRegularSegments: false))
                {
                    continue;
                }
                if (visitedDirs.Add(safeSub))
                {
                    pending.Enqueue((safeSub, depth + 1));
                }
            }

            // Backwards-compatible fallback for bare scripts/ folders without varia.script.json:
            // list user .cs files while strictly excluding auto-generated *.g.cs wrappers.
            if (depth > 0 && target.Count < SsisStudioLimits.MaxScriptsPerProject)
            {
                IEnumerable<string> files;
                try
                {
                    files = Directory.EnumerateFiles(currentDir, "*.cs", SearchOption.TopDirectoryOnly);
                }
                catch
                {
                    continue;
                }

                foreach (var file in files.OrderBy(static f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase).ThenBy(static f => f, StringComparer.OrdinalIgnoreCase))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (target.Count >= SsisStudioLimits.MaxScriptsPerProject) break;
                    var fileName = Path.GetFileName(file);
                    if (fileName.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    var relCandidate = Path.GetRelativePath(baseRoot, file).Replace('\\', '/');
                    if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(baseRoot, relCandidate, out var safeFile, out _, canonicalizeRegularSegments: false))
                    {
                        continue;
                    }
                    var rel = Path.GetRelativePath(baseRoot, safeFile).Replace('\\', '/');
                    if (!seenRelPaths.Add(rel))
                    {
                        continue;
                    }
                    var fileParts = rel.Split('/', StringSplitOptions.RemoveEmptyEntries);
                    var packageName = fileParts.Length >= 2 ? fileParts[1] : string.Empty;
                    var taskName = fileParts.Length >= 3 ? fileParts[2] : Path.GetFileNameWithoutExtension(safeFile);
                    target.Add(new SsisStudioScriptInfoDto(fileName, rel, packageName, taskName));
                }
            }
        }
    }

    private static void ScanVariaLayouts(string canonicalProjectDir, List<SsisStudioLayoutInfoDto> target, CancellationToken cancellationToken)
    {
        var pending = new Queue<string>();
        pending.Enqueue(canonicalProjectDir);

        while (pending.Count > 0 && target.Count < SsisStudioLimits.MaxLayoutsPerProject)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var dir = pending.Dequeue();
            IEnumerable<string> subdirs;
            try
            {
                subdirs = Directory.EnumerateDirectories(dir);
            }
            catch
            {
                continue;
            }

            foreach (var sub in subdirs.OrderBy(static d => Path.GetFileName(d), StringComparer.OrdinalIgnoreCase).ThenBy(static d => d, StringComparer.OrdinalIgnoreCase))
            {
                cancellationToken.ThrowIfCancellationRequested();
                var name = Path.GetFileName(sub);
                if (SkippedScanDirectories.Contains(name)) continue;
                var relSub = Path.GetRelativePath(canonicalProjectDir, sub).Replace('\\', '/');
                if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalProjectDir, relSub, out var safeSub, out _, canonicalizeRegularSegments: false))
                    continue;

                if (name.Equals(".varia", StringComparison.OrdinalIgnoreCase))
                {
                    var layoutFiles = Directory.EnumerateFiles(safeSub, "*.varia.json", SearchOption.TopDirectoryOnly)
                        .OrderBy(static f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase)
                        .ThenBy(static f => f, StringComparer.OrdinalIgnoreCase);
                    foreach (var file in layoutFiles)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        if (target.Count >= SsisStudioLimits.MaxLayoutsPerProject) break;
                        var relFile = Path.GetRelativePath(canonicalProjectDir, file).Replace('\\', '/');
                        if (!SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalProjectDir, relFile, out var safeFile, out _, canonicalizeRegularSegments: false))
                            continue;
                        var rel = Path.GetRelativePath(canonicalProjectDir, safeFile).Replace('\\', '/');
                        target.Add(new SsisStudioLayoutInfoDto(Path.GetFileName(safeFile), rel));
                    }
                }
                else
                {
                    pending.Enqueue(safeSub);
                }
            }
        }
        target.Sort(static (a, b) =>
        {
            var cmp = StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name);
            return cmp != 0 ? cmp : StringComparer.OrdinalIgnoreCase.Compare(a.RelativePath, b.RelativePath);
        });
    }
}

internal sealed class OpenSolutionHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.openSolution";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioOpenSolutionArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.SolutionPath, nameof(args.SolutionPath), SsisStudioLimits.MaxPathChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedSln = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.SolutionPath);
        if (!resolvedSln.EndsWith(".sln", StringComparison.OrdinalIgnoreCase)
            && !resolvedSln.EndsWith(".slnx", StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException("INVALID_PARAMS", "Solution path must end with .sln or .slnx.");
        }

        var solution = SsisSolutionSerializer.LoadFile(canonicalRoot, resolvedSln);
        var solutionDir = Path.GetDirectoryName(resolvedSln) ?? canonicalRoot;
        var sessionId = state.CreateOrGetSession();
        var projects = new List<SsisStudioSolutionProjectEntryDto>();

        foreach (var project in solution.SsisProjects
            .OrderBy(static p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(static p => p.RelativePath, StringComparer.OrdinalIgnoreCase)
            .Take(SsisStudioLimits.MaxProjectsPerSolution))
        {
            var rel = project.RelativePath.Replace('\\', '/');
            var isExternal = rel.StartsWith("../", StringComparison.Ordinal)
                || rel.Contains("/../", StringComparison.Ordinal)
                || Path.IsPathRooted(rel)
                || !SsisPathGuard.TryResolveContainedPath(solutionDir, rel, out _, out _);

            projects.Add(new SsisStudioSolutionProjectEntryDto(
                project.Name,
                rel,
                project.ProjectGuid,
                isExternal));
        }

        var result = new SsisStudioOpenSolutionResult(
            sessionId,
            Path.GetFileNameWithoutExtension(resolvedSln),
            solution.Format == SsisSolutionFormat.Slnx ? "slnx" : "sln",
            projects);
        return Task.FromResult<object>(result);
    }
}

internal sealed class OpenProjectHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.openProject";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioOpenProjectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var sessionId = state.CreateOrGetSession(args.SolutionSessionId);
        state.TryGetProjectPassword(sessionId, args.ProjectKey, out var cachedPassword);
        var result = SsisProjectInspector.LoadProjectSummary(
            sessionId,
            args.RootPath,
            args.ProjectPath,
            args.ProjectKey,
            string.IsNullOrEmpty(cachedPassword) ? null : cachedPassword,
            state.PasswordCrypto,
            token);
        return Task.FromResult<object>(result);
    }
}

internal sealed class CreateProjectHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.createProject";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioCreateProjectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectName, nameof(args.ProjectName), SsisStudioLimits.MaxNameChars);
        if (!string.IsNullOrWhiteSpace(args.SolutionPath))
            SsisStudioLimits.RequireBounded(args.SolutionPath, nameof(args.SolutionPath), SsisStudioLimits.MaxPathChars);
        if (!string.IsNullOrWhiteSpace(args.SolutionName))
            SsisStudioLimits.RequireBounded(args.SolutionName, nameof(args.SolutionName), SsisStudioLimits.MaxNameChars);

        if (!SsisEnumParsing.TryParseDeploymentModel(args.DeploymentModel, out var deploymentModel))
            throw new RequestException("INVALID_PARAMS", "Unsupported deployment model.");
        if (!SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out var targetVersion))
            throw new RequestException("INVALID_PARAMS", "Unsupported target SQL Server version.");
        if (!SsisEnumParsing.TryParseProtectionLevel(args.ProtectionLevel, out var protectionLevel))
            throw new RequestException("INVALID_PARAMS", "Unsupported protection level.");

        var safeProjectName = SsisPathGuard.NormalizeRelativeSsisPath(args.ProjectName);
        if (safeProjectName.Contains('/'))
            throw new RequestException("INVALID_PARAMS", "Project name must be a single folder/file name.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        string? solutionFilePath = null;
        string? createdSlnFolder = null;
        string baseDir = canonicalRoot;

        if (!string.IsNullOrWhiteSpace(args.SolutionPath))
        {
            solutionFilePath = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.SolutionPath);
            baseDir = Path.GetDirectoryName(solutionFilePath) ?? canonicalRoot;
        }
        else if (!string.IsNullOrWhiteSpace(args.SolutionName))
        {
            var safeSolutionName = SsisPathGuard.NormalizeRelativeSsisPath(args.SolutionName);
            if (safeSolutionName.Contains('/'))
                throw new RequestException("INVALID_PARAMS", "Solution name must be a single name.");
            var slnFolder = SsisPathGuard.ResolveContainedPath(canonicalRoot, safeSolutionName);
            var slnFolderExisted = Directory.Exists(slnFolder);
            Directory.CreateDirectory(slnFolder);
            if (!slnFolderExisted) createdSlnFolder = slnFolder;
            baseDir = SsisPathGuard.CanonicalizeRoot(slnFolder);
            solutionFilePath = SsisPathGuard.ResolveContainedPath(baseDir, $"{safeSolutionName}.sln");
        }

        var projectDir = SsisPathGuard.ResolveContainedPath(baseDir, safeProjectName);
        var dtprojPath = SsisPathGuard.ResolveContainedPath(baseDir, $"{safeProjectName}/{safeProjectName}.dtproj");
        var packagePathHint = Path.Combine(projectDir, "Package.dtsx");

        using var fileLock = await state.AcquireFileLocksAsync([solutionFilePath, dtprojPath, packagePathHint], token).ConfigureAwait(false);

        if (File.Exists(dtprojPath))
            throw new RequestException("ALREADY_EXISTS", $"Project '{safeProjectName}' already exists at this location.");

        var projectDirExisted = Directory.Exists(projectDir);
        var slnExistedBefore = solutionFilePath is not null && File.Exists(solutionFilePath);
        string? originalSlnText = slnExistedBefore ? File.ReadAllText(solutionFilePath!, Encoding.UTF8) : null;
        string? sessionIdForRollback = null;
        var createdFiles = new List<string>();
        var createdDirs = new List<string>();
        var projectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant();
        var packageDtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";

        try
        {
            Directory.CreateDirectory(projectDir);
            var canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);

            var project = new SsisProject
            {
                Name = safeProjectName,
                ProjectGuid = projectGuid,
                DeploymentModel = deploymentModel,
                TargetServerVersion = targetVersion,
                ProtectionLevel = protectionLevel,
                ActiveConfiguration = "Development",
            };
            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = "Package.dtsx",
                RelativePath = "Package.dtsx",
                DtsId = packageDtsId,
                EntryPoint = true,
            });

            var dtprojXml = SsisProjectSerializer.Write(project);
            var starterPackage = new DtsxPackage
            {
                ObjectName = "Package",
                DtsId = packageDtsId,
                ProtectionLevel = protectionLevel,
                PackageFormatVersion = 8,
                VersionGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            };
            var packagePath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, "Package.dtsx");
            var packageXml = DtsxSerializer.Write(
                starterPackage,
                args.CleanGitMode ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam);
            string? paramsXml = deploymentModel == SsisDeploymentModel.Project
                ? ProjectParamsSerializer.Write(new ProjectParamsDocument())
                : null;

            var encryptWithPassword = SsisProjectInspector.RequiresPassword(protectionLevel) && !string.IsNullOrEmpty(args.Password);
            if (encryptWithPassword)
            {
                SsisStudioLimits.RequireBounded(args.Password, nameof(args.Password), SsisStudioLimits.MaxPasswordChars);
                var crypto = state.PasswordCrypto;
                if (crypto is SsisPasswordCryptoProvider provider)
                {
                    dtprojXml = provider.EncryptDtprojXml(dtprojXml, args.Password!.AsSpan(), protectionLevel);
                    if (paramsXml is not null)
                    {
                        paramsXml = provider.EncryptProjectParamsXml(paramsXml, args.Password!.AsSpan(), protectionLevel);
                    }
                }
                packageXml = crypto.EncryptPackageXml(packageXml, args.Password!.AsSpan(), protectionLevel);
            }

            File.WriteAllText(dtprojPath, dtprojXml, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            createdFiles.Add(dtprojPath);
            if (!File.Exists(packagePath)) createdFiles.Add(packagePath);
            File.WriteAllText(packagePath, packageXml, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));

            if (paramsXml is not null)
            {
                var paramsPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, "Project.params");
                if (!File.Exists(paramsPath)) createdFiles.Add(paramsPath);
                File.WriteAllText(paramsPath, paramsXml, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            }

            if (args.CleanGitMode)
            {
                var variaDir = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, ".varia");
                if (!Directory.Exists(variaDir)) createdDirs.Add(variaDir);
                Directory.CreateDirectory(variaDir);
                var sidecarPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, ".varia/Package.dtsx.varia.json");
                if (!File.Exists(sidecarPath)) createdFiles.Add(sidecarPath);
                var sidecar = new VariaLayoutSidecar { PackageName = "Package", SchemaVersion = VariaLayoutSidecar.CurrentSchemaVersion };
                File.WriteAllText(sidecarPath, VariaLayoutSerializer.WriteJson(sidecar), new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));

                var gitignorePath = SsisPathGuard.ResolveContainedPath(baseDir, ".gitignore");
                if (!File.Exists(gitignorePath))
                {
                    const string cleanGitIgnore = "bin/\nobj/\n*.dtproj.user\n*.suo\n*.ispac\n.vs/\n";
                    createdFiles.Add(gitignorePath);
                    File.WriteAllText(gitignorePath, cleanGitIgnore, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                }
            }

            if (solutionFilePath is not null)
            {
                var relToSln = $"{safeProjectName}/{safeProjectName}.dtproj";
                SsisSolution solution;
                if (File.Exists(solutionFilePath))
                {
                    solution = SsisSolutionSerializer.LoadFile(canonicalRoot, solutionFilePath);
                }
                else
                {
                    solution = new SsisSolution { Format = SsisSolutionFormat.Sln };
                }

                if (!solution.Projects.Any(p => p.RelativePath.Replace('\\', '/').Equals(relToSln, StringComparison.OrdinalIgnoreCase)))
                {
                    solution.Projects.Add(new SsisSolutionProject
                    {
                        Name = safeProjectName,
                        RelativePath = relToSln,
                        TypeGuid = SsisSolutionProject.SsisProjectTypeGuidModern,
                        ProjectGuid = projectGuid,
                    });
                }

                var slnText = solution.Format == SsisSolutionFormat.Slnx
                    ? SsisSolutionSerializer.WriteSlnx(solution)
                    : SsisSolutionSerializer.WriteSln(solution);
                File.WriteAllText(solutionFilePath, slnText, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            }

            var sessionId = state.CreateOrGetSession(args.SolutionSessionId);
            sessionIdForRollback = sessionId;
            if (encryptWithPassword)
            {
                state.SetProjectPassword(sessionId, projectGuid, args.Password!);
            }
            var summary = SsisProjectInspector.LoadProjectSummary(
                sessionId,
                canonicalRoot,
                dtprojPath,
                projectGuid,
                password: encryptWithPassword ? args.Password : null,
                state.PasswordCrypto,
                token);
            return new SsisStudioCreateProjectResult(
                sessionId,
                solutionFilePath,
                dtprojPath,
                projectGuid,
                summary);
        }
        catch
        {
            // H-36: Roll back created files and cached credentials on failure so nothing is orphaned on disk.
            if (sessionIdForRollback is not null)
            {
                try { state.UnloadProject(sessionIdForRollback, projectGuid); } catch { }
            }
            if (!projectDirExisted && Directory.Exists(projectDir))
            {
                try { Directory.Delete(projectDir, recursive: true); } catch { }
            }
            else
            {
                // Even if projectDir already existed (e.g. an empty pre-created folder), remove every file
                // and subdirectory created during this failed operation so nothing is orphaned on disk.
                for (var i = createdFiles.Count - 1; i >= 0; i--)
                {
                    try { if (File.Exists(createdFiles[i])) File.Delete(createdFiles[i]); } catch { }
                }
                for (var i = createdDirs.Count - 1; i >= 0; i--)
                {
                    try
                    {
                        if (Directory.Exists(createdDirs[i]) && !Directory.EnumerateFileSystemEntries(createdDirs[i]).Any())
                            Directory.Delete(createdDirs[i], recursive: false);
                    }
                    catch { }
                }
            }
            if (solutionFilePath is not null)
            {
                try
                {
                    if (slnExistedBefore && originalSlnText is not null)
                        File.WriteAllText(solutionFilePath, originalSlnText, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                    else if (!slnExistedBefore && File.Exists(solutionFilePath))
                        File.Delete(solutionFilePath);
                }
                catch { }
            }
            if (createdSlnFolder is not null && Directory.Exists(createdSlnFolder) && !Directory.EnumerateFileSystemEntries(createdSlnFolder).Any())
            {
                try { Directory.Delete(createdSlnFolder, recursive: false); } catch { }
            }
            throw;
        }
    }
}

internal sealed class CloseSolutionHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.closeSolution";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioCloseSolutionArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        var closed = state.CloseSession(args.SolutionSessionId);
        return Task.FromResult<object>(new SsisStudioCloseSolutionResult(closed));
    }
}

internal sealed class LoadProjectHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.loadProject";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioLoadProjectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var sessionId = state.CreateOrGetSession(args.SolutionSessionId);
        state.TryGetProjectPassword(sessionId, args.ProjectKey, out var cachedPassword);
        var result = SsisProjectInspector.LoadProjectSummary(
            sessionId,
            args.RootPath,
            args.ProjectPath,
            args.ProjectKey,
            string.IsNullOrEmpty(cachedPassword) ? null : cachedPassword,
            state.PasswordCrypto,
            token);
        return Task.FromResult<object>(result);
    }
}

internal sealed class UnloadProjectHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.unloadProject";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioUnloadProjectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        _ = state.UnloadProject(args.SolutionSessionId, args.ProjectKey);
        return Task.FromResult<object>(new SsisStudioUnloadProjectResult(true));
    }
}

internal sealed class UnlockProjectHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.unlockProject";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioUnlockProjectArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.Password, nameof(args.Password), SsisStudioLimits.MaxPasswordChars);

        var sessionId = state.CreateOrGetSession(args.SolutionSessionId);
        var result = SsisProjectInspector.LoadProjectSummary(
            sessionId,
            args.RootPath,
            args.ProjectPath,
            args.ProjectKey,
            args.Password,
            state.PasswordCrypto,
            token);

        // Cache unlocked password only after successful decryption/verification.
        state.SetProjectPassword(sessionId, args.ProjectKey, args.Password);
        return Task.FromResult<object>(result);
    }
}

internal sealed class OpenStandalonePackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.openStandalonePackage";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioOpenStandaloneArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sessionId = state.CreateOrGetSession();
        var rel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
        var fileName = Path.GetFileName(resolvedPkg);
        var sidecarRel = VariaLayoutSerializer.GetSidecarRelativePath(rel);
        var hasSidecar = SsisPathGuard.TryResolveContainedFromCanonicalRoot(canonicalRoot, sidecarRel, out var sidecar, out _, canonicalizeRegularSegments: false)
            && File.Exists(sidecar);

        var header = DtsxHeaderScanner.ScanResolvedFile(
            resolvedPkg,
            new DtsxHeaderScanOptions(ExtractConnections: false, ScanNestedEncryption: true),
            token);

        if (header.HasEncryptedXml)
        {
            var level = header.IsRootEncrypted
                ? SsisProtectionLevel.EncryptAllWithPassword
                : SsisProtectionLevel.EncryptSensitiveWithPassword;
            var lockedInfo = new SsisStudioPackageInfoDto(
                fileName,
                rel,
                EntryPoint: true,
                DtsId: null,
                ProtectionLevel: level.ToString(),
                ExecutableCount: 0,
                HasLayoutSidecar: hasSidecar);
            return Task.FromResult<object>(new SsisStudioStandaloneResult(sessionId, lockedInfo, RequiresPassword: true, Locked: true));
        }

        var needsPassword = SsisProjectInspector.RequiresPassword(header.ProtectionLevel);
        var info = new SsisStudioPackageInfoDto(
            fileName,
            rel,
            EntryPoint: true,
            string.IsNullOrWhiteSpace(header.DtsId) ? null : header.DtsId,
            header.ProtectionLevel.ToString(),
            header.ExecutableCount,
            hasSidecar);
        return Task.FromResult<object>(new SsisStudioStandaloneResult(sessionId, info, needsPassword, Locked: false));
    }
}

internal sealed class SetSecretHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    private static readonly HashSet<string> AllowedSlotKinds = new(StringComparer.Ordinal)
    {
        "projectParam", "packageParam", "connectionPassword", "variable"
    };

    public string MethodName => "ssisStudio.setSecret";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSetSecretArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.SlotKind, nameof(args.SlotKind), SsisStudioLimits.MaxSecretSlotKeyChars);
        SsisStudioLimits.RequireBounded(args.OwnerId, nameof(args.OwnerId), SsisStudioLimits.MaxSecretSlotKeyChars);
        SsisStudioLimits.RequireBounded(args.SecretName, nameof(args.SecretName), SsisStudioLimits.MaxSecretSlotKeyChars);
        SsisStudioLimits.RequireBounded(args.Value, nameof(args.Value), SsisStudioLimits.MaxSecretValueChars, allowEmpty: true);

        if (!AllowedSlotKinds.Contains(args.SlotKind))
            throw new RequestException("INVALID_PARAMS", "Unsupported secret slot kind.");

        state.SetSecret(args.SolutionSessionId, args.ProjectKey, args.SlotKind, args.OwnerId, args.SecretName, args.Value);
        return Task.FromResult<object>(new SsisStudioSetSecretResult(true));
    }
}
