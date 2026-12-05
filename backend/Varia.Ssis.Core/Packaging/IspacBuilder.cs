using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;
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
        ISsisPasswordCrypto? crypto = null)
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
            request.DpapiProtect,
            crypto ?? SsisPasswordCrypto.Default);

        WriteDeterministicOpcArchive(
            outputStream,
            staged.ManifestXml,
            staged.ProjectParamsXml,
            staged.ConnectionManagers,
            staged.Packages);

        return staged.Warnings;
    }

    public static IspacBuildResult Build(IspacBuildRequest request, ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(request);
        var passwordCrypto = crypto ?? SsisPasswordCrypto.Default;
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
            request.DpapiProtect,
            passwordCrypto);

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

            File.Move(tempIspacPath, ispacPath, overwrite: true);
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
        var passwordCrypto = crypto ?? SsisPasswordCrypto.Default;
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
            request.DpapiProtect,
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

        return new PackageDeploymentExportResult(
            ProjectName: staged.Project.Name,
            ExportDirectory: exportDir,
            ExportedPackagePaths: exportedPackages,
            DtsConfigPath: dtsConfigPath,
            MsdbManifestPath: msdbManifestPath,
            ProtectionLevel: staged.TargetProtectionLevel,
            InjectedScriptCount: staged.InjectedScriptCount,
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
        Func<byte[], byte[]>? dpapiProtect,
        ISsisPasswordCrypto passwordCrypto)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var resolvedProjectPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
        if (!resolvedProjectPath.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Project path must reference a .dtproj file.");
        }

        var projectDir = Path.GetDirectoryName(resolvedProjectPath)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Could not determine project directory.");
        var rawDtprojXml = File.ReadAllText(resolvedProjectPath, Encoding.UTF8);

        var effectiveSourcePassword = !string.IsNullOrEmpty(sourcePassword) ? sourcePassword : outputPassword;
        var decryptedDtprojXml = DecryptDtprojIfNeeded(rawDtprojXml, effectiveSourcePassword, passwordCrypto);
        var project = SsisProjectSerializer.Parse(decryptedDtprojXml, Path.GetFileNameWithoutExtension(resolvedProjectPath));

        var targetProtectionLevel = protectionLevelOverride ?? project.ProtectionLevel;
        ValidateTargetProtectionLevel(targetProtectionLevel, outputPassword, dpapiProtect);

        var warnings = new List<string>();
        var tierBScripts = new List<IspacTierBDiagnostic>();
        var injectedCount = 0;

        // 1. Load & transform Project.params
        ProjectParamsDocument? paramsDoc = null;
        string? finalParamsXml = null;
        var paramsPath = SsisPathGuard.ResolveContainedPath(projectDir, IspacLimits.ProjectParamsEntryName);
        if (File.Exists(paramsPath))
        {
            var rawParamsXml = File.ReadAllText(paramsPath, Encoding.UTF8);
            var plainParamsXml = DecryptProjectParamsIfNeeded(rawParamsXml, effectiveSourcePassword, passwordCrypto);
            paramsDoc = ProjectParamsSerializer.Parse(plainParamsXml);
            finalParamsXml = ApplyProtectionToProjectParams(paramsDoc, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);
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

            var rawConnXml = File.ReadAllText(connFull, Encoding.UTF8);
            var plainConnXml = DecryptConnectionManagerIfNeeded(rawConnXml, effectiveSourcePassword, passwordCrypto);
            var connDoc = ConnectionManagerSerializer.Parse(plainConnXml);
            var finalConnXml = ApplyProtectionToConnectionManager(connDoc, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);
            var entryName = Path.GetFileName(connFull);
            if (!conmgrs.TryAdd(entryName, finalConnXml))
            {
                throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate connection manager entry '{entryName}' in project '{project.Name}'.");
            }
        }

        // 3. Load, inject compiled script binaries (into staged in-memory copy ONLY!), & transform packages (*.dtsx)
        var packages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var scriptsByPackage = BuildScriptLookup(compiledScripts);

        foreach (var pkgEntry in project.Packages)
        {
            var pkgFull = SsisPathGuard.ResolveContainedPath(projectDir, pkgEntry.RelativePath);
            if (!File.Exists(pkgFull))
            {
                throw new FileNotFoundException($"SSIS package '{pkgEntry.RelativePath}' could not be found.", pkgFull);
            }

            var rawPkgXml = File.ReadAllText(pkgFull, Encoding.UTF8);
            var plainPkgXml = DecryptPackageIfNeeded(rawPkgXml, effectiveSourcePassword, passwordCrypto);
            var pkg = DtsxSerializer.Parse(plainPkgXml);
            var pkgFileName = Path.GetFileName(pkgFull);

            // Inspect package scripts for Tier B prerequisites & externalized scripts.
            var inspectedScripts = ExternalizedScriptStore.InspectPackageScripts(canonicalRoot, pkgFull, pkg);
            foreach (var script in inspectedScripts)
            {
                if (script.Manifest is not null && IsTierB(script.Manifest.Tier))
                {
                    var proxyParam = string.IsNullOrWhiteSpace(script.Manifest.ProxyPathParameter)
                        ? "$Project::ProxyPath"
                        : script.Manifest.ProxyPathParameter!;
                    tierBScripts.Add(new IspacTierBDiagnostic(
                        PackageName: pkgFileName,
                        ScriptName: script.DisplayName,
                        SourcePath: script.SourcePath,
                        TargetFramework: script.Manifest.TargetFramework ?? "net8.0",
                        DeliveryMode: script.Manifest.ProxyDeliveryMode ?? "verifiedCache",
                        ProxyPathParameter: proxyParam));
                }
            }

            // Inject compiled Tier A & Tier B binaries strictly into this in-memory staged DtsxPackage copy.
            if (scriptsByPackage.TryGetValue(pkgFileName, out var packageScripts))
            {
                foreach (var scriptInput in packageScripts)
                {
                    InjectCompiledScriptIntoStagedPackage(canonicalRoot, pkgFull, pkg, scriptInput);
                    injectedCount++;
                }
            }

            pkg.ProtectionLevel = targetProtectionLevel;
            var saveMode = cleanGitStripDesignTime ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
            var finalPkgXml = ApplyProtectionToPackage(pkg, saveMode, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);
            if (!packages.TryAdd(pkgFileName, finalPkgXml))
            {
                throw new SsisCoreException(IspacLimits.DuplicateEntryErrorCode, $"Duplicate package entry '{pkgFileName}' in project '{project.Name}'.");
            }
        }

        // 4. Generate Tier B runtime warnings when Tier B scripts are present.
        if (tierBScripts.Count > 0)
        {
            var frameworks = string.Join(", ", tierBScripts.Select(s => s.TargetFramework).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(s => s, StringComparer.Ordinal));
            warnings.Add($"Project includes {tierBScripts.Count} Tier B .NET Core proxy script(s) ({frameworks}). Ensure the target SQL Server / SSIS host has the matching .NET runtime installed.");
            if (tierBScripts.Any(s => s.DeliveryMode.Equals("proxyPath", StringComparison.OrdinalIgnoreCase)) && !hasProxyPathParam)
            {
                warnings.Add("One or more Tier B scripts use ProxyPath delivery mode, but $Project::ProxyPath is not defined in Project.params.");
            }
        }

        // 5. Build @Project.manifest XML and apply protection level.
        var plainManifestXml = BuildProjectManifestXml(project, targetProtectionLevel, packages.Keys, conmgrs.Keys);
        var finalManifestXml = ApplyProtectionToManifest(plainManifestXml, targetProtectionLevel, outputPassword, cipherAlgorithm, passwordCrypto);

        return new StagedProjectArtifacts(
            Project: project,
            ProjectDirectory: projectDir,
            ManifestXml: finalManifestXml,
            ProjectParamsXml: finalParamsXml,
            ProjectParams: paramsDoc,
            ConnectionManagers: conmgrs,
            Packages: packages,
            TargetProtectionLevel: targetProtectionLevel,
            InjectedScriptCount: injectedCount,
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
            entryStream.Write(bytes, 0, bytes.Length);
        }
    }

    internal static string BuildProjectManifestXml(
        SsisProject project,
        SsisProtectionLevel protectionLevel,
        IEnumerable<string> packageEntryNames,
        IEnumerable<string> connectionEntryNames)
    {
        var ssisProject = new XElement(
            SsisNamespaces.Ssis + "Project",
            new XAttribute(XNamespace.Xmlns + "SSIS", SsisNamespaces.Ssis.NamespaceName),
            new XAttribute(SsisNamespaces.Ssis + "ProtectionLevel", protectionLevel.ToString()));

        var propsEl = new XElement(SsisNamespaces.Ssis + "Properties");
        var props = new Dictionary<string, string>(project.Properties, StringComparer.Ordinal)
        {
            ["Name"] = project.Name,
            ["ProtectionLevel"] = protectionLevel.ToString(),
            ["VersionMajor"] = project.Properties.GetValueOrDefault("VersionMajor", "1"),
            ["VersionMinor"] = project.Properties.GetValueOrDefault("VersionMinor", "0"),
            ["VersionBuild"] = project.Properties.GetValueOrDefault("VersionBuild", "0"),
            ["TargetServerVersion"] = project.TargetServerVersion.ToDtprojString(),
        };
        if (!string.IsNullOrWhiteSpace(project.ProjectGuid))
        {
            props["ID"] = project.ProjectGuid;
        }

        foreach (var (key, value) in props.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            propsEl.Add(new XElement(
                SsisNamespaces.Ssis + "Property",
                new XAttribute(SsisNamespaces.Ssis + "Name", key),
                value));
        }
        ssisProject.Add(propsEl);

        var pkgLookup = project.Packages.ToDictionary(
            p => Path.GetFileName(p.RelativePath),
            p => p,
            StringComparer.OrdinalIgnoreCase);

        var packagesEl = new XElement(SsisNamespaces.Ssis + "Packages");
        foreach (var pkgName in packageEntryNames.OrderBy(n => n, StringComparer.Ordinal))
        {
            pkgLookup.TryGetValue(pkgName, out var meta);
            var pkgEl = new XElement(
                SsisNamespaces.Ssis + "Package",
                new XAttribute(SsisNamespaces.Ssis + "Name", pkgName),
                new XAttribute(SsisNamespaces.Ssis + "EntryPoint", meta is null || meta.EntryPoint ? "1" : "0"));
            if (!string.IsNullOrWhiteSpace(meta?.DtsId))
            {
                pkgEl.Add(new XAttribute(SsisNamespaces.Ssis + "ID", meta.DtsId));
            }
            packagesEl.Add(pkgEl);
        }
        ssisProject.Add(packagesEl);

        var connLookup = project.ConnectionManagers.ToDictionary(
            c => Path.GetFileName(c.RelativePath),
            c => c,
            StringComparer.OrdinalIgnoreCase);

        var connsEl = new XElement(SsisNamespaces.Ssis + "ConnectionManagers");
        foreach (var connName in connectionEntryNames.OrderBy(n => n, StringComparer.Ordinal))
        {
            connLookup.TryGetValue(connName, out var meta);
            var connEl = new XElement(
                SsisNamespaces.Ssis + "ConnectionManager",
                new XAttribute(SsisNamespaces.Ssis + "Name", connName));
            if (!string.IsNullOrWhiteSpace(meta?.DtsId))
            {
                connEl.Add(new XAttribute(SsisNamespaces.Ssis + "ID", meta.DtsId));
            }
            connsEl.Add(connEl);
        }
        ssisProject.Add(connsEl);

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(ssisProject), omitXmlDeclaration: true);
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
                scProject.BinaryItems.Add(new SsisScriptBinaryItem(workerEntryName, input.TierBWorkerBytes));
                ScriptComponentCodec.Write(comp, scProject, includeBinaries: true);
            }
            else if (exec is not null)
            {
                var stProject = ScriptTaskProjectCodec.Read(exec);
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
        Func<byte[], byte[]>? dpapiProtect)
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
                // Fail-closed off-Windows OR when DPAPI protection delegate is unavailable.
                if (!OperatingSystem.IsWindows() || dpapiProtect is null)
                {
                    throw new SsisCoreException(
                        SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                        $"Protection level '{level}' requires Windows DPAPI (UserKey), which is unavailable in cross-platform builds. Choose DontSaveSensitive, ServerStorage, or a password protection level.");
                }
                return;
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
        if (targetLevel == SsisProtectionLevel.DontSaveSensitive)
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

    private static string ApplyProtectionToConnectionManager(
        ConnectionManagerDocument doc,
        SsisProtectionLevel targetLevel,
        string? password,
        SsisCipherAlgorithm algorithm,
        ISsisPasswordCrypto crypto)
    {
        if (targetLevel == SsisProtectionLevel.DontSaveSensitive)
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
        var stripSensitive = targetLevel == SsisProtectionLevel.DontSaveSensitive;
        var xml = DtsxSerializer.Write(package, saveMode, stripSensitive: stripSensitive);
        if (targetLevel is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword)
        {
            return crypto.EncryptPackageXml(xml, password.AsSpan(), targetLevel, algorithm);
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

    private static string DecryptDtprojIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto)
    {
        if (!LooksPasswordEncrypted(rawXml))
        {
            EnsureNoDpapiPayload(rawXml, ".dtproj");
            return rawXml;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected .dtproj must be unlocked before building.");
        }
        var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
        return provider.DecryptDtprojXml(rawXml, password.AsSpan());
    }

    private static string DecryptProjectParamsIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto)
    {
        if (!LooksPasswordEncrypted(rawXml))
        {
            EnsureNoDpapiPayload(rawXml, "Project.params");
            return rawXml;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected Project.params must be unlocked before building.");
        }
        var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
        return provider.DecryptProjectParamsXml(rawXml, password.AsSpan());
    }

    private static string DecryptConnectionManagerIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto)
    {
        if (!LooksPasswordEncrypted(rawXml))
        {
            EnsureNoDpapiPayload(rawXml, ".conmgr");
            return rawXml;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected connection manager must be unlocked before building.");
        }
        var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
        return provider.DecryptConnectionManagerXml(rawXml, password.AsSpan());
    }

    private static string DecryptPackageIfNeeded(string rawXml, string? password, ISsisPasswordCrypto crypto)
    {
        if (!LooksPasswordEncrypted(rawXml))
        {
            EnsureNoDpapiPayload(rawXml, ".dtsx");
            return rawXml;
        }
        if (string.IsNullOrEmpty(password))
        {
            throw new SsisCoreException(IspacLimits.LockedProjectErrorCode, "Password-protected package must be unlocked before building.");
        }
        return crypto.DecryptPackageXml(rawXml, password.AsSpan());
    }

    internal static bool LooksPasswordEncrypted(string xml) =>
        xml.Contains("Salt=", StringComparison.Ordinal)
        || xml.Contains("EncryptedData", StringComparison.Ordinal);

    internal static void EnsureNoDpapiPayload(string xml, string label)
    {
        if (xml.Contains("ProtectionLevel=\"1\"", StringComparison.Ordinal)
            || xml.Contains("ProtectionLevel=\"4\"", StringComparison.Ordinal)
            || xml.Contains("EncryptSensitiveWithUserKey", StringComparison.Ordinal)
            || xml.Contains("EncryptAllWithUserKey", StringComparison.Ordinal))
        {
            // Only reject if the XML actually carries DPAPI ciphertext markers (<CipherData> without Salt or Sensitive with non-empty ciphertext).
            if (xml.Contains("CipherValue", StringComparison.Ordinal) && !xml.Contains("Salt=", StringComparison.Ordinal))
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"DPAPI UserKey-encrypted {label} cannot be decrypted without Windows DPAPI.");
            }
        }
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

    internal static string SanitizeFileStem(string raw)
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
        return result.Length == 0 ? "SsisProject" : result;
    }

    internal static void WriteUtf8Atomic(string targetPath, string content)
    {
        var dir = Path.GetDirectoryName(targetPath);
        if (!string.IsNullOrEmpty(dir))
        {
            Directory.CreateDirectory(dir);
        }
        var temp = Path.Combine(dir ?? ".", $".{Path.GetFileName(targetPath)}.{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllText(temp, content, Utf8NoBom);
            File.Move(temp, targetPath, overwrite: true);
        }
        catch
        {
            TryDeleteFile(temp);
            throw;
        }
    }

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
