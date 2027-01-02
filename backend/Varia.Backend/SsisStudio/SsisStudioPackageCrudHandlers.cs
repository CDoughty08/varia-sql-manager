using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

internal static class SsisPackageCrudHelpers
{
    private const long MaxImportDtsxBytes = 32L * 1024 * 1024;
    private const long MaxSidecarBytes = 8L * 1024 * 1024;
    private static readonly Regex InvalidNameChars = new(@"[\\/:*?""<>|\u0000-\u001f]", RegexOptions.Compiled);
    private static readonly Regex ReservedWindowsName = new(@"^(con|prn|aux|nul|com[0-9\u00B9\u00B2\u00B3]|lpt[0-9\u00B9\u00B2\u00B3])(\.|$)", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    public static (string BaseName, string FileName) NormalizePackageName(string rawName)
    {
        SsisStudioLimits.RequireBounded(rawName, "packageName", 128);
        var trimmed = rawName.Trim();
        var baseName = trimmed.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase)
            ? trimmed[..^5].Trim()
            : trimmed;
        if (string.IsNullOrWhiteSpace(baseName))
            throw new RequestException("INVALID_PARAMS", "Package name cannot be empty.");
        if (baseName.Length > 120)
            throw new RequestException("INVALID_PARAMS", "Package name exceeds maximum length.");
        if (InvalidNameChars.IsMatch(baseName) || baseName is "." or "..")
            throw new RequestException("INVALID_PARAMS", "Package name contains invalid filename characters.");
        if (baseName.EndsWith('.') || baseName.EndsWith(' '))
            throw new RequestException("INVALID_PARAMS", "Package name cannot end with a dot or space.");
        if (ReservedWindowsName.IsMatch(baseName) || baseName.Equals(".git", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package name uses a reserved filename.");
        return (baseName, $"{baseName}.dtsx");
    }

    public static (string CanonicalRoot, string ResolvedDtproj, string CanonicalProjectDir) ResolveProjectPaths(
        string rootPath,
        string projectPath)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");
        var projectDir = Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved.");
        var canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);
        return (canonicalRoot, resolvedDtproj, canonicalProjectDir);
    }

