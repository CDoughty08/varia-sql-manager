using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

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
        ISsisPasswordCrypto? crypto = null)
    {
        var activeCrypto = crypto ?? SsisPasswordCrypto.Default;
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

        var fallbackName = Path.GetFileNameWithoutExtension(resolvedDtproj);
        var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
        var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);
        var project = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
        var projectDir = Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved.");
        var canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);

        var needsPassword = RequiresPassword(project.ProtectionLevel);
        var unlocked = !needsPassword || !string.IsNullOrEmpty(password);
        var passwordVerified = false;
        var anyEncryptedPayload = false;

        if (HasEncryptedXml(dtprojDoc))
        {
            anyEncryptedPayload = true;
            if (unlocked && needsPassword && !string.IsNullOrEmpty(password))
            {
                if (activeCrypto is SsisPasswordCryptoProvider provider)
                {
                    provider.VerifyProjectPassword(dtprojXml, password.AsSpan());
                    var decryptedDtprojXml = provider.DecryptDtprojXml(dtprojXml, password.AsSpan());
                    project = SsisProjectSerializer.Parse(decryptedDtprojXml, fallbackName);
                    passwordVerified = true;
                }
                else if (TryVerifyCustomCryptoElement(dtprojDoc, password, activeCrypto))
                {
                    passwordVerified = true;
                }
            }
        }

        // Load Project.params using hardened SsisXml.LoadFile (regular-file + byte/depth bounds).
        var paramsPath = Path.Combine(canonicalProjectDir, "Project.params");
        var hasParamsFile = File.Exists(paramsPath);
        ProjectParamsDocument? paramsDoc = null;
        if (hasParamsFile)
        {
            var safeParamsPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, "Project.params");
            var paramsXmlDoc = SsisXml.LoadFile(canonicalProjectDir, safeParamsPath);
            var paramsXml = SsisXml.WriteCanonical(paramsXmlDoc);
            var paramsRootEncrypted = paramsXmlDoc.Root is not null && HasEncryptionMarker(paramsXmlDoc.Root);
            var paramsHasEncrypted = HasEncryptedXml(paramsXmlDoc);
            if (paramsHasEncrypted || paramsRootEncrypted) anyEncryptedPayload = true;

            if (unlocked && needsPassword && !string.IsNullOrEmpty(password))
            {
                if (paramsHasEncrypted)
                {
                    if (activeCrypto is SsisPasswordCryptoProvider provider)
                    {
                        var decryptedParamsXml = provider.DecryptProjectParamsXml(paramsXml, password.AsSpan());
                        paramsDoc = ProjectParamsSerializer.Parse(decryptedParamsXml);
                        passwordVerified = true;
                    }
                    else if (paramsRootEncrypted)
                    {
                        if (TryVerifyCustomCryptoElement(paramsXmlDoc, password, activeCrypto))
                        {
                            passwordVerified = true;
                        }
                    }
                    else
                    {
                        paramsDoc = ProjectParamsSerializer.Parse(paramsXml);
                        if (VerifyCustomSensitiveParameters(paramsDoc, password, activeCrypto))
                        {
                            passwordVerified = true;
                        }
                    }
                }
                else
                {
                    paramsDoc = ProjectParamsSerializer.Parse(paramsXml);
                    if (VerifyCustomSensitiveParameters(paramsDoc, password, activeCrypto))
                    {
                        passwordVerified = true;
                    }
                }
            }
            else if (!paramsRootEncrypted)
            {
                paramsDoc = ProjectParamsSerializer.Parse(paramsXml);
            }
        }

        var packages = new List<SsisStudioPackageInfoDto>();
        var connections = new List<SsisStudioConnectionInfoDto>();
        var scripts = new List<SsisStudioScriptInfoDto>();
        var layouts = new List<SsisStudioLayoutInfoDto>();

        if (unlocked)
        {
            foreach (var entry in project.Packages
                .OrderBy(static p => p.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static p => p.RelativePath, StringComparer.OrdinalIgnoreCase)
                .Take(SsisStudioLimits.MaxPackagesPerProject))
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(entry.RelativePath);
                var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, rel);
                var protection = project.ProtectionLevel;
                var execCount = 0;
                string? dtsId = entry.DtsId;
                var hasSidecar = HasLayoutSidecar(canonicalProjectDir, rel);

                if (File.Exists(resolvedPkg))
                {
                    var pkgDoc = SsisXml.LoadFile(canonicalProjectDir, resolvedPkg);
                    var pkgXml = SsisXml.WriteCanonical(pkgDoc);
                    var pkgHasEncrypted = HasEncryptedXml(pkgDoc);
                    if (pkgHasEncrypted) anyEncryptedPayload = true;
                    if (needsPassword && !string.IsNullOrEmpty(password) && pkgHasEncrypted)
                    {
                        pkgXml = activeCrypto.DecryptPackageXml(pkgXml, password.AsSpan());
                        pkgDoc = SsisXml.Parse(pkgXml);
                        passwordVerified = true;
                    }
                    if (!HasEncryptedXml(pkgDoc))
                    {
                        var pkg = DtsxSerializer.Parse(pkgXml);
                        protection = pkg.ProtectionLevel;
                        execCount = pkg.Executables.Count;
                        if (!string.IsNullOrWhiteSpace(pkg.DtsId)) dtsId = pkg.DtsId;
                    }
                }

                packages.Add(new SsisStudioPackageInfoDto(
                    entry.Name,
                    rel,
                    entry.EntryPoint,
                    dtsId,
                    protection.ToString(),
                    execCount,
                    hasSidecar));
            }

            foreach (var conn in project.ConnectionManagers
                .OrderBy(static c => c.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static c => c.RelativePath, StringComparer.OrdinalIgnoreCase)
                .Take(SsisStudioLimits.MaxConnectionsPerProject))
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(conn.RelativePath);
                var resolvedConn = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, rel);
                var creationName = "OLEDB";
                var hasSensitive = false;
                if (File.Exists(resolvedConn))
                {
                    var conmgrDocXml = SsisXml.LoadFile(canonicalProjectDir, resolvedConn);
                    var conmgrXml = SsisXml.WriteCanonical(conmgrDocXml);
                    var conmgrEncrypted = HasEncryptedXml(conmgrDocXml);
                    if (conmgrEncrypted)
                    {
                        hasSensitive = true;
                        anyEncryptedPayload = true;
                    }

                    if (conmgrEncrypted && needsPassword && !string.IsNullOrEmpty(password))
                    {
                        if (activeCrypto is SsisPasswordCryptoProvider provider)
                        {
                            conmgrXml = provider.DecryptConnectionManagerXml(conmgrXml, password.AsSpan());
                            conmgrDocXml = SsisXml.Parse(conmgrXml);
                            passwordVerified = true;
                        }
                        else if (TryVerifyCustomCryptoElement(conmgrDocXml, password, activeCrypto))
                        {
                            passwordVerified = true;
                        }
                    }

                    var rootEncrypted = conmgrDocXml.Root is not null && HasEncryptionMarker(conmgrDocXml.Root);
                    if (!rootEncrypted)
                    {
                        var doc = ConnectionManagerSerializer.Parse(conmgrXml);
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

            // H-36: Package-Deployment EncryptSensitiveWithPassword projects legally have zero encrypted payloads
            // on disk when no sensitive values exist yet (unlike Project-Deployment, which stores PasswordVerifier
            // in .dtproj, or EncryptAllWithPassword, which wraps the entire file in <EncryptedData>).
            var allowZeroPayloadPackageEncryptSensitive =
                !anyEncryptedPayload
                && project.DeploymentModel == SsisDeploymentModel.Package
                && project.ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithPassword;
            if (needsPassword && !string.IsNullOrEmpty(password) && !passwordVerified && !allowZeroPayloadPackageEncryptSensitive)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.InvalidEncryptedPayload,
                    "Encrypted SSIS project contains no verifiable password payload or PasswordVerifier.");
            }

            ScanExternalScripts(canonicalProjectDir, scripts);
            ScanVariaLayouts(canonicalProjectDir, layouts);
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

    private static bool HasLayoutSidecar(string canonicalProjectDir, string packageRelativePath)
    {
        var candidate = VariaLayoutSerializer.GetSidecarRelativePath(packageRelativePath);
        if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, candidate, out var resolved, out _))
            return false;
        return File.Exists(resolved);
    }

    private static void ScanExternalScripts(string canonicalProjectDir, List<SsisStudioScriptInfoDto> target)
    {
        if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, "scripts", out var scriptsDir, out _)
            || !Directory.Exists(scriptsDir))
            return;

        var enumerated = Directory.EnumerateFiles(scriptsDir, "*.cs", SearchOption.AllDirectories)
            .OrderBy(static f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase)
            .ThenBy(static f => f, StringComparer.OrdinalIgnoreCase);
        foreach (var file in enumerated)
        {
            if (target.Count >= SsisStudioLimits.MaxScriptsPerProject) break;
            if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, file, out var safeFile, out _))
                continue;
            var rel = Path.GetRelativePath(canonicalProjectDir, safeFile).Replace('\\', '/');
            var parts = rel.Split('/', StringSplitOptions.RemoveEmptyEntries);
            var packageName = parts.Length >= 2 ? parts[1] : string.Empty;
            var taskName = parts.Length >= 3 ? parts[2] : Path.GetFileNameWithoutExtension(safeFile);
            target.Add(new SsisStudioScriptInfoDto(Path.GetFileName(safeFile), rel, packageName, taskName));
        }
    }

    private static void ScanVariaLayouts(string canonicalProjectDir, List<SsisStudioLayoutInfoDto> target)
    {
        var pending = new Queue<string>();
        pending.Enqueue(canonicalProjectDir);

        while (pending.Count > 0 && target.Count < SsisStudioLimits.MaxLayoutsPerProject)
        {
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
                var name = Path.GetFileName(sub);
                if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)) continue;
                if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, sub, out var safeSub, out _))
                    continue;

                if (name.Equals(".varia", StringComparison.OrdinalIgnoreCase))
                {
                    var layoutFiles = Directory.EnumerateFiles(safeSub, "*.varia.json", SearchOption.TopDirectoryOnly)
                        .OrderBy(static f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase)
                        .ThenBy(static f => f, StringComparer.OrdinalIgnoreCase);
                    foreach (var file in layoutFiles)
                    {
                        if (target.Count >= SsisStudioLimits.MaxLayoutsPerProject) break;
                        if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, file, out var safeFile, out _))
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
            state.PasswordCrypto);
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
                state.PasswordCrypto);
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
            state.PasswordCrypto);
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
            state.PasswordCrypto);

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
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var pkgDoc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
        var rawXml = SsisXml.WriteCanonical(pkgDoc);
        var sessionId = state.CreateOrGetSession();
        var rel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
        var fileName = Path.GetFileName(resolvedPkg);
        var sidecarRel = VariaLayoutSerializer.GetSidecarRelativePath(rel);
        var hasSidecar = SsisPathGuard.TryResolveContainedPath(canonicalRoot, sidecarRel, out var sidecar, out _)
            && File.Exists(sidecar);

        if (SsisProjectInspector.HasEncryptedXml(pkgDoc))
        {
            var isRootEncrypted = pkgDoc.Root is not null && pkgDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal);
            var level = isRootEncrypted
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

        var package = DtsxSerializer.Parse(rawXml);
        var needsPassword = SsisProjectInspector.RequiresPassword(package.ProtectionLevel);
        var info = new SsisStudioPackageInfoDto(
            fileName,
            rel,
            EntryPoint: true,
            string.IsNullOrWhiteSpace(package.DtsId) ? null : package.DtsId,
            package.ProtectionLevel.ToString(),
            package.Executables.Count,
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
