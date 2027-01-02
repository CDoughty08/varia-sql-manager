using System.Data;
using System.Data.SqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Deployment;

namespace Varia.Backend.SsisStudio;

internal static class SsisEnvMatrixLimits
{
    public const int MaxSelectedEnvironments = SsisEnvMatrixComparer.MaxSelectedEnvironments;
    public const int MaxCatalogRows = 2_000;
    public const int MaxParameterRows = 4_000;
    public const int MaxEnvironmentVariables = 4_000;
    public const int MaxSyncOperations = SsisEnvSyncScriptGenerator.MaxOperations;
    public const int ReadCommandTimeoutSeconds = 30;
    public const int WriteCommandTimeoutSeconds = 60;
}

/// <summary>
/// Backend service for the Live <c>SSISDB</c> Environment Matrix (PR 7D):
/// loads local <c>Project.params</c> &amp; package parameters alongside live <c>SSISDB</c> catalog
/// metadata (never reading sensitive values), generates real-<c>SSISDB</c> T-SQL sync scripts,
/// and applies Trust-gated direct catalog sync with Error <c>27123</c> (<c>WINDOWS_AUTH_REQUIRED</c>) preflight.
/// </summary>
internal sealed class SsisEnvMatrixService
{
    private readonly SsisStudioWorkspaceState state;
    private readonly ISsisHost? ssisHost;
    private readonly SsisService? ssisService;
    private readonly ExplorerCatalog explorer;

