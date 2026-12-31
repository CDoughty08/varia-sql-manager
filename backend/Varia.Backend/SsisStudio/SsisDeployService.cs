using System.Data;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

internal static class SsisDeployLimits
{
    public const int MaxFolderNameChars = 128;
    public const int MaxProjectNameChars = 128;
    public const int MaxConfigChars = 128;
    public const int MaxPasswordChars = 1024;
    public const int MaxCompiledScripts = 128;
    public const int StreamChunkBytes = 64 * 1024;
}

/// <summary>
/// Dedicated SSIS Studio Build, Pre-Deploy Diff, Streaming <c>SSISDB</c> Deploy, and Streaming
/// <c>SSISDB</c>/<c>.ispac</c> Import service on the isolated <c>ssisStudio</c> lane.
/// Never overloads renderer-callable <c>ssis.execute</c>.
/// </summary>
internal sealed class SsisDeployService
{
    private readonly SsisStudioWorkspaceState state;
    private readonly ISsisHost? ssisHost;
    private readonly SsisService? ssisService;
    private readonly ExplorerCatalog explorer;

    public SsisDeployService(
        SsisStudioWorkspaceState state,
        ISsisHost? ssisHost = null,
        SsisService? ssisService = null,
        ExplorerCatalog? explorer = null)
    {
        this.state = state;
        this.ssisHost = ssisHost;
        this.ssisService = ssisService;
        this.explorer = explorer ?? ExplorerCatalog.Current;
    }

    private SsisCatalog Catalog => ssisService?.Catalog ?? SsisCatalog.Current;
    private SsisOptions Options => ssisService?.Options ?? new SsisOptions();

    public Task<SsisStudioBuildIspacResult> BuildAsync(SsisStudioBuildIspacArgs args, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();

        if (!args.Trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Building an .ispac or Package Deployment bundle is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars);
        var configuration = string.IsNullOrWhiteSpace(args.Configuration) ? "Development" : args.Configuration.Trim();
        SsisStudioLimits.RequireBounded(configuration, "configuration", SsisDeployLimits.MaxConfigChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);
        if (args.Password is not null)
            SsisStudioLimits.RequireBounded(args.Password, "password", SsisDeployLimits.MaxPasswordChars, allowEmpty: true);
        if (args.OutputDirectory is not null)
            SsisStudioLimits.RequireBounded(args.OutputDirectory, "outputDirectory", SsisStudioLimits.MaxPathChars);
        if (args.MsdbFolderPath is not null)
            SsisStudioLimits.RequireBounded(args.MsdbFolderPath, "msdbFolderPath", SsisStudioLimits.MaxPathChars);

        SsisProtectionLevel? protectionOverride = null;
        if (!string.IsNullOrWhiteSpace(args.ProtectionLevel))
        {
            if (!SsisEnumParsing.TryParseProtectionLevel(args.ProtectionLevel, out var parsedProt))
                throw new RequestException("INVALID_PARAMS", $"Unsupported protection level '{args.ProtectionLevel}'.");
            protectionOverride = parsedProt;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        string? sessionPassword = null;
        if (!string.IsNullOrWhiteSpace(args.SolutionSessionId)
            && !string.IsNullOrWhiteSpace(args.ProjectKey)
            && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var unlocked))
        {
            sessionPassword = unlocked;
        }

        var effectiveOutputPassword = !string.IsNullOrEmpty(args.Password) ? args.Password : sessionPassword;
        var compiledScripts = LoadCompiledScriptInputs(canonicalRoot, args.CompiledScripts);
        var mode = string.IsNullOrWhiteSpace(args.Mode) ? "ispac" : args.Mode.Trim();

        if (mode.Equals("packageDeployment", StringComparison.OrdinalIgnoreCase))
        {
            var exported = IspacBuilder.ExportPackageDeployment(
                new PackageDeploymentExportRequest(
                    SolutionRoot: canonicalRoot,
                    ProjectPath: args.ProjectPath,
                    Configuration: configuration,
                    ProtectionLevelOverride: protectionOverride,
                    Password: effectiveOutputPassword,
                    SourcePassword: sessionPassword ?? effectiveOutputPassword,
                    OutputDirectory: args.OutputDirectory,
                    MsdbFolderPath: args.MsdbFolderPath,
                    CompiledScripts: compiledScripts),
                state.PasswordCrypto);

            return Task.FromResult(new SsisStudioBuildIspacResult(
                Mode: "packageDeployment",
                ProjectName: exported.ProjectName,
                IspacPath: null,
                StagedBinDirectory: exported.ExportDirectory,
                ExportDirectory: exported.ExportDirectory,
                DtsConfigPath: exported.DtsConfigPath,
                MsdbManifestPath: exported.MsdbManifestPath,
                SizeBytes: exported.SizeBytes,
                Sha256Hex: null,
                ProtectionLevel: exported.ProtectionLevel.ToString(),
                TargetServerVersion: exported.TargetServerVersion.ToDtprojString(),
                PackageNames: exported.ExportedPackagePaths.Select(p => Path.GetFileName(p)).ToList(),
                ConnectionManagerNames: exported.ConnectionManagerNames.ToList(),
                ProjectParameterCount: exported.ProjectParameterCount,
                InjectedScriptCount: exported.InjectedScriptCount,
                TierBScripts: exported.TierBScripts.Select(s => new SsisStudioTierBDiagnosticDto(
                    s.PackageName,
                    s.ScriptName,
                    s.SourcePath,
                    s.TargetFramework,
                    s.DeliveryMode,
                    s.ProxyPathParameter,
                    SsisScriptManifestSerializer.FormatRuntimeDeploymentMode(s.RuntimeDeployment))).ToList(),
                HasProxyPathParameter: exported.HasProxyPathParameter,
                Warnings: exported.Warnings.ToList()));
        }

        if (!mode.Equals("ispac", StringComparison.OrdinalIgnoreCase))
        {
            throw new RequestException("INVALID_PARAMS", "Build mode must be 'ispac' or 'packageDeployment'.");
        }

        var built = IspacBuilder.Build(
            new IspacBuildRequest(
                SolutionRoot: canonicalRoot,
                ProjectPath: args.ProjectPath,
                Configuration: configuration,
                ProtectionLevelOverride: protectionOverride,
                Password: effectiveOutputPassword,
                SourcePassword: sessionPassword ?? effectiveOutputPassword,
                OutputDirectory: args.OutputDirectory,
                CompiledScripts: compiledScripts,
                CleanGitStripDesignTime: args.CleanGitStripDesignTime ?? true),
            state.PasswordCrypto);

        return Task.FromResult(new SsisStudioBuildIspacResult(
            Mode: "ispac",
            ProjectName: built.ProjectName,
            IspacPath: built.IspacPath,
            StagedBinDirectory: built.StagedBinDirectory,
            ExportDirectory: null,
            DtsConfigPath: null,
            MsdbManifestPath: null,
            SizeBytes: built.SizeBytes,
            Sha256Hex: built.Sha256Hex,
            ProtectionLevel: built.ProtectionLevel.ToString(),
            TargetServerVersion: built.TargetServerVersion.ToDtprojString(),
            PackageNames: built.PackageNames.ToList(),
            ConnectionManagerNames: built.ConnectionManagerNames.ToList(),
            ProjectParameterCount: built.ProjectParameterCount,
            InjectedScriptCount: built.InjectedScriptCount,
            TierBScripts: built.TierBScripts.Select(t => new SsisStudioTierBDiagnosticDto(
                t.PackageName,
                t.ScriptName,
                t.SourcePath,
                t.TargetFramework,
                t.DeliveryMode,
                t.ProxyPathParameter,
                SsisScriptManifestSerializer.FormatRuntimeDeploymentMode(t.RuntimeDeployment))).ToList(),
            HasProxyPathParameter: built.HasProxyPathParameter,
            Warnings: built.Warnings.ToList()));
    }