    public static bool HasPackageFilenameConflict(
        SsisProject project,
        string candidateFileName,
        SsisProjectPackageEntry? excludeEntry = null) =>
        project.Packages.Any(p =>
            !ReferenceEquals(p, excludeEntry)
            && (Path.GetFileName(SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath))
                    .Equals(candidateFileName, StringComparison.OrdinalIgnoreCase)
                || p.Name.Equals(candidateFileName, StringComparison.OrdinalIgnoreCase)));

    public static (SsisProject Project, string? Password, bool EncryptWithPassword) LoadProjectForMutation(
        SsisStudioWorkspaceState state,
        string sessionId,
        string projectKey,
        string canonicalRoot,
        string resolvedDtproj)
    {
        var fallbackName = Path.GetFileNameWithoutExtension(resolvedDtproj);
        var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
        var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);

        // Fail closed immediately on any DPAPI UserKey encrypted payload before attempting password crypto or parsing.
        IspacBuilder.EnsureNoDpapiPayload(dtprojXml, ".dtproj");

        var password = state.TryGetProjectPassword(sessionId, projectKey, out var cachedPassword) ? cachedPassword : null;

        if (dtprojDoc.Root?.Name.LocalName.Equals("Project", StringComparison.Ordinal) != true)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtproj must be <Project>.");
        }

        var project = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
        if (project.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"DPAPI UserKey project protection level '{project.ProtectionLevel}' cannot be modified without Windows DPAPI.");
        }

        var needsPassword = SsisProjectInspector.RequiresPassword(project.ProtectionLevel);
        var hasEncrypted = SsisProjectInspector.HasEncryptedXml(dtprojDoc);

        if ((needsPassword || hasEncrypted) && string.IsNullOrEmpty(password))
            throw new RequestException("SSIS_LOCKED_PROJECT", "Unlock this password-protected SSIS project before modifying its packages.");

        if (hasEncrypted && !string.IsNullOrEmpty(password) && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            provider.VerifyProjectPassword(dtprojXml, password.AsSpan());
            var decryptedXml = provider.DecryptDtprojXml(dtprojXml, password.AsSpan());
            project = SsisProjectSerializer.Parse(decryptedXml, fallbackName);
            needsPassword = SsisProjectInspector.RequiresPassword(project.ProtectionLevel);
        }

        return (project, password, needsPassword && !string.IsNullOrEmpty(password));
    }

    public static void SaveProject(
        SsisStudioWorkspaceState state,
        string canonicalRoot,
        string resolvedDtproj,
        SsisProject project,
        string? password,
        bool encryptWithPassword)
    {
        var xml = SsisProjectSerializer.Write(project);
        if (encryptWithPassword && !string.IsNullOrEmpty(password) && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            xml = provider.EncryptDtprojXml(xml, password.AsSpan(), project.ProtectionLevel);
        }
        PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedDtproj, xml);
    }

    public static string SerializePackage(
        SsisStudioWorkspaceState state,
        DtsxPackage package,
        bool cleanGitMode,
        string? password,
        bool encryptWithPassword,
        SsisProtectionLevel protectionLevel)
    {
        var xml = DtsxSerializer.Write(package, cleanGitMode ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam);
        if (encryptWithPassword && !string.IsNullOrEmpty(password))
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, password.AsSpan(), protectionLevel);
        }
        return xml;
    }

    public static (string DecryptedXml, bool WasPasswordEncrypted) ReadPackageXmlDecrypted(
        SsisStudioWorkspaceState state,
        string canonicalProjectDir,
        string packagePath,
        string? password)
    {
        var doc = SsisXml.LoadFile(canonicalProjectDir, packagePath);
        var xml = SsisXml.WriteCanonical(doc);

        // Fail closed on DPAPI UserKey payloads with SSIS_UNSUPPORTED_PROTECTION_LEVEL rather than SSIS_LOCKED_PROJECT.
        IspacBuilder.EnsureNoDpapiPayload(xml, ".dtsx");

        if (SsisProjectInspector.HasEncryptedXml(doc))
        {
            if (string.IsNullOrEmpty(password))
                throw new RequestException("SSIS_LOCKED_PROJECT", "Unlock this password-protected SSIS project before modifying encrypted packages.");
            xml = state.PasswordCrypto.DecryptPackageXml(xml, password.AsSpan());
            return (xml, true);
        }

        SsisCiphertext.RequireReadable(doc, Path.GetFileName(packagePath));
        return (xml, false);
    }

    public static SsisProtectionLevel ResolvePackageEncryptionLevel(
        SsisProject project,
        bool projectEncryptWithPassword,
        XDocument decryptedPackageDoc)
    {
        if (projectEncryptWithPassword && SsisProjectInspector.RequiresPassword(project.ProtectionLevel))
            return project.ProtectionLevel;

        var protAttr = decryptedPackageDoc.Root?.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value;
        if (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var parsed)
            && SsisProjectInspector.RequiresPassword(parsed))
        {
            return parsed;
        }

        return SsisProtectionLevel.EncryptSensitiveWithPassword;
    }

    public static string ResolveSidecarPath(string canonicalProjectDir, string relativePackagePath)
    {
        var normalized = SsisPathGuard.NormalizeRelativeSsisPath(relativePackagePath);
        return SsisPathGuard.ResolveContainedPath(canonicalProjectDir, $".varia/{normalized}.varia.json");
    }

    public static string? TryReadBoundedSidecarText(string canonicalProjectDir, string sidecarPath)
    {
        var safePath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, sidecarPath);
        var info = new FileInfo(safePath);
        if (!info.Exists) return null;
        if (info.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new RequestException("SSIS_PATH_VIOLATION", "Symlinked layout sidecar files are not allowed.");
        if (info.Length > MaxSidecarBytes)
            throw new RequestException("TOO_LARGE", "Layout sidecar file exceeds maximum allowed size.");
        return File.ReadAllText(safePath, Encoding.UTF8);
    }

    public static (string CanonicalSourceDir, string ResolvedSourcePath, string FileName) ValidateExternalSourceDtsx(string sourcePath)
    {
        SsisStudioLimits.RequireBounded(sourcePath, nameof(sourcePath), SsisStudioLimits.MaxPathChars);

        var rawSegments = sourcePath.Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        if (rawSegments.Any(static seg => seg.Equals(".git", StringComparison.OrdinalIgnoreCase)))
            throw new RequestException("SSIS_PATH_VIOLATION", "Files inside .git directories cannot be added as packages.");
        if (!sourcePath.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Only .dtsx files can be added as SSIS packages.");

        string validated;
        try
        {
            validated = SsisPathGuard.ValidateLocalRegularFilePath(sourcePath);
        }
        catch (FileNotFoundException)
        {
            throw new RequestException("NOT_FOUND", "The selected .dtsx file could not be found.");
        }
        catch (DirectoryNotFoundException)
        {
            throw new RequestException("NOT_FOUND", "The selected .dtsx file could not be found.");
        }

        var parentDir = Path.GetDirectoryName(validated)
            ?? throw new RequestException("SSIS_PATH_VIOLATION", "Could not resolve source package folder.");
        var rawFileName = Path.GetFileName(validated);
        var (_, fileName) = NormalizePackageName(rawFileName);
        var canonicalSourceDir = SsisPathGuard.CanonicalizeRoot(parentDir);
        var resolvedSource = SsisPathGuard.ResolveContainedPath(canonicalSourceDir, rawFileName);

        var info = new FileInfo(resolvedSource);
        if (!info.Exists)
            throw new RequestException("NOT_FOUND", "The selected .dtsx file could not be found.");
        if (info.Length > MaxImportDtsxBytes)
            throw new RequestException("TOO_LARGE", "The selected .dtsx file exceeds the 32 MiB size limit.");

        return (canonicalSourceDir, resolvedSource, fileName);
    }

    public static string GetRelativePackageDirectory(string relativePath)
    {
        var norm = SsisPathGuard.NormalizeRelativeSsisPath(relativePath);
        var idx = norm.LastIndexOf('/');
        return idx >= 0 ? norm[..idx] : string.Empty;
    }

    public static string CombineRelative(string dir, string fileName) =>
        string.IsNullOrEmpty(dir) ? fileName : $"{dir}/{fileName}";

    public static void MoveFileCaseSafe(string sourcePath, string destPath)
    {
        if (string.Equals(sourcePath, destPath, StringComparison.Ordinal)) return;
        if (string.Equals(sourcePath, destPath, StringComparison.OrdinalIgnoreCase))
        {
            var tempPath = $"{sourcePath}.{Guid.NewGuid():N}.tmp";
            SsisAtomicFile.MoveWithRetry(sourcePath, tempPath);
            try
            {
                SsisAtomicFile.MoveWithRetry(tempPath, destPath);
            }
            catch
            {
                if (File.Exists(tempPath) && !File.Exists(sourcePath))
                {
                    try { SsisAtomicFile.MoveWithRetry(tempPath, sourcePath); } catch { }
                }
                throw;
            }
            return;
        }
        SsisAtomicFile.MoveWithRetry(sourcePath, destPath);
    }
}

