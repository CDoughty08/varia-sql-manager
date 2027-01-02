using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

namespace Varia.Backend.SsisStudio;

internal sealed record SsisPreparedMemberCascade(
    List<(string Path, string Xml)> Writes,
    int PackageCount,
    int ConnectionCount);

/// <summary>
/// Shared H-36 atomic multi-file locking, two-phase prepare-all-before-write protection-level cascade,
/// and byte-level rollback helper used by both <see cref="SaveProjectParamsHandler"/> and
/// <see cref="SaveProjectPropertiesHandler"/>.
/// </summary>
internal static class SsisProjectProtectionCascade
{
    internal static readonly StringComparer PathComparer =
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparer.OrdinalIgnoreCase
            : StringComparer.Ordinal;

    public static IEnumerable<string> EnumerateProjectMemberLockPaths(SsisProject project, string canonicalProjectDir)
    {
        foreach (var pkgEntry in project.Packages.Take(SsisStudioLimits.MaxPackagesPerProject))
        {
            var pkgRel = SsisPathGuard.NormalizeRelativeSsisPath(pkgEntry.RelativePath);
            yield return SsisPathGuard.ResolveContainedPath(canonicalProjectDir, pkgRel);
        }
        foreach (var connEntry in project.ConnectionManagers.Take(SsisStudioLimits.MaxConnectionsPerProject))
        {
            var connRel = SsisPathGuard.NormalizeRelativeSsisPath(connEntry.RelativePath);
            yield return SsisPathGuard.ResolveContainedPath(canonicalProjectDir, connRel);
        }
    }

    public static void CollectProjectMemberLockPaths(SsisProject project, string canonicalProjectDir, List<string?> destination)
    {
        foreach (var path in EnumerateProjectMemberLockPaths(project, canonicalProjectDir))
        {
            destination.Add(path);
        }
    }

    /// <summary>
    /// Acquires deadlock-free sorted multi-file locks for `.dtproj` (plus `Project.params` and all member
    /// `.dtsx` / `.conmgr` files when <paramref name="includeMembers"/> is true), re-expanding once if a
    /// concurrent edit added a member between peek and lock acquisition.
    /// </summary>
    public static async Task<(
        IDisposable LockLease,
        SsisProject Project,
        string CanonicalProjectDir,
        string? CachedPassword,
        bool NeedsPassword,
        bool Locked)> AcquireProjectWriteLocksAsync(
        SsisStudioWorkspaceState state,
        string sessionId,
        string rootPath,
        string projectPath,
        string projectKey,
        string resolvedDtproj,
        string preProjectDir,
        string? paramsPath,
        bool includeMembers,
        CancellationToken token,
        IEnumerable<string?>? additionalPaths = null)
    {
        var lockTargets = new List<string?> { resolvedDtproj };
        if (!string.IsNullOrWhiteSpace(paramsPath)) lockTargets.Add(paramsPath);
        if (additionalPaths is not null) lockTargets.AddRange(additionalPaths);

        if (includeMembers)
        {
            using (await state.AcquireFileLockAsync(resolvedDtproj, token).ConfigureAwait(false))
            {
                var (peekProject, _, _, _, peekLocked) = SsisStudioExpressionHelpers.LoadProjectContext(
                    state, sessionId, rootPath, projectPath, projectKey);
                if (!peekLocked)
                {
                    CollectProjectMemberLockPaths(peekProject, preProjectDir, lockTargets);
                }
            }
        }

        IDisposable fileLock = await state.AcquireFileLocksAsync(lockTargets, token).ConfigureAwait(false);
        try
        {
            var (project, canonicalProjectDir, password, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
                state, sessionId, rootPath, projectPath, projectKey);

            if (!locked && includeMembers)
            {
                var currentSet = new HashSet<string>(
                    lockTargets.Where(static p => !string.IsNullOrWhiteSpace(p))!,
                    PathComparer);
                var updatedTargets = new List<string?>(lockTargets);
                var expanded = false;
                foreach (var memberPath in EnumerateProjectMemberLockPaths(project, canonicalProjectDir))
                {
                    if (currentSet.Add(memberPath))
                    {
                        updatedTargets.Add(memberPath);
                        expanded = true;
                    }
                }
                if (expanded)
                {
                    fileLock.Dispose();
                    fileLock = await state.AcquireFileLocksAsync(updatedTargets, token).ConfigureAwait(false);
                    (project, canonicalProjectDir, password, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
                        state, sessionId, rootPath, projectPath, projectKey);
                    if (!locked && EnumerateProjectMemberLockPaths(project, canonicalProjectDir).Any(path => !currentSet.Contains(path)))
                        throw new RequestException("INVALID_PARAMS", "Project membership changed during the save. Try again.");
                }
            }

            return (fileLock, project, canonicalProjectDir, password, needsPassword, locked);
        }
        catch
        {
            fileLock.Dispose();
            throw;
        }
    }