    public async Task<SsisStudioDiffDeployResult> DiffDeployAsync(SsisStudioDiffDeployArgs args, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connectionId.");
        if (args.FolderName is not null)
            SsisStudioLimits.RequireBounded(args.FolderName, "folderName", SsisDeployLimits.MaxFolderNameChars, allowEmpty: true);
        if (args.ProjectName is not null)
            SsisStudioLimits.RequireBounded(args.ProjectName, "projectName", SsisDeployLimits.MaxProjectNameChars, allowEmpty: true);
        if (args.RootPath is not null)
            SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        if (args.IspacPath is not null)
            SsisStudioLimits.RequireBounded(args.IspacPath, "ispacPath", SsisStudioLimits.MaxPathChars);
        if (args.ProjectPath is not null)
            SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars);

        var host = ssisHost ?? throw new RequestException("NOT_SUPPORTED", "SSISDB host is not available.");
        var server = host.Profile(args.ConnectionId);
        var served = server.Explorer(explorer);
        var authMode = host.Authentication(args.ConnectionId);
        var windowsAuthBlocked = IsWindowsAuthBlockedOnBox(server, authMode);
        var windowsAuthMsg = windowsAuthBlocked ? SsisErrors.WindowsAuthRequired : null;

        if (served.Band < 13)
        {
            return new SsisStudioDiffDeployResult(
                CatalogAvailable: false,
                AuthMode: authMode,
                EngineEdition: server.EngineEdition,
                WindowsAuthBlocked: windowsAuthBlocked,
                WindowsAuthMessage: windowsAuthMsg,
                CatalogError: "The SSIS Catalog needs SQL Server 2016 or later.",
                CatalogErrorCode: "NOT_SUPPORTED",
                Folders: [],
                Diff: null,
                Warnings: []);
        }
        if (served.Linux && !Options.IgnoreLinuxHost)
        {
            return new SsisStudioDiffDeployResult(
                CatalogAvailable: false,
                AuthMode: authMode,
                EngineEdition: server.EngineEdition,
                WindowsAuthBlocked: windowsAuthBlocked,
                WindowsAuthMessage: windowsAuthMsg,
                CatalogError: "The SSIS Catalog isn't supported on SQL Server on Linux.",
                CatalogErrorCode: "NOT_SUPPORTED",
                Folders: [],
                Diff: null,
                Warnings: []);
        }

        var catalogDb = Options.CatalogDatabase;
        await using var connection = host.SsisConnection(args.ConnectionId, catalogDb);
        try
        {
            await host.OpenAsync(connection, token);
        }
        catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
        {
            return CatalogFailure(authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMsg, error.Code, error.Message);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            var mapped = SsisErrors.CodeOf(error, null) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" && ssisService is not null
                ? await ssisService.OpenFailureAsync(args.ConnectionId, catalogDb, token)
                : SsisErrors.FromSql(Catalog, error, connection, catalogDb, "the SSIS Catalog");
            return CatalogFailure(authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMsg, mapped.Code, mapped.Message);
        }