internal sealed class CreatePackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.createPackage";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioCreatePackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var (baseName, fileName) = SsisPackageCrudHelpers.NormalizePackageName(args.PackageName);
        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);
        var packagePath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, fileName);

        using var fileLock = await state.AcquireFileLocksAsync([resolvedDtproj, packagePath], token).ConfigureAwait(false);

        var (project, password, encryptWithPassword) = SsisPackageCrudHelpers.LoadProjectForMutation(
            state, args.SolutionSessionId, args.ProjectKey, canonicalRoot, resolvedDtproj);

        if (project.Packages.Count >= SsisStudioLimits.MaxPackagesPerProject)
            throw new RequestException("TOO_LARGE", $"Project cannot contain more than {SsisStudioLimits.MaxPackagesPerProject} packages.");

        if (File.Exists(packagePath) || SsisPackageCrudHelpers.HasPackageFilenameConflict(project, fileName))
        {
            throw new RequestException("ALREADY_EXISTS", $"Package '{fileName}' already exists in this project.");
        }

        var dtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var useCleanGit = args.CleanGitMode ?? Directory.Exists(Path.Combine(canonicalProjectDir, ".varia"));
        var starter = new DtsxPackage
        {
            ObjectName = baseName,
            DtsId = dtsId,
            ProtectionLevel = project.ProtectionLevel,
            PackageFormatVersion = 8,
            VersionGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
        };

        var packageXml = SsisPackageCrudHelpers.SerializePackage(
            state, starter, useCleanGit, password, encryptWithPassword, project.ProtectionLevel);
        PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, packagePath, packageXml);

        string? createdSidecarPath = null;
        try
        {
            if (useCleanGit)
            {
                var sidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, fileName);
                var sidecar = new VariaLayoutSidecar { PackageName = baseName, SchemaVersion = VariaLayoutSidecar.CurrentSchemaVersion };
                PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, sidecarPath, VariaLayoutSerializer.WriteJson(sidecar));
                createdSidecarPath = sidecarPath;
            }

            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = fileName,
                RelativePath = fileName,
                DtsId = dtsId,
                EntryPoint = project.Packages.Count == 0,
            });
            SsisPackageCrudHelpers.SaveProject(state, canonicalRoot, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            try { if (File.Exists(packagePath)) File.Delete(packagePath); } catch { }
            if (createdSidecarPath is not null)
            {
                try { if (File.Exists(createdSidecarPath)) File.Delete(createdSidecarPath); } catch { }
            }
            throw;
        }

        return new SsisStudioPackageMutationResult(fileName, fileName, dtsId);
    }
}