    /// <summary>
    /// A manifest that is still ciphertext names no packages or connection managers, so a new protection level would reach none of them.
    /// </summary>
    public static void RequireReadableManifest(SsisProject project, string resolvedDtproj)
    {
        if (project.EncryptedSsisProjectElement is not null) throw SsisCiphertext.Unreadable($"The project file {Path.GetFileName(resolvedDtproj)}");
    }

    /// <summary>
    /// Validates and prepares all member `.dtsx` and `.conmgr` XML payloads in memory before anything is
    /// written to disk, failing closed on DPAPI UserKey encrypted files or missing encryption keys.
    /// </summary>
    public static SsisPreparedMemberCascade PrepareMemberProtectionWrites(
        SsisStudioWorkspaceState state,
        SsisProject project,
        string canonicalProjectDir,
        SsisProtectionLevel nextProtectionLevel,
        string? readPassword,
        string? writePassword,
        SsisStudioSaveProjectPropertiesArgs? request = null)
    {
        var nextNeedsPassword = SsisProjectInspector.RequiresPassword(nextProtectionLevel);
        var stripSensitive = nextProtectionLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage;
        var prepared = new List<(string Path, string Xml)>();
        var packageCount = 0;
        var connectionCount = 0;
        var passwordsToRemove = new List<string>();

        void PrepareConnection(ConnectionManagerDocument doc, string path, bool package)
        {
            if (stripSensitive)
                passwordsToRemove.AddRange(SsisConnectionSecretHelper.PasswordsOnDisk(path, [doc]));
            if (!nextNeedsPassword || request?.IncludeSessionPasswords != true) return;
            var key = !string.IsNullOrWhiteSpace(doc.DtsId) ? doc.DtsId : package ? doc.ObjectName : path;
            var owner = SsisConnectionSecretHelper.SecretSlotOwnerId(package ? "package" : "project", key, package ? path : null);
            if (state.TryGetSecret(request.SolutionSessionId, request.ProjectKey, "connectionPassword", owner, "Password", out var staged)
                && !string.IsNullOrEmpty(staged))
            {
                // Keep other inline credentials (such as ProxyPassword) for the encryption
                // provider. Put Password first so a malformed trailing value cannot hide it.
                static bool IsPassword(string key) =>
                    key.Equals("Password", StringComparison.OrdinalIgnoreCase) || key.Equals("Pwd", StringComparison.OrdinalIgnoreCase);
                var others = ConnectionStringSanitizer.SplitSegments(doc.ConnectionString ?? string.Empty)
                    .Where(entry => !ConnectionStringSanitizer.TryParseSegment(entry, out var name, out _, out _)
                        || !IsPassword(name));
                doc.ConnectionString = SsisConnectionSecretHelper.MergePassword(string.Empty, staged) + string.Join(';', others);
                // The provider processes XML attributes last. A stale attribute would replace the new password.
                doc.RawObjectData?.Element(SsisNamespaces.Dts + "ConnectionManager")?.Attributes()
                    .Where(attr => !attr.IsNamespaceDeclaration && IsPassword(attr.Name.LocalName)).Remove();
            }
        }

        foreach (var pkgEntry in project.Packages.Take(SsisStudioLimits.MaxPackagesPerProject))
        {
            var pkgRel = SsisPathGuard.NormalizeRelativeSsisPath(pkgEntry.RelativePath);
            var resolvedPkgPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, pkgRel);
            if (!File.Exists(resolvedPkgPath)) continue;

            // Fail closed on UserKey DPAPI encrypted payloads before attempting password decryption.
            var rawPkgDoc = SsisXml.LoadFile(canonicalProjectDir, resolvedPkgPath);
            if (SsisProjectInspector.HasEncryptedXml(rawPkgDoc))
            {
                var rawProt = rawPkgDoc.Root?.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value;
                if (SsisEnumParsing.TryParseProtectionLevel(rawProt, out var parsedProt)
                    && parsedProt is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
                {
                    throw new SsisCoreException(
                        SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                        $"Package '{pkgRel}' contains DPAPI UserKey encrypted payloads and cannot be migrated automatically.");
                }
            }

            var pkg = SsisStudioExpressionHelpers.LoadPackage(state, canonicalProjectDir, resolvedPkgPath, readPassword);
            if (pkg.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey
                && SsisProjectInspector.HasEncryptedXml(rawPkgDoc))
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"Package '{pkgRel}' contains DPAPI UserKey encrypted payloads and cannot be migrated automatically.");
            }

