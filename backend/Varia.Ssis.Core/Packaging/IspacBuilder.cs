using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Packaging;

/// <summary>
/// Pure cross-platform .NET 11 OPC <c>.ispac</c> packager and Package Deployment exporter.
/// Builds deterministic <c>.ispac</c> archives (<c>[Content_Types].xml</c>, <c>@Project.manifest</c>,
/// <c>Project.params</c>, <c>*.conmgr</c>, <c>*.dtsx</c>) directly into <c>bin/</c> WITHOUT mutating
/// Git-tracked source <c>.dtsx</c> files. Supports all 6 SSIS protection levels (failing closed on
/// <c>UserKey</c> DPAPI off-Windows or when DPAPI is unavailable) and injects compiled Tier A &amp; Tier B
/// script binaries strictly into the staged copies inside <c>bin/</c>.
/// </summary>
public static class IspacBuilder
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
    private static readonly JsonSerializerOptions IndentedJson = new() { WriteIndented = true };

    internal sealed record StagedProjectArtifacts(
        SsisProject Project,
        string ProjectDirectory,
        string ManifestXml,
        string? ProjectParamsXml,
        ProjectParamsDocument? ProjectParams,
        Dictionary<string, string> ConnectionManagers,
        Dictionary<string, string> Packages,
        SsisProtectionLevel TargetProtectionLevel,
        int InjectedScriptCount,
        bool RequiresIsolatedWindowsHost,
        List<IspacTierBDiagnostic> TierBScripts,
        bool HasProxyPathParameter,
        List<string> Warnings);

    /// <summary>
    /// Stages the project in memory (never mutating source files) and writes a deterministic OPC <c>.ispac</c>
    /// archive directly to <paramref name="outputStream"/>, returning any build/Tier-B warnings.
    /// </summary>
    public static IReadOnlyList<string> BuildToStream(
        IspacBuildRequest request,
        Stream outputStream,
        ISsisPasswordCrypto? crypto = null) =>
        BuildToStreamCore(request, outputStream, crypto, null, out _);

    /// <summary>Returns an in-memory override for a project .conmgr or an embedded package manager.</summary>
    public delegate string? ExecutionConnectionStringResolver(
        ConnectionManagerDocument connection, string? connectionRelativePath, string? packageRelativePath);

    /// <summary>
    /// Only live Run/Validate can restore SQL passwords after ServerStorage stripping. Never offer
    /// this override to file builds, package exports, or callers writing a general-purpose stream.
    /// </summary>
    public static IReadOnlyList<string> BuildExecutionStream(
        IspacBuildRequest request,
        MemoryStream outputStream,
        ExecutionConnectionStringResolver? resolveConnectionString,
        out bool requiresIsolatedWindowsHost,
        ISsisPasswordCrypto? crypto = null) =>
        BuildToStreamCore(request, outputStream, crypto, resolveConnectionString, out requiresIsolatedWindowsHost);

    private static IReadOnlyList<string> BuildToStreamCore(
        IspacBuildRequest request,
        Stream outputStream,
        ISsisPasswordCrypto? crypto,
        ExecutionConnectionStringResolver? resolveConnectionString,
        out bool requiresIsolatedWindowsHost)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(outputStream);
        var staged = StageProject(
            request.SolutionRoot,
            request.ProjectPath,
            request.Configuration,
            request.ProtectionLevelOverride,
            request.Password,
            request.SourcePassword,
            request.CipherAlgorithm,
            request.CompiledScripts,
            request.CleanGitStripDesignTime,
            crypto ?? SsisPasswordCryptoProvider.LargePackageInstance,
            request.AllowUserKeyForLocalHost,
            request.ScriptTarget,
            resolveConnectionString,
            request.ExecutionPackageName);

        WriteDeterministicOpcArchive(
            outputStream,
            staged.ManifestXml,
            staged.ProjectParamsXml,
            staged.ConnectionManagers,
            staged.Packages);

        requiresIsolatedWindowsHost = staged.RequiresIsolatedWindowsHost;
        return staged.Warnings;
    }

    public static IspacBuildResult Build(IspacBuildRequest request, ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        var passwordCrypto = crypto ?? SsisPasswordCryptoProvider.LargePackageInstance;
        var staged = StageProject(
            request.SolutionRoot,
            request.ProjectPath,
            request.Configuration,
            request.ProtectionLevelOverride,
            request.Password,
            request.SourcePassword,
            request.CipherAlgorithm,
            request.CompiledScripts,
            request.CleanGitStripDesignTime,
            passwordCrypto,
            request.AllowUserKeyForLocalHost);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(request.SolutionRoot);
        var binDir = ResolveBinDirectory(canonicalRoot, staged.ProjectDirectory, request.Configuration, request.OutputDirectory);
        Directory.CreateDirectory(binDir);

        // Write staged .dtsx copies into bin/ (source .dtsx files remain untouched in Git).
        var stagedPackagesDir = SsisPathGuard.ResolveContainedPath(binDir, "staged-packages");
        Directory.CreateDirectory(stagedPackagesDir);
        foreach (var (pkgName, pkgXml) in staged.Packages.OrderBy(kvp => kvp.Key, StringComparer.Ordinal))
        {
            var stagedPkgPath = SsisPathGuard.ResolveContainedPath(stagedPackagesDir, pkgName);
            WriteUtf8Atomic(stagedPkgPath, pkgXml);
        }

        var safeProjectFileName = SanitizeFileStem(staged.Project.Name) + ".ispac";
        var ispacPath = SsisPathGuard.ResolveContainedPath(binDir, safeProjectFileName);
        var tempIspacPath = SsisPathGuard.ResolveContainedPath(binDir, $".{safeProjectFileName}.{Guid.NewGuid():N}.tmp");

        try
        {
            using (var fs = new FileStream(tempIspacPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                WriteDeterministicOpcArchive(
                    fs,
                    staged.ManifestXml,
                    staged.ProjectParamsXml,
                    staged.ConnectionManagers,
                    staged.Packages);
            }

            SsisAtomicFile.ReplaceFile(tempIspacPath, ispacPath);
        }
        catch
        {
            TryDeleteFile(tempIspacPath);
            throw;
        }

        var fileInfo = new FileInfo(ispacPath);
        string shaHex;
        using (var hashStream = new FileStream(ispacPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            shaHex = Convert.ToHexStringLower(SHA256.HashData(hashStream));
        }

        return new IspacBuildResult(
            ProjectName: staged.Project.Name,
            IspacPath: ispacPath,
            StagedBinDirectory: binDir,
            SizeBytes: fileInfo.Length,
            Sha256Hex: shaHex,
            ProtectionLevel: staged.TargetProtectionLevel,
            TargetServerVersion: staged.Project.TargetServerVersion,
            PackageNames: [.. staged.Packages.Keys.OrderBy(k => k, StringComparer.Ordinal)],
            ConnectionManagerNames: [.. staged.ConnectionManagers.Keys.OrderBy(k => k, StringComparer.Ordinal)],
            ProjectParameterCount: staged.ProjectParams?.Parameters.Count ?? 0,
            InjectedScriptCount: staged.InjectedScriptCount,
            TierBScripts: staged.TierBScripts,
            HasProxyPathParameter: staged.HasProxyPathParameter,
            Warnings: staged.Warnings);
    }

    /// <summary>
    /// Exports a Package Deployment bundle (<c>*.dtsx</c> + <c>.dtsConfig</c> + MSDB deployment manifest)
    /// into <c>bin/&lt;Configuration&gt;/PackageDeployment/</c> without dirtying source <c>.dtsx</c> files.
    /// </summary>
    public static PackageDeploymentExportResult ExportPackageDeployment(
        PackageDeploymentExportRequest request,
        ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        var passwordCrypto = crypto ?? SsisPasswordCryptoProvider.LargePackageInstance;
        var staged = StageProject(
            request.SolutionRoot,
            request.ProjectPath,
            request.Configuration,
            request.ProtectionLevelOverride,
            request.Password,
            request.SourcePassword,
            request.CipherAlgorithm,
            request.CompiledScripts,
            cleanGitStripDesignTime: true,
            passwordCrypto);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(request.SolutionRoot);
        var binBase = ResolveBinDirectory(canonicalRoot, staged.ProjectDirectory, request.Configuration, request.OutputDirectory);
        Directory.CreateDirectory(binBase);
        var exportDir = SsisPathGuard.ResolveContainedPath(binBase, "PackageDeployment");
        Directory.CreateDirectory(exportDir);

        var exportedPackages = new List<string>();
        foreach (var (pkgName, pkgXml) in staged.Packages.OrderBy(kvp => kvp.Key, StringComparer.Ordinal))
        {
            var outPath = SsisPathGuard.ResolveContainedPath(exportDir, pkgName);
            WriteUtf8Atomic(outPath, pkgXml);
            exportedPackages.Add(outPath);
        }

        // Generate canonical XML .dtsConfig containing non-sensitive connection strings and project/package settings.
        var configFileName = SanitizeFileStem(staged.Project.Name) + ".dtsConfig";
        var dtsConfigPath = SsisPathGuard.ResolveContainedPath(exportDir, configFileName);
        var dtsConfigXml = BuildDtsConfigXml(staged);
        WriteUtf8Atomic(dtsConfigPath, dtsConfigXml);

        // Generate MSDB deployment manifest metadata (pure file export; never executes dtutil).
        var msdbFolder = string.IsNullOrWhiteSpace(request.MsdbFolderPath)
            ? "\\" + SanitizeFileStem(staged.Project.Name)
            : request.MsdbFolderPath.Trim();
        var msdbManifestPath = SsisPathGuard.ResolveContainedPath(exportDir, "msdb-deploy-manifest.json");
        var msdbPayload = new
        {
            format = "Varia.Ssis.PackageDeployment",
            projectName = staged.Project.Name,
            deploymentModel = "Package",
            targetServerVersion = staged.Project.TargetServerVersion.ToDtprojString(),
            protectionLevel = staged.TargetProtectionLevel.ToString(),
            msdbFolderPath = msdbFolder,
            dtsConfigFile = configFileName,
            packages = staged.Packages.Keys.OrderBy(k => k, StringComparer.Ordinal).Select(pkg => new
            {
                fileName = pkg,
                msdbLogicalPath = msdbFolder.TrimEnd('\\') + "\\" + Path.GetFileNameWithoutExtension(pkg),
            }).ToArray(),
        };
        WriteUtf8Atomic(msdbManifestPath, JsonSerializer.Serialize(msdbPayload, IndentedJson) + "\n");

        long totalExportBytes = new FileInfo(dtsConfigPath).Length + new FileInfo(msdbManifestPath).Length;
        foreach (var pkgPath in exportedPackages)
        {
            totalExportBytes += new FileInfo(pkgPath).Length;
        }

        return new PackageDeploymentExportResult(
            ProjectName: staged.Project.Name,
            ExportDirectory: exportDir,
            ExportedPackagePaths: exportedPackages,
            DtsConfigPath: dtsConfigPath,
            MsdbManifestPath: msdbManifestPath,
            SizeBytes: totalExportBytes,
            ProtectionLevel: staged.TargetProtectionLevel,
            TargetServerVersion: staged.Project.TargetServerVersion,
            ConnectionManagerNames: [.. staged.ConnectionManagers.Keys.OrderBy(k => k, StringComparer.Ordinal)],
            ProjectParameterCount: staged.ProjectParams?.Parameters.Count ?? 0,
            InjectedScriptCount: staged.InjectedScriptCount,
            TierBScripts: staged.TierBScripts,
            HasProxyPathParameter: staged.HasProxyPathParameter,
            Warnings: staged.Warnings);
    }

    internal static StagedProjectArtifacts StageProject(
        string solutionRoot,
        string projectPath,
        string configuration,
        SsisProtectionLevel? protectionLevelOverride,
        string? outputPassword,
        string? sourcePassword,
        SsisCipherAlgorithm cipherAlgorithm,
        IReadOnlyList<IspacCompiledScriptInput>? compiledScripts,
        bool cleanGitStripDesignTime,
        ISsisPasswordCrypto passwordCrypto,
        bool allowUserKeyForLocalHost = false,
        ScriptExecutionTarget? scriptTarget = null,
        ExecutionConnectionStringResolver? resolveConnectionString = null,
        string? executionPackageName = null)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var resolvedProjectPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
        if (!resolvedProjectPath.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Project path must reference a .dtproj file.");
        }

        var projectDir = Path.GetDirectoryName(resolvedProjectPath)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Could not determine project directory.");
        long cumulativeSourceBytes = 0;
        var rawDtprojXml = ReadBoundedTextFile(resolvedProjectPath, ref cumulativeSourceBytes);

        var effectiveSourcePassword = !string.IsNullOrEmpty(sourcePassword) ? sourcePassword : outputPassword;
        var dtprojDoc = ParseAndDecryptDtprojIfNeeded(rawDtprojXml, effectiveSourcePassword, passwordCrypto, allowUserKeyForLocalHost);
        var project = SsisProjectSerializer.ParseDocument(dtprojDoc, Path.GetFileNameWithoutExtension(resolvedProjectPath));

        if (!string.IsNullOrWhiteSpace(configuration) && project.Configurations.Count > 0)
        {
            var matchedConfig = project.Configurations.FirstOrDefault(c =>
                c.Name.Equals(configuration.Trim(), StringComparison.OrdinalIgnoreCase));
            if (matchedConfig is not null)
            {
                project.ActiveConfiguration = matchedConfig.Name;
                project.TargetServerVersion = matchedConfig.TargetServerVersion;
                project.ProtectionLevel = matchedConfig.ProtectionLevel;
            }
        }

        // Check for duplicate package basenames before staging or building the manifest dictionary.
        var seenPackageBasenames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pkgEntry in project.Packages)
        {
            var pkgBaseName = Path.GetFileName(pkgEntry.RelativePath.Replace('\\', '/'));
            if (!seenPackageBasenames.Add(pkgBaseName))
            {
                throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate package entry '{pkgBaseName}' in project '{project.Name}'.");
            }
        }

        var targetProtectionLevel = protectionLevelOverride ?? project.ProtectionLevel;
        ValidateTargetProtectionLevel(targetProtectionLevel, outputPassword, allowUserKeyForLocalHost);
        var preserveDpapiForLocalHost = allowUserKeyForLocalHost
            && targetProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey;
        var anyDpapiArtifact = false;
        var anyRootDpapiArtifact = false;

        var warnings = new List<string>();
        var tierBScripts = new List<IspacTierBDiagnostic>();
        var injectedCount = 0;

        // 1. Load & transform Project.params
        ProjectParamsDocument? paramsDoc = null;
        string? finalParamsXml = null;
        var paramsPath = SsisPathGuard.ResolveContainedPath(projectDir, IspacLimits.ProjectParamsEntryName);
        if (File.Exists(paramsPath))
        {
            var rawParamsXml = ReadBoundedTextFile(paramsPath, ref cumulativeSourceBytes);
            var paramsXDoc = ParseAndDecryptProjectParamsIfNeeded(rawParamsXml, effectiveSourcePassword, passwordCrypto, allowUserKeyForLocalHost);
            var paramsHasDpapi = allowUserKeyForLocalHost && HasDpapiEncryptedPayload(paramsXDoc);
            if (paramsHasDpapi)
            {
                anyDpapiArtifact = true;
                if (IsRootEncryptedData(paramsXDoc)) anyRootDpapiArtifact = true;
            }
            if (preserveDpapiForLocalHost || paramsHasDpapi)
            {
                if (!IsRootEncryptedData(paramsXDoc))
                {
                    NormalizeUnencryptedProjectParamsXml(paramsXDoc);
                    paramsDoc = ProjectParamsSerializer.ParseDocument(paramsXDoc);
                }
                finalParamsXml = SsisXml.WriteCanonical(paramsXDoc);
            }
            else
            {
                paramsDoc = ProjectParamsSerializer.ParseDocument(paramsXDoc);
                finalParamsXml = ApplyProtectionToProjectParams(paramsDoc, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);
            }
        }

        var hasProxyPathParam = paramsDoc?.Parameters.Any(p =>
            p.Name.Equals("ProxyPath", StringComparison.OrdinalIgnoreCase)) == true;

        // 2. Load & transform project Connection Managers (*.conmgr)
        var conmgrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var connEntry in project.ConnectionManagers)
        {
            var connFull = SsisPathGuard.ResolveContainedPath(projectDir, connEntry.RelativePath);
            if (!File.Exists(connFull))
            {
                warnings.Add($"Project connection manager '{connEntry.RelativePath}' was listed in .dtproj but not found on disk.");
                continue;
            }

            var rawConnXml = ReadBoundedTextFile(connFull, ref cumulativeSourceBytes);
            var connXDoc = ParseAndDecryptConnectionManagerIfNeeded(rawConnXml, effectiveSourcePassword, passwordCrypto, allowUserKeyForLocalHost);
            var connHasDpapi = allowUserKeyForLocalHost && HasDpapiEncryptedPayload(connXDoc);
            if (connHasDpapi)
            {
                anyDpapiArtifact = true;
                if (IsRootEncryptedData(connXDoc)) anyRootDpapiArtifact = true;
            }
            string finalConnXml;
            if (preserveDpapiForLocalHost || connHasDpapi)
            {
                finalConnXml = SsisXml.WriteCanonical(connXDoc);
            }
            else
            {
                var connDoc = ConnectionManagerSerializer.ParseElement(
                    connXDoc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document."));
                finalConnXml = resolveConnectionString is not null && targetProtectionLevel == SsisProtectionLevel.ServerStorage
                    ? ConnectionManagerSerializer.Write(connDoc, stripSensitive: true,
                        resolveConnectionString(connDoc, SsisPathGuard.NormalizeRelativeSsisPath(connEntry.RelativePath), null))
                    : ApplyProtectionToConnectionManager(connDoc, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);
            }
            var entryName = Path.GetFileName(connFull);
            if (!conmgrs.TryAdd(entryName, finalConnXml))
            {
                throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate connection manager entry '{entryName}' in project '{project.Name}'.");
            }
        }

        // 3. Load, inject compiled script binaries (into staged in-memory copy ONLY!), & transform packages (*.dtsx)
        var packages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var packageModels = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase);
        var scriptsByPackage = BuildScriptLookup(compiledScripts);
        var requiresIsolatedWindowsHost = false;

        // Build and deployment still include every package. For Run/Validate, follow the actual
        // snapshot's calls so a changed child cannot slip through without script validation.
        var pending = new Queue<SsisProjectPackageEntry>();
        var remaining = project.Packages.ToDictionary(p => Path.GetFileName(p.RelativePath.Replace('\\', '/')), StringComparer.OrdinalIgnoreCase);
        void Include(string[]? names)
        {
            if (names is null)
            {
                foreach (var entry in remaining.Values) pending.Enqueue(entry);
                remaining.Clear();
            }
            else
            {
                foreach (var name in names)
                    if (remaining.Remove(name, out var entry)) pending.Enqueue(entry);
            }
        }
        Include(executionPackageName is null ? null : [executionPackageName]);
        if (executionPackageName is not null && pending.Count == 0)
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "The selected package is no longer in the project.");
        while (pending.TryDequeue(out var pkgEntry))
        {
            var pkgFull = SsisPathGuard.ResolveContainedPath(projectDir, pkgEntry.RelativePath);
            if (!File.Exists(pkgFull))
            {
                throw new FileNotFoundException($"SSIS package '{pkgEntry.RelativePath}' could not be found.", pkgFull);
            }

            var rawPkgXml = ReadBoundedTextFile(pkgFull, ref cumulativeSourceBytes);
            var pkgXDoc = ParseAndDecryptPackageIfNeeded(rawPkgXml, effectiveSourcePassword, passwordCrypto, allowUserKeyForLocalHost);
            var pkgFileName = Path.GetFileName(pkgFull);
            var pkgHasDpapi = allowUserKeyForLocalHost && HasDpapiEncryptedPayload(pkgXDoc);
            if (pkgHasDpapi)
            {
                anyDpapiArtifact = true;
                if (IsRootEncryptedData(pkgXDoc)) anyRootDpapiArtifact = true;
            }

            var preservePkgDpapi = preserveDpapiForLocalHost || pkgHasDpapi;
            if (preservePkgDpapi && IsRootEncryptedData(pkgXDoc))
            {
                // Only ManagedDTS can inspect a whole-package DPAPI envelope.
                requiresIsolatedWindowsHost = true;
                var preservedAllXml = SsisXml.WriteCanonical(pkgXDoc);
                Include(null); // This package may call any other project member.
                if (!packages.TryAdd(pkgFileName, preservedAllXml))
                {
                    throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate package entry '{pkgFileName}' in project '{project.Name}'.");
                }
                continue;
            }

            var pkg = DtsxSerializer.ParseDocument(pkgXDoc);
            if (remaining.Count > 0) Include(ProjectCalls(pkg));

            // Inspect package scripts for Tier B prerequisites & externalized scripts.
            var inspectedScripts = ExternalizedScriptStore.InspectPackageScripts(canonicalRoot, pkgFull, pkg);
            foreach (var script in inspectedScripts)
            {
                if (script.Manifest is not null && IsTierB(script.Manifest.Tier))
                {
                    var proxyParam = string.IsNullOrWhiteSpace(script.Manifest.ProxyPathParameter)
                        ? "$Project::ProxyPath"
                        : script.Manifest.ProxyPathParameter!;
                    var runtimeDeployment = SsisScriptManifestSerializer.ParseRuntimeDeploymentMode(script.Manifest.RuntimeDeployment);
                    tierBScripts.Add(new IspacTierBDiagnostic(
                        PackageName: pkgFileName,
                        ScriptName: script.DisplayName,
                        SourcePath: script.SourcePath,
                        TargetFramework: string.IsNullOrWhiteSpace(script.Manifest.TargetFramework)
                            ? TierBProjectStager.DefaultWorkerTargetFramework
                            : script.Manifest.TargetFramework,
                        DeliveryMode: script.Manifest.ProxyDeliveryMode ?? "verifiedCache",
                        ProxyPathParameter: proxyParam,
                        RuntimeDeployment: runtimeDeployment));
                }
            }

            // Inject compiled Tier A & Tier B binaries strictly into this in-memory staged DtsxPackage copy.
            var packageScripts = scriptsByPackage.GetValueOrDefault(pkgFileName);
            var injectedForPackage = packageScripts is { Count: > 0 };
            if (scriptTarget is { } executionTarget)
            {
                // A child package can run in the same process as the entry package. Prepare every
                // package even after one of them has required an isolated host.
                requiresIsolatedWindowsHost |= PrepareScriptsForExecution(
                    canonicalRoot, pkgFull, pkg, packageScripts, executionTarget, inspectedScripts);
            }
            else if (packageScripts is not null)
            {
                foreach (var scriptInput in packageScripts)
                    InjectCompiledScriptIntoStagedPackage(canonicalRoot, pkgFull, pkg, scriptInput);
            }
            injectedCount += packageScripts?.Count ?? 0;

            var saveMode = cleanGitStripDesignTime ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
            string finalPkgXml;
            if (preservePkgDpapi)
            {
                if (injectedForPackage)
                {
                    // Serialize the staged package with injected Tier A/B script binaries while preserving
                    // ProtectionLevel and all DPAPI <EncryptedData> payloads intact (stripSensitive: false).
                    finalPkgXml = DtsxSerializer.Write(pkg, saveMode, stripSensitive: false);
                }
                else
                {
                    if (cleanGitStripDesignTime)
                    {
                        pkgXDoc.Root?.Element(SsisNamespaces.Dts + "DesignTimeProperties")?.Remove();
                    }
                    finalPkgXml = SsisXml.WriteCanonical(pkgXDoc);
                }
            }
            else
            {
                pkg.ProtectionLevel = targetProtectionLevel;
                if (resolveConnectionString is not null && targetProtectionLevel == SsisProtectionLevel.ServerStorage)
                {
                    var packageRelativePath = SsisPathGuard.NormalizeRelativeSsisPath(pkgEntry.RelativePath);
                    finalPkgXml = DtsxSerializer.Write(pkg, saveMode, stripSensitive: true,
                        conn => resolveConnectionString(conn, null, packageRelativePath));
                }
                else
                {
                    finalPkgXml = ApplyProtectionToPackage(pkg, saveMode, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);
                }
            }

            if (!packages.TryAdd(pkgFileName, finalPkgXml))
            {
                throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate package entry '{pkgFileName}' in project '{project.Name}'.");
            }
            packageModels[pkgFileName] = pkg;
        }

        // 4. Generate Tier B runtime warnings when framework-dependent Tier B scripts are present.
        if (tierBScripts.Count > 0)
        {
            var frameworkDependentScripts = tierBScripts
                .Where(s => s.RuntimeDeployment != RuntimeDeploymentMode.SelfContained)
                .ToList();
            if (frameworkDependentScripts.Count > 0)
            {
                var frameworks = string.Join(", ", frameworkDependentScripts.Select(s => s.TargetFramework).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(s => s, StringComparer.Ordinal));
                warnings.Add($"Project includes {frameworkDependentScripts.Count} Tier B .NET Core proxy script(s) ({frameworks}). Ensure the target SQL Server / SSIS host has the matching .NET runtime installed, or switch scripts to Self-Contained (win-x64) in Script Editor.");
            }
            if (tierBScripts.Any(s => s.DeliveryMode.Equals("proxyPath", StringComparison.OrdinalIgnoreCase)) && !hasProxyPathParam)
            {
                warnings.Add("One or more Tier B scripts use ProxyPath delivery mode, but $Project::ProxyPath is not defined in Project.params.");
            }
        }

        // 5. Build @Project.manifest XML and apply protection level.
        // If local-host UserKey forwarding preserved any DPAPI artifact inside a mixed-level project
        // (e.g. .dtproj declared DontSaveSensitive/ServerStorage while a .dtsx/.conmgr/Project.params had DPAPI),
        // promote the manifest protection level to UserKey so @Project.manifest matches the staged DPAPI entries.
        var manifestProtectionLevel = targetProtectionLevel;
        if (allowUserKeyForLocalHost
            && anyDpapiArtifact
            && targetProtectionLevel is not (SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey))
        {
            manifestProtectionLevel = anyRootDpapiArtifact
                ? SsisProtectionLevel.EncryptAllWithUserKey
                : SsisProtectionLevel.EncryptSensitiveWithUserKey;
        }

        var plainManifestXml = BuildProjectManifestXml(project, manifestProtectionLevel, packages.Keys, conmgrs.Keys, packageModels);
        var finalManifestXml = ApplyProtectionToManifest(plainManifestXml, manifestProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);

        return new StagedProjectArtifacts(
            Project: project,
            ProjectDirectory: projectDir,
            ManifestXml: finalManifestXml,
            ProjectParamsXml: finalParamsXml,
            ProjectParams: paramsDoc,
            ConnectionManagers: conmgrs,
            Packages: packages,
            TargetProtectionLevel: manifestProtectionLevel,
            InjectedScriptCount: injectedCount,
            RequiresIsolatedWindowsHost: requiresIsolatedWindowsHost,
            TierBScripts: tierBScripts,
            HasProxyPathParameter: hasProxyPathParam,
            Warnings: warnings);
    }

    internal static void WriteDeterministicOpcArchive(
        Stream outputStream,
        string manifestXml,
        string? projectParamsXml,
        IReadOnlyDictionary<string, string> connectionManagers,
        IReadOnlyDictionary<string, string> packages)
    {
        var entries = new SortedDictionary<string, string>(StringComparer.Ordinal)
        {
            [IspacLimits.ContentTypesEntryName] = IspacLimits.OpcContentTypesXml,
            [IspacLimits.ProjectManifestEntryName] = manifestXml,
        };

        if (!string.IsNullOrWhiteSpace(projectParamsXml))
        {
            entries[IspacLimits.ProjectParamsEntryName] = projectParamsXml;
        }

        foreach (var (name, xml) in connectionManagers)
        {
            var normalized = SsisPathGuard.NormalizeRelativeSsisPath(name);
            if (!IspacLimits.IsAllowlistedEntry(normalized))
            {
                throw new SsisCoreException(IspacLimits.DisallowedEntryErrorCode, $"Disallowed .ispac entry '{normalized}'.");
            }
            entries[normalized] = xml;
        }

        foreach (var (name, xml) in packages)
        {
            var normalized = SsisPathGuard.NormalizeRelativeSsisPath(name);
            if (!IspacLimits.IsAllowlistedEntry(normalized))
            {
                throw new SsisCoreException(IspacLimits.DisallowedEntryErrorCode, $"Disallowed .ispac entry '{normalized}'.");
            }
            entries[normalized] = xml;
        }

        using var archive = new ZipArchive(outputStream, ZipArchiveMode.Create, leaveOpen: true);
        foreach (var (name, content) in entries)
        {
            var entry = archive.CreateEntry(name, CompressionLevel.Optimal);
            entry.LastWriteTime = IspacLimits.CanonicalEntryTimestamp;
            using var entryStream = entry.Open();
            var bytes = Utf8NoBom.GetBytes(content);
            try { entryStream.Write(bytes, 0, bytes.Length); }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
    }

    internal static string BuildProjectManifestXml(
        SsisProject project,
        SsisProtectionLevel protectionLevel,
        IEnumerable<string> packageEntryNames,
        IEnumerable<string> connectionEntryNames,
        IReadOnlyDictionary<string, DtsxPackage>? packageModels = null)
    {
        var ssisProject = new XElement(
            SsisNamespaces.Ssis + "Project",
            new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName),
            new XAttribute(SsisNamespaces.Ssis + "ProtectionLevel", protectionLevel.ToString()));

        // ManagedDTS Project.OpenProject and SSISDB catalog.deploy_project expect the exact SSIS manifest
        // property set (ProtectionLevel belongs ONLY on the <SSIS:Project> root attribute, TargetServerVersion
        // is the numeric SQL band 150/160/170, and FormatVersion is 1).
        var propsEl = new XElement(SsisNamespaces.Ssis + "Properties");
        var orderedProps = new List<(string Key, string Value)>
        {
            ("ID", !string.IsNullOrWhiteSpace(project.ProjectGuid) ? project.ProjectGuid! : "{00000000-0000-0000-0000-000000000000}"),
            ("Name", project.Name),
            ("VersionMajor", project.Properties.GetValueOrDefault("VersionMajor", "1")),
            ("VersionMinor", project.Properties.GetValueOrDefault("VersionMinor", "0")),
            ("VersionBuild", project.Properties.GetValueOrDefault("VersionBuild", "0")),
            ("VersionComments", project.Properties.GetValueOrDefault("VersionComments", string.Empty)),
            ("CreationDate", project.Properties.GetValueOrDefault("CreationDate", IspacLimits.CanonicalEntryTimestamp.ToString("O", CultureInfo.InvariantCulture))),
            ("CreatorName", project.Properties.GetValueOrDefault("CreatorName", "Varia")),
            ("CreatorComputerName", project.Properties.GetValueOrDefault("CreatorComputerName", "VARIA")),
            ("Description", project.Properties.GetValueOrDefault("Description", string.Empty)),
            ("TargetServerVersion", ((int)project.TargetServerVersion).ToString(CultureInfo.InvariantCulture)),
            ("FormatVersion", "1"),
        };

        foreach (var (key, value) in orderedProps)
        {
            propsEl.Add(new XElement(
                SsisNamespaces.Ssis + "Property",
                new XAttribute(SsisNamespaces.Ssis + "Name", key),
                value));
        }
        ssisProject.Add(propsEl);

        var pkgLookup = new Dictionary<string, SsisProjectPackageEntry>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in project.Packages)
        {
            var baseName = Path.GetFileName(p.RelativePath.Replace('\\', '/'));
            if (!pkgLookup.TryAdd(baseName, p))
            {
                throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate package entry '{baseName}' in project '{project.Name}'.");
            }
        }

        var sortedPackages = packageEntryNames.OrderBy(n => n, StringComparer.Ordinal).ToList();
        var packagesEl = new XElement(SsisNamespaces.Ssis + "Packages");
        foreach (var pkgName in sortedPackages)
        {
            pkgLookup.TryGetValue(pkgName, out var meta);
            packagesEl.Add(new XElement(
                SsisNamespaces.Ssis + "Package",
                new XAttribute(SsisNamespaces.Ssis + "Name", pkgName),
                new XAttribute(SsisNamespaces.Ssis + "EntryPoint", meta is null || meta.EntryPoint ? "1" : "0")));
        }
        ssisProject.Add(packagesEl);

        var connsEl = new XElement(SsisNamespaces.Ssis + "ConnectionManagers");
        foreach (var connName in connectionEntryNames.OrderBy(n => n, StringComparer.Ordinal))
        {
            connsEl.Add(new XElement(
                SsisNamespaces.Ssis + "ConnectionManager",
                new XAttribute(SsisNamespaces.Ssis + "Name", connName)));
        }
        ssisProject.Add(connsEl);

        // Emit <SSIS:DeploymentInfo> with per-package <SSIS:PackageMetaData> required by ManagedDTS and SSISDB.
        var packageInfoEl = new XElement(SsisNamespaces.Ssis + "PackageInfo");
        foreach (var pkgName in sortedPackages)
        {
            pkgLookup.TryGetValue(pkgName, out var meta);
            DtsxPackage? pkgModel = null;
            packageModels?.TryGetValue(pkgName, out pkgModel);

            var pkgId = !string.IsNullOrWhiteSpace(pkgModel?.DtsId)
                ? pkgModel!.DtsId
                : !string.IsNullOrWhiteSpace(meta?.DtsId)
                    ? meta!.DtsId!
                    : "{00000000-0000-0000-0000-000000000000}";
            var pkgDisplayName = !string.IsNullOrWhiteSpace(pkgModel?.ObjectName)
                ? pkgModel!.ObjectName
                : Path.GetFileNameWithoutExtension(pkgName);
            var versionGuid = !string.IsNullOrWhiteSpace(pkgModel?.VersionGuid)
                ? pkgModel!.VersionGuid!
                : pkgId;

            var versionMajor = GetPackageUnknownAttr(pkgModel, "VersionMajor") ?? "1";
            var versionMinor = GetPackageUnknownAttr(pkgModel, "VersionMinor") ?? "0";
            var versionBuild = pkgModel?.VersionBuild?.ToString(CultureInfo.InvariantCulture) ?? "0";
            var versionComments = GetPackageUnknownAttr(pkgModel, "VersionComments") ?? string.Empty;
            var packageFormatVersion = (pkgModel?.PackageFormatVersion ?? 8).ToString(CultureInfo.InvariantCulture);

            var pkgPropsEl = new XElement(
                SsisNamespaces.Ssis + "Properties",
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "ID"), pkgId),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "Name"), pkgDisplayName),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "VersionMajor"), versionMajor),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "VersionMinor"), versionMinor),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "VersionBuild"), versionBuild),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "VersionComments"), versionComments),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "VersionGUID"), versionGuid),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "PackageFormatVersion"), packageFormatVersion),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "Description"), pkgModel?.Description ?? string.Empty),
                new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "ProtectionLevel"), ((int)protectionLevel).ToString(CultureInfo.InvariantCulture)));

            var preserveSensitiveInManifest = protectionLevel is SsisProtectionLevel.EncryptSensitiveWithPassword
                or SsisProtectionLevel.EncryptAllWithPassword;
            var pkgParamsEl = new XElement(SsisNamespaces.Ssis + "Parameters");
            if (pkgModel is not null)
            {
                foreach (var p in pkgModel.PackageParameters)
                {
                    var manifestTypeCode = SsisDataType.FromDtsxVariableTypeCode(p.DataType).ToProjectParamTypeCode();
                    var valueEl = new XElement(
                        SsisNamespaces.Ssis + "Property",
                        new XAttribute(SsisNamespaces.Ssis + "Name", "Value"));
                    if (p.Sensitive)
                    {
                        if (preserveSensitiveInManifest && !string.IsNullOrEmpty(p.Value))
                        {
                            valueEl.Add(new XAttribute(SsisNamespaces.Ssis + "Sensitive", "1"));
                            valueEl.Value = FormatManifestParameterValue(p.Value, manifestTypeCode);
                        }
                    }
                    else
                    {
                        valueEl.Value = FormatManifestParameterValue(p.Value, manifestTypeCode);
                    }

                    var paramProps = new XElement(
                        SsisNamespaces.Ssis + "Properties",
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "ID"), p.DtsId ?? string.Empty),
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "CreationName"), string.Empty),
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "Description"), p.Description ?? string.Empty),
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "IncludeInDebugDump"), "0"),
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "Required"), p.Required ? "1" : "0"),
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "Sensitive"), p.Sensitive ? "1" : "0"),
                        valueEl,
                        new XElement(SsisNamespaces.Ssis + "Property", new XAttribute(SsisNamespaces.Ssis + "Name", "DataType"), manifestTypeCode.ToString(CultureInfo.InvariantCulture)));
                    pkgParamsEl.Add(new XElement(
                        SsisNamespaces.Ssis + "Parameter",
                        new XAttribute(SsisNamespaces.Ssis + "Name", p.ObjectName),
                        paramProps));
                }
            }

            packageInfoEl.Add(new XElement(
                SsisNamespaces.Ssis + "PackageMetaData",
                new XAttribute(SsisNamespaces.Ssis + "Name", pkgName),
                pkgPropsEl,
                pkgParamsEl));
        }

        ssisProject.Add(new XElement(
            SsisNamespaces.Ssis + "DeploymentInfo",
            new XElement(SsisNamespaces.Ssis + "ProjectConnectionParameters"),
            packageInfoEl));

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(ssisProject), omitXmlDeclaration: true);
    }

    internal static string FormatManifestParameterValue(string? rawValue, int manifestTypeCode)
    {
        if (string.IsNullOrWhiteSpace(rawValue))
        {
            return rawValue ?? string.Empty;
        }

        var trimmed = rawValue.Trim();
        switch (manifestTypeCode)
        {
            case (int)TypeCode.Boolean:
                if (trimmed is "-1" or "1" || trimmed.Equals("true", StringComparison.OrdinalIgnoreCase))
                    return "true";
                if (trimmed == "0" || trimmed.Equals("false", StringComparison.OrdinalIgnoreCase))
                    return "false";
                return trimmed;

            case (int)TypeCode.DateTime:
                // ManagedDTS Project.OpenProject parses @Project.manifest and Project.params DateTime values with XmlConvert.ToDateTime (XSD ISO-8601).
                try
                {
                    _ = XmlConvert.ToDateTime(trimmed, XmlDateTimeSerializationMode.RoundtripKind);
                    return trimmed;
                }
                catch (FormatException)
                {
                    if (DateTime.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var invDt)
                        || DateTime.TryParse(trimmed, CultureInfo.GetCultureInfo("en-US"), DateTimeStyles.RoundtripKind, out invDt))
                    {
                        return XmlConvert.ToString(
                            invDt,
                            invDt.Kind == DateTimeKind.Unspecified
                                ? XmlDateTimeSerializationMode.Unspecified
                                : XmlDateTimeSerializationMode.RoundtripKind);
                    }
                    return trimmed;
                }

            default:
                return rawValue;
        }
    }

    private static string? GetPackageUnknownAttr(DtsxPackage? pkg, string localName)
    {
        if (pkg is null) return null;
        foreach (var (k, v) in pkg.UnknownAttributes)
        {
            if (k.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))
            {
                return v;
            }
        }
        return null;
    }

    private static string BuildDtsConfigXml(StagedProjectArtifacts staged)
    {
        var root = new XElement("DTSConfiguration");
        root.Add(new XElement(
            "DTSConfigurationHeading",
            new XElement(
                "DTSConfigurationFileInfo",
                new XAttribute("GeneratedBy", "Varia SQL Manager"),
                new XAttribute("GeneratedFromPackageName", staged.Project.Name),
                new XAttribute("GeneratedDate", IspacLimits.CanonicalEntryTimestamp.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture)))));

        foreach (var (connName, connXml) in staged.ConnectionManagers.OrderBy(k => k.Key, StringComparer.Ordinal))
        {
            try
            {
                var doc = ConnectionManagerSerializer.Parse(connXml);
                var safeConnStr = ConnectionStringSanitizer.StripSensitiveKeys(doc.ConnectionString ?? string.Empty);
                root.Add(new XElement(
                    "Configuration",
                    new XAttribute("ConfiguredType", "Property"),
                    new XAttribute("Path", $"\\Package.Connections[{doc.ObjectName}].Properties[ConnectionString]"),
                    new XAttribute("ValueType", "String"),
                    new XElement("ConfiguredValue", safeConnStr)));
            }
            catch (SsisCoreException)
            {
                // Encrypted connection manager in EncryptAll mode: omit secret details from plaintext .dtsConfig.
                root.Add(new XElement(
                    "Configuration",
                    new XAttribute("ConfiguredType", "Property"),
                    new XAttribute("Path", $"\\Package.Connections[{Path.GetFileNameWithoutExtension(connName)}].Properties[ConnectionString]"),
                    new XAttribute("ValueType", "String"),
                    new XElement("ConfiguredValue", string.Empty)));
            }
        }

        if (staged.ProjectParams is not null)
        {
            foreach (var param in staged.ProjectParams.Parameters.OrderBy(p => p.Name, StringComparer.Ordinal))
            {
                // Never emit sensitive parameter values in plaintext .dtsConfig.
                var configuredValue = param.Sensitive ? string.Empty : (param.Value ?? string.Empty);
                root.Add(new XElement(
                    "Configuration",
                    new XAttribute("ConfiguredType", "Property"),
                    new XAttribute("Path", $"\\Package.Variables[User::{param.Name}].Properties[Value]"),
                    new XAttribute("ValueType", "String"),
                    new XElement("ConfiguredValue", configuredValue)));
            }
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    /// <summary>Direct project references in all containers and event handlers. A dynamic
    /// package choice can reach any package in the project, represented by null.</summary>
    public static string[]? ProjectCalls(DtsxPackage package)
    {
        var calls = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var tasks = new Stack<DtsxExecutable>(package.Executables);
        foreach (var handler in package.EventHandlers)
            foreach (var child in handler.Executables) tasks.Push(child);
        while (tasks.TryPop(out var task))
        {
            foreach (var child in task.Executables) tasks.Push(child);
            foreach (var handler in task.EventHandlers)
                foreach (var child in handler.Executables) tasks.Push(child);
            if (SsisExecutableKinds.Classify(task.CreationName, task.ExecutableType) != "ExecutePackage") continue;
            var settings = task.RawObjectData?.DescendantsAndSelf()
                .FirstOrDefault(e => e.Name.LocalName.Equals("ExecutePackageTask", StringComparison.OrdinalIgnoreCase));
            string? Read(string name) =>
                (settings?.Elements().FirstOrDefault(e => e.Name.LocalName.Equals(name, StringComparison.OrdinalIgnoreCase))?.Value
                ?? settings?.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals(name, StringComparison.OrdinalIgnoreCase))?.Value)?.Trim();
            bool Dynamic(string name) => task.PropertyExpressions.Any(p => p.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
            if (Dynamic("UseProjectReference")) return null;
            var useProject = Read("UseProjectReference");
            // Native Execute Package Tasks use an external connection unless project mode is enabled.
            if (settings is not null && (string.IsNullOrEmpty(useProject) || useProject == "0"
                || string.Equals(useProject, "False", StringComparison.OrdinalIgnoreCase))) continue;
            if (Dynamic("PackageName")) return null;
            var name = Read("PackageName");
            if (string.IsNullOrEmpty(name)) return null;
            calls.Add(Path.GetFileName(name.Replace('\\', '/')));
        }
        return [.. calls];
    }

    // Run and Validate must inspect the actual snapshot. An old embedded DLL is not a fallback
    // for a failed external build, and an empty ScriptProject can silently succeed in ManagedDTS.
    // Returns whether a Local Windows run must use a fresh process.
    public static bool PrepareScriptsForExecution(
        string canonicalRoot,
        string packagePath,
        DtsxPackage package,
        IReadOnlyList<IspacCompiledScriptInput>? inputs,
        ScriptExecutionTarget target,
        IReadOnlyList<SsisPackageScriptEntry>? inspected = null)
    {
        var scripts = inspected ?? ExternalizedScriptStore.InspectPackageScripts(canonicalRoot, packagePath, package);
        var packageName = Path.GetFileName(packagePath);
        foreach (var script in scripts)
        {
            var compiled = inputs?.FirstOrDefault(item =>
                item.PackageName.Equals(packageName, StringComparison.OrdinalIgnoreCase)
                && item.TargetId.Equals(script.TargetId, StringComparison.OrdinalIgnoreCase));
            if (compiled is not null && compiled.CompiledAssemblyBytes.Length > 0)
            {
                // ManagedDTS skips even a compiled Script Task without a nonempty ProjectItem.
                // Supply a placeholder instead of sending external source files to an execution host.
                IReadOnlyList<SsisScriptSourceItem> items = script.Kind == SsisScriptKind.ScriptTask
                    ? [new("ScriptMain.cs", "// Compiled for this run.")]
                    : [];
                // VSTA loads every BinaryItem as a .NET Framework assembly. Only the .NET runner
                // consumes a separate modern worker. ManagedDTS gets the proxy under the VSTA key.
                InjectCompiledScriptIntoStagedPackage(canonicalRoot, packagePath, package, compiled with
                {
                    Sources = items,
                    TierBWorkerBytes = target == ScriptExecutionTarget.LocalDotNet ? compiled.TierBWorkerBytes : null,
                });
            }
            else if (compiled is not null || script.Externalized || script.IsLinked || !script.HasBinary
                || !string.IsNullOrWhiteSpace(script.Binding?.SourcePath))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError,
                    $"Script '{script.DisplayName}' in '{packageName}' has no current compiled assembly. Open the script, save it and build it before running or validating.");
            }

            var (task, component, _) = ExternalizedScriptStore.LocateScriptTarget(package, script.TargetId);
            if (compiled is not null &&
                (task?.RawObjectData?.DescendantsAndSelf().Attributes().Any(a => a.Name.LocalName.Equals("TierBAssemblyPath", StringComparison.OrdinalIgnoreCase)) == true
                 || task?.PropertyExpressions.Any(p => p.Name.Equals("TierBAssemblyPath", StringComparison.OrdinalIgnoreCase)) == true
                 || component?.Properties.Any(p => p.Name.Equals("TierBAssemblyPath", StringComparison.OrdinalIgnoreCase)) == true))
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError,
                    $"Script '{script.DisplayName}' in '{packageName}' overrides the compiled assembly. Remove TierBAssemblyPath before running or validating.");

            // The .NET runner also supports legacy packages containing just a separately named DLL.
            var local = target == ScriptExecutionTarget.LocalDotNet;
            if (task is not null && ScriptTaskProjectCodec.TryRead(task, out var project)
                && (local || project.ProjectItems.Any(item => !string.IsNullOrWhiteSpace(item.Content)))
                && project.BinaryItems.Any(item => IsEntryAssembly(item, project.ProjectName, local))) continue;
            if (component is not null && ScriptComponentCodec.TryRead(component, out var flow)
                && flow.BinaryItems.Any(item => IsEntryAssembly(item, flow.VstaProjectName, local))) continue;

            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError,
                $"Script '{script.DisplayName}' in '{packageName}' has an incomplete script project. Open the script and rebuild it before running or validating.");
        }

        // Inspection includes embedded binaries, event handlers and Script Components. Execute
        // Package can resolve an external package at run time, beyond this snapshot's inspection.
        // Walk the complete parsed graph, including handlers beyond the editor's depth limit.
        static bool InvokesPackage(IEnumerable<DtsxExecutable> tasks) => tasks.Any(task =>
            SsisExecutableKinds.Classify(task.CreationName, task.ExecutableType) == "ExecutePackage"
            || InvokesPackage(task.Executables)
            || task.EventHandlers.Any(handler => InvokesPackage(handler.Executables)));
        return scripts.Count > 0 || InvokesPackage(package.Executables)
            || package.EventHandlers.Any(handler => InvokesPackage(handler.Executables));
    }

    private static bool IsEntryAssembly(SsisScriptBinaryItem item, string project, bool local)
    {
        var file = Path.GetFileName(item.Name.Replace('\\', '/'));
        return item.Bytes.Length > 0 && (file.Equals(project, StringComparison.OrdinalIgnoreCase)
            || file.Equals(project + ".dll", StringComparison.OrdinalIgnoreCase)
            || (local && file.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)));
    }

    private static void InjectCompiledScriptIntoStagedPackage(
        string canonicalRoot,
        string packagePath,
        DtsxPackage package,
        IspacCompiledScriptInput input)
    {
        var sources = input.Sources ?? ResolveExistingScriptSources(canonicalRoot, packagePath, package, input.TargetId);
        ExternalizedScriptStore.InjectCompiledScript(
            package,
            input.TargetId,
            sources,
            input.CompiledAssemblyBytes,
            input.AssemblyName);

        // For Tier B scripts using self-extracting cache delivery, embed the compiled .NET worker payload
        // as an additional binary item inside the staged script copy (never touching source .dtsx).
        if (IsTierB(input.Tier) && input.TierBWorkerBytes is { Length: > 0 })
        {
            var (exec, comp, _) = ExternalizedScriptStore.LocateScriptTarget(package, input.TargetId);
            var workerEntryName = string.IsNullOrWhiteSpace(input.TierBWorkerFileName)
                ? "bin/VariaProxyWorker.dll"
                : SsisPathGuard.NormalizeRelativeSsisPath(input.TierBWorkerFileName);

            if (comp is not null)
            {
                var scProject = ScriptComponentCodec.Read(comp);
                scProject.BinaryItems.RemoveAll(b => b.Name.Equals(workerEntryName, StringComparison.OrdinalIgnoreCase));
                scProject.BinaryItems.Add(new SsisScriptBinaryItem(workerEntryName, input.TierBWorkerBytes));
                ScriptComponentCodec.Write(comp, scProject, includeBinaries: true);
            }
            else if (exec is not null)
            {
                var stProject = ScriptTaskProjectCodec.Read(exec);
                stProject.BinaryItems.RemoveAll(b => b.Name.Equals(workerEntryName, StringComparison.OrdinalIgnoreCase));
                stProject.BinaryItems.Add(new SsisScriptBinaryItem(workerEntryName, input.TierBWorkerBytes));
                ScriptTaskProjectCodec.Write(exec, stProject, includeBinaries: true);
            }
        }
    }

    private static IReadOnlyList<SsisScriptSourceItem> ResolveExistingScriptSources(
        string canonicalRoot,
        string packagePath,
        DtsxPackage package,
        string targetId)
    {
        var entries = ExternalizedScriptStore.InspectPackageScripts(canonicalRoot, packagePath, package);
        var match = entries.FirstOrDefault(e =>
            e.TargetId.Equals(targetId, StringComparison.OrdinalIgnoreCase)
            || e.VstaProjectName.Equals(targetId, StringComparison.OrdinalIgnoreCase)
            || e.DisplayName.Equals(targetId, StringComparison.OrdinalIgnoreCase));

        if (match is not null && match.Externalized)
        {
            var (_, sources) = ExternalizedScriptStore.ReadExternalFolder(canonicalRoot, match.SourcePath);
            return sources;
        }

        var (exec, comp, _) = ExternalizedScriptStore.LocateScriptTarget(package, targetId);
        if (comp is not null)
        {
            return ScriptComponentCodec.Read(comp).SourceItems;
        }
        if (exec is not null)
        {
            return ScriptTaskProjectCodec.Read(exec).ProjectItems;
        }
        return [];
    }

    private static Dictionary<string, List<IspacCompiledScriptInput>> BuildScriptLookup(
        IReadOnlyList<IspacCompiledScriptInput>? compiledScripts)
    {
        var lookup = new Dictionary<string, List<IspacCompiledScriptInput>>(StringComparer.OrdinalIgnoreCase);
        if (compiledScripts is null)
        {
            return lookup;
        }

        foreach (var item in compiledScripts)
        {
            var pkgKey = Path.GetFileName(item.PackageName);
            if (!lookup.TryGetValue(pkgKey, out var list))
            {
                list = [];
                lookup[pkgKey] = list;
            }
            list.Add(item);
        }
        return lookup;
    }

    private static void ValidateTargetProtectionLevel(
        SsisProtectionLevel level,
        string? password,
        bool allowUserKeyForLocalHost = false)
    {
        switch (level)
        {
            case SsisProtectionLevel.DontSaveSensitive:
            case SsisProtectionLevel.ServerStorage:
                return;
            case SsisProtectionLevel.EncryptSensitiveWithPassword:
            case SsisProtectionLevel.EncryptAllWithPassword:
                if (string.IsNullOrEmpty(password))
                {
                    throw new SsisCoreException(
                        SsisCryptoErrorCodes.InvalidPassword,
                        $"Protection level '{level}' requires a non-empty encryption password.");
                }
                return;
            case SsisProtectionLevel.EncryptSensitiveWithUserKey:
            case SsisProtectionLevel.EncryptAllWithUserKey:
                if (allowUserKeyForLocalHost)
                {
                    return;
                }
                // Fail closed unconditionally in the cross-platform packager: UserKey DPAPI encryption
                // is intentionally refused so sensitive secrets can never be written unencrypted.
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"Protection level '{level}' requires Windows DPAPI (UserKey), which is refused in cross-platform builds so secrets are never written unencrypted. Choose DontSaveSensitive, ServerStorage, or a password protection level.");
            default:
                throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedProtectionLevel, $"Unsupported SSIS protection level '{level}'.");
        }
    }

    private static string ApplyProtectionToProjectParams(
        ProjectParamsDocument doc,
        SsisProtectionLevel targetLevel,
        string? password,
        SsisCipherAlgorithm algorithm,
        ISsisPasswordCrypto crypto)
    {
        // Normalize in-memory Boolean (-1/True) and US-culture DateTime values to XSD-valid formats
        // required by ManagedDTS Project.OpenProject without mutating source Project.params on disk.
        foreach (var param in doc.Parameters)
        {
            if (param.RawEncryptedValueElement is null && string.IsNullOrEmpty(param.Salt) && !string.IsNullOrWhiteSpace(param.Value))
            {
                param.Value = FormatManifestParameterValue(param.Value, param.DataType);
            }
        }

        if (targetLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage)
        {
            return ProjectParamsSerializer.Write(doc, stripSensitive: true);
        }

        var xml = ProjectParamsSerializer.Write(doc, stripSensitive: false);
        if (targetLevel is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword)
        {
            var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
            return provider.EncryptProjectParamsXml(xml, password.AsSpan(), targetLevel, algorithm);
        }

        return xml;
    }

    private static void NormalizeUnencryptedProjectParamsXml(XDocument paramsXDoc)
    {
        var root = paramsXDoc.Root;
        if (root is null) return;

        foreach (var paramEl in root.Elements().Where(e => e.Name.LocalName == "Parameter"))
        {
            var propsEl = paramEl.Elements().FirstOrDefault(e => e.Name.LocalName == "Properties");
            if (propsEl is null) continue;

            int? dataType = null;
            XElement? valueEl = null;
            var isSensitive = false;
            foreach (var prop in propsEl.Elements().Where(e => e.Name.LocalName == "Property"))
            {
                var name = prop.Attributes().FirstOrDefault(a => a.Name.LocalName == "Name")?.Value;
                if (name == "DataType" && int.TryParse(prop.Value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var dt))
                {
                    dataType = dt;
                }
                else if (name == "Sensitive")
                {
                    var sv = prop.Value.Trim();
                    if (sv is "1" or "-1" || sv.Equals("true", StringComparison.OrdinalIgnoreCase))
                        isSensitive = true;
                }
                else if (name == "Value")
                {
                    valueEl = prop;
                }
            }

            if (valueEl is null || dataType is null || isSensitive || valueEl.HasElements) continue;
            var hasEncAttr = valueEl.Attributes().Any(a =>
                a.Name.LocalName is "Salt" or "IV"
                || (a.Name.LocalName == "Sensitive" && (a.Value.Trim() is "1" or "-1" || a.Value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase))));
            if (hasEncAttr || string.IsNullOrWhiteSpace(valueEl.Value)) continue;

            var normalized = FormatManifestParameterValue(valueEl.Value, dataType.Value);
            if (!string.Equals(normalized, valueEl.Value, StringComparison.Ordinal))
            {
                valueEl.Value = normalized;
            }
        }
    }

    private static string ApplyProtectionToConnectionManager(
        ConnectionManagerDocument doc,
        SsisProtectionLevel targetLevel,
        string? password,
        SsisCipherAlgorithm algorithm,
        ISsisPasswordCrypto crypto)
    {
        if (targetLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage)
        {
            return ConnectionManagerSerializer.Write(doc, stripSensitive: true);
        }

        var xml = ConnectionManagerSerializer.Write(doc, stripSensitive: false);
        if (targetLevel is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword)
        {
            var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
            return provider.EncryptConnectionManagerXml(xml, password.AsSpan(), targetLevel, algorithm);
        }

        return xml;
    }

    private static string ApplyProtectionToPackage(
        DtsxPackage package,
        DtsxSaveMode saveMode,
        SsisProtectionLevel targetLevel,
        string? password,
        SsisCipherAlgorithm algorithm,
        ISsisPasswordCrypto crypto)
    {
        var stripSensitive = targetLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage;
        var xml = DtsxSerializer.Write(package, saveMode, stripSensitive: stripSensitive);
        if (targetLevel is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword)
        {
            var effectiveCrypto = ReferenceEquals(crypto, SsisPasswordCryptoProvider.Instance)
                ? SsisPasswordCryptoProvider.LargePackageInstance
                : crypto;
            return effectiveCrypto.EncryptPackageXml(xml, password.AsSpan(), targetLevel, algorithm);
        }

        return xml;
    }

    private static string ApplyProtectionToManifest(
        string plainManifestXml,
        SsisProtectionLevel targetLevel,
        string? password,
        SsisCipherAlgorithm algorithm,
        ISsisPasswordCrypto crypto)
    {
        if (targetLevel is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword)
        {
            var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
            return provider.EncryptProjectManifestXml(plainManifestXml, password.AsSpan(), targetLevel, algorithm);
        }

        return plainManifestXml;
    }

    private static XDocument ParseAndDecryptDtprojIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto, bool allowUserKeyForLocalHost = false)
    {
        var doc = SsisXml.Parse(rawXml, IspacLimits.LargePackageXmlLimits);
        if (!HasPasswordEncryptedElement(doc))
        {
            if (!allowUserKeyForLocalHost)
            {
                EnsureNoDpapiPayload(doc, ".dtproj");
            }
            else if (IsRootEncryptedData(doc))
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Whole-file DPAPI UserKey-encrypted .dtproj cannot be parsed offline to stage an .ispac archive.");
            }
            return doc;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected .dtproj must be unlocked before building.");
        }
        var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
        var decrypted = provider.DecryptDtprojXml(rawXml, password.AsSpan());
        return SsisXml.Parse(decrypted, IspacLimits.LargePackageXmlLimits);
    }

    private static XDocument ParseAndDecryptProjectParamsIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto, bool allowUserKeyForLocalHost = false)
    {
        var doc = SsisXml.Parse(rawXml, IspacLimits.LargePackageXmlLimits);
        if (!HasPasswordEncryptedElement(doc))
        {
            if (!allowUserKeyForLocalHost)
            {
                EnsureNoDpapiPayload(doc, "Project.params");
            }
            return doc;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected Project.params must be unlocked before building.");
        }
        var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
        var decrypted = provider.DecryptProjectParamsXml(rawXml, password.AsSpan());
        return SsisXml.Parse(decrypted, IspacLimits.LargePackageXmlLimits);
    }

    private static XDocument ParseAndDecryptConnectionManagerIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto, bool allowUserKeyForLocalHost = false)
    {
        var doc = SsisXml.Parse(rawXml, IspacLimits.LargePackageXmlLimits);
        if (!HasPasswordEncryptedElement(doc))
        {
            if (!allowUserKeyForLocalHost)
            {
                EnsureNoDpapiPayload(doc, ".conmgr");
            }
            return doc;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected connection manager must be unlocked before building.");
        }
        var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
        var decrypted = provider.DecryptConnectionManagerXml(rawXml, password.AsSpan());
        return SsisXml.Parse(decrypted, IspacLimits.LargePackageXmlLimits);
    }

    private static XDocument ParseAndDecryptPackageIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto, bool allowUserKeyForLocalHost = false)
    {
        var doc = SsisXml.Parse(rawXml, IspacLimits.LargePackageXmlLimits);
        if (!HasPasswordEncryptedElement(doc))
        {
            if (!allowUserKeyForLocalHost)
            {
                EnsureNoDpapiPayload(doc, ".dtsx");
            }
            return doc;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected package must be unlocked before building.");
        }
        var effectiveCrypto = ReferenceEquals(crypto, SsisPasswordCryptoProvider.Instance)
            ? SsisPasswordCryptoProvider.LargePackageInstance
            : crypto;
        var decrypted = effectiveCrypto.DecryptPackageXml(rawXml, password.AsSpan());
        return SsisXml.Parse(decrypted, IspacLimits.LargePackageXmlLimits);
    }

    private static bool IsRootEncryptedData(XDocument doc) =>
        doc.Root is not null && doc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);

    private static void EnsureNoDpapiPayload(XDocument doc, string label)
    {
        if (HasDpapiEncryptedPayload(doc))
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"DPAPI UserKey-encrypted {label} cannot be decrypted without Windows DPAPI.");
        }
    }

    private static string ReadBoundedTextFile(string path, ref long cumulativeBytes)
    {
        var info = new FileInfo(path);
        var length = info.Length;
        if (length > IspacLimits.MaxSingleEntryBytes)
        {
            throw new SsisCoreException(
                IspacLimits.ArchiveTooLargeErrorCode,
                $"Source file '{Path.GetFileName(path)}' ({length:N0} bytes) exceeds the {IspacLimits.MaxSingleEntryBytes / (1024 * 1024)} MiB single-entry limit.");
        }
        if (cumulativeBytes + length > IspacLimits.MaxUncompressedBytes)
        {
            throw new SsisCoreException(
                IspacLimits.ArchiveTooLargeErrorCode,
                $"Total project source size exceeds the {IspacLimits.MaxUncompressedBytes / (1024 * 1024)} MiB limit.");
        }
        cumulativeBytes += length;
        return File.ReadAllText(path, Encoding.UTF8);
    }

    public static bool LooksPasswordEncrypted(string xml, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits ?? IspacLimits.LargePackageXmlLimits);
        return HasPasswordEncryptedElement(doc);
    }

    public static void EnsureNoDpapiPayload(string xml, string label, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits ?? IspacLimits.LargePackageXmlLimits);
        if (HasDpapiEncryptedPayload(doc))
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"DPAPI UserKey-encrypted {label} cannot be decrypted without Windows DPAPI.");
        }
    }

    private static bool HasPasswordEncryptedElement(XDocument doc)
    {
        foreach (var el in doc.Descendants())
        {
            var hasSalt = el.Attributes().Any(a =>
                a.Name.LocalName.Equals("Salt", StringComparison.Ordinal)
                && !string.IsNullOrWhiteSpace(a.Value));
            if (hasSalt)
            {
                return true;
            }
        }
        return false;
    }

    public static bool HasDpapiEncryptedPayload(XDocument doc)
    {
        // 1. Any <EncryptedData> element without a Salt attribute is DPAPI-encrypted (not password-encrypted).
        foreach (var el in doc.Descendants())
        {
            if (el.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal))
            {
                var hasSalt = el.Attributes().Any(a =>
                    a.Name.LocalName.Equals("Salt", StringComparison.Ordinal)
                    && !string.IsNullOrWhiteSpace(a.Value));
                if (!hasSalt)
                {
                    return true;
                }
            }
        }

        // 2. Check whether the XML document declares a UserKey protection level (modern attr, legacy Property, or manifest element).
        var isUserKeyLevel = DeclaresUserKeyProtectionLevel(doc);
        if (!isUserKeyLevel)
        {
            return false;
        }

        // 3. Under UserKey protection level, reject any <CipherValue> without Salt OR any Sensitive="1"/"true" payload with non-empty content.
        foreach (var el in doc.Descendants())
        {
            if (el.Name.LocalName.Equals("CipherValue", StringComparison.Ordinal)
                && !string.IsNullOrWhiteSpace(el.Value))
            {
                var insidePasswordEncrypted = el.Ancestors().Any(a =>
                    a.Attributes().Any(attr =>
                        attr.Name.LocalName.Equals("Salt", StringComparison.Ordinal)
                        && !string.IsNullOrWhiteSpace(attr.Value)));
                if (!insidePasswordEncrypted)
                {
                    return true;
                }
            }

            var isSensitiveAttr = el.Attributes().Any(a =>
                a.Name.LocalName.Equals("Sensitive", StringComparison.Ordinal)
                && (a.Value.Trim() is "1" or "-1" || a.Value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase)));
            if (isSensitiveAttr && (!string.IsNullOrWhiteSpace(el.Value) || el.HasElements))
            {
                return true;
            }

            if (el.Name.LocalName.Equals("Property", StringComparison.Ordinal)
                && el.Attributes().Any(a => a.Name.LocalName.Equals("Name", StringComparison.Ordinal) && a.Value == "Sensitive")
                && (el.Value.Trim() is "1" or "-1" || el.Value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase))
                && el.Parent is not null)
            {
                var valueEl = el.Parent.Elements().FirstOrDefault(sib =>
                    sib.Name.LocalName.Equals("Property", StringComparison.Ordinal)
                    && sib.Attributes().Any(a => a.Name.LocalName.Equals("Name", StringComparison.Ordinal) && a.Value == "Value"));
                if (valueEl is not null && !string.IsNullOrWhiteSpace(valueEl.Value))
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static bool DeclaresUserKeyProtectionLevel(XDocument doc)
    {
        var root = doc.Root;
        if (root is null) return false;

        foreach (var attr in root.Attributes())
        {
            if (attr.Name.LocalName.Equals("ProtectionLevel", StringComparison.Ordinal)
                && IsUserKeyToken(attr.Value))
            {
                return true;
            }
        }

        foreach (var el in root.Descendants())
        {
            if (el.Name.LocalName.Equals("ProtectionLevel", StringComparison.Ordinal)
                && IsUserKeyToken(el.Value))
            {
                return true;
            }
            if (el.Name.LocalName.Equals("Property", StringComparison.Ordinal)
                && el.Attributes().Any(a => a.Name.LocalName.Equals("Name", StringComparison.Ordinal) && a.Value == "ProtectionLevel")
                && IsUserKeyToken(el.Value))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsUserKeyToken(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var v = raw.Trim();
        return v is "1" or "4"
            || v.Equals("EncryptSensitiveWithUserKey", StringComparison.OrdinalIgnoreCase)
            || v.Equals("EncryptAllWithUserKey", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsTierB(string? tier) =>
        !string.IsNullOrWhiteSpace(tier)
        && (tier.Equals("TierB", StringComparison.OrdinalIgnoreCase)
            || tier.Equals("tier-b", StringComparison.OrdinalIgnoreCase)
            || tier.Equals("dotnet", StringComparison.OrdinalIgnoreCase));

    private static string ResolveBinDirectory(string canonicalRoot, string projectDir, string configuration, string? outputDirectory)
    {
        if (!string.IsNullOrWhiteSpace(outputDirectory))
        {
            return SsisPathGuard.ResolveContainedPath(canonicalRoot, outputDirectory);
        }

        var safeConfig = SanitizeFileStem(string.IsNullOrWhiteSpace(configuration) ? "Development" : configuration);
        var binRelative = Path.Combine("bin", safeConfig);
        return SsisPathGuard.ResolveContainedPath(projectDir, binRelative);
    }

    private static readonly HashSet<string> WindowsReservedDeviceNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    public static bool IsReservedWindowsDeviceName(string segment)
    {
        if (string.IsNullOrWhiteSpace(segment)) return false;
        var dot = segment.IndexOf('.');
        var stem = (dot >= 0 ? segment[..dot] : segment).TrimEnd(' ');
        return WindowsReservedDeviceNames.Contains(stem);
    }

    public static string SanitizeFileStem(string raw)
    {
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw.Trim())
        {
            if (char.IsLetterOrDigit(ch) || ch is '_' or '-' or '.')
            {
                sb.Append(ch);
            }
            else if (ch == ' ')
            {
                sb.Append('_');
            }
        }
        var result = sb.ToString().Trim('.', ' ');
        if (result.Length == 0)
        {
            return "SsisProject";
        }
        if (IsReservedWindowsDeviceName(result))
        {
            return "_" + result;
        }
        return result;
    }

    internal static void WriteUtf8Atomic(string targetPath, string content) =>
        SsisAtomicFile.WriteUtf8Atomic(targetPath, content, createDirectory: true);

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // Best-effort cleanup.
        }
    }
}
