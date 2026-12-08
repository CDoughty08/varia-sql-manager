using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

namespace Varia.Backend.SsisStudio;

internal static class SsisPackageCrudHelpers
{
    private const long MaxImportDtsxBytes = 32L * 1024 * 1024;
    private static readonly Regex InvalidNameChars = new(@"[\\/:*?""<>|\u0000-\u001f]", RegexOptions.Compiled);
    private static readonly Regex ReservedWindowsName = new(@"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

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
        var project = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
        var needsPassword = SsisProjectInspector.RequiresPassword(project.ProtectionLevel);
        var password = state.TryGetProjectPassword(sessionId, projectKey, out var cachedPassword) ? cachedPassword : null;
        var hasEncrypted = HasEncryptedXml(dtprojDoc);

        if (needsPassword && string.IsNullOrEmpty(password))
            throw new RequestException("SSIS_LOCKED_PROJECT", "Unlock this password-protected SSIS project before modifying its packages.");

        if (hasEncrypted && !string.IsNullOrEmpty(password) && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            var decryptedXml = provider.DecryptDtprojXml(dtprojXml, password.AsSpan());
            project = SsisProjectSerializer.Parse(decryptedXml, fallbackName);
        }

        return (project, password, needsPassword && !string.IsNullOrEmpty(password));
    }