            pkg.ProtectionLevel = nextProtectionLevel;
            foreach (var connection in pkg.ConnectionManagers) PrepareConnection(connection, pkgRel, package: true);
            var pkgSaveMode = pkg.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit;
            var pkgXml = DtsxSerializer.Write(pkg, pkgSaveMode, stripSensitive: stripSensitive);
            if (nextNeedsPassword)
            {
                if (string.IsNullOrEmpty(writePassword))
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project password is required to encrypt packages.");
                pkgXml = state.PasswordCrypto.EncryptPackageXml(pkgXml, writePassword.AsSpan(), nextProtectionLevel);
            }
            prepared.Add((resolvedPkgPath, pkgXml));
            packageCount++;
        }

        foreach (var connEntry in project.ConnectionManagers.Take(SsisStudioLimits.MaxConnectionsPerProject))
        {
            var connRel = SsisPathGuard.NormalizeRelativeSsisPath(connEntry.RelativePath);
            var resolvedConnPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, connRel);
            if (!File.Exists(resolvedConnPath)) continue;

            var rawConnDoc = SsisXml.LoadFile(canonicalProjectDir, resolvedConnPath);
            if (SsisProjectInspector.HasEncryptedXml(rawConnDoc)
                && project.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"Connection manager '{connRel}' contains DPAPI UserKey encrypted payloads and cannot be migrated automatically.");
            }

            var conmgrDoc = SsisConnectionProjectIo.LoadConmgr(state, canonicalProjectDir, connRel, readPassword);
            PrepareConnection(conmgrDoc, connRel, package: false);
            if (stripSensitive)
            {
                SsisConnectionSecretHelper.StripSensitiveRawObjectData(conmgrDoc);
            }
            var conmgrXml = ConnectionManagerSerializer.Write(conmgrDoc, stripSensitive: stripSensitive);
            if (nextNeedsPassword)
            {
                if (string.IsNullOrEmpty(writePassword))
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project password is required to encrypt connection managers.");
                if (state.PasswordCrypto is not SsisPasswordCryptoProvider conmgrProvider)
                    throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, "Password encryption provider is unavailable; refusing to write unencrypted .conmgr.");
                conmgrXml = conmgrProvider.EncryptConnectionManagerXml(conmgrXml, writePassword.AsSpan(), nextProtectionLevel);
            }
            prepared.Add((resolvedConnPath, conmgrXml));
            connectionCount++;
        }

        SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(passwordsToRemove, request?.ConfirmedPasswordRemoval);
        return new SsisPreparedMemberCascade(prepared, packageCount, connectionCount);
    }

    /// <summary>
    /// Snapshots original file bytes before writing so any mid-migration I/O failure rolls back cleanly
    /// instead of leaving the project half-migrated.
    /// </summary>
    public static void ExecuteAtomicWritePlan(
        IReadOnlyList<(string Path, string Xml)> writePlan,
        Action<string, string>? writeFile = null)
    {
        var writer = writeFile ?? (static (path, xml) => SsisAtomicFile.WriteUtf8Atomic(path, xml));
        var backups = new List<(string Path, byte[]? OriginalBytes)>(writePlan.Count);
        foreach (var (targetPath, _) in writePlan)
        {
            backups.Add((targetPath, File.Exists(targetPath) ? File.ReadAllBytes(targetPath) : null));
        }

        var writtenCount = 0;
        try
        {
            foreach (var (targetPath, targetXml) in writePlan)
            {
                writer(targetPath, targetXml);
                writtenCount++;
            }
        }
        catch
        {
            for (var i = writtenCount - 1; i >= 0; i--)
            {
                var (rollbackPath, originalBytes) = backups[i];
                try
                {
                    if (originalBytes is not null)
                    {
                        SsisAtomicFile.WriteBytesAtomic(rollbackPath, originalBytes);
                    }
                    else if (File.Exists(rollbackPath))
                    {
                        File.Delete(rollbackPath);
                    }
                }
                catch
                {
                    // Best-effort rollback of already-written files.
                }
            }
            throw;
        }
    }
}

