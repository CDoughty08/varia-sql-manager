using System.IO.Compression;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Packaging;

/// <summary>
/// Hardened OPC <c>.ispac</c> extractor and Clean-Git workspace scaffolder.
/// Enforces:
/// <list type="bullet">
/// <item><see cref="SsisPathGuard"/> Zip-Slip refusal and canonical destination containment</item>
/// <item>Strict OPC entry allowlist (<c>[Content_Types].xml</c>, <c>@Project.manifest</c>, <c>Project.params</c>, <c>*.conmgr</c>, <c>*.dtsx</c>)</item>
/// <item><c>.git</c> segment refusal and duplicate-entry rejection (case-insensitive)</item>
/// <item>Streaming 256 MiB uncompressed byte cap counting actual decompressed bytes (decompression-bomb proof)</item>
/// </list>
/// </summary>
public static class IspacExtractor
{
    private const int StreamReadChunkSize = 64 * 1024;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    internal sealed record ExtractedArchiveContents(
        string ManifestXml,
        string? ProjectParamsXml,
        Dictionary<string, string> ConnectionManagers,
        Dictionary<string, string> Packages,
        long TotalUncompressedBytes,
        SsisProtectionLevel ProtectionLevel,
        SsisTargetServerVersion TargetServerVersion,
        string ProjectName,
        IReadOnlyDictionary<string, bool>? PackageEntryPoints = null);

    /// <summary>
    /// Validates a destination root path BEFORE creating any directory on disk: rejects UNC/device/ADS/NUL/
    /// traversal/<c>.git</c>/reserved-device paths and canonicalizes the nearest existing ancestor via
    /// <see cref="SsisPathGuard"/> so invalid or refused imports never create stray folders.
    /// </summary>
    public static string ValidateDestinationRootBeforeCreate(string destinationRoot)
    {
        if (string.IsNullOrWhiteSpace(destinationRoot))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder path is required.");
        }