internal sealed class AddExistingPackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.addExistingPackage";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioAddExistingPackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var (canonicalSourceDir, resolvedSource, fileName) = SsisPackageCrudHelpers.ValidateExternalSourceDtsx(args.SourcePackagePath);
        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);

        // Determine if source is already inside canonicalProjectDir (register in-place) or outside (copy into project root).
        string targetRelativePath;
        string destPath;
        bool alreadyInsideProject = false;
        var projectDirWithSep = canonicalProjectDir.EndsWith(Path.DirectorySeparatorChar)
            ? canonicalProjectDir
            : canonicalProjectDir + Path.DirectorySeparatorChar;
        var pathComparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (resolvedSource.StartsWith(projectDirWithSep, pathComparison))
        {
            var rel = Path.GetRelativePath(canonicalProjectDir, resolvedSource);
            targetRelativePath = SsisPathGuard.NormalizeRelativeSsisPath(rel);
            destPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, targetRelativePath);
            alreadyInsideProject = true;
        }
        else
        {
            targetRelativePath = fileName;
            destPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, targetRelativePath);
        }

        using var fileLock = await state.AcquireFileLocksAsync([resolvedDtproj, destPath], token).ConfigureAwait(false);

        var (project, password, encryptWithPassword) = SsisPackageCrudHelpers.LoadProjectForMutation(
            state, args.SolutionSessionId, args.ProjectKey, canonicalRoot, resolvedDtproj);

        if (project.Packages.Count >= SsisStudioLimits.MaxPackagesPerProject)
            throw new RequestException("TOO_LARGE", $"Project cannot contain more than {SsisStudioLimits.MaxPackagesPerProject} packages.");

        var entryName = Path.GetFileName(targetRelativePath);
        if (SsisPackageCrudHelpers.HasPackageFilenameConflict(project, entryName)
            || project.Packages.Any(p =>
                SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(targetRelativePath, StringComparison.OrdinalIgnoreCase)))
        {
            throw new RequestException("ALREADY_EXISTS", $"Package '{entryName}' is already included in this project.");
        }

        if (!alreadyInsideProject && File.Exists(destPath))
            throw new RequestException("ALREADY_EXISTS", $"A file named '{fileName}' already exists in this project folder.");

        // Validate source XML using hardened SsisXml.LoadFile against the canonical source directory.
        var sourceDoc = SsisXml.LoadFile(canonicalSourceDir, resolvedSource);
        var sourceXml = SsisXml.WriteCanonical(sourceDoc);
        IspacBuilder.EnsureNoDpapiPayload(sourceXml, ".dtsx");

        string? dtsId = null;
        if (!SsisProjectInspector.HasEncryptedXml(sourceDoc))
        {
            var parsed = DtsxSerializer.Parse(sourceXml);
            dtsId = string.IsNullOrWhiteSpace(parsed.DtsId) ? null : parsed.DtsId;
        }
        else if (!string.IsNullOrEmpty(password))
        {
            try
            {
                var decryptedSource = state.PasswordCrypto.DecryptPackageXml(sourceXml, password.AsSpan());
                var parsed = DtsxSerializer.Parse(decryptedSource);
                dtsId = string.IsNullOrWhiteSpace(parsed.DtsId) ? null : parsed.DtsId;
            }
            catch (SsisCoreException)
            {
                // Preserve encrypted package bytes without failing if it uses a distinct password; assign a new manifest DTSID.
            }
        }
        dtsId ??= "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";

        var copiedFile = false;
        if (!alreadyInsideProject)
        {
            File.Copy(resolvedSource, destPath, overwrite: false);
            copiedFile = true;
        }

        try
        {
            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = entryName,
                RelativePath = targetRelativePath,
                DtsId = dtsId,
                EntryPoint = project.Packages.Count == 0,
            });
            SsisPackageCrudHelpers.SaveProject(state, canonicalRoot, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            if (copiedFile)
            {
                try { if (File.Exists(destPath)) File.Delete(destPath); } catch { }
            }
            throw;
        }

        return new SsisStudioPackageMutationResult(entryName, targetRelativePath, dtsId);
    }
}