internal static class SsisProjectPropertiesMapper
{
    private static readonly HashSet<string> ManagedPropertyKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Name",
        "ProtectionLevel",
        "Description",
        "TargetServerVersion",
    };

    public static string TargetServerVersionCode(SsisTargetServerVersion version) => version switch
    {
        SsisTargetServerVersion.SqlServer2019 => "150",
        SsisTargetServerVersion.SqlServer2022 => "160",
        SsisTargetServerVersion.SqlServer2025 => "170",
        _ => "160",
    };

    private static readonly HashSet<string> KnownManifestPropertyKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "ID",
        "FormatVersion",
        "VersionMajor",
        "VersionMinor",
        "VersionBuild",
        "VersionComments",
        "CreationDate",
        "CreatorName",
        "CreatorComputerName",
        "LocaleID",
    };

    public static bool IsSensitiveProjectPropertyKey(string key)
    {
        if (string.IsNullOrWhiteSpace(key)) return false;
        var k = key.Trim();
        return k.Equals("Password", StringComparison.OrdinalIgnoreCase)
            || k.Equals("PasswordVerifier", StringComparison.OrdinalIgnoreCase)
            || k.Equals("Salt", StringComparison.OrdinalIgnoreCase)
            || k.Equals("IV", StringComparison.OrdinalIgnoreCase)
            || k.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
            || k.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
            || k.Equals("CipherValue", StringComparison.OrdinalIgnoreCase)
            || k.Contains("Password", StringComparison.OrdinalIgnoreCase)
            || k.Contains("Secret", StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsManagedProjectPropertyKey(string key) => ManagedPropertyKeys.Contains(key.Trim());

    public static bool IsManifestProjectPropertyKey(string key) => KnownManifestPropertyKeys.Contains(key.Trim());

    public static SsisStudioProjectPropertiesDto ToDto(
        SsisProject project,
        string projectKey,
        bool needsPassword,
        bool locked)
    {
        var configs = project.Configurations.Count > 0
            ? project.Configurations
                .Select(c => new SsisStudioProjectConfigurationDto(
                    c.Name,
                    c.TargetServerVersion.ToDtprojString(),
                    c.ProtectionLevel.ToString()))
                .ToList()
            : [new SsisStudioProjectConfigurationDto(
                string.IsNullOrWhiteSpace(project.ActiveConfiguration) ? "Development" : project.ActiveConfiguration,
                project.TargetServerVersion.ToDtprojString(),
                project.ProtectionLevel.ToString())];

        var filteredProps = new Dictionary<string, string>(StringComparer.Ordinal);
        var manifestProps = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in project.Properties.OrderBy(static pair => pair.Key, StringComparer.Ordinal))
        {
            if (IsManagedProjectPropertyKey(key) || IsSensitiveProjectPropertyKey(key)) continue;
            if (IsManifestProjectPropertyKey(key))
            {
                manifestProps[key] = value;
                continue;
            }
            filteredProps[key] = value;
        }

        project.Properties.TryGetValue("Description", out var description);

        return new SsisStudioProjectPropertiesDto(
            ProjectKey: projectKey,
            Name: project.Name,
            ProjectGuid: project.ProjectGuid,
            ProductVersion: project.ProductVersion,
            SchemaVersion: project.SchemaVersion,
            Description: description ?? string.Empty,
            DeploymentModel: project.DeploymentModel.ToString(),
            TargetServerVersion: project.TargetServerVersion.ToDtprojString(),
            ActiveConfiguration: string.IsNullOrWhiteSpace(project.ActiveConfiguration) ? configs[0].Name : project.ActiveConfiguration,
            Configurations: configs,
            ProtectionLevel: project.ProtectionLevel.ToString(),
            RequiresPassword: needsPassword,
            Locked: locked,
            PackageCount: project.Packages.Count,
            ConnectionCount: project.ConnectionManagers.Count,
            Properties: filteredProps,
            ManifestProperties: manifestProps);
    }
}

