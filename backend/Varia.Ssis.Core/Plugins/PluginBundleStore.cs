using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Varia.Ssis.Core.Portability;

namespace Varia.Ssis.Core.Plugins;

/// <summary>
/// Hardened cross-platform SSIS plugin bundle store managing <c>~/.varia/ssis-plugins/&lt;id&gt;/&lt;version&gt;/</c>
/// and workspace <c>.varia/plugins.lock.json</c> out-of-band SHA-256 digest pinning + optional Ed25519 signature checks.
/// <para>
/// Archive hardening enforces strict slug patterns (<c>^[a-z0-9][a-z0-9._-]{0,63}$</c>), canonical relative entry paths
/// (zero zip-slip <c>..</c>, rooted paths, UNC, drive letters, or ADS), symlink/reparse-point rejection (both Unix
/// external mode <c>0120000</c> and filesystem reparse checks), decompression-bomb ceilings
/// (<see cref="MaxEntries"/> = 512, <see cref="MaxTotalUncompressedBytes"/> = 128 MiB, <see cref="MaxCompressionRatio"/> = 50),
/// and full SHA-256 manifest + lockfile verification.
/// </para>
/// </summary>
public sealed class PluginBundleStore
{
    public const int MaxEntries = 512;
    public const long MaxTotalUncompressedBytes = 128L * 1024 * 1024;
    public const double MaxCompressionRatio = 50.0;
    public const long MaxArchiveBytes = 128L * 1024 * 1024;
    public const long MinRatioCheckBytes = 4096;
    public const string ManifestFileName = "varia-plugin.json";
    public const string LockFileRelativePath = ".varia/plugins.lock.json";

    private const int UnixFileTypeMask = 0xF000;
    private const int UnixSymlinkType = 0xA000; // 0120000 octal
    private const int UnixRegularFileType = 0x8000; // 0100000 octal
    private const int UnixDirectoryType = 0x4000; // 0040000 octal
    private const int WindowsReparsePointAttr = 0x0400;

    public string StoreRoot { get; }

    public PluginBundleStore(string? storeRoot = null)
    {
        if (string.IsNullOrWhiteSpace(storeRoot))
        {
            var envOverride = Environment.GetEnvironmentVariable("VARIA_SSIS_PLUGIN_STORE");
            if (!string.IsNullOrWhiteSpace(envOverride))
            {
                StoreRoot = Path.GetFullPath(envOverride);
            }
            else
            {
                var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                if (string.IsNullOrWhiteSpace(home))
                {
                    home = Path.GetTempPath();
                }
                StoreRoot = Path.GetFullPath(Path.Combine(home, ".varia", "ssis-plugins"));
            }
        }
        else
        {
            StoreRoot = Path.GetFullPath(storeRoot);
        }
    }

    /// <summary>
    /// Installs a hardened <c>.varia-ssis-pkg.zip</c> bundle into <c>&lt;StoreRoot&gt;/&lt;id&gt;/&lt;version&gt;/</c>.
    /// Strictly gated by Workspace Trust.
    /// </summary>
    public InstalledPluginInfo InstallFromArchive(
        string archivePath,
        bool workspaceTrusted,
        string? workspaceRoot = null,
        bool pinToWorkspace = false,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null,
        string? currentOsToken = null)
    {
        if (!workspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "Cannot install SSIS plugin bundles in Restricted (Untrusted) Mode. Trust the workspace first.");
        }

        ArgumentException.ThrowIfNullOrWhiteSpace(archivePath);
        var fullArchivePath = Path.GetFullPath(archivePath);
        if (!File.Exists(fullArchivePath))
        {
            throw new SsisCoreException(PluginErrorCodes.NotFound, $"Plugin archive '{archivePath}' was not found.");
        }

        var archiveAttrs = File.GetAttributes(fullArchivePath);
        if ((archiveAttrs & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0)
        {
            throw new SsisCoreException(PluginErrorCodes.ArchiveViolation, "Plugin archive path must be a regular local file (not a directory or symlink).");
        }

        var archiveInfo = new FileInfo(fullArchivePath);
        if (archiveInfo.Length <= 0 || archiveInfo.Length > MaxArchiveBytes)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin archive size must be between 1 byte and {MaxArchiveBytes / (1024 * 1024)} MiB.");
        }

        using var fs = new FileStream(fullArchivePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        return InstallFromStream(fs, workspaceTrusted, workspaceRoot, pinToWorkspace, trustedPublisherPublicKeysBase64, currentOsToken);
    }