internal sealed class RenamePackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.renamePackage";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioRenamePackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);

        var (newBaseName, newFileName) = SsisPackageCrudHelpers.NormalizePackageName(args.NewName);
        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);
        var resolvedOldPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, args.PackagePath);
        var oldRel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalProjectDir, resolvedOldPkg));
        var relDir = SsisPackageCrudHelpers.GetRelativePackageDirectory(oldRel);
        var newRel = SsisPackageCrudHelpers.CombineRelative(relDir, newFileName);
        var resolvedNewPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, newRel);

        using var fileLock = await state.AcquireFileLocksAsync([resolvedDtproj, resolvedOldPkg, resolvedNewPkg], token).ConfigureAwait(false);

        if (!File.Exists(resolvedOldPkg))
            throw new RequestException("NOT_FOUND", "The package file could not be found.");

        var (project, password, encryptWithPassword) = SsisPackageCrudHelpers.LoadProjectForMutation(
            state, args.SolutionSessionId, args.ProjectKey, canonicalRoot, resolvedDtproj);

        var entry = project.Packages.FirstOrDefault(p =>
            SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(oldRel, StringComparison.OrdinalIgnoreCase))
            ?? throw new RequestException("NOT_FOUND", "Package entry was not found in the project file.");

        var isCaseOnly = string.Equals(oldRel, newRel, StringComparison.OrdinalIgnoreCase);
        if (!isCaseOnly)
        {
            if (File.Exists(resolvedNewPkg) || SsisPackageCrudHelpers.HasPackageFilenameConflict(project, newFileName, excludeEntry: entry))
            {
                throw new RequestException("ALREADY_EXISTS", $"Package '{newFileName}' already exists in this project.");
            }
        }

        // Update DTS:ObjectName inside the package XML while preserving unknown XML & encryption.
        var (decryptedXml, wasPasswordEncrypted) = SsisPackageCrudHelpers.ReadPackageXmlDecrypted(state, canonicalProjectDir, resolvedOldPkg, password);
        var originalPkgText = File.ReadAllText(resolvedOldPkg, Encoding.UTF8);
        var pkgDoc = SsisXml.Parse(decryptedXml);
        if (pkgDoc.Root is not null)
        {
            pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "ObjectName", newBaseName);
        }
        var updatedXml = SsisXml.WriteCanonical(pkgDoc);
        if ((encryptWithPassword || wasPasswordEncrypted) && !string.IsNullOrEmpty(password))
        {
            var level = SsisPackageCrudHelpers.ResolvePackageEncryptionLevel(project, encryptWithPassword, pkgDoc);
            updatedXml = state.PasswordCrypto.EncryptPackageXml(updatedXml, password.AsSpan(), level);
        }

        var oldSidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, oldRel);
        var newSidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, newRel);
        string? originalSidecarText = SsisPackageCrudHelpers.TryReadBoundedSidecarText(canonicalProjectDir, oldSidecarPath);
        var hadSidecar = originalSidecarText is not null;

        var oldEntryName = entry.Name;
        var oldEntryRel = entry.RelativePath;
        var movedPkg = false;
        var movedSidecar = false;

        try
        {
            SsisPackageCrudHelpers.MoveFileCaseSafe(resolvedOldPkg, resolvedNewPkg);
            movedPkg = true;
            PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, resolvedNewPkg, updatedXml);

            if (hadSidecar)
            {
                var sidecarDir = Path.GetDirectoryName(newSidecarPath);
                if (!string.IsNullOrEmpty(sidecarDir)) Directory.CreateDirectory(sidecarDir);
                SsisPackageCrudHelpers.MoveFileCaseSafe(oldSidecarPath, newSidecarPath);
                movedSidecar = true;
                try
                {
                    var sidecar = VariaLayoutSerializer.ParseJson(originalSidecarText!);
                    sidecar.PackageName = newBaseName;
                    PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, newSidecarPath, VariaLayoutSerializer.WriteJson(sidecar));
                }
                catch
                {
                    // Keep moved sidecar intact if custom schema cannot be parsed.
                }
            }

            entry.Name = newFileName;
            entry.RelativePath = newRel;
            SsisPackageCrudHelpers.SaveProject(state, canonicalRoot, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            entry.Name = oldEntryName;
            entry.RelativePath = oldEntryRel;
            if (movedSidecar)
            {
                try
                {
                    SsisPackageCrudHelpers.MoveFileCaseSafe(newSidecarPath, oldSidecarPath);
                    if (originalSidecarText is not null)
                        PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, oldSidecarPath, originalSidecarText);
                }
                catch { }
            }
            if (movedPkg)
            {
                try
                {
                    SsisPackageCrudHelpers.MoveFileCaseSafe(resolvedNewPkg, resolvedOldPkg);
                    PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, resolvedOldPkg, originalPkgText);
                }
                catch { }
            }
            throw;
        }

        return new SsisStudioPackageMutationResult(newFileName, newRel, entry.DtsId);
    }
}