internal sealed class GetProjectPropertiesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.getProjectProperties";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioGetProjectPropertiesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

        var (project, _, _, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
            state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);

        var dto = SsisProjectPropertiesMapper.ToDto(project, args.ProjectKey, needsPassword, locked);
        return Task.FromResult<object>(dto);
    }
}

internal sealed class SaveProjectPropertiesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.saveProjectProperties";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSaveProjectPropertiesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        if (args.Description is not null)
            SsisStudioLimits.RequireBounded(args.Description, "description", SsisGraphLimits.MaxDescriptionChars, allowEmpty: true);
        if (args.ActiveConfiguration is not null)
            SsisStudioLimits.RequireBounded(args.ActiveConfiguration, "activeConfiguration", SsisStudioLimits.MaxNameChars);
        if (args.Password is not null)
            SsisStudioLimits.RequireBounded(args.Password, "password", SsisStudioLimits.MaxPasswordChars, allowEmpty: true);

        SsisDeploymentModel? parsedDeploymentModel = null;
        if (args.DeploymentModel is not null)
        {
            if (!SsisEnumParsing.TryParseDeploymentModel(args.DeploymentModel, out var dm))
                throw new RequestException("INVALID_PARAMS", $"Unsupported deploymentModel '{args.DeploymentModel}'.");
            parsedDeploymentModel = dm;
        }

        SsisTargetServerVersion? parsedTargetVersion = null;
        if (args.TargetServerVersion is not null)
        {
            if (!SsisEnumParsing.TryParseTargetServerVersion(args.TargetServerVersion, out var tsv))
                throw new RequestException("INVALID_PARAMS", $"Unsupported targetServerVersion '{args.TargetServerVersion}'.");
            parsedTargetVersion = tsv;
        }

        SsisProtectionLevel? requestedProtectionLevel = null;
        if (!string.IsNullOrWhiteSpace(args.ProtectionLevel))
        {
            if (!SsisEnumParsing.TryParseProtectionLevel(args.ProtectionLevel, out var pl))
                throw new RequestException("INVALID_PARAMS", $"Unsupported protectionLevel '{args.ProtectionLevel}'.");
            requestedProtectionLevel = pl;
        }

        if (args.Properties is not null)
        {
            if (args.Properties.Count > SsisGraphLimits.MaxAttributes)
                throw new RequestException("INVALID_PARAMS", $"properties exceeds maximum count of {SsisGraphLimits.MaxAttributes}.");
            foreach (var (key, value) in args.Properties)
            {
                SsisStudioLimits.RequireBounded(key, "properties key", SsisGraphLimits.MaxAttributeKeyChars);
                SsisStudioLimits.RequireBounded(value, "properties value", SsisGraphLimits.MaxAttributeValueChars, allowEmpty: true);
                if (SsisProjectPropertiesMapper.IsSensitiveProjectPropertyKey(key))
                    throw new RequestException("INVALID_PARAMS", $"Sensitive project property '{key}' cannot be edited through saveProjectProperties.");
                if (SsisProjectPropertiesMapper.IsManifestProjectPropertyKey(key))
                    throw new RequestException("INVALID_PARAMS", $"Standard manifest property '{key}' is read-only and cannot be edited through saveProjectProperties.");
            }
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");
        var preProjectDir = SsisPathGuard.CanonicalizeRoot(Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved."));
        var paramsPath = SsisPathGuard.ResolveContainedPath(preProjectDir, "Project.params");

        var mayCascade = args.CascadeProtectionLevel == true
            && (requestedProtectionLevel.HasValue || !string.IsNullOrEmpty(args.Password));
        var (fileLock, project, canonicalProjectDir, cachedPassword, oldNeedsPassword, locked) =
            await SsisProjectProtectionCascade.AcquireProjectWriteLocksAsync(
                state,
                args.SolutionSessionId,
                args.RootPath,
                args.ProjectPath,
                args.ProjectKey,
                resolvedDtproj,
                preProjectDir,
                paramsPath: mayCascade ? paramsPath : null,
                includeMembers: mayCascade,
                token).ConfigureAwait(false);

        using (fileLock)
        {
            if (locked)
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Project is locked. Unlock the project before saving project properties.");

            // Fail closed if .dtproj itself carries DPAPI UserKey encrypted XML.
            var rawDtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
            if (SsisProjectInspector.HasEncryptedXml(rawDtprojDoc)
                && project.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Project file contains DPAPI UserKey encrypted payloads and cannot be modified outside Varia.SsisHost.");
            }

            SsisProjectProtectionCascade.RequireReadableManifest(project, resolvedDtproj);

            var previousProtectionLevel = project.ProtectionLevel;
            var nextProtectionLevel = requestedProtectionLevel ?? previousProtectionLevel;
            var protectionChanged = nextProtectionLevel != previousProtectionLevel;
            var nextNeedsPassword = SsisProjectInspector.RequiresPassword(nextProtectionLevel);
            var isUserKeyMode = nextProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey;

            if (args.IncludeSessionPasswords == true && (!nextNeedsPassword || !protectionChanged))
                throw new RequestException("INVALID_PARAMS", "Saving session passwords requires switching to password encryption.");

            if (isUserKeyMode && protectionChanged)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"Protection level '{nextProtectionLevel}' requires DPAPI UserKey encryption, which is not supported for cross-platform project writes. Choose DontSaveSensitive or a password-encrypted protection level.");
            }

            var writePassword = !string.IsNullOrEmpty(args.Password) ? args.Password : cachedPassword;
            var passwordChanged = nextNeedsPassword
                && !string.IsNullOrEmpty(args.Password)
                && !string.Equals(args.Password, cachedPassword, StringComparison.Ordinal);
            if ((protectionChanged || passwordChanged) && args.CascadeProtectionLevel != true)
            {
                throw new RequestException(
                    "INVALID_PARAMS",
                    "Changing project ProtectionLevel or password requires cascadeProtectionLevel=true so Project.params, packages, and connection managers remain consistent.");
            }
            if (nextNeedsPassword && string.IsNullOrEmpty(writePassword))
            {
                throw new RequestException(
                    "INVALID_PARAMS",
                    "Supply a project password or unlock the project before saving with a password-encrypted protection level.");
            }
            if (nextNeedsPassword && state.PasswordCrypto is not SsisPasswordCryptoProvider)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Password encryption provider is unavailable; refusing to write unencrypted project files.");
            }

            // DeploymentModel and ActiveConfiguration are read-only in saveProjectProperties.
            if (parsedDeploymentModel.HasValue && parsedDeploymentModel.Value != project.DeploymentModel)
            {
                throw new RequestException(
                    "INVALID_PARAMS",
                    "DeploymentModel is read-only and cannot be changed via saveProjectProperties; changing deployment models requires a project conversion.");
            }

            if (args.ActiveConfiguration is not null)
            {
                var currentActive = string.IsNullOrWhiteSpace(project.ActiveConfiguration)
                    ? (project.Configurations.Count > 0 ? project.Configurations[0].Name : "Development")
                    : project.ActiveConfiguration;
                if (!args.ActiveConfiguration.Trim().Equals(currentActive, StringComparison.OrdinalIgnoreCase))
                {
                    throw new RequestException(
                        "INVALID_PARAMS",
                        "ActiveConfiguration is read-only and cannot be reordered via saveProjectProperties.");
                }
            }

            // Apply editable project properties losslessly.
            if (args.Description is not null)
            {
                if (string.IsNullOrEmpty(args.Description))
                    project.Properties.Remove("Description");
                else
                    project.Properties["Description"] = args.Description;
            }

            if (parsedTargetVersion.HasValue)
            {
                project.TargetServerVersion = parsedTargetVersion.Value;
                foreach (var config in project.Configurations)
                {
                    config.TargetServerVersion = parsedTargetVersion.Value;
                }
                var existingTsvKey = project.Properties.Keys
                    .FirstOrDefault(k => k.Equals("TargetServerVersion", StringComparison.OrdinalIgnoreCase));
                if (existingTsvKey is not null)
                {
                    project.Properties[existingTsvKey] = SsisProjectPropertiesMapper.TargetServerVersionCode(parsedTargetVersion.Value);
                }
            }

            if (args.Properties is not null)
            {
                var toRemove = project.Properties.Keys
                    .Where(k => !SsisProjectPropertiesMapper.IsManagedProjectPropertyKey(k)
                        && !SsisProjectPropertiesMapper.IsManifestProjectPropertyKey(k)
                        && !SsisProjectPropertiesMapper.IsSensitiveProjectPropertyKey(k))
                    .ToList();
                foreach (var k in toRemove) project.Properties.Remove(k);

                foreach (var (key, value) in args.Properties)
                {
                    var trimmedKey = key.Trim();
                    if (SsisProjectPropertiesMapper.IsManagedProjectPropertyKey(trimmedKey)
                        || SsisProjectPropertiesMapper.IsManifestProjectPropertyKey(trimmedKey)
                        || SsisProjectPropertiesMapper.IsSensitiveProjectPropertyKey(trimmedKey))
                    {
                        continue;
                    }
                    project.Properties[trimmedKey] = value;
                }
            }

            var writePlan = new List<(string Path, string Xml)>();
            var cascadedPackages = 0;
            var cascadedConnections = 0;
            var cascadedProjectParams = false;

            if ((protectionChanged || passwordChanged) && args.CascadeProtectionLevel == true)
            {
                var stripSensitive = nextProtectionLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage;

                // 1. Cascade Project.params if present on disk.
                var resolvedParamsPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, "Project.params");
                if (File.Exists(resolvedParamsPath))
                {
                    var rawParamsDoc = SsisXml.LoadFile(canonicalProjectDir, resolvedParamsPath);
                    if (SsisProjectInspector.HasEncryptedXml(rawParamsDoc)
                        && previousProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
                    {
                        throw new SsisCoreException(
                            SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                            "Project.params contains DPAPI UserKey encrypted payloads and cannot be migrated automatically.");
                    }

                    var paramsDoc = SsisStudioExpressionHelpers.LoadProjectParamsForEditing(state, canonicalProjectDir, oldNeedsPassword, cachedPassword);
                    var paramsXml = ProjectParamsSerializer.Write(paramsDoc, stripSensitive: stripSensitive);
                    if (nextNeedsPassword)
                    {
                        var paramsProvider = (SsisPasswordCryptoProvider)state.PasswordCrypto;
                        paramsXml = paramsProvider.EncryptProjectParamsXml(paramsXml, writePassword!.AsSpan(), nextProtectionLevel);
                    }
                    writePlan.Add((resolvedParamsPath, paramsXml));
                    cascadedProjectParams = true;
                }

                // 2. Cascade all member .dtsx packages and .conmgr connection managers.
                var cascade = SsisProjectProtectionCascade.PrepareMemberProtectionWrites(
                    state,
                    project,
                    canonicalProjectDir,
                    nextProtectionLevel,
                    readPassword: cachedPassword,
                    writePassword: writePassword,
                    request: args);
                writePlan.AddRange(cascade.Writes);
                cascadedPackages = cascade.PackageCount;
                cascadedConnections = cascade.ConnectionCount;
            }

            if (protectionChanged)
            {
                project.ProtectionLevel = nextProtectionLevel;
                foreach (var config in project.Configurations)
                {
                    config.ProtectionLevel = nextProtectionLevel;
                }
            }

            var dtprojXml = SsisProjectSerializer.Write(project);
            if (nextNeedsPassword)
            {
                var dtprojProvider = (SsisPasswordCryptoProvider)state.PasswordCrypto;
                dtprojXml = dtprojProvider.EncryptDtprojXml(dtprojXml, writePassword!.AsSpan(), nextProtectionLevel);
            }
            writePlan.Add((resolvedDtproj, dtprojXml));

            // Atomic commit with byte-level rollback on any I/O failure.
            SsisProjectProtectionCascade.ExecuteAtomicWritePlan(writePlan);

            // Only update session password cache AFTER disk writes succeed!
            if (nextNeedsPassword && !string.IsNullOrEmpty(args.Password))
            {
                state.SetProjectPassword(args.SolutionSessionId, args.ProjectKey, args.Password);
            }
            else if (!nextNeedsPassword && oldNeedsPassword)
            {
                state.ClearProjectPassword(args.SolutionSessionId, args.ProjectKey);
            }

            var resultDto = SsisProjectPropertiesMapper.ToDto(project, args.ProjectKey, nextNeedsPassword, locked: false);
            return new SsisStudioSaveProjectPropertiesResult(
                Properties: resultDto,
                CascadedPackages: cascadedPackages,
                CascadedConnections: cascadedConnections,
                CascadedProjectParams: cascadedProjectParams,
                PasswordChanged: passwordChanged,
                ProtectionChanged: protectionChanged);
        }
    }
}