    public static void SaveProject(
        SsisStudioWorkspaceState state,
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
        File.WriteAllText(resolvedDtproj, xml, Utf8NoBom);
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

    public static string ReadPackageXmlDecrypted(
        SsisStudioWorkspaceState state,
        string canonicalProjectDir,
        string packagePath,
        string? password)
    {
        var doc = SsisXml.LoadFile(canonicalProjectDir, packagePath);
        var xml = SsisXml.WriteCanonical(doc);
        if (HasEncryptedXml(doc))
        {
            if (string.IsNullOrEmpty(password))
                throw new RequestException("SSIS_LOCKED_PROJECT", "Unlock this password-protected SSIS project before modifying encrypted packages.");
            xml = state.PasswordCrypto.DecryptPackageXml(xml, password.AsSpan());
        }
        return xml;
    }

    public static string ResolveSidecarPath(string canonicalProjectDir, string relativePackagePath)
    {
        var normalized = SsisPathGuard.NormalizeRelativeSsisPath(relativePackagePath);
        return SsisPathGuard.ResolveContainedPath(canonicalProjectDir, $".varia/{normalized}.varia.json");
    }

    public static bool HasEncryptedXml(XDocument doc) =>
        doc.Descendants().Any(static el =>
            el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
            || el.Attributes().Any(static a => a.Name.LocalName.Equals("Encrypted", StringComparison.OrdinalIgnoreCase) && a.Value == "1"));

    public static string ValidateExternalSourceDtsx(string sourcePath)
    {
        SsisStudioLimits.RequireBounded(sourcePath, nameof(sourcePath), SsisStudioLimits.MaxPathChars);
        if (sourcePath.StartsWith(@"\\", StringComparison.Ordinal) || sourcePath.StartsWith("//", StringComparison.Ordinal))
            throw new RequestException("SSIS_PATH_VIOLATION", "Network UNC paths are not supported for adding packages.");
        if (!Path.IsPathFullyQualified(sourcePath))
            throw new RequestException("INVALID_PARAMS", "Source package path must be an absolute file path.");
        if (!sourcePath.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Only .dtsx files can be added as SSIS packages.");
        var info = new FileInfo(sourcePath);
        if (!info.Exists)
            throw new RequestException("NOT_FOUND", "The selected .dtsx file could not be found.");
        if (info.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new RequestException("SSIS_PATH_VIOLATION", "Symlinks and reparse points cannot be added as packages.");
        if (info.Length > MaxImportDtsxBytes)
            throw new RequestException("TOO_LARGE", "The selected .dtsx file exceeds the 32 MiB size limit.");
        var full = Path.GetFullPath(sourcePath);
        var resolvedTarget = info.ResolveLinkTarget(returnFinalTarget: true);
        if (resolvedTarget is not null && !string.Equals(Path.GetFullPath(resolvedTarget.FullName), full, StringComparison.OrdinalIgnoreCase))
            throw new RequestException("SSIS_PATH_VIOLATION", "Symlinked package sources are not allowed.");
        return full;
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
            File.Move(sourcePath, tempPath);
            try
            {
                File.Move(tempPath, destPath);
            }
            catch
            {
                if (File.Exists(tempPath) && !File.Exists(sourcePath))
                {
                    try { File.Move(tempPath, sourcePath); } catch { }
                }
                throw;
            }
            return;
        }
        File.Move(sourcePath, destPath);
    }

    public static void WriteUtf8NoBom(string path, string content) =>
        File.WriteAllText(path, content, Utf8NoBom);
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

        if (File.Exists(packagePath) || project.Packages.Any(p =>
            SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(fileName, StringComparison.OrdinalIgnoreCase)
            || p.Name.Equals(fileName, StringComparison.OrdinalIgnoreCase)))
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
        SsisPackageCrudHelpers.WriteUtf8NoBom(packagePath, packageXml);

        try
        {
            if (useCleanGit)
            {
                var sidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, fileName);
                var sidecarDir = Path.GetDirectoryName(sidecarPath);
                if (!string.IsNullOrEmpty(sidecarDir)) Directory.CreateDirectory(sidecarDir);
                var sidecar = new VariaLayoutSidecar { PackageName = baseName, SchemaVersion = VariaLayoutSidecar.CurrentSchemaVersion };
                SsisPackageCrudHelpers.WriteUtf8NoBom(sidecarPath, VariaLayoutSerializer.WriteJson(sidecar));
            }

            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = fileName,
                RelativePath = fileName,
                DtsId = dtsId,
                EntryPoint = project.Packages.Count == 0,
            });
            SsisPackageCrudHelpers.SaveProject(state, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            try { if (File.Exists(packagePath)) File.Delete(packagePath); } catch { }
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

        var safeSource = SsisPackageCrudHelpers.ValidateExternalSourceDtsx(args.SourcePackagePath);
        var (_, fileName) = SsisPackageCrudHelpers.NormalizePackageName(Path.GetFileName(safeSource));
        var (canonicalRoot, resolvedDtproj, canonicalProjectDir) = SsisPackageCrudHelpers.ResolveProjectPaths(args.RootPath, args.ProjectPath);

        // Determine if source is already inside canonicalProjectDir (register in-place) or outside (copy into project root).
        string targetRelativePath;
        string destPath;
        bool alreadyInsideProject = false;
        var projectDirWithSep = canonicalProjectDir.EndsWith(Path.DirectorySeparatorChar)
            ? canonicalProjectDir
            : canonicalProjectDir + Path.DirectorySeparatorChar;
        if (safeSource.StartsWith(projectDirWithSep, StringComparison.OrdinalIgnoreCase))
        {
            var rel = Path.GetRelativePath(canonicalProjectDir, safeSource);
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

        if (project.Packages.Any(p =>
            SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(targetRelativePath, StringComparison.OrdinalIgnoreCase)))
        {
            throw new RequestException("ALREADY_EXISTS", $"Package '{targetRelativePath}' is already included in this project.");
        }

        if (!alreadyInsideProject && File.Exists(destPath))
            throw new RequestException("ALREADY_EXISTS", $"A file named '{fileName}' already exists in this project folder.");

        // Validate source XML using hardened SsisXml.LoadFile against source directory.
        var sourceDir = Path.GetDirectoryName(safeSource)
            ?? throw new RequestException("INVALID_PARAMS", "Could not resolve source package folder.");
        var canonicalSourceDir = SsisPathGuard.CanonicalizeRoot(sourceDir);
        var sourceDoc = SsisXml.LoadFile(canonicalSourceDir, safeSource);
        var sourceXml = SsisXml.WriteCanonical(sourceDoc);

        string? dtsId = null;
        if (!SsisPackageCrudHelpers.HasEncryptedXml(sourceDoc))
        {
            var parsed = DtsxSerializer.Parse(sourceXml);
            dtsId = string.IsNullOrWhiteSpace(parsed.DtsId) ? null : parsed.DtsId;
        }
        dtsId ??= "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";

        var copiedFile = false;
        if (!alreadyInsideProject)
        {
            File.Copy(safeSource, destPath, overwrite: false);
            copiedFile = true;
        }

        try
        {
            var entryName = Path.GetFileName(targetRelativePath);
            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = entryName,
                RelativePath = targetRelativePath,
                DtsId = dtsId,
                EntryPoint = project.Packages.Count == 0,
            });
            SsisPackageCrudHelpers.SaveProject(state, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            if (copiedFile)
            {
                try { if (File.Exists(destPath)) File.Delete(destPath); } catch { }
            }
            throw;
        }

        return new SsisStudioPackageMutationResult(Path.GetFileName(targetRelativePath), targetRelativePath, dtsId);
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
            if (File.Exists(resolvedNewPkg) || project.Packages.Any(p =>
                !ReferenceEquals(p, entry)
                && SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(newRel, StringComparison.OrdinalIgnoreCase)))
            {
                throw new RequestException("ALREADY_EXISTS", $"Package '{newFileName}' already exists in this project.");
            }
        }