internal sealed class DuplicatePackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.duplicatePackage";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioDuplicatePackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);

        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);
        var resolvedSrcPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, args.PackagePath);
        var srcRel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalProjectDir, resolvedSrcPkg));
        var relDir = SsisPackageCrudHelpers.GetRelativePackageDirectory(srcRel);
        var srcBase = Path.GetFileNameWithoutExtension(srcRel);

        using var fileLock = await state.AcquireFileLocksAsync([resolvedDtproj, resolvedSrcPkg], token).ConfigureAwait(false);

        if (!File.Exists(resolvedSrcPkg))
            throw new RequestException("NOT_FOUND", "The source package file could not be found.");

        var (project, password, encryptWithPassword) = SsisPackageCrudHelpers.LoadProjectForMutation(
            state, args.SolutionSessionId, args.ProjectKey, canonicalRoot, resolvedDtproj);

        if (project.Packages.Count >= SsisStudioLimits.MaxPackagesPerProject)
            throw new RequestException("TOO_LARGE", $"Project cannot contain more than {SsisStudioLimits.MaxPackagesPerProject} packages.");

        string newBaseName;
        string newFileName;
        string newRel;
        string resolvedDestPkg;

        if (!string.IsNullOrWhiteSpace(args.NewName))
        {
            (newBaseName, newFileName) = SsisPackageCrudHelpers.NormalizePackageName(args.NewName);
            newRel = SsisPackageCrudHelpers.CombineRelative(relDir, newFileName);
            resolvedDestPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, newRel);
            if (File.Exists(resolvedDestPkg) || SsisPackageCrudHelpers.HasPackageFilenameConflict(project, newFileName))
            {
                throw new RequestException("ALREADY_EXISTS", $"Package '{newFileName}' already exists in this project.");
            }
        }
        else
        {
            var suffix = 1;
            while (true)
            {
                var suffixText = suffix == 1 ? "_Copy" : $"_Copy{suffix}";
                var maxPrefixLen = Math.Max(1, 120 - suffixText.Length);
                var prefix = (srcBase.Length > maxPrefixLen ? srcBase[..maxPrefixLen] : srcBase).TrimEnd('.', ' ');
                if (string.IsNullOrWhiteSpace(prefix)) prefix = "Package";
                var candidateBase = $"{prefix}{suffixText}";
                var candidateFile = $"{candidateBase}.dtsx";
                var candidateRel = SsisPackageCrudHelpers.CombineRelative(relDir, candidateFile);
                var candidatePath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, candidateRel);
                var exists = File.Exists(candidatePath) || SsisPackageCrudHelpers.HasPackageFilenameConflict(project, candidateFile);
                if (!exists)
                {
                    newBaseName = candidateBase;
                    newFileName = candidateFile;
                    newRel = candidateRel;
                    resolvedDestPkg = candidatePath;
                    break;
                }
                suffix++;
                if (suffix > 1000)
                    throw new RequestException("TOO_LARGE", "Could not allocate a unique copy name for this package.");
            }
        }

        var newDtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var newVersionGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var (decryptedXml, wasPasswordEncrypted) = SsisPackageCrudHelpers.ReadPackageXmlDecrypted(state, canonicalProjectDir, resolvedSrcPkg, password);
        var pkgDoc = SsisXml.Parse(decryptedXml);
        // The script editor looks beside the package, including for packages in subfolders.
        var srcSidecar = VariaLayoutSerializer.GetSidecarContainedPath(canonicalProjectDir, resolvedSrcPkg);
        var destSidecar = VariaLayoutSerializer.GetSidecarContainedPath(canonicalProjectDir, resolvedDestPkg);
        if (File.Exists(destSidecar) || Directory.Exists(destSidecar))
            throw new RequestException("ALREADY_EXISTS", $"A layout file already exists for '{newFileName}'. Choose a different package name.");
        var srcSidecarText = SsisPackageCrudHelpers.TryReadBoundedSidecarText(canonicalProjectDir, srcSidecar);
        var createdFolders = new List<string>();
        var createdPackage = false;
        string? createdSidecarPath = null;
        try
        {
            var sidecar = ExternalizedScriptStore.CopyPackageScripts(canonicalRoot, pkgDoc,
                srcSidecarText is null ? null : VariaLayoutSerializer.ParseJson(srcSidecarText),
                newBaseName, project.TargetServerVersion, createdFolders, token);
            if (pkgDoc.Root is not null)
            {
                pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "ObjectName", newBaseName);
                pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "DTSID", newDtsId);
                pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "VersionGUID", newVersionGuid);
            }
            var duplicatedXml = SsisXml.WriteCanonical(pkgDoc);
            if ((encryptWithPassword || wasPasswordEncrypted) && !string.IsNullOrEmpty(password))
            {
                var level = SsisPackageCrudHelpers.ResolvePackageEncryptionLevel(project, encryptWithPassword, pkgDoc);
                duplicatedXml = state.PasswordCrypto.EncryptPackageXml(duplicatedXml, password.AsSpan(), level);
            }
            token.ThrowIfCancellationRequested();
            PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, resolvedDestPkg, duplicatedXml);
            createdPackage = true;
            if (sidecar is not null)
            {
                sidecar.PackageName = newBaseName;
                PackageGraphMapper.WriteTextAtomic(canonicalProjectDir, destSidecar, VariaLayoutSerializer.WriteJson(sidecar));
                createdSidecarPath = destSidecar;
            }

            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = newFileName,
                RelativePath = newRel,
                DtsId = newDtsId,
                EntryPoint = false,
            });
            SsisPackageCrudHelpers.SaveProject(state, canonicalRoot, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            try { if (createdPackage && File.Exists(resolvedDestPkg)) File.Delete(resolvedDestPkg); } catch { }
            foreach (var folder in createdFolders)
            {
                try { Directory.Delete(SsisPathGuard.ResolveContainedPath(canonicalRoot, folder), recursive: true); } catch { }
            }
            if (createdSidecarPath is not null)
            {
                try { if (File.Exists(createdSidecarPath)) File.Delete(createdSidecarPath); } catch { }
            }
            throw;
        }

        return new SsisStudioPackageMutationResult(newFileName, newRel, newDtsId);
    }
}