        var folders = new List<SsisStudioCatalogFolderDto>();
        if (args.ListCatalogOnly || args.IncludeCatalogList != false)
        {
            try
            {
                folders = await ReadCatalogFoldersAsync(connection, token);
            }
            catch (SqlException error) when (!token.IsCancellationRequested)
            {
                var mapped = SsisErrors.FromSql(Catalog, error, connection, catalogDb, "the SSIS Catalog");
                return CatalogFailure(authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMsg, mapped.Code, mapped.Message);
            }
        }

        if (args.ListCatalogOnly)
        {
            return new SsisStudioDiffDeployResult(
                CatalogAvailable: true,
                AuthMode: authMode,
                EngineEdition: server.EngineEdition,
                WindowsAuthBlocked: windowsAuthBlocked,
                WindowsAuthMessage: windowsAuthMsg,
                CatalogError: null,
                CatalogErrorCode: null,
                Folders: folders,
                Diff: null,
                Warnings: []);
        }

        if (string.IsNullOrWhiteSpace(args.RootPath)
            || string.IsNullOrWhiteSpace(args.FolderName)
            || string.IsNullOrWhiteSpace(args.ProjectName))
        {
            throw new RequestException("INVALID_PARAMS", "rootPath, folderName, and projectName are required for Pre-Deploy Diff.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        string? sessionPassword = null;
        if (!string.IsNullOrWhiteSpace(args.SolutionSessionId)
            && !string.IsNullOrWhiteSpace(args.ProjectKey)
            && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var unlocked))
        {
            sessionPassword = unlocked;
        }

        Stream? localStream = null;
        string? tempRemoteIspac = null;
        var warnings = new List<string>();
        try
        {
            if (!string.IsNullOrWhiteSpace(args.IspacPath))
            {
                var localIspacPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.IspacPath);
                if (!File.Exists(localIspacPath))
                    throw new RequestException("NOT_FOUND", "Built .ispac archive was not found.");
                localStream = new FileStream(localIspacPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            }
            else if (!string.IsNullOrWhiteSpace(args.ProjectPath))
            {
                // Stage read-only Pre-Deploy Diff strictly in memory so Diff never mutates the workspace (including in Restricted Mode).
                var compiledScripts = LoadCompiledScriptInputs(canonicalRoot, args.CompiledScripts);
                var mem = new MemoryStream();
                var buildWarnings = IspacBuilder.BuildToStream(
                    new IspacBuildRequest(
                        SolutionRoot: canonicalRoot,
                        ProjectPath: args.ProjectPath,
                        Configuration: string.IsNullOrWhiteSpace(args.Configuration) ? "Development" : args.Configuration.Trim(),
                        Password: sessionPassword,
                        SourcePassword: sessionPassword,
                        CompiledScripts: compiledScripts,
                        CleanGitStripDesignTime: true),
                    mem,
                    state.PasswordCrypto);
                warnings.AddRange(buildWarnings);
                mem.Position = 0;
                localStream = mem;
            }
            else
            {
                throw new RequestException("INVALID_PARAMS", "Either ispacPath or projectPath is required for Pre-Deploy Diff.");
            }

            var revision = await ReadProjectRevisionAsync(connection, args.FolderName.Trim(), args.ProjectName.Trim(), token);
            IspacDiffResult diff;
            if (revision is null)
            {
                diff = IspacDiffEngine.CompareArchives(localStream, null, sessionPassword, sessionPassword, null, null, state.PasswordCrypto);
            }
            else if (!windowsAuthBlocked)
            {
                // Stream remote .ispac archive via catalog.get_project into an isolated OS temp file outside the workspace.
                tempRemoteIspac = Path.Combine(Path.GetTempPath(), $"varia-ssis-diff-{Guid.NewGuid():N}.ispac");
                var downloaded = await TryDownloadProjectArchiveAsync(connection, args.FolderName.Trim(), args.ProjectName.Trim(), tempRemoteIspac, token);
                if (downloaded)
                {
                    await using var remoteStream = new FileStream(tempRemoteIspac, FileMode.Open, FileAccess.Read, FileShare.Read);
                    diff = IspacDiffEngine.CompareArchives(
                        localStream,
                        remoteStream,
                        sessionPassword,
                        sessionPassword,
                        revision.Value.VersionLsn,
                        revision.Value.LastDeployed,
                        state.PasswordCrypto);
                }
                else
                {
                    var (remotePkgs, remoteParams) = await ReadProjectSummaryListsAsync(connection, args.FolderName.Trim(), args.ProjectName.Trim(), token);
                    diff = IspacDiffEngine.CompareAgainstCatalogSummary(
                        localStream,
                        remotePkgs,
                        remoteParams,
                        revision.Value.VersionLsn,
                        revision.Value.LastDeployed,
                        sessionPassword,
                        state.PasswordCrypto);
                }
            }
            else
            {
                // SQL-Auth box server: catalog.get_project would raise Error 27123; compare via read-only views instead.
                var (remotePkgs, remoteParams) = await ReadProjectSummaryListsAsync(connection, args.FolderName.Trim(), args.ProjectName.Trim(), token);
                diff = IspacDiffEngine.CompareAgainstCatalogSummary(
                    localStream,
                    remotePkgs,
                    remoteParams,
                    revision.Value.VersionLsn,
                    revision.Value.LastDeployed,
                    sessionPassword,
                    state.PasswordCrypto);
            }

            return new SsisStudioDiffDeployResult(
                CatalogAvailable: true,
                AuthMode: authMode,
                EngineEdition: server.EngineEdition,
                WindowsAuthBlocked: windowsAuthBlocked,
                WindowsAuthMessage: windowsAuthMsg,
                CatalogError: null,
                CatalogErrorCode: null,
                Folders: folders,
                Diff: ToDiffDto(diff),
                Warnings: warnings);
        }
        finally
        {
            if (localStream is not null)
            {
                await localStream.DisposeAsync();
            }
            TryDeleteFile(tempRemoteIspac);
        }
    }

