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
        string ProjectName);

    public static IspacImportResult ImportToWorkspace(IspacImportRequest request, ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        var passwordCrypto = crypto ?? SsisPasswordCrypto.Default;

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

        Directory.CreateDirectory(request.DestinationRoot);
        var canonicalDest = SsisPathGuard.CanonicalizeRoot(request.DestinationRoot);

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

        var ssisProject = new SsisProject
        {
            Name = projectName,
            ProjectGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
            DeploymentModel = SsisDeploymentModel.Project,
            TargetServerVersion = archive.TargetServerVersion,
            ProtectionLevel = request.CleanGitMode ? SsisProtectionLevel.DontSaveSensitive : archive.ProtectionLevel,
        };

        // 1. Write Project.params
        var paramCount = 0;
        if (!string.IsNullOrWhiteSpace(archive.ProjectParamsXml))
        {
            var paramsDoc = ProjectParamsSerializer.Parse(archive.ProjectParamsXml);
            paramCount = paramsDoc.Parameters.Count;
            var outParamsXml = ProjectParamsSerializer.Write(paramsDoc, stripSensitive: request.CleanGitMode);
            var paramsPath = SsisPathGuard.ResolveContainedPath(projectFolder, IspacLimits.ProjectParamsEntryName);
            IspacBuilder.WriteUtf8Atomic(paramsPath, outParamsXml);
        }

        // 2. Write *.conmgr
        foreach (var (connName, connXml) in archive.ConnectionManagers.OrderBy(kvp => kvp.Key, StringComparer.Ordinal))
        {
            var connDoc = ConnectionManagerSerializer.Parse(connXml);
            var outConnXml = ConnectionManagerSerializer.Write(connDoc, stripSensitive: request.CleanGitMode);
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
            var pkg = DtsxSerializer.Parse(pkgXml);
            if (request.CleanGitMode)
            {
                pkg.ProtectionLevel = SsisProtectionLevel.DontSaveSensitive;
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
            var outPkgXml = DtsxSerializer.Write(pkg, saveMode, stripSensitive: request.CleanGitMode);
            IspacBuilder.WriteUtf8Atomic(pkgPath, outPkgXml);
            importedPackages.Add(pkgName);
            ssisProject.Packages.Add(new SsisProjectPackageEntry
            {
                Name = pkgName,
                RelativePath = pkgName,
                DtsId = pkg.DtsId,
                EntryPoint = true,
            });
        }

        // 4. Write <ProjectName>.dtproj
        var dtprojFileName = projectName + ".dtproj";
        var dtprojPath = SsisPathGuard.ResolveContainedPath(projectFolder, dtprojFileName);
        IspacBuilder.WriteUtf8Atomic(dtprojPath, SsisProjectSerializer.Write(ssisProject));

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
                ValidateArchiveEntryName(rawName, seenNames);

                var normalizedName = SsisPathGuard.NormalizeRelativeSsisPath(rawName);
                var text = ReadEntryBoundedUtf8(entry, normalizedName, maxUncompressedBytes, ref totalDecompressed);

                if (normalizedName.Equals(IspacLimits.ContentTypesEntryName, StringComparison.OrdinalIgnoreCase))
                {
                    // Parse via hardened SsisXml to ensure well-formed XML with zero DTD/XXE.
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

            var provider = passwordCrypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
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
                packages[name] = DecryptIfNeeded(xml, password, passwordCrypto, name,
                    static (x, pw, c) => c.DecryptPackageXml(x, pw.AsSpan()));
            }

            var (projectName, protectionLevel, targetVersion) = ParseManifestMetadata(manifestXml);

            return new ExtractedArchiveContents(
                ManifestXml: manifestXml,
                ProjectParamsXml: paramsXml,
                ConnectionManagers: conmgrs,
                Packages: packages,
                TotalUncompressedBytes: totalDecompressed,
                ProtectionLevel: protectionLevel,
                TargetServerVersion: targetVersion,
                ProjectName: projectName);
        }
        catch (InvalidDataException)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "The file is not a valid OPC .ispac ZIP archive.");
        }
    }

    internal static void ValidateArchiveEntryName(string rawEntryName, HashSet<string> seenNames)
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

        var normalized = SsisPathGuard.NormalizeRelativeSsisPath(rawEntryName);

        if (!IspacLimits.IsAllowlistedEntry(normalized))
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

    private static (string ProjectName, SsisProtectionLevel ProtectionLevel, SsisTargetServerVersion TargetVersion) ParseManifestMetadata(string manifestXml)
    {
        var doc = SsisXml.Parse(manifestXml);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty @Project.manifest XML.");
        var projectName = "ImportedSsisProject";
        var protectionLevel = SsisProtectionLevel.DontSaveSensitive;
        var targetVersion = SsisTargetServerVersion.SqlServer2022;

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

        return (projectName, protectionLevel, targetVersion);
    }
}