internal sealed class GetPackagePropertiesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.getPackageProperties";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioGetPackagePropertiesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
        var (package, _) = PackageGraphMapper.LoadPackageForEditing(
            state,
            canonicalRoot,
            resolvedPkg,
            args.SolutionSessionId,
            args.ProjectKey);

        var result = new SsisStudioGetPackagePropertiesResult(
            PackageName: package.ObjectName,
            DtsId: package.DtsId,
            RefId: package.RefId,
            Properties: PackageGraphMapper.ToPackagePropertiesDto(package),
            FileSha256: fileSha256);
        return Task.FromResult<object>(result);
    }
}

internal sealed class SavePackagePropertiesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.savePackageProperties";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSavePackagePropertiesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);
        if (args.PackageProperties is null)
            throw new RequestException("INVALID_PARAMS", "packageProperties is required.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        using var fileLock = await state.AcquireFileLockAsync(resolvedPkg, token).ConfigureAwait(false);
        PackageFileGuard.RequireUnchanged(resolvedPkg, args.BaseSha256);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(
            state,
            canonicalRoot,
            resolvedPkg,
            args.SolutionSessionId,
            args.ProjectKey);

        PackageGraphMapper.ApplyPackageProperties(package, args.PackageProperties);

        // Fail closed on UserKey (DPAPI) or password-protected packages without an unlocked password — never downgrade to plaintext!
        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "UserKey (DPAPI) encrypted packages cannot be saved in plaintext; change ProtectionLevel or save via Varia.SsisHost.");
        }

        string? effectivePassword = passwordUsed;
        if (SsisProjectInspector.RequiresPassword(package.ProtectionLevel))
        {
            if (string.IsNullOrEmpty(effectivePassword)
                && !string.IsNullOrWhiteSpace(args.SolutionSessionId)
                && !string.IsNullOrWhiteSpace(args.ProjectKey)
                && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cached))
            {
                effectivePassword = cached;
            }
            if (string.IsNullOrEmpty(effectivePassword))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidPassword,
                    "Password-protected package requires an unlocked project session before saving.");
            }
        }

        var saveMode = args.CleanGitMode == true ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
        SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var xml = DtsxSerializer.Write(package, saveMode);

        if (SsisProjectInspector.RequiresPassword(package.ProtectionLevel))
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, effectivePassword!.AsSpan(), package.ProtectionLevel);
        }

        PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, xml);

        return new SsisStudioSavePackagePropertiesResult(
            Saved: true,
            PackageName: package.ObjectName,
            DtsId: package.DtsId,
            RefId: package.RefId,
            Properties: PackageGraphMapper.ToPackagePropertiesDto(package),
            FileSha256: SsisFileRevisions.HashText(xml));
    }
}