    /// <summary>
    /// Installs a hardened <c>.varia-ssis-pkg.zip</c> bundle from an open seekable stream.
    /// Strictly gated by Workspace Trust.
    /// </summary>
    public InstalledPluginInfo InstallFromStream(
        Stream archiveStream,
        bool workspaceTrusted,
        string? workspaceRoot = null,
        bool pinToWorkspace = false,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null,
        string? currentOsToken = null)
    {
        if (!workspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "Cannot install SSIS plugin bundles in Restricted (Untrusted) Mode. Trust the workspace first.");
        }

        ArgumentNullException.ThrowIfNull(archiveStream);
        if (!archiveStream.CanSeek)
        {
            throw new SsisCoreException(PluginErrorCodes.ArchiveViolation, "Plugin archive stream must be seekable.");
        }
        if (archiveStream.Length <= 0 || archiveStream.Length > MaxArchiveBytes)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin archive size must be between 1 byte and {MaxArchiveBytes / (1024 * 1024)} MiB.");
        }

        archiveStream.Position = 0;
        var archiveSha256 = ComputeStreamSha256Hex(archiveStream);
        archiveStream.Position = 0;

        EnsureStoreRootExists();
        var canonicalStoreRoot = SsisPathGuard.CanonicalizeRoot(StoreRoot);

        var stageDir = Path.Combine(canonicalStoreRoot, ".staging-" + Guid.NewGuid().ToString("N"));
        CreateSecureDirectory(stageDir);

        try
        {
            var extractedFileDigests = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            byte[]? manifestBytes = null;

            using (var zip = new ZipArchive(archiveStream, ZipArchiveMode.Read, leaveOpen: true))
            {
                if (zip.Entries.Count == 0)
                {
                    throw new SsisCoreException(PluginErrorCodes.ArchiveViolation, "Plugin archive is empty.");
                }
                if (zip.Entries.Count > MaxEntries)
                {
                    throw new SsisCoreException(
                        PluginErrorCodes.ArchiveViolation,
                        $"Plugin archive contains {zip.Entries.Count} entries, exceeding the maximum of {MaxEntries}.");
                }

                long headerTotalUncompressed = 0;
                long actualTotalUncompressed = 0;
                var seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                foreach (var entry in zip.Entries)
                {
                    ValidateZipEntrySecurity(entry, ref headerTotalUncompressed);

                    // Skip explicit directory entries after checking symlink/path validity.
                    if (entry.FullName.EndsWith('/') || entry.FullName.EndsWith('\\'))
                    {
                        var trimmedDir = entry.FullName.TrimEnd('/', '\\');
                        if (!string.IsNullOrEmpty(trimmedDir))
                        {
                            PluginManifestValidator.NormalizeRelativeBundlePath(trimmedDir, "archive directory");
                        }
                        continue;
                    }

                    var relPath = PluginManifestValidator.NormalizeRelativeBundlePath(entry.FullName, "archive entry");
                    if (!seenPaths.Add(relPath))
                    {
                        throw new SsisCoreException(
                            PluginErrorCodes.ArchiveViolation,
                            $"Plugin archive contains duplicate entry '{relPath}'.");
                    }

                    var destPath = SsisPathGuard.ResolveContainedPath(stageDir, relPath);
                    var destParent = Path.GetDirectoryName(destPath)!;
                    Directory.CreateDirectory(destParent);
                    EnsureNoReparsePointChain(stageDir, destParent);

                    var (writtenBytes, shaHex) = ExtractEntryWithBombChecks(
                        entry,
                        destPath,
                        ref actualTotalUncompressed);

                    if (relPath.Equals(ManifestFileName, StringComparison.OrdinalIgnoreCase))
                    {
                        if (writtenBytes > PluginManifestValidator.MaxManifestBytes)
                        {
                            throw new SsisCoreException(
                                PluginErrorCodes.InvalidManifest,
                                $"varia-plugin.json exceeds {PluginManifestValidator.MaxManifestBytes / 1024} KiB.");
                        }
                        manifestBytes = File.ReadAllBytes(destPath);
                    }
                    else
                    {
                        extractedFileDigests[relPath] = shaHex;
                    }
                }
            }

            if (manifestBytes is null)
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    $"Plugin archive is missing required '{ManifestFileName}' at archive root.");
            }

            var manifest = PluginManifestValidator.ParseAndValidate(manifestBytes);

            // Verify every extracted payload file matches manifest.Sha256 and no extra unhashed payload exists.
            VerifyDigestMapExact(manifest.Sha256, extractedFileDigests, "manifest");

            // Verify optional Ed25519 signature (always fails closed on invalid signature or missing trusted key).
            var (sigStatus, sigError) = PluginSignatureVerifier.VerifyManifestSignature(manifest, trustedPublisherPublicKeysBase64);
            if (sigStatus == "invalid")
            {
                throw new SsisCoreException(PluginErrorCodes.SignatureInvalid, sigError ?? "Plugin signature verification failed.");
            }

            // Persist canonical bundle digest metadata alongside the manifest so later list/verify knows the bundle hash.
            var canonicalBundleSha = ComputeCanonicalBundleSha256(manifest);

            // Move staged directory atomically into <StoreRoot>/<id>/<version>/
            var pluginIdDir = SsisPathGuard.ResolveContainedPath(canonicalStoreRoot, manifest.Id);
            Directory.CreateDirectory(pluginIdDir);
            EnsureNoReparsePointChain(canonicalStoreRoot, pluginIdDir);

            var targetDir = SsisPathGuard.ResolveContainedPath(canonicalStoreRoot, $"{manifest.Id}/{manifest.Version}");
            if (Directory.Exists(targetDir))
            {
                EnsureNoReparsePointChain(canonicalStoreRoot, targetDir);
                Directory.Delete(targetDir, recursive: true);
            }
            Directory.Move(stageDir, targetDir);
            stageDir = string.Empty;

            if (pinToWorkspace && !string.IsNullOrWhiteSpace(workspaceRoot))
            {
                PinInstalledPlugin(workspaceRoot, manifest.Id, manifest.Version, workspaceTrusted, archiveSha256);
            }

            return VerifyInstalledPlugin(
                manifest.Id,
                manifest.Version,
                workspaceRoot,
                trustedPublisherPublicKeysBase64,
                currentOsToken,
                overrideBundleSha256: canonicalBundleSha);
        }
        finally
        {
            if (!string.IsNullOrEmpty(stageDir) && Directory.Exists(stageDir))
            {
                TryDeleteDirectory(stageDir);
            }
        }
    }

    /// <summary>
    /// Lists all installed plugins in <see cref="StoreRoot"/> with full SHA-256 integrity, lockfile pin status,
    /// Ed25519 signature status, and zero-execution <see cref="IlPortabilityScanner"/> results.
    /// Safe in Restricted (Untrusted) Mode: NEVER loads plugin DLLs or spawns <c>externalTools</c> probes.
    /// </summary>
    public IReadOnlyList<InstalledPluginInfo> ListInstalledPlugins(
        string? workspaceRoot = null,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null,
        string? currentOsToken = null)
    {
        if (!Directory.Exists(StoreRoot))
        {
            return [];
        }

        string canonicalStoreRoot;
        try
        {
            canonicalStoreRoot = SsisPathGuard.CanonicalizeRoot(StoreRoot);
        }
        catch (SsisCoreException)
        {
            return [];
        }

        var results = new List<InstalledPluginInfo>();
        foreach (var idDir in Directory.EnumerateDirectories(canonicalStoreRoot).OrderBy(p => p, StringComparer.OrdinalIgnoreCase))
        {
            var id = Path.GetFileName(idDir);
            if (id.StartsWith(".staging-", StringComparison.Ordinal) || !PluginManifestValidator.IsValidSlug(id))
            {
                continue;
            }
            if ((File.GetAttributes(idDir) & FileAttributes.ReparsePoint) != 0)
            {
                continue;
            }

            foreach (var verDir in Directory.EnumerateDirectories(idDir).OrderBy(p => p, StringComparer.OrdinalIgnoreCase))
            {
                var version = Path.GetFileName(verDir);
                if (!PluginManifestValidator.IsValidSlug(version))
                {
                    continue;
                }
                if ((File.GetAttributes(verDir) & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }

                try
                {
                    results.Add(VerifyInstalledPlugin(
                        id,
                        version,
                        workspaceRoot,
                        trustedPublisherPublicKeysBase64,
                        currentOsToken));
                }
                catch (SsisCoreException)
                {
                    // Skip broken/unreadable directories so one corrupt entry cannot brick listing.
                }
            }
        }

        return results;
    }

    /// <summary>
    /// Verifies an installed plugin's manifest, on-disk SHA-256 digests, workspace <c>.varia/plugins.lock.json</c> pin,
    /// optional Ed25519 signature, OS compatibility, and static <see cref="IlPortabilityScanner"/> verdict.
    /// </summary>
    public InstalledPluginInfo VerifyInstalledPlugin(
        string id,
        string version,
        string? workspaceRoot = null,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null,
        string? currentOsToken = null,
        string? overrideBundleSha256 = null)
    {
        PluginManifestValidator.ValidateSlug(id, "id");
        PluginManifestValidator.ValidateSlug(version, "version");

        if (!Directory.Exists(StoreRoot))
        {
            throw new SsisCoreException(PluginErrorCodes.NotFound, $"Plugin '{id}@{version}' is not installed.");
        }

        var canonicalStoreRoot = SsisPathGuard.CanonicalizeRoot(StoreRoot);
        var pluginDir = SsisPathGuard.ResolveContainedPath(canonicalStoreRoot, $"{id}/{version}");
        if (!Directory.Exists(pluginDir))
        {
            throw new SsisCoreException(PluginErrorCodes.NotFound, $"Plugin '{id}@{version}' is not installed.");
        }
        EnsureNoReparsePointChain(canonicalStoreRoot, pluginDir);

        var manifestPath = SsisPathGuard.ResolveContainedPath(pluginDir, ManifestFileName);
        if (!File.Exists(manifestPath))
        {
            throw new SsisCoreException(PluginErrorCodes.InvalidManifest, $"Plugin '{id}@{version}' is missing {ManifestFileName}.");
        }
        EnsureNotReparsePoint(manifestPath);

        var manifestBytes = File.ReadAllBytes(manifestPath);
        var manifest = PluginManifestValidator.ParseAndValidate(manifestBytes);
        if (!string.Equals(manifest.Id, id, StringComparison.Ordinal) || !string.Equals(manifest.Version, version, StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin directory '{id}/{version}' does not match manifest '{manifest.Id}/{manifest.Version}'.");
        }

        // Re-hash every file under pluginDir (excluding varia-plugin.json) and reject symlinks/extra files/tampering.
        var actualDigests = HashInstalledFiles(pluginDir);
        string integrityStatus = "verified";
        string? verificationError = null;

        try
        {
            VerifyDigestMapExact(manifest.Sha256, actualDigests, "on-disk");
        }
        catch (SsisCoreException ex)
        {
            integrityStatus = "tampered";
            verificationError = ex.Message;
        }

        var entryAssemblyPath = SsisPathGuard.ResolveContainedPath(pluginDir, manifest.EntryAssembly);
        var entrySha = actualDigests.TryGetValue(manifest.EntryAssembly, out var es) ? es : string.Empty;
        var bundleSha = overrideBundleSha256 ?? ComputeCanonicalBundleSha256(manifest);

        // Verify optional Ed25519 signature.
        var (sigStatus, sigError) = PluginSignatureVerifier.VerifyManifestSignature(manifest, trustedPublisherPublicKeysBase64);
        if (sigStatus == "invalid")
        {
            verificationError ??= sigError;
        }

        // Verify workspace .varia/plugins.lock.json pin if workspaceRoot is given.
        var pinStatus = "unpinned";
        if (!string.IsNullOrWhiteSpace(workspaceRoot))
        {
            var lockFile = ReadWorkspaceLockFile(workspaceRoot);
            var pinned = lockFile.Plugins.FirstOrDefault(p =>
                string.Equals(p.Id, manifest.Id, StringComparison.Ordinal)
                && string.Equals(p.Version, manifest.Version, StringComparison.Ordinal));
            if (pinned is not null)
            {
                if (IsLockEntryMatching(pinned, bundleSha, entrySha, actualDigests, manifest.Signature?.PublicKeyBase64))
                {
                    pinStatus = "pinned";
                }
                else
                {
                    pinStatus = "tampered";
                    verificationError ??= $"Installed files for '{manifest.Id}@{manifest.Version}' do not match pinned SHA-256 digests in .varia/plugins.lock.json.";
                }
            }
        }

        var supportedOnOs = PluginManifestValidator.SupportsOs(manifest, currentOsToken);
        var ilScan = File.Exists(entryAssemblyPath) && (File.GetAttributes(entryAssemblyPath) & FileAttributes.ReparsePoint) == 0
            ? IlPortabilityScanner.ScanFile(entryAssemblyPath, Path.GetFileName(entryAssemblyPath))
            : new IlPortabilityScanResult(
                AssemblyName: manifest.EntryAssembly,
                IsPureIl: false,
                IsCrossPlatformCompatible: false,
                HasDynamicReflectionWarnings: false,
                Findings: [new IlPortabilityFinding("corruptPe", "blocker", manifest.EntryAssembly, "Entry assembly file is missing or invalid.")],
                ReferencedDtsTypes: [],
                ScannedBytes: 0,
                Error: "Entry assembly file is missing or invalid.");

        return new InstalledPluginInfo(
            Manifest: manifest,
            InstallDirectory: pluginDir,
            EntryAssemblyPath: entryAssemblyPath,
            BundleSha256: bundleSha,
            EntryAssemblySha256: entrySha,
            IntegrityStatus: integrityStatus,
            PinStatus: pinStatus,
            SignatureStatus: sigStatus,
            IsSupportedOnCurrentOs: supportedOnOs,
            IlScan: ilScan,
            VerificationError: verificationError);
    }

    /// <summary>
    /// Verifies that an installed plugin is safe to load and execute: requires Workspace Trust, valid on-disk
    /// SHA-256 digests, valid/pinned <c>.varia/plugins.lock.json</c> entry (when <paramref name="requireWorkspacePin"/> is true),
    /// valid Ed25519 signature (if present or trusted keys configured), OS support, and pure-IL portability pass.
    /// </summary>
    public InstalledPluginInfo VerifyForExecution(
        string id,
        string version,
        bool workspaceTrusted,
        string? workspaceRoot = null,
        bool requireWorkspacePin = true,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null,
        string? currentOsToken = null)
    {
        if (!workspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                $"Refusing to load plugin '{id}@{version}' in Restricted (Untrusted) Mode.");
        }

        var info = VerifyInstalledPlugin(id, version, workspaceRoot, trustedPublisherPublicKeysBase64, currentOsToken);

        if (!string.Equals(info.IntegrityStatus, "verified", StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.DigestMismatch,
                info.VerificationError ?? $"Plugin '{id}@{version}' failed SHA-256 integrity verification.");
        }

        if (string.Equals(info.SignatureStatus, "invalid", StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.SignatureInvalid,
                info.VerificationError ?? $"Plugin '{id}@{version}' failed Ed25519 signature verification.");
        }

        if (string.Equals(info.PinStatus, "tampered", StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.DigestMismatch,
                info.VerificationError ?? $"Plugin '{id}@{version}' does not match pinned SHA-256 digests in .varia/plugins.lock.json.");
        }

        if (requireWorkspacePin && !string.IsNullOrWhiteSpace(workspaceRoot)
            && !string.Equals(info.PinStatus, "pinned", StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.DigestMismatch,
                $"Plugin '{id}@{version}' is not pinned in workspace .varia/plugins.lock.json. Pin the plugin before execution.");
        }

        if (!info.IsSupportedOnCurrentOs)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UnsupportedOs,
                $"Plugin '{id}@{version}' does not support OS '{currentOsToken ?? PluginManifestValidator.CurrentOsToken()}'.");
        }

        if (!info.IlScan.IsCrossPlatformCompatible)
        {
            var reason = info.IlScan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                ?? "Failed static IL cross-platform scan.";
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin '{id}@{version}' failed static PEReader IL portability check: {reason}");
        }

        return info;
    }

    /// <summary>
    /// Pins an installed, verified plugin into workspace <c>.varia/plugins.lock.json</c>.
    /// Strictly gated by Workspace Trust.
    /// </summary>
    public PluginLockEntry PinInstalledPlugin(
        string workspaceRoot,
        string id,
        string version,
        bool workspaceTrusted,
        string? explicitBundleSha256 = null)
    {
        if (!workspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "Cannot pin plugins to .varia/plugins.lock.json in Restricted (Untrusted) Mode.");
        }

        var info = VerifyInstalledPlugin(id, version);
        if (!string.Equals(info.IntegrityStatus, "verified", StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.DigestMismatch,
                info.VerificationError ?? $"Cannot pin tampered plugin '{id}@{version}'.");
        }
        if (string.Equals(info.SignatureStatus, "invalid", StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                PluginErrorCodes.SignatureInvalid,
                info.VerificationError ?? $"Cannot pin plugin '{id}@{version}' with an invalid signature.");
        }

        var canonicalWorkspace = SsisPathGuard.CanonicalizeRoot(workspaceRoot);
        var lockFile = ReadWorkspaceLockFile(canonicalWorkspace);
        var entries = lockFile.Plugins
            .Where(p => !(string.Equals(p.Id, id, StringComparison.Ordinal) && string.Equals(p.Version, version, StringComparison.Ordinal)))
            .ToList();

        var newEntry = new PluginLockEntry(
            Id: info.Manifest.Id,
            Version: info.Manifest.Version,
            BundleSha256: string.IsNullOrWhiteSpace(explicitBundleSha256) ? info.BundleSha256 : info.BundleSha256,
            EntryAssemblySha256: info.EntryAssemblySha256,
            FileDigests: new SortedDictionary<string, string>(info.Manifest.Sha256.ToDictionary(kv => kv.Key, kv => kv.Value), StringComparer.Ordinal),
            PublisherPublicKeyBase64: info.Manifest.Signature?.PublicKeyBase64,
            PinnedAtUtc: DateTime.UtcNow.ToString("O"));

        entries.Add(newEntry);
        entries.Sort((a, b) =>
        {
            var c = string.Compare(a.Id, b.Id, StringComparison.Ordinal);
            return c != 0 ? c : string.Compare(a.Version, b.Version, StringComparison.Ordinal);
        });

        WriteWorkspaceLockFile(canonicalWorkspace, new PluginLockFile(1, entries));
        return newEntry;
    }

    /// <summary>
    /// Removes an installed plugin version from <see cref="StoreRoot"/> and optionally unpins it from <c>.varia/plugins.lock.json</c>.
    /// </summary>
    public bool RemovePlugin(string id, string version, string? workspaceRoot = null)
    {
        PluginManifestValidator.ValidateSlug(id, "id");
        PluginManifestValidator.ValidateSlug(version, "version");

        var removed = false;
        if (Directory.Exists(StoreRoot))
        {
            var canonicalStoreRoot = SsisPathGuard.CanonicalizeRoot(StoreRoot);
            var targetDir = SsisPathGuard.ResolveContainedPath(canonicalStoreRoot, $"{id}/{version}");
            if (Directory.Exists(targetDir))
            {
                EnsureNoReparsePointChain(canonicalStoreRoot, targetDir);
                Directory.Delete(targetDir, recursive: true);
                removed = true;

                // Clean up empty <id> parent directory if no other versions remain.
                var parentDir = Path.GetDirectoryName(targetDir);
                if (parentDir is not null && Directory.Exists(parentDir) && !Directory.EnumerateFileSystemEntries(parentDir).Any())
                {
                    try { Directory.Delete(parentDir, recursive: false); } catch { }
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(workspaceRoot) && Directory.Exists(workspaceRoot))
        {
            var canonicalWorkspace = SsisPathGuard.CanonicalizeRoot(workspaceRoot);
            var lockFile = ReadWorkspaceLockFile(canonicalWorkspace);
            var remaining = lockFile.Plugins
                .Where(p => !(string.Equals(p.Id, id, StringComparison.Ordinal) && string.Equals(p.Version, version, StringComparison.Ordinal)))
                .ToList();
            if (remaining.Count != lockFile.Plugins.Count)
            {
                WriteWorkspaceLockFile(canonicalWorkspace, new PluginLockFile(1, remaining));
            }
        }

        return removed;
    }

    public PluginLockFile ReadWorkspaceLockFile(string workspaceRoot)
    {
        var canonicalWorkspace = SsisPathGuard.CanonicalizeRoot(workspaceRoot);
        var lockPath = SsisPathGuard.ResolveContainedPath(canonicalWorkspace, LockFileRelativePath);
        if (!File.Exists(lockPath))
        {
            return new PluginLockFile(1, []);
        }
        EnsureNotReparsePoint(lockPath);
        var info = new FileInfo(lockPath);
        if (info.Length > PluginManifestValidator.MaxManifestBytes)
        {
            throw new SsisCoreException(PluginErrorCodes.InvalidManifest, ".varia/plugins.lock.json exceeds 1 MiB limit.");
        }

        try
        {
            var parsed = JsonSerializer.Deserialize<PluginLockFile>(File.ReadAllBytes(lockPath), PluginManifestValidator.JsonOptions);
            return parsed is { Plugins: not null } ? parsed : new PluginLockFile(1, []);
        }
        catch (JsonException ex)
        {
            throw new SsisCoreException(PluginErrorCodes.InvalidManifest, $"Failed to parse .varia/plugins.lock.json: {ex.Message}", ex);
        }
    }

    /// <summary>
    /// Resolves a verified installed plugin matching a SSIS CreationName / component type name.
    /// </summary>
    public InstalledPluginInfo? FindPluginForCreationName(
        string creationName,
        string? workspaceRoot = null,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null,
        string? currentOsToken = null)
    {
        if (string.IsNullOrWhiteSpace(creationName)) return null;
        var shortName = NormalizeShortCreationName(creationName);
        var installed = ListInstalledPlugins(workspaceRoot, trustedPublisherPublicKeysBase64, currentOsToken);

        foreach (var plugin in installed)
        {
            foreach (var declared in plugin.Manifest.CreationNames)
            {
                if (declared.Equals(creationName.Trim(), StringComparison.OrdinalIgnoreCase)
                    || NormalizeShortCreationName(declared).Equals(shortName, StringComparison.OrdinalIgnoreCase))
                {
                    return plugin;
                }
            }
        }
        return null;
    }

    public static string ComputeCanonicalBundleSha256(PluginManifest manifest)
    {
        var payload = PluginSignatureVerifier.BuildCanonicalSigningPayload(manifest);
        return Convert.ToHexString(SHA256.HashData(payload)).ToLowerInvariant();
    }

    private void WriteWorkspaceLockFile(string canonicalWorkspace, PluginLockFile lockFile)
    {
        var variaDir = SsisPathGuard.ResolveContainedPath(canonicalWorkspace, ".varia");
        Directory.CreateDirectory(variaDir);
        EnsureNoReparsePointChain(canonicalWorkspace, variaDir);

        var lockPath = SsisPathGuard.ResolveContainedPath(canonicalWorkspace, LockFileRelativePath);
        if (File.Exists(lockPath))
        {
            EnsureNotReparsePoint(lockPath);
        }

        var json = JsonSerializer.Serialize(lockFile, PluginManifestValidator.JsonOptions) + "\n";
        var tmpPath = lockPath + ".tmp-" + Guid.NewGuid().ToString("N");
        File.WriteAllText(tmpPath, json, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        File.Move(tmpPath, lockPath, overwrite: true);
    }

    private static bool IsLockEntryMatching(
        PluginLockEntry pinned,
        string bundleSha,
        string entrySha,
        IReadOnlyDictionary<string, string> actualDigests,
        string? currentPubKey)
    {
        if (!ConstantTimeHexEquals(pinned.BundleSha256, bundleSha)) return false;
        if (!ConstantTimeHexEquals(pinned.EntryAssemblySha256, entrySha)) return false;
        if (!string.IsNullOrWhiteSpace(pinned.PublisherPublicKeyBase64)
            && !string.Equals(pinned.PublisherPublicKeyBase64.Trim(), currentPubKey?.Trim(), StringComparison.Ordinal))
        {
            return false;
        }
        if (pinned.FileDigests is null || pinned.FileDigests.Count != actualDigests.Count) return false;
        foreach (var (relPath, expectedDigest) in pinned.FileDigests)
        {
            if (!actualDigests.TryGetValue(relPath, out var actualDigest) || !ConstantTimeHexEquals(expectedDigest, actualDigest))
            {
                return false;
            }
        }
        return true;
    }

    private static void ValidateZipEntrySecurity(ZipArchiveEntry entry, ref long headerTotalUncompressed)
    {
        // 1. Check Unix external attributes for symlinks (0120000 = 0xA000) and special devices.
        var unixMode = (entry.ExternalAttributes >> 16) & 0xFFFF;
        var unixFileType = unixMode & UnixFileTypeMask;
        if (unixFileType == UnixSymlinkType)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin archive entry '{entry.FullName}' is a symbolic link (Unix mode 0120000), which is strictly forbidden.");
        }
        if (unixFileType != 0 && unixFileType != UnixRegularFileType && unixFileType != UnixDirectoryType)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin archive entry '{entry.FullName}' has unsupported Unix file type 0x{unixFileType:X4}.");
        }

        // 2. Check DOS/Windows external attributes for reparse points (0x0400).
        if ((entry.ExternalAttributes & WindowsReparsePointAttr) != 0)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin archive entry '{entry.FullName}' carries Windows reparse-point attributes, which are forbidden.");
        }

        // 3. Header-level decompression-bomb checks (also re-verified on actual decompressed bytes!).
        if (entry.Length < 0 || entry.CompressedLength < 0)
        {
            throw new SsisCoreException(PluginErrorCodes.ArchiveViolation, $"Plugin archive entry '{entry.FullName}' has negative size.");
        }

        checked
        {
            headerTotalUncompressed += entry.Length;
        }
        if (headerTotalUncompressed > MaxTotalUncompressedBytes)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin archive uncompressed size exceeds the {MaxTotalUncompressedBytes / (1024 * 1024)} MiB decompression-bomb ceiling.");
        }

        if (entry.Length > MinRatioCheckBytes)
        {
            if (entry.CompressedLength == 0 || (double)entry.Length / entry.CompressedLength > MaxCompressionRatio)
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin archive entry '{entry.FullName}' exceeds the {MaxCompressionRatio:0}x compression-ratio ceiling.");
            }
        }
    }

    private static (long WrittenBytes, string Sha256Hex) ExtractEntryWithBombChecks(
        ZipArchiveEntry entry,
        string destPath,
        ref long actualTotalUncompressed)
    {
        using var src = entry.Open();
        using var dst = new FileStream(destPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);

        var buf = new byte[64 * 1024];
        long entryBytes = 0;
        while (true)
        {
            var read = src.Read(buf, 0, buf.Length);
            if (read <= 0) break;

            entryBytes += read;
            actualTotalUncompressed += read;

            if (actualTotalUncompressed > MaxTotalUncompressedBytes)
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin archive exceeded the {MaxTotalUncompressedBytes / (1024 * 1024)} MiB total uncompressed byte ceiling during extraction.");
            }

            if (entryBytes > MinRatioCheckBytes)
            {
                if (entry.CompressedLength <= 0 || (double)entryBytes / entry.CompressedLength > MaxCompressionRatio)
                {
                    throw new SsisCoreException(
                        PluginErrorCodes.ArchiveViolation,
                        $"Plugin archive entry '{entry.FullName}' exceeded the {MaxCompressionRatio:0}x compression-ratio ceiling during extraction.");
                }
            }

            dst.Write(buf, 0, read);
            sha.AppendData(buf, 0, read);
        }

        return (entryBytes, Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant());
    }

    private static Dictionary<string, string> HashInstalledFiles(string pluginDir)
    {
        var digests = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var fileCount = 0;

        void Walk(string dir, int depth)
        {
            if (depth > 16)
            {
                throw new SsisCoreException(PluginErrorCodes.ArchiveViolation, "Installed plugin directory exceeds max depth.");
            }
            foreach (var entry in Directory.EnumerateFileSystemEntries(dir))
            {
                EnsureNotReparsePoint(entry);
                var attrs = File.GetAttributes(entry);
                if ((attrs & FileAttributes.Directory) != 0)
                {
                    Walk(entry, depth + 1);
                    continue;
                }

                if (++fileCount > MaxEntries)
                {
                    throw new SsisCoreException(PluginErrorCodes.ArchiveViolation, $"Installed plugin exceeds {MaxEntries} files.");
                }

                var rel = Path.GetRelativePath(pluginDir, entry).Replace('\\', '/');
                if (rel.Equals(ManifestFileName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                using var fs = new FileStream(entry, FileMode.Open, FileAccess.Read, FileShare.Read);
                digests[rel] = ComputeStreamSha256Hex(fs);
            }
        }

        Walk(pluginDir, 0);
        return digests;
    }

    private static void VerifyDigestMapExact(
        IReadOnlyDictionary<string, string> expected,
        IReadOnlyDictionary<string, string> actual,
        string sourceLabel)
    {
        foreach (var (path, expectedHex) in expected)
        {
            if (!actual.TryGetValue(path, out var actualHex))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.DigestMismatch,
                    $"Required plugin file '{path}' listed in {sourceLabel} sha256 map is missing.");
            }
            if (!ConstantTimeHexEquals(expectedHex, actualHex))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.DigestMismatch,
                    $"SHA-256 digest mismatch for plugin file '{path}' (expected {expectedHex[..12]}…, got {actualHex[..12]}…).");
            }
        }

        foreach (var actualPath in actual.Keys)
        {
            if (!expected.ContainsKey(actualPath))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.DigestMismatch,
                    $"Unexpected unhashed file '{actualPath}' found in plugin bundle (not listed in varia-plugin.json sha256 map).");
            }
        }
    }

    private static bool ConstantTimeHexEquals(string? left, string? right)
    {
        if (string.IsNullOrEmpty(left) || string.IsNullOrEmpty(right)) return false;
        var a = Encoding.ASCII.GetBytes(left.Trim().ToLowerInvariant());
        var b = Encoding.ASCII.GetBytes(right.Trim().ToLowerInvariant());
        return a.Length == b.Length && CryptographicOperations.FixedTimeEquals(a, b);
    }

    private static string ComputeStreamSha256Hex(Stream stream)
    {
        var hash = SHA256.HashData(stream);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static void EnsureNotReparsePoint(string path)
    {
        var attrs = File.GetAttributes(path);
        if ((attrs & FileAttributes.ReparsePoint) != 0)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Refusing to access symlink or reparse point '{Path.GetFileName(path)}' inside plugin store.");
        }
    }

    private static void EnsureNoReparsePointChain(string rootDir, string targetPath)
    {
        var current = Path.GetFullPath(targetPath);
        var normalizedRoot = Path.GetFullPath(rootDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        while (!string.IsNullOrEmpty(current))
        {
            if (Directory.Exists(current) || File.Exists(current))
            {
                EnsureNotReparsePoint(current);
            }
            if (current.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                .Equals(normalizedRoot, OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
            {
                break;
            }
            current = Path.GetDirectoryName(current);
        }
    }

    private void EnsureStoreRootExists()
    {
        if (!Directory.Exists(StoreRoot))
        {
            CreateSecureDirectory(StoreRoot);
        }
    }

    private static void CreateSecureDirectory(string path)
    {
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        else
        {
            Directory.CreateDirectory(path);
        }
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            Directory.Delete(path, recursive: true);
        }
        catch
        {
            // Best effort cleanup on failure.
        }
    }

    private static string NormalizeShortCreationName(string raw)
    {
        var trimmed = raw.Trim();
        var comma = trimmed.IndexOf(',');
        return comma > 0 ? trimmed[..comma].Trim() : trimmed;
    }
}