        // Update DTS:ObjectName inside the package XML while preserving unknown XML & encryption.
        var decryptedXml = SsisPackageCrudHelpers.ReadPackageXmlDecrypted(state, canonicalProjectDir, resolvedOldPkg, password);
        var pkgDoc = SsisXml.Parse(decryptedXml);
        if (pkgDoc.Root is not null)
        {
            pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "ObjectName", newBaseName);
        }
        var updatedXml = SsisXml.WriteCanonical(pkgDoc);
        if (encryptWithPassword && !string.IsNullOrEmpty(password))
        {
            updatedXml = state.PasswordCrypto.EncryptPackageXml(updatedXml, password.AsSpan(), project.ProtectionLevel);
        }

        var oldSidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, oldRel);
        var newSidecarPath = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, newRel);

        SsisPackageCrudHelpers.MoveFileCaseSafe(resolvedOldPkg, resolvedNewPkg);
        SsisPackageCrudHelpers.WriteUtf8NoBom(resolvedNewPkg, updatedXml);

        if (File.Exists(oldSidecarPath))
        {
            var sidecarDir = Path.GetDirectoryName(newSidecarPath);
            if (!string.IsNullOrEmpty(sidecarDir)) Directory.CreateDirectory(sidecarDir);
            SsisPackageCrudHelpers.MoveFileCaseSafe(oldSidecarPath, newSidecarPath);
            try
            {
                var sidecar = VariaLayoutSerializer.ParseJson(File.ReadAllText(newSidecarPath, Encoding.UTF8));
                sidecar.PackageName = newBaseName;
                SsisPackageCrudHelpers.WriteUtf8NoBom(newSidecarPath, VariaLayoutSerializer.WriteJson(sidecar));
            }
            catch
            {
                // Keep moved sidecar intact if custom schema cannot be parsed.
            }
        }

        entry.Name = newFileName;
        entry.RelativePath = newRel;
        SsisPackageCrudHelpers.SaveProject(state, resolvedDtproj, project, password, encryptWithPassword);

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
            if (File.Exists(resolvedDestPkg) || project.Packages.Any(p =>
                SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(newRel, StringComparison.OrdinalIgnoreCase)))
            {
                throw new RequestException("ALREADY_EXISTS", $"Package '{newFileName}' already exists in this project.");
            }
        }
        else
        {
            var suffix = 1;
            while (true)
            {
                var candidateBase = suffix == 1 ? $"{srcBase}_Copy" : $"{srcBase}_Copy{suffix}";
                if (candidateBase.Length > 120) candidateBase = candidateBase[..120];
                var candidateFile = $"{candidateBase}.dtsx";
                var candidateRel = SsisPackageCrudHelpers.CombineRelative(relDir, candidateFile);
                var candidatePath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, candidateRel);
                var exists = File.Exists(candidatePath) || project.Packages.Any(p =>
                    SsisPathGuard.NormalizeRelativeSsisPath(p.RelativePath).Equals(candidateRel, StringComparison.OrdinalIgnoreCase));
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
        var decryptedXml = SsisPackageCrudHelpers.ReadPackageXmlDecrypted(state, canonicalProjectDir, resolvedSrcPkg, password);
        var pkgDoc = SsisXml.Parse(decryptedXml);
        if (pkgDoc.Root is not null)
        {
            pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "ObjectName", newBaseName);
            pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "DTSID", newDtsId);
            pkgDoc.Root.SetAttributeValue(SsisNamespaces.Dts + "VersionGUID", newVersionGuid);
        }
        var duplicatedXml = SsisXml.WriteCanonical(pkgDoc);
        if (encryptWithPassword && !string.IsNullOrEmpty(password))
        {
            duplicatedXml = state.PasswordCrypto.EncryptPackageXml(duplicatedXml, password.AsSpan(), project.ProtectionLevel);
        }

        SsisPackageCrudHelpers.WriteUtf8NoBom(resolvedDestPkg, duplicatedXml);
        try
        {
            var srcSidecar = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, srcRel);
            if (File.Exists(srcSidecar))
            {
                var destSidecar = SsisPackageCrudHelpers.ResolveSidecarPath(canonicalProjectDir, newRel);
                var sidecarDir = Path.GetDirectoryName(destSidecar);
                if (!string.IsNullOrEmpty(sidecarDir)) Directory.CreateDirectory(sidecarDir);
                var sidecar = VariaLayoutSerializer.ParseJson(File.ReadAllText(srcSidecar, Encoding.UTF8));
                sidecar.PackageName = newBaseName;
                SsisPackageCrudHelpers.WriteUtf8NoBom(destSidecar, VariaLayoutSerializer.WriteJson(sidecar));
            }

            project.Packages.Add(new SsisProjectPackageEntry
            {
                Name = newFileName,
                RelativePath = newRel,
                DtsId = newDtsId,
                EntryPoint = false,
            });
            SsisPackageCrudHelpers.SaveProject(state, resolvedDtproj, project, password, encryptWithPassword);
        }
        catch
        {
            try { if (File.Exists(resolvedDestPkg)) File.Delete(resolvedDestPkg); } catch { }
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

        SsisPackageCrudHelpers.SaveProject(state, resolvedDtproj, project, password, encryptWithPassword);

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

        SsisPackageCrudHelpers.SaveProject(state, resolvedDtproj, project, password, encryptWithPassword);
        return new SsisStudioSetEntryPointResult(true, rel);
    }
}
