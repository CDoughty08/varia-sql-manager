using System.Text.Json;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Modular dispatcher for the dedicated <c>ssisStudio</c> lane inside <c>Varia.Backend</c>.
/// Invoked from <c>SqlService.RouteAsync</c> via a single-line delegate so parallel SSIS Studio PRs
/// register their own handlers without merge contention.
/// </summary>
internal sealed class SsisStudioDispatcher : IDisposable
{
    private static readonly HashSet<string> ReadOnlySearchSafeMethods = new(StringComparer.Ordinal)
    {
        "ssisStudio.search.query",
        "ssisStudio.search.references",
        "ssisStudio.getProjectParams",
        "ssisStudio.getPackageVariables",
        "ssisStudio.evaluateExpression",
        "ssisStudio.listConnections",
        "ssisStudio.testConnection",
        "ssisStudio.loadPackageGraph",
        "ssisStudio.checkPackageFiles",
        "ssisStudio.getProjectProperties",
        "ssisStudio.getPackageProperties",
        "ssisStudio.loadDataFlow",
        "ssisStudio.readPackageXml",
        "ssisStudio.scripts.inspect",
        "ssisStudio.scripts.inspectTarget",
        "ssisStudio.scripts.stageTierA",
        "ssisStudio.scripts.stageTierB",
        "ssisStudio.scripts.discoverRefs",
        "ssisStudio.scripts.indexShared",
        "ssisStudio.scripts.scanContract",
        "ssisStudio.diffDeploy",
        "ssisStudio.diagnostics.lintPackage",
        "ssisStudio.diagnostics.buildValidationProjectStream",
        "ssisStudio.diagnostics.readValidationProjectStreamChunk",
        "ssisStudio.envMatrix.load",
        "ssisStudio.envMatrix.generateSyncScript",
        "ssisStudio.blueprints.list",
        "ssisStudio.blueprints.get",
        "ssisStudio.blueprints.checkUpdates",
        "ssisStudio.blueprints.previewReapply",
        "ssisStudio.diff.stageBegin",
        "ssisStudio.diff.stageChunk",
        "ssisStudio.diff.stageAbort",
        "ssisStudio.diff.semantic",
        "ssisStudio.perf.listRuns",
        "ssisStudio.perf.loadRun",
        "ssisStudio.portability.analyze",
        "ssisStudio.plugins.list",
        "ssisStudio.plugins.probeTools",
    };

    private readonly Dictionary<string, ISsisStudioHandler> handlers = new(StringComparer.Ordinal);
    private readonly ValidationProjectStreamStore validationStreamStore = new();
    internal SsisStudioWorkspaceState State { get; }