internal sealed class DeletePackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.deletePackage";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioDeletePackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);

        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, args.PackagePath);
        var rel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalProjectDir, resolvedPkg));

        using var fileLock = await state.AcquireFileLocksAsync([resolvedDtproj, resolvedPkg], token).ConfigureAwait(false);

        var (project, password, encryptWithPassword) = SsisPackageCrudHelpers.LoadProjectForMutation(
            state, args.SolutionSessionId, args.ProjectKey, canonicalRoot, resolvedDtproj);

        var removedIdx = project.Packages.FindIndex(p =>
            SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(rel, StringComparison.OrdinalIgnoreCase));
        if (removedIdx < 0)
            throw new RequestException("NOT_FOUND", "Package entry was not found in the project file.");

        var wasEntry = project.Packages[removedIdx].EntryPoint;
        project.Packages.RemoveAt(removedIdx);
        if (wasEntry && project.Packages.Count > 0 && !project.Packages.Any(static p => p.EntryPoint))
        {
            project.Packages[0].EntryPoint = true;
        }

        SsisPackageCrudHelpers.SaveProject(state, canonicalRoot, resolvedDtproj, project, password, encryptWithPassword);

        if (File.Exists(resolvedPkg))
        {
            File.Delete(resolvedPkg);
        }
        var sidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, rel);
        if (File.Exists(sidecarPath))
        {
            try { File.Delete(sidecarPath); } catch { }
        }

        return new SsisStudioDeletePackageResult(true, rel);
    }
}