    public async Task<SsisStudioDeployProjectResult> DeployProjectAsync(SsisStudioDeployProjectArgs args, CancellationToken token)
    {
        var sw = Stopwatch.StartNew();
        token.ThrowIfCancellationRequested();

        // Defense-in-depth Workspace Trust enforcement in backend (mirrors Main-process Trust gate).
        if (!args.Trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Deploying to SSISDB is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connectionId.");
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.IspacPath, "ispacPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.FolderName, "folderName", SsisDeployLimits.MaxFolderNameChars);
        SsisStudioLimits.RequireBounded(args.ProjectName, "projectName", SsisDeployLimits.MaxProjectNameChars);

        var folderName = args.FolderName.Trim();
        var projectName = args.ProjectName.Trim();
        if (folderName.Contains('\0') || projectName.Contains('\0'))
            throw new RequestException("INVALID_PARAMS", "Folder and project names must not contain NUL characters.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedIspac = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.IspacPath);
        if (!resolvedIspac.EndsWith(".ispac", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Deployment archive path must end with .ispac.");
        if (!File.Exists(resolvedIspac))
            throw new RequestException("NOT_FOUND", "Built .ispac archive was not found.");

        var ispacInfo = new FileInfo(resolvedIspac);
        if (ispacInfo.Length == 0)
            throw new RequestException(SsisErrorCodes.InvalidFormat, "Built .ispac archive is empty.");
        if (ispacInfo.Length > IspacLimits.MaxArchiveFileBytes)
            throw new RequestException(IspacLimits.ArchiveTooLargeErrorCode, $"The .ispac archive exceeds the {IspacLimits.MaxArchiveFileBytes / (1024 * 1024)} MiB maximum size.");

        var host = ssisHost ?? throw new RequestException("NOT_SUPPORTED", "SSISDB host is not available.");
        var server = host.Profile(args.ConnectionId);
        var served = server.Explorer(explorer);
        var authMode = host.Authentication(args.ConnectionId);

        if (served.Band < 13)
        {
            return DeployFailure(folderName, projectName, ispacInfo.Length, sw.ElapsedMilliseconds, "NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later.");
        }
        if (served.Linux && !Options.IgnoreLinuxHost)
        {
            return DeployFailure(folderName, projectName, ispacInfo.Length, sw.ElapsedMilliseconds, "NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux.");
        }

        // Preflight Error 27123 (WINDOWS_AUTH_REQUIRED) refusal BEFORE opening connection on SQL-Auth box servers.
        if (IsWindowsAuthBlockedOnBox(server, authMode))
        {
            return DeployFailure(folderName, projectName, ispacInfo.Length, sw.ElapsedMilliseconds, "WINDOWS_AUTH_REQUIRED", SsisErrors.WindowsAuthRequired);
        }

        var catalogDb = Options.CatalogDatabase;
        await using var lease = ConnectionFailures.Lease(host.SsisActionConnection(args.ConnectionId, catalogDb));
        var connection = lease.Connection;
        try
        {
            await host.OpenAsync(connection, token);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS deployment was canceled.");
        }
        catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
        {
            return DeployFailure(folderName, projectName, ispacInfo.Length, sw.ElapsedMilliseconds, error.Code, error.Message);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            var mapped = SsisErrors.CodeOf(error, null) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" && ssisService is not null
                ? await ssisService.OpenFailureAsync(args.ConnectionId, catalogDb, token)
                : SsisErrors.FromSql(Catalog, error, connection, catalogDb, "the SSIS Catalog", "deploy project", sent: false);
            return DeployFailure(folderName, projectName, ispacInfo.Length, sw.ElapsedMilliseconds, mapped.Code, mapped.Message);
        }

        try
        {
            var folderCreated = false;
            if (args.CreateFolderIfMissing)
            {
                var exists = await FolderExistsAsync(connection, folderName, token);
                if (!exists)
                {
                    await using var createCmd = connection.CreateCommand();
                    createCmd.CommandText = SsisDeploySql.CreateFolder;
                    createCmd.CommandTimeout = 0;
                    createCmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
                    var folderIdOut = new SqlParameter("@folder_id", SqlDbType.BigInt) { Direction = ParameterDirection.Output };
                    createCmd.Parameters.Add(folderIdOut);
                    await createCmd.ExecuteNonQueryAsync(token);
                    folderCreated = true;
                }
            }

            // Stream the built .ispac archive directly from disk into @project_stream (never buffering whole file into managed byte[]).
            await using var ispacStream = new FileStream(
                resolvedIspac,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                bufferSize: SsisDeployLimits.StreamChunkBytes,
                useAsync: true);

            await using var deployCmd = connection.CreateCommand();
            deployCmd.CommandText = SsisDeploySql.DeployProject;
            deployCmd.CommandTimeout = 0;
            deployCmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
            deployCmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, 128) { Value = projectName });
            deployCmd.Parameters.Add(new SqlParameter("@project_stream", SqlDbType.VarBinary, -1) { Value = ispacStream });
            var opIdOut = new SqlParameter("@operation_id", SqlDbType.BigInt) { Direction = ParameterDirection.Output };
            deployCmd.Parameters.Add(opIdOut);

            await deployCmd.ExecuteNonQueryAsync(token);
            long? operationId = opIdOut.Value is long id ? id : opIdOut.Value is DBNull or null ? null : Convert.ToInt64(opIdOut.Value, CultureInfo.InvariantCulture);

            return new SsisStudioDeployProjectResult(
                Ok: true,
                FolderName: folderName,
                ProjectName: projectName,
                OperationId: operationId,
                FolderCreated: folderCreated,
                IspacSizeBytes: ispacInfo.Length,
                ElapsedMs: sw.ElapsedMilliseconds,
                ErrorCode: null,
                ErrorMessage: null);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS deployment was canceled.");
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS deployment was canceled.");
        }
        catch (SqlException error)
        {
            var mapped = SsisErrors.FromSql(Catalog, error, connection, catalogDb, "project " + projectName, "deploy project " + projectName, sent: true);
            var code = error.Number switch
            {
                27104 => "NOT_FOUND",
                27188 => "PERMISSION_DENIED",
                _ => mapped.Code,
            };
            return DeployFailure(folderName, projectName, ispacInfo.Length, sw.ElapsedMilliseconds, code, mapped.Message);
        }
    }

    public async Task<SsisStudioImportProjectResult> ImportProjectAsync(SsisStudioImportProjectArgs args, CancellationToken token)
    {
        var sw = Stopwatch.StartNew();
        token.ThrowIfCancellationRequested();

        SsisStudioLimits.RequireBounded(args.Source, "source", 32);
        SsisStudioLimits.RequireBounded(args.DestinationRoot, "destinationRoot", SsisStudioLimits.MaxPathChars);
        if (args.ProjectNameOverride is not null)
            SsisStudioLimits.RequireBounded(args.ProjectNameOverride, "projectNameOverride", SsisDeployLimits.MaxProjectNameChars, allowEmpty: true);
        if (args.Password is not null)
            SsisStudioLimits.RequireBounded(args.Password, "password", SsisDeployLimits.MaxPasswordChars, allowEmpty: true);

        // Validate destination root BEFORE creating any directory on disk or touching SQL Server.
        var validatedDest = IspacExtractor.ValidateDestinationRootBeforeCreate(args.DestinationRoot);
        string sourceIspacPath;
        string? tempDownloadedIspac = null;

        try
        {
            if (args.Source.Equals("ssisdb", StringComparison.OrdinalIgnoreCase))
            {
                if (string.IsNullOrWhiteSpace(args.ConnectionId) || !Guid.TryParse(args.ConnectionId, out _))
                    throw new RequestException("INVALID_PARAMS", "A valid connectionId is required when importing from SSISDB.");
                SsisStudioLimits.RequireBounded(args.FolderName, "folderName", SsisDeployLimits.MaxFolderNameChars);
                SsisStudioLimits.RequireBounded(args.ProjectName, "projectName", SsisDeployLimits.MaxProjectNameChars);

                var host = ssisHost ?? throw new RequestException("NOT_SUPPORTED", "SSISDB host is not available.");
                var server = host.Profile(args.ConnectionId);
                var served = server.Explorer(explorer);
                var authMode = host.Authentication(args.ConnectionId);

                if (served.Band < 13)
                    throw new RequestException("NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later.");
                if (served.Linux && !Options.IgnoreLinuxHost)
                    throw new RequestException("NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux.");

                // catalog.get_project refuses SQL Server auth on box servers with Error 27123!
                if (IsWindowsAuthBlockedOnBox(server, authMode))
                {
                    throw new RequestException("WINDOWS_AUTH_REQUIRED", SsisErrors.WindowsAuthRequired);
                }

                var catalogDb = Options.CatalogDatabase;
                await using var lease = ConnectionFailures.Lease(host.SsisActionConnection(args.ConnectionId, catalogDb));
                var connection = lease.Connection;
                try
                {
                    await host.OpenAsync(connection, token);
                }
                catch (SqlException error) when (!token.IsCancellationRequested)
                {
                    var mapped = SsisErrors.CodeOf(error, null) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" && ssisService is not null
                        ? await ssisService.OpenFailureAsync(args.ConnectionId, catalogDb, token)
                        : SsisErrors.FromSql(Catalog, error, connection, catalogDb, "the SSIS Catalog", "import project", sent: false);
                    throw new RequestException(mapped.Code, mapped.Message);
                }

                // Stream archive into an isolated OS temp file so failed downloads never create DestinationRoot.
                tempDownloadedIspac = Path.Combine(Path.GetTempPath(), $"varia-ssis-import-{Guid.NewGuid():N}.ispac");
                try
                {
                    await StreamProjectFromSsisdbAsync(connection, args.FolderName!.Trim(), args.ProjectName!.Trim(), tempDownloadedIspac, token);
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested)
                {
                    throw new RequestException("CANCELLED", "SSISDB project import was canceled.");
                }
                catch (SqlException) when (token.IsCancellationRequested)
                {
                    throw new RequestException("CANCELLED", "SSISDB project import was canceled.");
                }
                catch (SqlException error)
                {
                    var mapped = SsisErrors.FromSql(Catalog, error, connection, catalogDb, "project " + args.ProjectName, "import project", sent: true);
                    var code = error.Number switch
                    {
                        27104 or 27109 => "NOT_FOUND",
                        _ => mapped.Code,
                    };
                    throw new RequestException(code, mapped.Message);
                }

                sourceIspacPath = tempDownloadedIspac;
            }
            else if (args.Source.Equals("localIspac", StringComparison.OrdinalIgnoreCase))
            {
                SsisStudioLimits.RequireBounded(args.IspacPath, "ispacPath", SsisStudioLimits.MaxPathChars);
                var rawPath = args.IspacPath!;
                if (!Path.IsPathFullyQualified(rawPath))
                    throw new RequestException(SsisErrorCodes.PathViolation, "Local .ispac path must be fully qualified.");
                var parentDir = Path.GetDirectoryName(rawPath)
                    ?? throw new RequestException(SsisErrorCodes.PathViolation, "Could not resolve parent directory of .ispac archive.");
                var canonicalParent = SsisPathGuard.CanonicalizeRoot(parentDir);
                sourceIspacPath = SsisPathGuard.ResolveContainedPath(canonicalParent, Path.GetFileName(rawPath));
                if (!sourceIspacPath.EndsWith(".ispac", StringComparison.OrdinalIgnoreCase))
                    throw new RequestException("INVALID_PARAMS", "Import file must end with .ispac.");
                if (!File.Exists(sourceIspacPath))
                    throw new RequestException("NOT_FOUND", "Selected .ispac file could not be found.");
            }
            else
            {
                throw new RequestException("INVALID_PARAMS", "Import source must be 'ssisdb' or 'localIspac'.");
            }

            var imported = IspacExtractor.ImportToWorkspace(
                new IspacImportRequest(
                    IspacPath: sourceIspacPath,
                    DestinationRoot: validatedDest,
                    ProjectNameOverride: string.IsNullOrWhiteSpace(args.ProjectNameOverride)
                        ? (args.Source.Equals("ssisdb", StringComparison.OrdinalIgnoreCase) ? args.ProjectName?.Trim() : null)
                        : args.ProjectNameOverride.Trim(),
                    Password: args.Password,
                    CleanGitMode: args.CleanGitMode ?? true,
                    ExtractScripts: args.ExtractScripts ?? true,
                    CreateSolution: args.CreateSolution ?? true),
                state.PasswordCrypto);

            return new SsisStudioImportProjectResult(
                Ok: true,
                ProjectName: imported.ProjectName,
                DestinationRoot: imported.DestinationRoot,
                SolutionPath: imported.SolutionPath,
                ProjectFilePath: imported.ProjectFilePath,
                ProtectionLevel: imported.ProtectionLevel.ToString(),
                TargetServerVersion: imported.TargetServerVersion.ToDtprojString(),
                ImportedPackages: imported.ImportedPackages.ToList(),
                ImportedConnectionManagers: imported.ImportedConnectionManagers.ToList(),
                ProjectParameterCount: imported.ProjectParameterCount,
                ExtractedScriptCount: imported.ExtractedScriptCount,
                TotalUncompressedBytes: imported.TotalUncompressedBytes,
                ElapsedMs: sw.ElapsedMilliseconds,
                Warnings: imported.Warnings.ToList());
        }
        finally
        {
            TryDeleteFile(tempDownloadedIspac);
        }
    }

    internal bool IsWindowsAuthBlockedOnBox(ServerProfile server, string authMode) =>
        server.EngineEdition is not (5 or 8)
        && string.Equals(authMode, "sql", StringComparison.OrdinalIgnoreCase)
        && !Options.IgnoreSqlAuthentication;

    private static async Task<List<SsisStudioCatalogFolderDto>> ReadCatalogFoldersAsync(SqlConnection connection, CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SsisDeploySql.ListCatalogFoldersAndProjects;
        cmd.CommandTimeout = 30;
        var map = new Dictionary<long, (string Name, string? Description, List<SsisStudioCatalogProjectDto> Projects)>();
        var order = new List<long>();

        await using var reader = await cmd.ExecuteReaderAsync(token);
        while (await reader.ReadAsync(token))
        {
            var folderId = reader.GetInt64(0);
            var folderName = reader.GetString(1);
            var folderDesc = reader.IsDBNull(2) ? null : reader.GetString(2);
            if (!map.TryGetValue(folderId, out var folder))
            {
                folder = (folderName, folderDesc, []);
                map[folderId] = folder;
                order.Add(folderId);
            }
            if (!reader.IsDBNull(3))
            {
                var projId = reader.GetInt64(3);
                var projName = reader.GetString(4);
                var projDesc = reader.IsDBNull(5) ? null : reader.GetString(5);
                var lsn = reader.GetInt64(6);
                var deployed = reader.IsDBNull(7) ? null : reader.GetDateTimeOffset(7).ToString("O", CultureInfo.InvariantCulture);
                var pkgCount = reader.IsDBNull(8) ? 0 : reader.GetInt32(8);
                folder.Projects.Add(new SsisStudioCatalogProjectDto(projId, projName, projDesc, lsn, deployed, pkgCount));
            }
        }

        return order.Select(id =>
        {
            var f = map[id];
            return new SsisStudioCatalogFolderDto(id, f.Name, f.Description, f.Projects);
        }).ToList();
    }

    private static async Task<bool> FolderExistsAsync(SqlConnection connection, string folderName, CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SsisDeploySql.FolderExists;
        cmd.CommandTimeout = 30;
        cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
        var result = await cmd.ExecuteScalarAsync(token);
        return result is not null and not DBNull;
    }

    private static async Task<(long ProjectId, long VersionLsn, string? LastDeployed)?> ReadProjectRevisionAsync(
        SqlConnection connection,
        string folderName,
        string projectName,
        CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SsisDeploySql.ProjectRevision;
        cmd.CommandTimeout = 30;
        cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
        cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, 128) { Value = projectName });
        await using var reader = await cmd.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token)) return null;
        return (
            reader.GetInt64(0),
            reader.GetInt64(1),
            reader.IsDBNull(2) ? null : reader.GetDateTimeOffset(2).ToString("O", CultureInfo.InvariantCulture));
    }

    private static async Task<(List<string> Packages, List<string> Parameters)> ReadProjectSummaryListsAsync(
        SqlConnection connection,
        string folderName,
        string projectName,
        CancellationToken token)
    {
        var pkgs = new List<string>();
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = SsisDeploySql.ProjectPackages;
            cmd.CommandTimeout = 30;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
            cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, 128) { Value = projectName });
            await using var reader = await cmd.ExecuteReaderAsync(token);
            while (await reader.ReadAsync(token)) pkgs.Add(reader.GetString(0));
        }

        var prms = new List<string>();
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = SsisDeploySql.ProjectParameters;
            cmd.CommandTimeout = 30;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
            cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, 128) { Value = projectName });
            await using var reader = await cmd.ExecuteReaderAsync(token);
            while (await reader.ReadAsync(token)) prms.Add(reader.GetString(0));
        }

        return (pkgs, prms);
    }

    private static async Task<bool> TryDownloadProjectArchiveAsync(
        SqlConnection connection,
        string folderName,
        string projectName,
        string destinationFile,
        CancellationToken token)
    {
        try
        {
            await StreamProjectFromSsisdbAsync(connection, folderName, projectName, destinationFile, token);
            return true;
        }
        catch (SqlException) when (!token.IsCancellationRequested)
        {
            TryDeleteFile(destinationFile);
            return false;
        }
        catch (RequestException error) when (error.Code == "NOT_FOUND")
        {
            TryDeleteFile(destinationFile);
            return false;
        }
    }

    /// <summary>
    /// Streams <c>catalog.get_project</c> directly to disk via <see cref="CommandBehavior.SequentialAccess"/>
    /// enforcing the 256 MiB streaming cap without buffering the archive in managed memory.
    /// </summary>
    private static async Task StreamProjectFromSsisdbAsync(
        SqlConnection connection,
        string folderName,
        string projectName,
        string destinationFile,
        CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SsisDeploySql.GetProject;
        cmd.CommandTimeout = 0;
        cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = folderName });
        cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, 128) { Value = projectName });

        await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.SequentialAccess | CommandBehavior.SingleRow, token);
        if (!await reader.ReadAsync(token) || await reader.IsDBNullAsync(0, token))
        {
            throw new RequestException("NOT_FOUND", $"Project '{folderName}/{projectName}' returned no .ispac archive stream.");
        }

        await using var sqlStream = reader.GetStream(0);
        await using var fileStream = new FileStream(
            destinationFile,
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None,
            bufferSize: SsisDeployLimits.StreamChunkBytes,
            useAsync: true);

        var buffer = new byte[SsisDeployLimits.StreamChunkBytes];
        long totalBytes = 0;
        while (true)
        {
            var read = await sqlStream.ReadAsync(buffer.AsMemory(0, buffer.Length), token);
            if (read <= 0) break;
            totalBytes += read;
            if (totalBytes > IspacLimits.MaxArchiveFileBytes)
            {
                throw new RequestException(
                    IspacLimits.ArchiveTooLargeErrorCode,
                    $"Downloaded SSISDB .ispac stream exceeded the {IspacLimits.MaxArchiveFileBytes / (1024 * 1024)} MiB streaming limit.");
            }
            await fileStream.WriteAsync(buffer.AsMemory(0, read), token);
        }

        await fileStream.FlushAsync(token);
        if (totalBytes == 0)
        {
            throw new RequestException(SsisErrorCodes.InvalidFormat, "SSISDB returned an empty .ispac stream.");
        }
    }

    internal static List<IspacCompiledScriptInput>? LoadCompiledScriptInputs(
        string canonicalRoot,
        List<SsisStudioCompiledScriptRefDto>? refs)
    {
        if (refs is null || refs.Count == 0) return null;
        if (refs.Count > SsisDeployLimits.MaxCompiledScripts)
            throw new RequestException("INVALID_PARAMS", $"At most {SsisDeployLimits.MaxCompiledScripts} compiled script artifacts may be injected per build.");

        var list = new List<IspacCompiledScriptInput>(refs.Count);
        foreach (var item in refs)
        {
            SsisStudioLimits.RequireBounded(item.PackageName, "compiledScript.packageName", SsisStudioLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(item.TargetId, "compiledScript.targetId", SsisStudioLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(item.AssemblyPath, "compiledScript.assemblyPath", SsisStudioLimits.MaxPathChars);

            var resolvedAsm = SsisPathGuard.ResolveContainedPath(canonicalRoot, item.AssemblyPath);
            if (!File.Exists(resolvedAsm))
                throw new RequestException("NOT_FOUND", $"Compiled script assembly '{item.AssemblyPath}' was not found.");
            var asmInfo = new FileInfo(resolvedAsm);
            if (asmInfo.Length > 32L * 1024 * 1024)
                throw new RequestException("INVALID_PARAMS", "Compiled script assembly exceeds 32 MiB limit.");

            var asmBytes = File.ReadAllBytes(resolvedAsm);
            byte[]? workerBytes = null;
            if (!string.IsNullOrWhiteSpace(item.TierBWorkerPath))
            {
                var resolvedWorker = SsisPathGuard.ResolveContainedPath(canonicalRoot, item.TierBWorkerPath);
                if (!File.Exists(resolvedWorker))
                    throw new RequestException("NOT_FOUND", $"Compiled Tier B worker '{item.TierBWorkerPath}' was not found.");
                var workerInfo = new FileInfo(resolvedWorker);
                if (workerInfo.Length > SsisScriptLimits.MaxSelfContainedBinaryBytes)
                    throw new RequestException("INVALID_PARAMS", "Compiled Tier B worker assembly exceeds 128 MiB limit.");
                workerBytes = File.ReadAllBytes(resolvedWorker);
            }

            // Verify the bytes we actually use, even if another build replaced a cached artifact
            // while Main was compiling a later script in the project.
            if ((item.AssemblySha256 is { } hash && (hash.Length != 64
                    || !hash.Equals(Convert.ToHexStringLower(SHA256.HashData(asmBytes)), StringComparison.OrdinalIgnoreCase)))
                || (item.TierBWorkerSha256 is { } workerHash && (workerHash.Length != 64 || workerBytes is null
                    || !workerHash.Equals(Convert.ToHexStringLower(SHA256.HashData(workerBytes)), StringComparison.OrdinalIgnoreCase))))
                throw new RequestException("INVALID_PARAMS", "A compiled script changed while preparing the package. Build the scripts again.");

            list.Add(new IspacCompiledScriptInput(
                PackageName: item.PackageName,
                TargetId: item.TargetId,
                Tier: string.IsNullOrWhiteSpace(item.Tier) ? "TierA" : item.Tier,
                CompiledAssemblyBytes: asmBytes,
                AssemblyName: item.AssemblyName,
                TierBWorkerBytes: workerBytes,
                TierBWorkerFileName: item.TierBWorkerFileName,
                TierBDeliveryMode: item.TierBDeliveryMode));
        }

        return list;
    }

    private static SsisStudioDiffDeployResult CatalogFailure(
        string authMode,
        int engineEdition,
        bool windowsAuthBlocked,
        string? windowsAuthMsg,
        string code,
        string message) => new(
            CatalogAvailable: false,
            AuthMode: authMode,
            EngineEdition: engineEdition,
            WindowsAuthBlocked: windowsAuthBlocked,
            WindowsAuthMessage: windowsAuthMsg,
            CatalogError: message,
            CatalogErrorCode: code,
            Folders: [],
            Diff: null,
            Warnings: []);

    private static SsisStudioDeployProjectResult DeployFailure(
        string folderName,
        string projectName,
        long sizeBytes,
        long elapsedMs,
        string code,
        string message) => new(
            Ok: false,
            FolderName: folderName,
            ProjectName: projectName,
            OperationId: null,
            FolderCreated: false,
            IspacSizeBytes: sizeBytes,
            ElapsedMs: elapsedMs,
            ErrorCode: code,
            ErrorMessage: message);

    private static SsisStudioIspacDiffDto ToDiffDto(IspacDiffResult diff) => new(
        IsNewProject: diff.IsNewProject,
        RemoteRevisionLsn: diff.RemoteRevisionLsn,
        RemoteLastDeployed: diff.RemoteLastDeployed,
        AddedCount: diff.AddedCount,
        RemovedCount: diff.RemovedCount,
        ModifiedCount: diff.ModifiedCount,
        UnchangedCount: diff.UnchangedCount,
        Items: diff.Items.Select(i => new SsisStudioIspacDiffItemDto(
            i.Category,
            i.Name,
            i.Change.ToString().ToLowerInvariant(),
            i.Detail)).ToList());

    private static void TryDeleteFile(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return;
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }
}

internal sealed class BuildIspacHandler(SsisDeployService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.buildIspac";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioBuildIspacArgs>(parameters, json);
        return await service.BuildAsync(args, token).ConfigureAwait(false);
    }
}

internal sealed class DiffDeployHandler(SsisDeployService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diffDeploy";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioDiffDeployArgs>(parameters, json);
        return await service.DiffDeployAsync(args, token).ConfigureAwait(false);
    }
}

internal sealed class DeployProjectHandler(SsisDeployService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.deployProject";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioDeployProjectArgs>(parameters, json);
        return await service.DeployProjectAsync(args, token).ConfigureAwait(false);
    }
}

internal sealed class ImportProjectHandler(SsisDeployService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.importProject";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioImportProjectArgs>(parameters, json);
        return await service.ImportProjectAsync(args, token).ConfigureAwait(false);
    }
}