    public SsisStudioDispatcher(
        SsisStudioWorkspaceState? state = null,
        IEnumerable<ISsisStudioHandler>? extraHandlers = null,
        SsisConnectionTestService? connectionTestService = null,
        SsisMetadataRefreshService? metadataRefreshService = null,
        SsisDeployService? deployService = null,
        ISsisHost? ssisHost = null,
        SsisService? ssisService = null,
        SsisEnvMatrixService? envMatrixService = null,
        SsisPerfHistoryService? perfHistoryService = null)
    {
        State = state ?? new SsisStudioWorkspaceState();
        Register(new OpenSolutionHandler(State));
        Register(new OpenProjectHandler(State));
        Register(new CreateProjectHandler(State));
        Register(new CloseSolutionHandler(State));
        Register(new LoadProjectHandler(State));
        Register(new UnloadProjectHandler(State));
        Register(new UnlockProjectHandler(State));
        Register(new OpenStandalonePackageHandler(State));
        Register(new CreatePackageHandler(State));
        Register(new AddExistingPackageHandler(State));
        Register(new RenamePackageHandler(State));
        Register(new DuplicatePackageHandler(State));
        Register(new DeletePackageHandler(State));
        Register(new SetEntryPointPackageHandler(State));
        Register(new SetSecretHandler(State));
        Register(new InspectPackageScriptsHandler(State));
        Register(new ExtractScriptHandler(State));
        Register(new StageTierAScriptHandler(State));
        Register(new FinalizeTierAScriptHandler(State));
        Register(new StageTierBScriptHandler(State));
        Register(new FinalizeTierBScriptHandler());
        Register(new DiscoverScriptRefsHandler());
        Register(new IndexSharedScriptsHandler());
        Register(new ScanScriptContractHandler(State));
        Register(new UpdateScriptBindingsHandler(State));
        Register(new DetachScriptHandler(State));
        Register(new InspectScriptTargetHandler(State));
        Register(new EnsureExternalizedScriptHandler(State));
        Register(new UpdateScriptConfigHandler(State));
        Register(new SyncScriptWrappersHandler(State));
        Register(new LinkSharedScriptHandler(State));
        Register(new PromoteToSharedScriptHandler(State));
        Register(new GetProjectParamsHandler(State));
        Register(new SaveProjectParamsHandler(State));
        Register(new GetPackageVariablesHandler(State));
        Register(new SavePackageVariablesHandler(State));
        Register(new EvaluateExpressionHandler(State));
        Register(new ListConnectionsHandler(State));
        Register(new SaveConnectionHandler(State));
        Register(new DeleteConnectionHandler(State));
        Register(new MoveConnectionScopeHandler(State));
        Register(new TestConnectionHandler(connectionTestService ?? new SsisConnectionTestService(State)));
        Register(new LoadPackageGraphHandler(State));
        Register(new SavePackageGraphHandler(State));
        Register(new SavePackageLayoutHandler(State));
        Register(new CheckPackageFilesHandler(State));
        Register(new GetProjectPropertiesHandler(State));
        Register(new SaveProjectPropertiesHandler(State));
        Register(new GetPackagePropertiesHandler(State));
        Register(new SavePackagePropertiesHandler(State));
        Register(new ReadPackageXmlHandler(State));
        Register(new ApplyPackageXmlHandler(State));
        Register(new LoadDataFlowHandler(State));
        Register(new SaveDataFlowHandler(State));
        Register(new RefreshMetadataHandler(metadataRefreshService ?? new SsisMetadataRefreshService(State)));
        Register(new PlanSchemaPropagationHandler(State));
        Register(new ApplySchemaPropagationHandler(State));
        var effectiveDeploy = deployService ?? new SsisDeployService(State, ssisHost, ssisService);
        Register(new BuildIspacHandler(effectiveDeploy));
        Register(new DiffDeployHandler(effectiveDeploy));
        Register(new DeployProjectHandler(effectiveDeploy));
        Register(new ImportProjectHandler(effectiveDeploy));
        var effectiveEnvMatrix = envMatrixService ?? new SsisEnvMatrixService(State, ssisHost, ssisService);
        Register(new LoadEnvMatrixHandler(effectiveEnvMatrix));
        Register(new GenerateEnvSyncScriptHandler(effectiveEnvMatrix));
        Register(new ApplyEnvSyncHandler(effectiveEnvMatrix));
        Register(new LintPackageHandler(State));
        Register(new BuildValidationProjectStreamHandler(State, validationStreamStore));
        Register(new ReadValidationProjectStreamChunkHandler(validationStreamStore));
        Register(new SsisSearchQueryHandler(State));
        Register(new SsisFindReferencesHandler(State));
        Register(new ListBlueprintsHandler());
        Register(new GetBlueprintHandler());
        Register(new SaveBlueprintHandler(State));
        Register(new InstantiateBlueprintHandler(State));
        Register(new DeleteBlueprintHandler(State));
        Register(new InsertSharedScriptHandler(State));
        Register(new CheckBlueprintUpdatesHandler(State));
        Register(new PreviewBlueprintReapplyHandler(State));
        Register(new ReapplyBlueprintHandler(State));
        Register(new SsisDiffStageBeginHandler(State));
        Register(new SsisDiffStageChunkHandler(State));
        Register(new SsisDiffStageAbortHandler(State));
        Register(new SsisSemanticDiffHandler(State));
        var effectivePerfHistory = perfHistoryService ?? new SsisPerfHistoryService(State, ssisService);
        Register(new ListPerfRunsHandler(effectivePerfHistory));
        Register(new LoadPerfRunHandler(effectivePerfHistory));
        Register(new AnalyzePortabilityHandler(State));
        Register(new ApplyTierBMigrationHandler(State));
        Register(new ListPluginsHandler());
        Register(new InstallPluginHandler());
        Register(new RemovePluginHandler());
        Register(new PinPluginHandler());
        Register(new ProbePluginToolsHandler());
        if (extraHandlers is not null)
        {
            foreach (var handler in extraHandlers) Register(handler);
        }
    }

    public void Register(ISsisStudioHandler handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        handlers[handler.MethodName] = handler;
    }

    public async Task<object> DispatchAsync(string method, JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        if (!handlers.TryGetValue(method, out var handler))
            throw new RequestException("METHOD_NOT_FOUND", "Unsupported SSIS Studio backend method.");

        try
        {
            var result = await handler.HandleAsync(parameters, json, token).ConfigureAwait(false);
            if (!ReadOnlySearchSafeMethods.Contains(method))
            {
                InvalidateSearchCacheForMutation(parameters);
            }
            return result;
        }
        catch (RequestException)
        {
            throw;
        }
        catch (SsisCoreException error)
        {
            throw new RequestException(error.Code, error.Message);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            throw new RequestException("NOT_FOUND", "The requested SSIS file or folder could not be found.");
        }
        catch (UnauthorizedAccessException)
        {
            throw new RequestException("PERMISSION_DENIED", "Access to the requested SSIS file or folder was denied.");
        }
    }

    private void InvalidateSearchCacheForMutation(JsonElement parameters)
    {
        if (parameters.ValueKind == JsonValueKind.Object
            && parameters.TryGetProperty("solutionSessionId", out var sessionEl)
            && sessionEl.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(sessionEl.GetString()))
        {
            State.InvalidateSearchSnapshot(sessionEl.GetString()!);
            return;
        }
        State.InvalidateAllSearchSnapshots();
    }

    public void CancelAll()
    {
        validationStreamStore.ClearAll();
        State.ClearAll();
    }

    public void Dispose()
    {
        validationStreamStore.Dispose();
        State.Dispose();
    }
}