    public SsisEnvMatrixService(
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

    public async Task<SsisStudioEnvMatrixLoadResult> LoadAsync(SsisStudioEnvMatrixLoadArgs args, CancellationToken token)
    {
        if (token.IsCancellationRequested)
            throw new RequestException("CANCELLED", "Loading the SSIS environment matrix was canceled.");

        SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connectionId.");
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);
        if (args.FolderName is not null)
            SsisStudioLimits.RequireBounded(args.FolderName, "folderName", SsisDeployLimits.MaxFolderNameChars, allowEmpty: true);
        if (args.ProjectName is not null)
            SsisStudioLimits.RequireBounded(args.ProjectName, "projectName", SsisDeployLimits.MaxProjectNameChars, allowEmpty: true);

        if (args.SelectedEnvironments is { Count: > SsisEnvMatrixLimits.MaxSelectedEnvironments })
            throw new RequestException("INVALID_PARAMS", $"At most {SsisEnvMatrixLimits.MaxSelectedEnvironments} environments may be compared side by side.");

        // 1. Load local project metadata, Project.params, and optionally package parameters (never exposing secrets).
        var (project, canonicalProjectDir, password, needsPassword, locked) = SsisStudioExpressionHelpers.LoadProjectContext(
            state,
            args.SolutionSessionId,
            args.RootPath,
            args.ProjectPath,
            args.ProjectKey);

        var warnings = new List<string>();
        var local = ReadLocalParameters(project, canonicalProjectDir, needsPassword, password, locked, args.IncludePackageParameters, warnings, token);

        // 2. Check SQL Server compatibility & Windows Auth preflight status.
        var host = ssisHost ?? throw new RequestException("NOT_SUPPORTED", "SSISDB host is not available.");
        var server = host.Profile(args.ConnectionId);
        var served = server.Explorer(explorer);
        var authMode = host.Authentication(args.ConnectionId);
        var windowsAuthBlocked = IsWindowsAuthBlockedOnBox(server, authMode);
        var windowsAuthMessage = windowsAuthBlocked ? SsisErrors.WindowsAuthRequired : null;
        var catalogDb = Options.CatalogDatabase;

        if (served.Band < 13)
        {
            return CatalogFailure(project.Name, locked, catalogDb, authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMessage,
                "NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later.", warnings);
        }
        if (served.Linux && !Options.IgnoreLinuxHost)
        {
            return CatalogFailure(project.Name, locked, catalogDb, authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMessage,
                "NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux.", warnings);
        }

        // 3. Connect to SSISDB using read pool + RCSI-safe prologue.
        await using var connection = host.SsisConnection(args.ConnectionId, catalogDb);
        try
        {
            await host.OpenAsync(connection, token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "Loading the SSIS environment matrix was canceled.");
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "Loading the SSIS environment matrix was canceled.");
        }
        catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
        {
            return CatalogFailure(project.Name, locked, catalogDb, authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMessage,
                error.Code, error.Message, warnings);
        }
        catch (SqlException error) when (!token.IsCancellationRequested && SsisErrors.CodeOf(error, null) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE")
        {
            var err = await OpenFailureOrCancelAsync(args.ConnectionId, catalogDb, error, "Loading the SSIS environment matrix was canceled.", token).ConfigureAwait(false);
            return CatalogFailure(project.Name, locked, catalogDb, authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMessage,
                err.Code, err.Message, warnings);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            return CatalogFailure(project.Name, locked, catalogDb, authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMessage,
                "CONNECTION_LOST", "Could not connect to the SSIS Catalog: " + error.Message, warnings);
        }

        try
        {
            var rcsi = await ReadRcsiAsync(connection, catalogDb, token).ConfigureAwait(false);
            var prologue = SsisSql.ReadPrologue(rcsi);

            var catalogFolders = await ReadFoldersAndProjectsAsync(connection, prologue, token).ConfigureAwait(false);
            var catalogEnvs = await ReadCatalogEnvironmentsAsync(connection, prologue, token).ConfigureAwait(false);

            // Resolve effective folderName & projectName (explicit args -> auto-match by local project name -> first folder).
            var folderName = string.IsNullOrWhiteSpace(args.FolderName) ? null : args.FolderName.Trim();
            var projectName = string.IsNullOrWhiteSpace(args.ProjectName) ? project.Name : args.ProjectName.Trim();

            if (folderName is null)
            {
                var matchedFolder = catalogFolders.FirstOrDefault(f =>
                    f.Projects.Any(p => string.Equals(p.Name, projectName, StringComparison.OrdinalIgnoreCase)));
                folderName = matchedFolder?.Name ?? catalogFolders.FirstOrDefault()?.Name ?? string.Empty;
            }

            long? remoteProjectId = null;
            if (!string.IsNullOrEmpty(folderName) && !string.IsNullOrEmpty(projectName))
            {
                remoteProjectId = await LookupProjectIdAsync(connection, prologue, folderName, projectName, token).ConfigureAwait(false);
            }

            var remoteParams = new List<SsisEnvRemoteParam>();
            var references = new List<SsisEnvReference>();
            if (remoteProjectId is { } pid)
            {
                remoteParams = await ReadObjectParametersAsync(connection, prologue, pid, token).ConfigureAwait(false);
                references = await ReadEnvironmentReferencesAsync(connection, prologue, pid, token).ConfigureAwait(false);
            }
            else if (!string.IsNullOrEmpty(folderName))
            {
                warnings.Add($"Project '{projectName}' is not yet deployed in SSISDB folder '{folderName}'. Showing local parameters against selected environments.");
            }

            // Build selected environment list (explicit 1..8 selections, else project references, else up to 3 envs in folder).
            var existingEnvSet = new HashSet<SsisEnvColumnKey>(
                catalogEnvs.Select(e => new SsisEnvColumnKey(e.FolderName, e.EnvironmentName)));

            var selections = new List<SsisEnvSelection>();
            if (args.SelectedEnvironments is { Count: > 0 })
            {
                foreach (var sel in args.SelectedEnvironments)
                {
                    if (selections.Count >= SsisEnvMatrixLimits.MaxSelectedEnvironments) break;
                    if (string.IsNullOrWhiteSpace(sel.FolderName) || string.IsNullOrWhiteSpace(sel.EnvironmentName)) continue;
                    var f = sel.FolderName.Trim();
                    var e = sel.EnvironmentName.Trim();
                    selections.Add(new SsisEnvSelection(f, e, existingEnvSet.Contains(new SsisEnvColumnKey(f, e))));
                }
            }
            else if (references.Count > 0)
            {
                foreach (var reference in references)
                {
                    if (selections.Count >= SsisEnvMatrixLimits.MaxSelectedEnvironments) break;
                    var key = SsisEnvMatrixComparer.ResolveReferenceKey(reference, folderName);
                    selections.Add(new SsisEnvSelection(key.FolderName, key.EnvironmentName, existingEnvSet.Contains(key)));
                }
            }
            else
            {
                var inFolder = catalogEnvs
                    .Where(e => string.Equals(e.FolderName, folderName, StringComparison.OrdinalIgnoreCase))
                    .Take(SsisEnvMatrixLimits.MaxSelectedEnvironments)
                    .ToList();
                var fallback = inFolder.Count > 0 ? inFolder : catalogEnvs.Take(3).ToList();
                foreach (var env in fallback)
                {
                    selections.Add(new SsisEnvSelection(env.FolderName, env.EnvironmentName, ExistsInCatalog: true));
                }
            }

            // Read environment_variables for each distinct selected environment (never reading sensitive values).
            var allVariables = new List<SsisEnvVariable>();
            var fetchedKeys = new HashSet<SsisEnvColumnKey>();
            foreach (var sel in selections)
            {
                var key = new SsisEnvColumnKey(sel.FolderName, sel.EnvironmentName);
                if (!fetchedKeys.Add(key) || !sel.ExistsInCatalog) continue;
                var vars = await ReadEnvironmentVariablesAsync(connection, prologue, sel.FolderName, sel.EnvironmentName, remoteProjectId, token).ConfigureAwait(false);
                allVariables.AddRange(vars);
            }

            var comparison = SsisEnvMatrixComparer.Compare(
                projectFolderName: folderName,
                localParameters: local.Shown,
                remoteParameters: remoteParams,
                references: references,
                selectedEnvironments: selections,
                environmentVariables: allVariables,
                sensitiveLocalParameters: local.Sensitive,
                maskAllValues: local.Unreadable);

            return new SsisStudioEnvMatrixLoadResult(
                CatalogAvailable: true,
                CatalogDatabase: catalogDb,
                LocalProjectName: project.Name,
                LocalLocked: locked,
                AuthMode: authMode,
                EngineEdition: server.EngineEdition,
                WindowsAuthBlocked: windowsAuthBlocked,
                WindowsAuthMessage: windowsAuthMessage,
                CatalogError: null,
                CatalogErrorCode: null,
                FolderName: folderName,
                ProjectName: projectName,
                ProjectDeployed: remoteProjectId is not null,
                Folders: catalogFolders,
                Environments: catalogEnvs,
                Columns: comparison.Columns.Select(c => new SsisStudioEnvMatrixColumnDto(
                    c.ColumnId, c.FolderName, c.EnvironmentName, c.DisplayLabel, c.IsReferenced, c.ReferenceType, c.ReferenceId, c.ExistsInCatalog, c.VariableCount)).ToList(),
                Rows: comparison.Rows.Select(r => new SsisStudioEnvMatrixRowDto(
                    r.RowId,
                    r.RowKind,
                    r.ObjectType,
                    r.ObjectName,
                    r.ParameterName,
                    r.DataType,
                    r.IsSupportedType,
                    r.Sensitive,
                    r.Required,
                    r.HasLocalDefinition,
                    r.HasRemoteDefinition,
                    r.LocalDisplayValue,
                    r.ReferencedVariableName,
                    r.RemoteValueType,
                    r.Cells.Select(cell => new SsisStudioEnvMatrixCellDto(
                        cell.ColumnId,
                        cell.FolderName,
                        cell.EnvironmentName,
                        cell.Status.ToString(),
                        cell.VariableName,
                        cell.VariableDataType,
                        cell.VariableSensitive,
                        cell.DisplayValue,
                        cell.ValueMasked,
                        cell.IsBoundReference,
                        cell.HasVariable,
                        cell.NeedsBinding,
                        cell.Detail)).ToList(),
                    r.DeployedDesignDefaultValue)).ToList(),
                Summary: new SsisStudioEnvMatrixSummaryDto(
                    comparison.Summary.TotalParameterRows,
                    comparison.Summary.TotalOrphanRows,
                    comparison.Summary.MatchedCells,
                    comparison.Summary.OverrideActiveCells,
                    comparison.Summary.MissingRequiredCells,
                    comparison.Summary.TypeMismatchCells,
                    comparison.Summary.SensitivityMismatchCells,
                    comparison.Summary.UnreferencedLocalParamCells,
                    comparison.Summary.OrphanEnvVariableCells),
                Warnings: warnings);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "Loading the SSIS environment matrix was canceled.");
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "Loading the SSIS environment matrix was canceled.");
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            var err = SsisErrors.FromSql(Catalog, error, connection, catalogDb, "the SSIS Catalog", "load the environment matrix", sent: false);
            return CatalogFailure(project.Name, locked, catalogDb, authMode, server.EngineEdition, windowsAuthBlocked, windowsAuthMessage,
                err.Code, err.Message, warnings);
        }
    }

    public Task<SsisStudioEnvSyncScriptResult> GenerateSyncScriptAsync(SsisStudioEnvSyncScriptArgs args, CancellationToken token)
    {
        if (token.IsCancellationRequested)
            throw new RequestException("CANCELLED", "SSIS environment sync script generation was canceled.");

        if (args.Operations is null || args.Operations.Count == 0)
            throw new RequestException("INVALID_PARAMS", "At least one sync operation is required.");
        if (args.Operations.Count > SsisEnvMatrixLimits.MaxSyncOperations)
            throw new RequestException("INVALID_PARAMS", $"At most {SsisEnvMatrixLimits.MaxSyncOperations} sync operations may be scripted at once.");

        var db = string.IsNullOrWhiteSpace(args.CatalogDatabase) ? Options.CatalogDatabase : args.CatalogDatabase.Trim();
        if (db.Length > SsisEnvSyncScriptGenerator.MaxIdentifierChars || db.Contains('\0'))
            throw new RequestException("INVALID_PARAMS", "Invalid catalogDatabase.");

        var ops = ParseOperations(args.Operations, allowWriteOnlyValues: false);
        var generated = SsisEnvSyncScriptGenerator.Generate(ops, db);

        return Task.FromResult(new SsisStudioEnvSyncScriptResult(
            Script: generated.Script,
            CatalogDatabase: db,
            OperationCount: generated.OperationCount,
            SensitivePlaceholderCount: generated.SensitivePlaceholderCount,
            Warnings: generated.Warnings.ToList(),
            Refusals: generated.Refusals.Select(r => new SsisStudioEnvSyncRefusalDto(r.OperationIndex, r.Code, r.Message)).ToList()));
    }

    public async Task<SsisStudioEnvApplySyncResult> ApplySyncAsync(SsisStudioEnvApplySyncArgs args, CancellationToken token)
    {
        if (token.IsCancellationRequested)
            throw new RequestException("CANCELLED", "SSIS environment sync was canceled.");
        var watch = Stopwatch.StartNew();

        if (!args.Trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Applying SSISDB environment changes directly is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connectionId.");
        if (args.Operations is null || args.Operations.Count == 0)
            throw new RequestException("INVALID_PARAMS", "At least one sync operation is required.");
        if (args.Operations.Count > SsisEnvMatrixLimits.MaxSyncOperations)
            throw new RequestException("INVALID_PARAMS", $"At most {SsisEnvMatrixLimits.MaxSyncOperations} sync operations may be applied at once.");

        var ops = ParseOperations(args.Operations, allowWriteOnlyValues: true);

        // Pre-validate every operation's parameters and variant conversions before touching the server.
        var preparedSteps = new List<(SsisEnvSyncOperation Op, object? VariantValue, string? CanonicalType)>(ops.Count);
        for (var i = 0; i < ops.Count; i++)
        {
            var op = ops[i];
            ValidateApplyOperation(op, i, out var variantValue, out var canonicalType);
            preparedSteps.Add((op, variantValue, canonicalType));
        }

        var host = ssisHost ?? throw new RequestException("NOT_SUPPORTED", "SSISDB host is not available.");
        var server = host.Profile(args.ConnectionId);
        var served = server.Explorer(explorer);
        var authMode = host.Authentication(args.ConnectionId);

        if (served.Band < 13)
            return ApplyFailure(watch.ElapsedMilliseconds, [], "NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later.");
        if (served.Linux && !Options.IgnoreLinuxHost)
            return ApplyFailure(watch.ElapsedMilliseconds, [], "NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux.");

        // Error 27123 preflight: box SQL Server SSISDB refuses SQL Server Authentication on all write procs.
        if (IsWindowsAuthBlockedOnBox(server, authMode))
            return ApplyFailure(watch.ElapsedMilliseconds, [], "WINDOWS_AUTH_REQUIRED", SsisErrors.WindowsAuthRequired);

        var catalogDb = Options.CatalogDatabase;
        await using var lease = ConnectionFailures.Lease(host.SsisActionConnection(args.ConnectionId, catalogDb));
        var connection = lease.Connection;
        try
        {
            await host.OpenAsync(connection, token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS environment sync was canceled.");
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS environment sync was canceled.");
        }
        catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY")
        {
            return ApplyFailure(watch.ElapsedMilliseconds, [], error.Code, error.Message);
        }
        catch (SqlException error) when (!token.IsCancellationRequested && SsisErrors.CodeOf(error, null) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE")
        {
            var err = await OpenFailureOrCancelAsync(args.ConnectionId, catalogDb, error, "SSIS environment sync was canceled.", token).ConfigureAwait(false);
            return ApplyFailure(watch.ElapsedMilliseconds, [], err.Code, err.Message);
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            return ApplyFailure(watch.ElapsedMilliseconds, [], "CONNECTION_LOST", "Could not connect to the SSIS Catalog: " + error.Message);
        }

        var stepResults = new List<SsisStudioEnvApplyStepResultDto>(preparedSteps.Count);
        var allSensitiveValues = preparedSteps.Where(static s => s.Op.IsWriteOnly).Select(static s => s.Op.Value).ToList();
        try
        {
            await using (var prologueCmd = connection.CreateCommand())
            {
                prologueCmd.CommandText = SsisSql.ActionPrologue;
                prologueCmd.CommandTimeout = SsisEnvMatrixLimits.WriteCommandTimeoutSeconds;
                await prologueCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            for (var i = 0; i < preparedSteps.Count; i++)
            {
                if (token.IsCancellationRequested)
                    throw new RequestException("CANCELLED", "SSIS environment sync was canceled.");
                var (op, variantValue, canonicalType) = preparedSteps[i];
                var label = DescribeOperation(op);
                try
                {
                    await ExecuteStepAsync(connection, op, variantValue, canonicalType, token).ConfigureAwait(false);
                    stepResults.Add(new SsisStudioEnvApplyStepResultDto(i, op.Kind.ToString(), label, Ok: true));
                }
                catch (SqlException error) when (!token.IsCancellationRequested)
                {
                    var (errCode, errMsg) = FormatApplySqlError(
                        Catalog,
                        error,
                        connection,
                        catalogDb,
                        label,
                        sent: true,
                        sensitive: op.IsWriteOnly,
                        sensitiveValues: op.IsWriteOnly ? [op.Value] : []);
                    stepResults.Add(new SsisStudioEnvApplyStepResultDto(i, op.Kind.ToString(), label, Ok: false, ErrorCode: errCode, ErrorMessage: errMsg));
                    return ApplyFailure(watch.ElapsedMilliseconds, stepResults, errCode, errMsg);
                }
            }

            return new SsisStudioEnvApplySyncResult(
                Ok: true,
                AppliedCount: stepResults.Count,
                ElapsedMs: watch.ElapsedMilliseconds,
                Steps: stepResults);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS environment sync was canceled.");
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", "SSIS environment sync was canceled.");
        }
        catch (SqlException error) when (!token.IsCancellationRequested)
        {
            var (errCode, errMsg) = FormatApplySqlError(
                Catalog,
                error,
                connection,
                catalogDb,
                "apply environment sync",
                sent: stepResults.Count > 0,
                sensitive: allSensitiveValues.Count > 0,
                sensitiveValues: allSensitiveValues);
            return ApplyFailure(watch.ElapsedMilliseconds, stepResults, errCode, errMsg);
        }
    }

    private async Task<SsisError> OpenFailureOrCancelAsync(string connectionId, string catalogDb, SqlException error, string cancelMessage, CancellationToken token)
    {
        if (ssisService is null)
            return new SsisError("NO_CATALOG", $"Could not access '{catalogDb}': {error.Message}", Retryable: false);
        try
        {
            return await ssisService.OpenFailureAsync(connectionId, catalogDb, token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", cancelMessage);
        }
        catch (SqlException) when (token.IsCancellationRequested)
        {
            throw new RequestException("CANCELLED", cancelMessage);
        }
    }

    private static async Task ExecuteStepAsync(
        SqlConnection connection,
        SsisEnvSyncOperation op,
        object? variantValue,
        string? canonicalType,
        CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        ConfigureStep(cmd, op, variantValue, canonicalType);
        await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
    }

    internal static void ConfigureStep(SqlCommand cmd, SsisEnvSyncOperation op, object? variantValue, string? canonicalType)
    {
        cmd.CommandTimeout = SsisEnvMatrixLimits.WriteCommandTimeoutSeconds;

        switch (op.Kind)
        {
            case SsisEnvSyncOpKind.CreateEnvironment:
                cmd.CommandText = SsisEnvMatrixSql.CreateEnvironment;
                cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = op.FolderName;
                cmd.Parameters.Add("@environment_name", SqlDbType.NVarChar, 128).Value = op.EnvironmentName!;
                cmd.Parameters.Add("@environment_description", SqlDbType.NVarChar, 1024).Value = (object?)op.EnvironmentDescription ?? DBNull.Value;
                break;

            case SsisEnvSyncOpKind.CreateEnvironmentReference:
            {
                var refType = ResolveEffectiveReferenceType(op);
                cmd.CommandText = SsisEnvMatrixSql.CreateEnvironmentReference;
                cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = op.FolderName;
                cmd.Parameters.Add("@project_name", SqlDbType.NVarChar, 128).Value = op.ProjectName!;
                cmd.Parameters.Add("@environment_name", SqlDbType.NVarChar, 128).Value = op.EnvironmentName!;
                cmd.Parameters.Add("@reference_type", SqlDbType.Char, 1).Value = refType;
                cmd.Parameters.Add("@environment_folder_name", SqlDbType.NVarChar, 128).Value =
                    refType == "R" ? DBNull.Value : (object)op.EnvironmentFolderName!.Trim();
                cmd.Parameters.Add(new SqlParameter("@reference_id", SqlDbType.BigInt) { Direction = ParameterDirection.Output });
                break;
            }

            case SsisEnvSyncOpKind.CreateVariable:
                cmd.CommandText = SsisEnvMatrixSql.CreateEnvironmentVariable;
                cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = op.FolderName;
                cmd.Parameters.Add("@environment_name", SqlDbType.NVarChar, 128).Value = op.EnvironmentName!;
                cmd.Parameters.Add("@variable_name", SqlDbType.NVarChar, 128).Value = op.VariableName!;
                cmd.Parameters.Add("@data_type", SqlDbType.NVarChar, 128).Value = canonicalType!;
                cmd.Parameters.Add("@sensitive", SqlDbType.Bit).Value = op.Sensitive;
                AddVariantParameter(cmd, "@value", variantValue!);
                cmd.Parameters.Add("@description", SqlDbType.NVarChar, 1024).Value = (object?)op.Description ?? DBNull.Value;
                break;

            case SsisEnvSyncOpKind.SetVariableValue:
                cmd.CommandText = SsisEnvMatrixSql.SetEnvironmentVariableValue;
                cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = op.FolderName;
                cmd.Parameters.Add("@environment_name", SqlDbType.NVarChar, 128).Value = op.EnvironmentName!;
                cmd.Parameters.Add("@variable_name", SqlDbType.NVarChar, 128).Value = op.VariableName!;
                AddVariantParameter(cmd, "@value", variantValue!);
                break;

            case SsisEnvSyncOpKind.BindParameterToEnvVar:
                cmd.CommandText = SsisEnvMatrixSql.SetObjectParameterValue;
                cmd.Parameters.Add("@object_type", SqlDbType.SmallInt).Value = (short)op.ObjectType!.Value;
                cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = op.FolderName;
                cmd.Parameters.Add("@project_name", SqlDbType.NVarChar, 128).Value = op.ProjectName!;
                cmd.Parameters.Add("@parameter_name", SqlDbType.NVarChar, 128).Value = op.ParameterName!;
                AddVariantParameter(cmd, "@parameter_value", variantValue!);
                cmd.Parameters.Add("@object_name", SqlDbType.NVarChar, 260).Value = op.ObjectType == 20 ? DBNull.Value : (object)op.ObjectName!;
                cmd.Parameters.Add("@value_type", SqlDbType.Char, 1).Value = "R";
                break;

            case SsisEnvSyncOpKind.SetParameterLiteral:
                cmd.CommandText = SsisEnvMatrixSql.SetObjectParameterValue;
                cmd.Parameters.Add("@object_type", SqlDbType.SmallInt).Value = (short)op.ObjectType!.Value;
                cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = op.FolderName;
                cmd.Parameters.Add("@project_name", SqlDbType.NVarChar, 128).Value = op.ProjectName!;
                cmd.Parameters.Add("@parameter_name", SqlDbType.NVarChar, 128).Value = op.ParameterName!;
                AddVariantParameter(cmd, "@parameter_value", variantValue!);
                cmd.Parameters.Add("@object_name", SqlDbType.NVarChar, 260).Value = op.ObjectType == 20 ? DBNull.Value : (object)op.ObjectName!;
                cmd.Parameters.Add("@value_type", SqlDbType.Char, 1).Value = "V";
                break;

            default:
                throw new RequestException("INVALID_PARAMS", "Unsupported sync operation kind.");
        }
    }

    private static void AddVariantParameter(SqlCommand cmd, string name, object value)
    {
        var param = cmd.Parameters.Add(name, SqlDbType.Variant);
        param.Value = value;
    }

    private static List<SsisEnvSyncOperation> ParseOperations(
        List<SsisStudioEnvSyncOperationDto> dtos,
        bool allowWriteOnlyValues)
    {
        var result = new List<SsisEnvSyncOperation>(dtos.Count);
        for (var i = 0; i < dtos.Count; i++)
        {
            var dto = dtos[i] ?? throw new RequestException("INVALID_PARAMS", $"Operation #{i} is null.");
            var kind = dto.Kind switch
            {
                "createEnvironment" => SsisEnvSyncOpKind.CreateEnvironment,
                "createEnvironmentReference" => SsisEnvSyncOpKind.CreateEnvironmentReference,
                "createVariable" => SsisEnvSyncOpKind.CreateVariable,
                "setVariableValue" => SsisEnvSyncOpKind.SetVariableValue,
                "bindParameterToEnvVar" => SsisEnvSyncOpKind.BindParameterToEnvVar,
                "setParameterLiteral" => SsisEnvSyncOpKind.SetParameterLiteral,
                _ => throw new RequestException("INVALID_PARAMS", $"Unsupported sync operation kind '{dto.Kind}'."),
            };

            // Script generation never receives a write-only value, even for a public catalog variable.
            var value = !allowWriteOnlyValues && (dto.Sensitive || dto.WriteOnly) ? null : dto.Value;

            result.Add(new SsisEnvSyncOperation(
                Kind: kind,
                FolderName: dto.FolderName,
                EnvironmentName: dto.EnvironmentName,
                EnvironmentDescription: dto.EnvironmentDescription,
                VariableName: dto.VariableName,
                DataType: dto.DataType,
                Sensitive: dto.Sensitive,
                WriteOnly: dto.WriteOnly,
                Value: value,
                Description: dto.Description,
                ObjectType: dto.ObjectType,
                ProjectName: dto.ProjectName,
                ObjectName: dto.ObjectName,
                ParameterName: dto.ParameterName,
                ReferencedVariableName: dto.ReferencedVariableName,
                EnvironmentFolderName: dto.EnvironmentFolderName,
                ReferenceType: dto.ReferenceType));
        }

        return result;
    }

    private static void ValidateApplyOperation(
        SsisEnvSyncOperation op,
        int index,
        out object? variantValue,
        out string? canonicalType)
    {
        variantValue = null;
        canonicalType = null;

        RequireName(op.FolderName, "folderName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);

        switch (op.Kind)
        {
            case SsisEnvSyncOpKind.CreateEnvironment:
                RequireName(op.EnvironmentName, "environmentName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                ValidateOptional(op.EnvironmentDescription, "environmentDescription", SsisEnvSyncScriptGenerator.MaxDescriptionChars, index);
                break;

            case SsisEnvSyncOpKind.CreateEnvironmentReference:
            {
                RequireName(op.ProjectName, "projectName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                RequireName(op.EnvironmentName, "environmentName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                var refType = ResolveEffectiveReferenceType(op);
                if (refType is not ("R" or "A"))
                    throw new RequestException("INVALID_PARAMS", $"Operation #{index}: referenceType must be 'R' (relative) or 'A' (absolute).");
                if (refType == "A")
                {
                    RequireName(op.EnvironmentFolderName, "environmentFolderName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                }
                else
                {
                    ValidateOptional(op.EnvironmentFolderName, "environmentFolderName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                    if (!string.IsNullOrWhiteSpace(op.EnvironmentFolderName)
                        && !string.Equals(op.EnvironmentFolderName.Trim(), op.FolderName.Trim(), StringComparison.OrdinalIgnoreCase))
                    {
                        throw new RequestException("INVALID_PARAMS", $"Operation #{index}: relative environment reference cannot target a different folder '{op.EnvironmentFolderName}'; use referenceType 'A'.");
                    }
                }
                break;
            }

            case SsisEnvSyncOpKind.CreateVariable:
                RequireName(op.EnvironmentName, "environmentName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                RequireName(op.VariableName, "variableName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                ValidateOptional(op.Description, "description", SsisEnvSyncScriptGenerator.MaxDescriptionChars, index);
                if (!SsisEnvDataTypes.TryNormalizeSsisdbType(op.DataType, out var createType))
                    throw new RequestException("INVALID_PARAMS", $"Operation #{index}: unsupported SSISDB data type '{op.DataType}'.");
                canonicalType = createType;
                variantValue = PrepareValue(op, canonicalType, op.VariableName!, index);
                break;

            case SsisEnvSyncOpKind.SetVariableValue:
                RequireName(op.EnvironmentName, "environmentName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                RequireName(op.VariableName, "variableName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                if (!SsisEnvDataTypes.TryNormalizeSsisdbType(op.DataType, out var setType))
                    throw new RequestException("INVALID_PARAMS", $"Operation #{index}: unsupported SSISDB data type '{op.DataType}'.");
                canonicalType = setType;
                variantValue = PrepareValue(op, canonicalType, op.VariableName!, index);
                break;

            case SsisEnvSyncOpKind.BindParameterToEnvVar:
                if (op.ObjectType is not (20 or 30))
                    throw new RequestException("INVALID_PARAMS", $"Operation #{index}: objectType must be 20 or 30.");
                RequireName(op.ProjectName, "projectName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                RequireName(op.ParameterName, "parameterName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                if (op.ObjectType == 30)
                    RequireName(op.ObjectName, "objectName", SsisEnvSyncScriptGenerator.MaxObjectNameChars, index);
                var refVar = op.ReferencedVariableName ?? op.VariableName;
                RequireName(refVar, "referencedVariableName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                variantValue = refVar!;
                break;

            case SsisEnvSyncOpKind.SetParameterLiteral:
                if (op.ObjectType is not (20 or 30))
                    throw new RequestException("INVALID_PARAMS", $"Operation #{index}: objectType must be 20 or 30.");
                RequireName(op.ProjectName, "projectName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                RequireName(op.ParameterName, "parameterName", SsisEnvSyncScriptGenerator.MaxIdentifierChars, index);
                if (op.ObjectType == 30)
                    RequireName(op.ObjectName, "objectName", SsisEnvSyncScriptGenerator.MaxObjectNameChars, index);
                if (!SsisEnvDataTypes.TryNormalizeSsisdbType(op.DataType, out var paramType))
                    throw new RequestException("INVALID_PARAMS", $"Operation #{index}: unsupported SSISDB data type '{op.DataType}'.");
                canonicalType = paramType;
                variantValue = PrepareValue(op, canonicalType, op.ParameterName!, index);
                break;
        }
    }

    private static object PrepareValue(SsisEnvSyncOperation op, string canonicalType, string name, int index)
    {
        // Existing callers may explicitly supply an empty sensitive String. A masked
        // public replacement requires a new nonempty value.
        if ((op.IsWriteOnly && op.Value is null) || (op.WriteOnly && op.Value == string.Empty))
            throw new RequestException("INVALID_PARAMS", $"Operation #{index}: '{name}' requires a write-only value.");
        if (op.Value is null)
            throw new RequestException("INVALID_PARAMS", $"Operation #{index}: '{name}' requires a value.");
        return ConvertToSqlVariant(canonicalType, op.Value, name, index, op.IsWriteOnly);
    }

    private const string RedactedToken = "<redacted>";
    private const int BareSecretLength = 8;

    internal static (string Code, string Message) FormatApplySqlError(
        SsisCatalog catalog,
        SqlException error,
        SqlConnection? connection,
        string catalogDb,
        string action,
        bool sent,
        bool sensitive,
        IEnumerable<string?> sensitiveValues)
    {
        if (error.Errors.Cast<SqlError>().Any(e => e.Number == 27123))
            return ("WINDOWS_AUTH_REQUIRED", SsisErrors.WindowsAuthRequired);

        var mapped = SsisErrors.FromSql(catalog, error, connection, catalogDb, "the SSIS Catalog", action, sent);
        if (!sensitive)
            return (mapped.Code, mapped.Message);

        // Conversion, overflow, and truncation errors (e.g. Msg 245, 2628) echo the value, sometimes truncated by SQL Server.
        if (mapped.Code == "SQL_ERROR" && error.Errors.Cast<SqlError>().Any(e => e.Number is 241 or 242 or 245 or 295 or 2628 or 8114 or 8115 or 8152))
        {
            var redacted = $"Msg {error.Number.ToString(CultureInfo.InvariantCulture)}: Failed to apply sensitive value for {action} (details redacted to protect sensitive value).";
            return (mapped.Code, SsisErrors.Create(catalog, mapped.Code, redacted).Message);
        }

        var scrubbed = RedactSensitiveValues(mapped.Message, sensitiveValues);
        return (mapped.Code, SsisErrors.Create(catalog, mapped.Code, scrubbed).Message);
    }

    internal static string RedactSensitiveValues(string text, IEnumerable<string?> sensitiveValues)
    {
        if (string.IsNullOrEmpty(text)) return text;
        var secrets = sensitiveValues
            .Where(static value => !string.IsNullOrEmpty(value))
            .Select(static value => value!)
            .Distinct(StringComparer.Ordinal)
            .OrderByDescending(static value => value.Length)
            .ToList();
        if (secrets.Count == 0) return text;

        foreach (var secret in secrets)
        {
            var trimmed = secret.Trim();
            foreach (var candidate in new[] { secret.Replace("'", "''", StringComparison.Ordinal), secret, trimmed }
                .Where(static item => item.Length > 0)
                .Distinct(StringComparer.Ordinal)
                .OrderByDescending(static item => item.Length))
            {
                text = text
                    .Replace("N'" + candidate + "'", "N'" + RedactedToken + "'", StringComparison.Ordinal)
                    .Replace("'" + candidate + "'", "'" + RedactedToken + "'", StringComparison.Ordinal)
                    .Replace("\"" + candidate + "\"", "\"" + RedactedToken + "\"", StringComparison.Ordinal);
                if (candidate.Length >= BareSecretLength)
                    text = text.Replace(candidate, RedactedToken, StringComparison.Ordinal);
            }
        }

        return RedactQuotedSecretPrefixes(text, secrets);
    }

    private static string RedactQuotedSecretPrefixes(string text, List<string> secrets)
    {
        var result = new System.Text.StringBuilder(text.Length);
        var i = 0;
        while (i < text.Length)
        {
            if (text[i] != '\'')
            {
                result.Append(text[i++]);
                continue;
            }
            var start = i;
            i++;
            var content = new System.Text.StringBuilder();
            var closed = false;
            while (i < text.Length)
            {
                if (text[i] == '\'')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\'')
                    {
                        content.Append('\'');
                        i += 2;
                        continue;
                    }
                    closed = true;
                    i++;
                    break;
                }
                content.Append(text[i++]);
            }
            if (!closed)
            {
                result.Append(text, start, text.Length - start);
                break;
            }
            var inner = content.ToString();
            var probe = inner.EndsWith("...", StringComparison.Ordinal) ? inner[..^3] : inner;
            var matchesSecret = probe.Length >= 3 && secrets.Any(secret =>
                secret.StartsWith(probe, StringComparison.Ordinal)
                || secret.Trim().StartsWith(probe, StringComparison.Ordinal));
            if (matchesSecret)
                result.Append('\'').Append(RedactedToken).Append('\'');
            else
                result.Append(text, start, i - start);
        }
        return result.ToString();
    }

    internal static object ConvertToSqlVariant(string canonicalType, string rawValue, string targetName, int index, bool sensitive = false)
    {
        if (rawValue.Contains('\0'))
            throw new RequestException("INVALID_PARAMS", $"Operation #{index} ({targetName}): value must not contain NUL.");

        // Reuse the exact generator validation for every type (including >4000 char string, UInt64 > Int64.MaxValue, Decimal > 38 digits).
        if (!SsisEnvSyncScriptGenerator.TryFormatSqlVariantCast(canonicalType, rawValue, out _, out _, out var errMsg, sensitive))
            throw new RequestException("INVALID_PARAMS", $"Operation #{index} ({targetName}): {errMsg}");

        var trimmed = rawValue.Trim();
        return canonicalType switch
        {
            "String" => rawValue,
            "Boolean" => bool.TryParse(trimmed, out var b) ? b : trimmed is "1" or "-1",
            "Byte" => byte.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "SByte" => (short)sbyte.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "Int16" => short.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "Int32" => int.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "Int64" => long.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "UInt32" => (long)uint.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "UInt64" => (long)ulong.Parse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture),
            "Single" => float.Parse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture),
            "Double" => double.Parse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture),
            "Decimal" => SsisEnvSyncScriptGenerator.TryParseDecimalLiteral(rawValue, out var decLit, out _, out _, out _, sensitive)
                ? SqlDecimal.Parse(decLit)
                : throw new RequestException("INVALID_PARAMS", $"Operation #{index} ({targetName}): invalid Decimal."),
            "DateTime" => DateTime.Parse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind),
            _ => throw new RequestException("INVALID_PARAMS", $"Operation #{index} ({targetName}): unsupported SSISDB type '{canonicalType}'."),
        };
    }

    private static void RequireName(string? value, string field, int maxLen, int index)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > maxLen || value.Contains('\0'))
            throw new RequestException("INVALID_PARAMS", $"Operation #{index}: invalid {field}.");
    }

    private static void ValidateOptional(string? value, string field, int maxLen, int index)
    {
        if (value is not null && (value.Length > maxLen || value.Contains('\0')))
            throw new RequestException("INVALID_PARAMS", $"Operation #{index}: invalid {field}.");
    }

    private static string ResolveEffectiveReferenceType(SsisEnvSyncOperation op)
    {
        if (!string.IsNullOrWhiteSpace(op.ReferenceType))
            return op.ReferenceType.Trim().ToUpperInvariant();
        return !string.IsNullOrWhiteSpace(op.EnvironmentFolderName)
            && !string.Equals(op.EnvironmentFolderName.Trim(), op.FolderName.Trim(), StringComparison.OrdinalIgnoreCase)
            ? "A"
            : "R";
    }

    private static string DescribeOperation(SsisEnvSyncOperation op) => op.Kind switch
    {
        SsisEnvSyncOpKind.CreateEnvironment => $"Create environment {op.FolderName}/{op.EnvironmentName}",
        SsisEnvSyncOpKind.CreateEnvironmentReference => $"Reference environment {(string.IsNullOrWhiteSpace(op.EnvironmentFolderName) ? op.FolderName : op.EnvironmentFolderName)}/{op.EnvironmentName} on {op.FolderName}/{op.ProjectName}",
        SsisEnvSyncOpKind.CreateVariable => $"Create variable {op.FolderName}/{op.EnvironmentName}.{op.VariableName}",
        SsisEnvSyncOpKind.SetVariableValue => $"Update variable {op.FolderName}/{op.EnvironmentName}.{op.VariableName}",
        SsisEnvSyncOpKind.BindParameterToEnvVar => $"Bind {op.ParameterName} -> {op.ReferencedVariableName ?? op.VariableName}",
        SsisEnvSyncOpKind.SetParameterLiteral => $"Set literal for {op.ParameterName}",
        _ => op.Kind.ToString(),
    };

    private bool IsWindowsAuthBlockedOnBox(ServerProfile server, string authMode) =>
        server.EngineEdition is not (5 or 8)
        && string.Equals(authMode, "sql", StringComparison.OrdinalIgnoreCase)
        && !Options.IgnoreSqlAuthentication;

    /// <summary>
    /// The local parameters to compare, and which local parameters are sensitive. The second is read for the packages and
    /// for a locked project too: leaving a parameter out of the comparison must not uncover the variable it uses.
    /// <c>Unreadable</c> says that some could not be read, so that any variable may hold a sensitive value.
    /// </summary>
    internal (List<SsisEnvLocalParam> Shown, HashSet<SsisEnvParamKey> Sensitive, bool Unreadable) ReadLocalParameters(
        SsisProject project,
        string canonicalProjectDir,
        bool needsPassword,
        string? password,
        bool locked,
        bool includePackageParameters,
        List<string> warnings,
        CancellationToken token)
    {
        var shown = new List<SsisEnvLocalParam>();
        var sensitive = new HashSet<SsisEnvParamKey>();
        // A project encrypted as a whole can hide its package list as well; Varia never reads one encrypted with a user key.
        var unreadable = project.ProtectionLevel == SsisProtectionLevel.EncryptAllWithUserKey
            || (locked && project.ProtectionLevel == SsisProtectionLevel.EncryptAllWithPassword);

        void Add(SsisEnvLocalParam parameter)
        {
            if (parameter.Sensitive) sensitive.Add(new SsisEnvParamKey(parameter.ObjectType, parameter.ObjectName, parameter.ParameterName));
            if (!locked && (parameter.ObjectType == 20 || includePackageParameters)) shown.Add(parameter);
        }

        if (locked)
            warnings.Add($"Project '{project.Name}' is password-encrypted and currently locked. Unlock it to include local parameters.");

        try
        {
            var paramsDoc = SsisStudioExpressionHelpers.TryLoadProjectParams(state, canonicalProjectDir, needsPassword, password);
            unreadable |= paramsDoc is null;
            foreach (var p in paramsDoc?.Parameters ?? [])
            {
                var (typeName, supported) = SsisEnvDataTypes.FromProjectParamTypeCode(p.DataType);
                Add(new SsisEnvLocalParam(
                    ObjectType: 20,
                    ObjectName: project.Name,
                    ParameterName: p.Name,
                    DataType: typeName,
                    IsSupportedType: supported,
                    Sensitive: p.Sensitive,
                    Required: p.Required,
                    HasValue: p.HasValue,
                    NonSensitiveValue: p.Sensitive ? null : p.Value,
                    Description: p.Description));
            }
        }
        catch (Exception ex) when (locked && ex is SsisCoreException or IOException or UnauthorizedAccessException)
        {
            unreadable = true;
        }

        foreach (var pkgEntry in project.Packages)
        {
            if (token.IsCancellationRequested)
                throw new RequestException("CANCELLED", "Loading the SSIS environment matrix was canceled.");
            try
            {
                var pkgPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, pkgEntry.RelativePath);
                if (!File.Exists(pkgPath)) continue;
                var pkg = LoadPackageParametersSafe(canonicalProjectDir, pkgPath, needsPassword, password);
                if (pkg is null)
                {
                    unreadable = true;
                    continue;
                }
                foreach (var pp in pkg.PackageParameters)
                {
                    var (typeName, supported) = SsisEnvDataTypes.FromPackageParamVarEnum(pp.DataType);
                    var hasVal = !string.IsNullOrEmpty(pp.Value) || pp.RawEncryptedElement is not null;
                    Add(new SsisEnvLocalParam(
                        ObjectType: 30,
                        ObjectName: pkgEntry.Name,
                        ParameterName: pp.ObjectName,
                        DataType: typeName,
                        IsSupportedType: supported,
                        Sensitive: pp.Sensitive,
                        Required: pp.Required,
                        HasValue: hasVal,
                        NonSensitiveValue: pp.Sensitive ? null : pp.Value,
                        Description: pp.Description ?? string.Empty));
                }
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                unreadable = true;
                warnings.Add($"Skipped package parameters for '{pkgEntry.Name}': {ex.Message}");
            }
        }

        if (unreadable)
            warnings.Add("Some local parameters could not be read, so any server value may be sensitive. All of them are masked.");
        return (shown, sensitive, unreadable);
    }

    /// <summary>The package, or null when it is encrypted as a whole and cannot be decrypted here.</summary>
    private DtsxPackage? LoadPackageParametersSafe(string canonicalProjectDir, string pkgPath, bool needsPassword, string? password)
    {
        var doc = SsisXml.LoadFile(canonicalProjectDir, pkgPath);
        var xml = SsisXml.WriteCanonical(doc);
        if (needsPassword && !string.IsNullOrEmpty(password) && state.PasswordCrypto is SsisPasswordCryptoProvider provider
            && SsisProjectInspector.HasEncryptedXml(doc))
        {
            xml = provider.DecryptPackageXml(xml, password.AsSpan());
        }
        else if (SsisCiphertext.IsWholeFile(doc.Root))
        {
            return null;
        }
        return DtsxSerializer.Parse(xml);
    }

    private static async Task<bool> ReadRcsiAsync(SqlConnection connection, string catalogDb, CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SsisEnvMatrixSql.ReadRcsi;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@catalog", SqlDbType.NVarChar, 128).Value = catalogDb;
        var value = await cmd.ExecuteScalarAsync(token).ConfigureAwait(false);
        return value is true or 1;
    }

    private static async Task<List<SsisStudioEnvCatalogFolderDto>> ReadFoldersAndProjectsAsync(
        SqlConnection connection,
        string prologue,
        CancellationToken token)
    {
        var foldersById = new Dictionary<long, (string Name, List<SsisStudioEnvCatalogProjectDto> Projects)>();
        var folderOrder = new List<long>();

        await using var cmd = connection.CreateCommand();
        cmd.CommandText = prologue + SsisEnvMatrixSql.ListFoldersAndProjects;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@take", SqlDbType.Int).Value = SsisEnvMatrixLimits.MaxCatalogRows;

        await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            var folderId = reader.GetInt64(0);
            var folderName = reader.GetString(1);
            if (!foldersById.TryGetValue(folderId, out var entry))
            {
                entry = (folderName, []);
                foldersById[folderId] = entry;
                folderOrder.Add(folderId);
            }
            if (!reader.IsDBNull(2) && !reader.IsDBNull(3))
            {
                entry.Projects.Add(new SsisStudioEnvCatalogProjectDto(reader.GetInt64(2), reader.GetString(3)));
            }
        }

        return folderOrder
            .Select(id => new SsisStudioEnvCatalogFolderDto(id, foldersById[id].Name, foldersById[id].Projects))
            .ToList();
    }

    private static async Task<List<SsisStudioEnvCatalogEnvironmentDto>> ReadCatalogEnvironmentsAsync(
        SqlConnection connection,
        string prologue,
        CancellationToken token)
    {
        var list = new List<SsisStudioEnvCatalogEnvironmentDto>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = prologue + SsisEnvMatrixSql.ListEnvironments;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@take", SqlDbType.Int).Value = SsisEnvMatrixLimits.MaxCatalogRows;

        await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            list.Add(new SsisStudioEnvCatalogEnvironmentDto(
                FolderName: reader.GetString(0),
                EnvironmentId: reader.GetInt64(1),
                EnvironmentName: reader.GetString(2),
                Description: reader.IsDBNull(3) ? null : reader.GetString(3),
                VariableCount: (int)Math.Min(int.MaxValue, reader.GetInt64(4))));
        }

        return list;
    }

    private static async Task<long?> LookupProjectIdAsync(
        SqlConnection connection,
        string prologue,
        string folderName,
        string projectName,
        CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = prologue + SsisEnvMatrixSql.ProjectLookup;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = folderName;
        cmd.Parameters.Add("@project_name", SqlDbType.NVarChar, 128).Value = projectName;
        var scalar = await cmd.ExecuteScalarAsync(token).ConfigureAwait(false);
        return scalar is null or DBNull ? null : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
    }

    private static async Task<List<SsisEnvRemoteParam>> ReadObjectParametersAsync(
        SqlConnection connection,
        string prologue,
        long projectId,
        CancellationToken token)
    {
        var list = new List<SsisEnvRemoteParam>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = prologue + SsisEnvMatrixSql.ProjectObjectParameters;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@take", SqlDbType.Int).Value = SsisEnvMatrixLimits.MaxParameterRows;
        cmd.Parameters.Add("@project_id", SqlDbType.BigInt).Value = projectId;

        await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            var sensitive = reader.GetBoolean(4);
            list.Add(new SsisEnvRemoteParam(
                ObjectType: reader.GetInt16(0),
                ObjectName: reader.GetString(1),
                ParameterName: reader.GetString(2),
                DataType: reader.GetString(3),
                Sensitive: sensitive,
                Required: reader.GetBoolean(5),
                DesignDefaultValue: sensitive || reader.IsDBNull(6) ? null : reader.GetString(6),
                DefaultValue: sensitive || reader.IsDBNull(7) ? null : reader.GetString(7),
                ValueType: reader.IsDBNull(8) ? "V" : reader.GetString(8).Trim(),
                ValueSet: reader.GetBoolean(9),
                ReferencedVariableName: reader.IsDBNull(10) ? null : reader.GetString(10)));
        }

        return list;
    }

    private static async Task<List<SsisEnvReference>> ReadEnvironmentReferencesAsync(
        SqlConnection connection,
        string prologue,
        long projectId,
        CancellationToken token)
    {
        var list = new List<SsisEnvReference>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = prologue + SsisEnvMatrixSql.ProjectEnvironmentReferences;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@take", SqlDbType.Int).Value = SsisEnvMatrixLimits.MaxCatalogRows;
        cmd.Parameters.Add("@project_id", SqlDbType.BigInt).Value = projectId;

        await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            list.Add(new SsisEnvReference(
                ReferenceId: reader.GetInt64(0),
                ReferenceType: reader.GetString(1).Trim(),
                EnvironmentFolderName: reader.IsDBNull(2) ? string.Empty : reader.GetString(2),
                EnvironmentName: reader.GetString(3),
                ValidationStatus: reader.IsDBNull(4) ? null : reader.GetString(4).Trim()));
        }

        return list;
    }

    private static async Task<List<SsisEnvVariable>> ReadEnvironmentVariablesAsync(
        SqlConnection connection,
        string prologue,
        string folderName,
        string environmentName,
        long? projectId,
        CancellationToken token)
    {
        var list = new List<SsisEnvVariable>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = prologue + SsisEnvMatrixSql.EnvironmentVariables;
        cmd.CommandTimeout = SsisEnvMatrixLimits.ReadCommandTimeoutSeconds;
        cmd.Parameters.Add("@take", SqlDbType.Int).Value = SsisEnvMatrixLimits.MaxEnvironmentVariables;
        cmd.Parameters.Add("@folder_name", SqlDbType.NVarChar, 128).Value = folderName;
        cmd.Parameters.Add("@environment_name", SqlDbType.NVarChar, 128).Value = environmentName;
        cmd.Parameters.Add("@project_id", SqlDbType.BigInt).Value = projectId is { } id ? id : DBNull.Value;

        await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            var sensitive = reader.GetBoolean(2);
            var usedBySensitive = reader.GetBoolean(5);
            list.Add(new SsisEnvVariable(
                FolderName: folderName,
                EnvironmentName: environmentName,
                Name: reader.GetString(0),
                DataType: reader.GetString(1),
                Sensitive: sensitive,
                Value: sensitive || usedBySensitive || reader.IsDBNull(3) ? null : reader.GetString(3),
                Description: reader.IsDBNull(4) ? null : reader.GetString(4),
                UsedBySensitive: usedBySensitive));
        }

        return list;
    }

    private static SsisStudioEnvMatrixLoadResult CatalogFailure(
        string localProjectName,
        bool localLocked,
        string catalogDb,
        string authMode,
        int engineEdition,
        bool windowsAuthBlocked,
        string? windowsAuthMessage,
        string code,
        string message,
        List<string> warnings) =>
        new(
            CatalogAvailable: false,
            CatalogDatabase: catalogDb,
            LocalProjectName: localProjectName,
            LocalLocked: localLocked,
            AuthMode: authMode,
            EngineEdition: engineEdition,
            WindowsAuthBlocked: windowsAuthBlocked,
            WindowsAuthMessage: windowsAuthMessage,
            CatalogError: message,
            CatalogErrorCode: code,
            FolderName: string.Empty,
            ProjectName: localProjectName,
            ProjectDeployed: false,
            Folders: [],
            Environments: [],
            Columns: [],
            Rows: [],
            Summary: new SsisStudioEnvMatrixSummaryDto(0, 0, 0, 0, 0, 0, 0, 0, 0),
            Warnings: warnings);

    private static SsisStudioEnvApplySyncResult ApplyFailure(
        long elapsedMs,
        List<SsisStudioEnvApplyStepResultDto> steps,
        string code,
        string message) =>
        new(
            Ok: false,
            AppliedCount: steps.Count(s => s.Ok),
            ElapsedMs: elapsedMs,
            Steps: steps,
            ErrorCode: code,
            ErrorMessage: message);
}

internal sealed class LoadEnvMatrixHandler(SsisEnvMatrixService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.envMatrix.load";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = JsonSerializer.Deserialize<SsisStudioEnvMatrixLoadArgs>(parameters, json)
            ?? throw new RequestException("INVALID_PARAMS", "Missing environment matrix load parameters.");
        return await service.LoadAsync(args, token).ConfigureAwait(false);
    }
}

internal sealed class GenerateEnvSyncScriptHandler(SsisEnvMatrixService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.envMatrix.generateSyncScript";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = JsonSerializer.Deserialize<SsisStudioEnvSyncScriptArgs>(parameters, json)
            ?? throw new RequestException("INVALID_PARAMS", "Missing environment sync script parameters.");
        return await service.GenerateSyncScriptAsync(args, token).ConfigureAwait(false);
    }
}

internal sealed class ApplyEnvSyncHandler(SsisEnvMatrixService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.envMatrix.applySync";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = JsonSerializer.Deserialize<SsisStudioEnvApplySyncArgs>(parameters, json)
            ?? throw new RequestException("INVALID_PARAMS", "Missing environment sync apply parameters.");
        return await service.ApplySyncAsync(args, token).ConfigureAwait(false);
    }
}