        var trimmed = destinationRoot.Trim();
        if (trimmed.Contains('\0', StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder path contains NUL characters.");
        }

        // Reject UNC (\\server\share, //server/share) and Windows device paths (\\?\, \\.\).
        if (trimmed.StartsWith(@"\\", StringComparison.Ordinal) || trimmed.StartsWith("//", StringComparison.Ordinal))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "UNC and device destination paths are refused.");
        }

        if (!Path.IsPathFullyQualified(trimmed))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder path must be fully qualified.");
        }

        // Reject Alternate Data Streams (':' anywhere after the Windows drive prefix like C:\).
        var colonCheckStart = trimmed.Length >= 2 && char.IsAsciiLetter(trimmed[0]) && trimmed[1] == ':' ? 2 : 0;
        if (trimmed.IndexOf(':', colonCheckStart) >= 0)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder path contains an alternate data stream or invalid colon.");
        }

        // Inspect raw segments BEFORE Path.GetFullPath collapses traversal segments like '..'.
        var rawSegments = trimmed.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries);
        for (var i = 0; i < rawSegments.Length; i++)
        {
            var seg = rawSegments[i];
            if (i == 0 && seg.Length == 2 && char.IsAsciiLetter(seg[0]) && seg[1] == ':')
            {
                continue;
            }
            if (seg == ".." || seg == ".")
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder path must not contain relative traversal segments.");
            }
            if (seg.Equals(".git", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder path must not target a .git directory.");
            }
            if (IspacBuilder.IsReservedWindowsDeviceName(seg))
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Destination folder path contains reserved Windows device name '{seg}'.");
            }
        }

        var normalized = Path.GetFullPath(trimmed).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var root = Path.GetPathRoot(normalized)?.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (string.IsNullOrEmpty(normalized) || string.Equals(normalized, root, StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination folder cannot be a filesystem root directory.");
        }

        // Walk up to the nearest existing ancestor and validate it through SsisPathGuard (rejects symlinks/reparse points).
        var pendingSegments = new Stack<string>();
        var probe = normalized;
        while (!Directory.Exists(probe))
        {
            if (File.Exists(probe))
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Destination path '{probe}' points to an existing file.");
            }
            var parent = Path.GetDirectoryName(probe);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, probe, StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(SsisErrorCodes.PathViolation, "Destination parent directory does not exist.");
            }
            pendingSegments.Push(Path.GetFileName(probe));
            probe = parent;
        }

        var canonicalAncestor = SsisPathGuard.CanonicalizeRoot(probe);
        if (pendingSegments.Count == 0)
        {
            return canonicalAncestor;
        }

        var relSubpath = Path.Combine(pendingSegments.ToArray());
        return SsisPathGuard.ResolveContainedPath(canonicalAncestor, relSubpath);
    }

    public static IspacImportResult ImportToWorkspace(IspacImportRequest request, ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        var passwordCrypto = crypto ?? SsisPasswordCrypto.Default;

        // Validate destination root BEFORE touching the filesystem or creating any directories.
        var validatedDest = ValidateDestinationRootBeforeCreate(request.DestinationRoot);

        if (string.IsNullOrWhiteSpace(request.IspacPath) || !File.Exists(request.IspacPath))
        {
            throw new FileNotFoundException("The requested .ispac archive could not be found.", request.IspacPath);
        }

        var fileInfo = new FileInfo(request.IspacPath);
        if (fileInfo.Length > IspacLimits.MaxArchiveFileBytes)
        {
            throw new SsisCoreException(
                IspacLimits.ArchiveTooLargeErrorCode,
                $"The .ispac archive exceeds the maximum size limit of {IspacLimits.MaxArchiveFileBytes / (1024 * 1024)} MiB.");
        }

        ExtractedArchiveContents archive;
        using (var fs = new FileStream(request.IspacPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            archive = ReadArchiveContents(
                fs,
                request.Password,
                passwordCrypto,
                request.MaxUncompressedBytes,
                request.MaxEntries);
        }

        var preservePasswordEncryption = !request.CleanGitMode
            && archive.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword;
        if (preservePasswordEncryption && string.IsNullOrEmpty(request.Password))
        {
            throw new SsisCoreException(
                IspacLimits.LockedProjectErrorCode,
                "Password-protected archive requires its password to preserve encryption when Clean-Git mode is disabled.");
        }

        // Only create destination directories AFTER both path validation AND archive validation succeed!
        Directory.CreateDirectory(validatedDest);
        var canonicalDest = SsisPathGuard.CanonicalizeRoot(validatedDest);

        var projectName = !string.IsNullOrWhiteSpace(request.ProjectNameOverride)
            ? IspacBuilder.SanitizeFileStem(request.ProjectNameOverride)
            : IspacBuilder.SanitizeFileStem(archive.ProjectName);

        var projectFolder = request.CreateSolution
            ? SsisPathGuard.ResolveContainedPath(canonicalDest, projectName)
            : canonicalDest;
        Directory.CreateDirectory(projectFolder);

        var warnings = new List<string>();
        var importedPackages = new List<string>();
        var importedConnections = new List<string>();
        var extractedScriptCount = 0;

        var effectiveLevel = request.CleanGitMode ? SsisProtectionLevel.DontSaveSensitive : archive.ProtectionLevel;
        var effectivePkgCrypto = ReferenceEquals(passwordCrypto, SsisPasswordCryptoProvider.Instance)
            ? SsisPasswordCryptoProvider.LargePackageInstance
            : passwordCrypto;
        var provider = effectivePkgCrypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.LargePackageInstance;

        var ssisProject = new SsisProject
        {
            Name = projectName,
            ProjectGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            DeploymentModel = SsisDeploymentModel.Project,
            TargetServerVersion = archive.TargetServerVersion,
            ProtectionLevel = effectiveLevel,
        };

        // 1. Write Project.params (strip sensitive values whenever not encrypting on disk so zero plaintext secrets touch disk).
        var stripSensitiveOnDisk = !preservePasswordEncryption;
        var paramCount = 0;
        if (!string.IsNullOrWhiteSpace(archive.ProjectParamsXml))
        {
            var paramsDoc = ProjectParamsSerializer.Parse(archive.ProjectParamsXml);
            paramCount = paramsDoc.Parameters.Count;
            var outParamsXml = ProjectParamsSerializer.Write(paramsDoc, stripSensitive: stripSensitiveOnDisk);
            if (preservePasswordEncryption)
            {
                outParamsXml = provider.EncryptProjectParamsXml(outParamsXml, request.Password.AsSpan(), effectiveLevel, SsisCipherAlgorithm.Aes256Cbc);
            }
            var paramsPath = SsisPathGuard.ResolveContainedPath(projectFolder, IspacLimits.ProjectParamsEntryName);
            IspacBuilder.WriteUtf8Atomic(paramsPath, outParamsXml);
        }

        // 2. Write *.conmgr (re-encrypting when CleanGitMode == false on password-protected archives).
        foreach (var (connName, connXml) in archive.ConnectionManagers.OrderBy(kvp => kvp.Key, StringComparer.Ordinal))
        {
            var connDoc = ConnectionManagerSerializer.Parse(connXml);
            var outConnXml = ConnectionManagerSerializer.Write(connDoc, stripSensitive: stripSensitiveOnDisk);
            if (preservePasswordEncryption)
            {
                outConnXml = provider.EncryptConnectionManagerXml(outConnXml, request.Password.AsSpan(), effectiveLevel, SsisCipherAlgorithm.Aes256Cbc);
            }
            var connPath = SsisPathGuard.ResolveContainedPath(projectFolder, connName);
            IspacBuilder.WriteUtf8Atomic(connPath, outConnXml);
            importedConnections.Add(connName);
            ssisProject.ConnectionManagers.Add(new SsisProjectConnectionEntry
            {
                Name = connName,
                RelativePath = connName,
                DtsId = connDoc.DtsId,
            });
        }

        // 3. Write *.dtsx, seed .varia/<Package>.dtsx.varia.json, and optionally extract embedded scripts.
        foreach (var (pkgName, pkgXml) in archive.Packages.OrderBy(kvp => kvp.Key, StringComparer.Ordinal))
        {
            var pkg = DtsxSerializer.Parse(pkgXml, IspacLimits.LargePackageXmlLimits);
            if (request.CleanGitMode)
            {
                pkg.ProtectionLevel = SsisProtectionLevel.DontSaveSensitive;
            }
            else if (preservePasswordEncryption)
            {
                pkg.ProtectionLevel = effectiveLevel;
            }

            var pkgPath = SsisPathGuard.ResolveContainedPath(projectFolder, pkgName);

            // Seed .varia/<Package>.dtsx.varia.json from <DTS:DesignTimeProperties> before stripping it!
            var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalDest, pkgPath, pkg, persistIfSeeded: true);
            _ = sidecar;

            if (request.ExtractScripts)
            {
                var scripts = ExternalizedScriptStore.InspectPackageScripts(canonicalDest, pkgPath, pkg);
                foreach (var script in scripts)
                {
                    try
                    {
                        _ = ExternalizedScriptStore.ExtractToExternalFolder(
                            canonicalDest,
                            pkgPath,
                            pkg,
                            script.TargetId,
                            archive.TargetServerVersion,
                            explicitSourcePath: null,
                            stripSourceBinaries: request.CleanGitMode);
                        extractedScriptCount++;
                    }
                    catch (SsisCoreException ex)
                    {
                        warnings.Add($"Could not extract script '{script.DisplayName}' in '{pkgName}': {ex.Message}");
                    }
                }
            }

            var saveMode = request.CleanGitMode ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
            var outPkgXml = DtsxSerializer.Write(pkg, saveMode, stripSensitive: stripSensitiveOnDisk);
            if (preservePasswordEncryption)
            {
                outPkgXml = effectivePkgCrypto.EncryptPackageXml(outPkgXml, request.Password.AsSpan(), effectiveLevel, SsisCipherAlgorithm.Aes256Cbc);
            }
            IspacBuilder.WriteUtf8Atomic(pkgPath, outPkgXml);
            importedPackages.Add(pkgName);
            ssisProject.Packages.Add(new SsisProjectPackageEntry
            {
                Name = pkgName,
                RelativePath = pkgName,
                DtsId = pkg.DtsId,
                EntryPoint = archive.PackageEntryPoints is not null
                    && archive.PackageEntryPoints.TryGetValue(pkgName, out var entryPoint)
                        ? entryPoint
                        : true,
            });
        }

        // 4. Write <ProjectName>.dtproj (encrypting via EncryptDtprojXml when preserving password protection).
        var dtprojFileName = projectName + ".dtproj";
        var dtprojPath = SsisPathGuard.ResolveContainedPath(projectFolder, dtprojFileName);
        var outDtprojXml = SsisProjectSerializer.Write(ssisProject);
        if (preservePasswordEncryption)
        {
            outDtprojXml = provider.EncryptDtprojXml(outDtprojXml, request.Password.AsSpan(), effectiveLevel, SsisCipherAlgorithm.Aes256Cbc);
        }
        IspacBuilder.WriteUtf8Atomic(dtprojPath, outDtprojXml);

        // 5. Write optional <ProjectName>.sln
        string? solutionPath = null;
        if (request.CreateSolution)
        {
            var slnFileName = projectName + ".sln";
            solutionPath = SsisPathGuard.ResolveContainedPath(canonicalDest, slnFileName);
            var solution = new SsisSolution { Format = SsisSolutionFormat.Sln };
            solution.Projects.Add(new SsisSolutionProject
            {
                Name = projectName,
                RelativePath = $"{projectName}\\{dtprojFileName}",
                ProjectGuid = ssisProject.ProjectGuid.Trim('{', '}'),
                TypeGuid = SsisSolutionProject.SsisProjectTypeGuidModern,
            });
            IspacBuilder.WriteUtf8Atomic(solutionPath, SsisSolutionSerializer.WriteSln(solution));
        }

        return new IspacImportResult(
            ProjectName: projectName,
            DestinationRoot: canonicalDest,
            SolutionPath: solutionPath,
            ProjectFilePath: dtprojPath,
            ProtectionLevel: ssisProject.ProtectionLevel,
            TargetServerVersion: archive.TargetServerVersion,
            ImportedPackages: importedPackages,
            ImportedConnectionManagers: importedConnections,
            ProjectParameterCount: paramCount,
            ExtractedScriptCount: extractedScriptCount,
            TotalUncompressedBytes: archive.TotalUncompressedBytes,
            Warnings: warnings);
    }

    /// <summary>
    /// Reads and validates an OPC <c>.ispac</c> stream enforcing Zip-Slip refusal, allowlisted entries,
    /// <c>.git</c> refusal, duplicate-entry rejection, and a hard streaming uncompressed-byte cap.
    /// </summary>
    internal static ExtractedArchiveContents ReadArchiveContents(
        Stream ispacStream,
        string? password,
        ISsisPasswordCrypto passwordCrypto,
        long maxUncompressedBytes = IspacLimits.MaxUncompressedBytes,
        int maxEntries = IspacLimits.MaxEntries)
    {
        if (maxUncompressedBytes <= 0 || maxUncompressedBytes > IspacLimits.MaxUncompressedBytes)
        {
            maxUncompressedBytes = IspacLimits.MaxUncompressedBytes;
        }
        if (maxEntries <= 0 || maxEntries > IspacLimits.MaxEntries)
        {
            maxEntries = IspacLimits.MaxEntries;
        }

        try
        {
            using var archive = new ZipArchive(ispacStream, ZipArchiveMode.Read, leaveOpen: true);
            if (archive.Entries.Count == 0)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "The .ispac archive is empty.");
            }
            if (archive.Entries.Count > maxEntries)
            {
                throw new SsisCoreException(
                    IspacLimits.ArchiveTooLargeErrorCode,
                    $"The .ispac archive contains {archive.Entries.Count} entries, exceeding the maximum allowed {maxEntries}.");
            }

            var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string? rawManifest = null;
            string? rawParams = null;
            var rawConmgrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var rawPackages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            long totalDecompressed = 0;

            foreach (var entry in archive.Entries)
            {
                var rawName = entry.FullName;
                var normalizedName = ValidateAndNormalizeArchiveEntryName(rawName, seenNames);
                var text = ReadEntryBoundedUtf8(entry, normalizedName, maxUncompressedBytes, ref totalDecompressed);

                if (IspacLimits.IsOpcMetadataEntry(normalizedName)
                    || normalizedName.Equals(IspacLimits.ContentTypesEntryName, StringComparison.OrdinalIgnoreCase))
                {
                    // Parse via hardened SsisXml to ensure well-formed XML with zero DTD/XXE; do not write OPC metadata parts to disk.
                    _ = SsisXml.Parse(text);
                }
                else if (normalizedName.Equals(IspacLimits.ProjectManifestEntryName, StringComparison.OrdinalIgnoreCase))
                {
                    rawManifest = text;
                }
                else if (normalizedName.Equals(IspacLimits.ProjectParamsEntryName, StringComparison.OrdinalIgnoreCase))
                {
                    rawParams = text;
                }
                else if (normalizedName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase))
                {
                    rawConmgrs[normalizedName] = text;
                }
                else if (normalizedName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
                {
                    rawPackages[normalizedName] = text;
                }
            }

            if (rawManifest is null)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "The .ispac archive is missing required '@Project.manifest'.");
            }

            var effectivePkgCrypto = ReferenceEquals(passwordCrypto, SsisPasswordCryptoProvider.Instance)
                ? SsisPasswordCryptoProvider.LargePackageInstance
                : passwordCrypto;
            var provider = effectivePkgCrypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.LargePackageInstance;
            var manifestXml = DecryptIfNeeded(rawManifest, password, provider, "@Project.manifest",
                static (xml, pw, c) => c.DecryptProjectManifestXml(xml, pw.AsSpan()));
            var paramsXml = rawParams is null
                ? null
                : DecryptIfNeeded(rawParams, password, provider, "Project.params",
                    static (xml, pw, c) => c.DecryptProjectParamsXml(xml, pw.AsSpan()));

            var conmgrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (name, xml) in rawConmgrs)
            {
                conmgrs[name] = DecryptIfNeeded(xml, password, provider, name,
                    static (x, pw, c) => c.DecryptConnectionManagerXml(x, pw.AsSpan()));
            }

            var packages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (name, xml) in rawPackages)
            {
                packages[name] = DecryptIfNeeded(xml, password, effectivePkgCrypto, name,
                    static (x, pw, c) => c.DecryptPackageXml(x, pw.AsSpan()));
            }

            var (projectName, protectionLevel, targetVersion, packageEntryPoints) = ParseManifestMetadata(manifestXml);

            return new ExtractedArchiveContents(
                ManifestXml: manifestXml,
                ProjectParamsXml: paramsXml,
                ConnectionManagers: conmgrs,
                Packages: packages,
                TotalUncompressedBytes: totalDecompressed,
                ProtectionLevel: protectionLevel,
                TargetServerVersion: targetVersion,
                ProjectName: projectName,
                PackageEntryPoints: packageEntryPoints);
        }
        catch (InvalidDataException)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "The file is not a valid OPC .ispac ZIP archive.");
        }
    }

    internal static void ValidateArchiveEntryName(string rawEntryName, HashSet<string> seenNames) =>
        _ = ValidateAndNormalizeArchiveEntryName(rawEntryName, seenNames);

    internal static string ValidateAndNormalizeArchiveEntryName(string rawEntryName, HashSet<string> seenNames)
    {
        if (string.IsNullOrWhiteSpace(rawEntryName))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Archive contains an empty entry path.");
        }

        // Refuse directory entries, traversal, drive letters, UNC, ADS, reserved names, and .git via SsisPathGuard!
        if (rawEntryName.EndsWith('/') || rawEntryName.EndsWith('\\'))
        {
            throw new SsisCoreException(IspacLimits.DisallowedEntryErrorCode, $"Archive contains disallowed directory entry '{rawEntryName}'.");
        }

        // Reject percent-encoded control characters, path separators, or drive/ADS colons before URI unescaping.
        if (rawEntryName.Contains("%00", StringComparison.OrdinalIgnoreCase)
            || rawEntryName.Contains("%2f", StringComparison.OrdinalIgnoreCase)
            || rawEntryName.Contains("%5c", StringComparison.OrdinalIgnoreCase)
            || rawEntryName.Contains("%3a", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Archive entry '{rawEntryName}' contains disallowed percent-encoded path characters.");
        }

        var unescaped = rawEntryName.Contains('%', StringComparison.Ordinal)
            ? Uri.UnescapeDataString(rawEntryName)
            : rawEntryName;

        var normalized = SsisPathGuard.NormalizeRelativeSsisPath(unescaped);

        if (!IspacLimits.IsAllowlistedEntry(normalized) && !IspacLimits.IsOpcMetadataEntry(normalized))
        {
            throw new SsisCoreException(
                IspacLimits.DisallowedEntryErrorCode,
                $"Archive entry '{normalized}' is not in the OPC .ispac allowlist.");
        }

        if (!seenNames.Add(normalized))
        {
            throw new SsisCoreException(
                IspacLimits.DuplicateEntryErrorCode,
                $"Archive contains duplicate entry '{normalized}'.");
        }

        return normalized;
    }

    private static string ReadEntryBoundedUtf8(
        ZipArchiveEntry entry,
        string entryName,
        long maxTotalBytes,
        ref long totalReadAcrossArchive)
    {
        var singleCap = Math.Min(IspacLimits.MaxSingleEntryBytes, maxTotalBytes);
        using var entryStream = entry.Open();
        using var ms = new MemoryStream();
        var buffer = new byte[StreamReadChunkSize];
        long entryRead = 0;

        while (true)
        {
            var n = entryStream.Read(buffer, 0, buffer.Length);
            if (n <= 0)
            {
                break;
            }

            entryRead += n;
            totalReadAcrossArchive += n;
            if (entryRead > singleCap || totalReadAcrossArchive > maxTotalBytes)
            {
                throw new SsisCoreException(
                    IspacLimits.ArchiveTooLargeErrorCode,
                    $"Decompressing '{entryName}' exceeded the {maxTotalBytes / (1024 * 1024)} MiB streaming uncompressed cap (possible decompression bomb).");
            }

            ms.Write(buffer, 0, n);
        }

        var bytes = ms.ToArray();
        var start = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        return Encoding.UTF8.GetString(bytes, start, bytes.Length - start);
    }

    private static string DecryptIfNeeded<TCrypto>(
        string rawXml,
        string? password,
        TCrypto crypto,
        string label,
        Func<string, string, TCrypto, string> decrypt)
    {
        if (!IspacBuilder.LooksPasswordEncrypted(rawXml))
        {
            IspacBuilder.EnsureNoDpapiPayload(rawXml, label);
            return rawXml;
        }

        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(
                IspacLimits.LockedProjectErrorCode,
                $"The .ispac archive entry '{label}' is password-protected. Provide the project password to unlock it.");
        }

        return decrypt(rawXml, password, crypto);
    }

    private static (string ProjectName, SsisProtectionLevel ProtectionLevel, SsisTargetServerVersion TargetVersion, Dictionary<string, bool> PackageEntryPoints) ParseManifestMetadata(string manifestXml)
    {
        var doc = SsisXml.Parse(manifestXml);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty @Project.manifest XML.");
        var projectName = "ImportedSsisProject";
        var protectionLevel = SsisProtectionLevel.DontSaveSensitive;
        var targetVersion = SsisTargetServerVersion.SqlServer2022;
        var packageEntryPoints = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);

        var protAttr = root.Attributes().FirstOrDefault(a => a.Name.LocalName == "ProtectionLevel")?.Value;
        if (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var parsedRootProt))
        {
            protectionLevel = parsedRootProt;
        }

        var propsEl = root.Elements().FirstOrDefault(e => e.Name.LocalName == "Properties");
        if (propsEl is not null)
        {
            foreach (var prop in propsEl.Elements().Where(e => e.Name.LocalName == "Property"))
            {
                var name = prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "Name")?.Value;
                if (name == "Name" && !string.IsNullOrWhiteSpace(prop.Value))
                {
                    projectName = prop.Value.Trim();
                }
                else if (name == "ProtectionLevel" && SsisEnumParsing.TryParseProtectionLevel(prop.Value, out var parsedPropProt))
                {
                    protectionLevel = parsedPropProt;
                }
                else if (name == "TargetServerVersion" && SsisEnumParsing.TryParseTargetServerVersion(prop.Value, out var parsedVer))
                {
                    targetVersion = parsedVer;
                }
            }
        }

        var packagesEl = root.Elements().FirstOrDefault(e => e.Name.LocalName == "Packages");
        if (packagesEl is not null)
        {
            foreach (var pkgEl in packagesEl.Elements().Where(e => e.Name.LocalName == "Package"))
            {
                var rawPkgName = pkgEl.Attributes().FirstOrDefault(a => a.Name.LocalName == "Name")?.Value;
                if (string.IsNullOrWhiteSpace(rawPkgName))
                {
                    continue;
                }

                var unescapedName = rawPkgName.Contains('%', StringComparison.Ordinal)
                    ? Uri.UnescapeDataString(rawPkgName)
                    : rawPkgName;
                var pkgFileName = Path.GetFileName(unescapedName.Replace('\\', '/'));
                var entryPointAttr = pkgEl.Attributes().FirstOrDefault(a => a.Name.LocalName == "EntryPoint")?.Value;
                var entryPoint = entryPointAttr is null
                    || entryPointAttr == "1"
                    || entryPointAttr.Equals("true", StringComparison.OrdinalIgnoreCase);
                packageEntryPoints[pkgFileName] = entryPoint;
            }
        }

        return (projectName, protectionLevel, targetVersion, packageEntryPoints);
    }
}