internal sealed class SetEntryPointPackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.setEntryPointPackage";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSetEntryPointPackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, nameof(args.PackagePath), SsisStudioLimits.MaxPathChars);

        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, args.PackagePath);
        var rel = SsisPathGuard.NormalizeRelativeSsisPath(Path.GetRelativePath(canonicalProjectDir, resolvedPkg));

        using var fileLock = await state.AcquireFileLocksAsync([resolvedDtproj], token).ConfigureAwait(false);

        var (project, password, encryptWithPassword) = SsisPackageCrudHelpers.LoadProjectForMutation(
            state, args.SolutionSessionId, args.ProjectKey, canonicalRoot, resolvedDtproj);

        var matched = false;
        foreach (var pkg in project.Packages)
        {
            var isTarget = SsisPathGuard.NormalizeRelativeSsisPath(pkg.RelativePath).Equals(rel, StringComparison.OrdinalIgnoreCase);
            pkg.EntryPoint = isTarget;
            if (isTarget) matched = true;
        }
        if (!matched)
            throw new RequestException("NOT_FOUND", "Package entry was not found in the project file.");

        SsisPackageCrudHelpers.SaveProject(state, canonicalRoot, resolvedDtproj, project, password, encryptWithPassword);
        return new SsisStudioSetEntryPointResult(true, rel);
    }
}
