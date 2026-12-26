export { materializeProjectStream, type ProjectStreamMetadata } from './project-stream'
export {
  SsisStudioSessionService,
  SsisTooManySolutionsError,
  SsisWorkspaceOpenSupersededError,
  type SsisBackendClient,
  type SsisHostLifecycleClient,
  type SsisStudioSessionDeps,
  type SsisTrustRequest
} from './session'
export { confirmSsisFileOverwrite } from './package-files'
export { type SsisOutsideChangeCheck } from './package-xml-save'
export { promptExternalProjectAuthorization, registerSsisStudioIpc, type SsisStudioIpcDeps } from './ipc'
export {
  SsisScriptEditorHost,
  registerSsisScriptLangIpc,
  type SsisScriptBackendClient,
  type SsisScriptEditorHostDeps,
  type SsisScriptLangIpcDeps
} from './script-lang-ipc'
export {
  ScriptBuildRunner,
  buildCompileArgs,
  buildHardenedMsBuildFlags,
  buildRestoreArgs,
  buildScrubbedBuildEnv,
  computeScriptBuildMemoKey,
  hashScriptSourceTree,
  killProcessTree,
  parseMsBuildDiagnostics,
  type ScriptBuildCommandSpec,
  type ScriptBuildMemoKeyParts,
  type ScriptBuildRunnerOptions
} from './script-build-runner'
export {
  SsisConnectionsService,
  findMatchingSqlProfile,
  registerSsisConnectionsIpc,
  type SsisConnectionsServiceDeps,
  type SsisHostConnectionTestClient,
  type SsisResolvedConnectionProject
} from './connections'
export { loadSsisPackageGraph, registerSsisStudioGraphIpc, saveSsisPackageGraph, saveSsisPackageLayout, type SsisStudioGraphIpcDeps } from './graph'
export {
  SsisUntrustedWorkspaceError,
  SsisWinFormsService,
  registerSsisStudioWinFormsIpc,
  type SsisStudioWinFormsIpcDeps,
  type SsisWinFormsServiceDeps
} from './winforms'
export { loadSsisDataFlow, refreshSsisMetadata, registerSsisStudioDataFlowIpc, saveSsisDataFlow, type SsisStudioDataFlowIpcDeps } from './dataflow'
export {
  SsisDataViewerBufferStore,
  SsisExecutionUntrustedError,
  SsisExecutionService,
  registerSsisStudioExecutionIpc,
  type SsisExecutionServiceDeps,
  type SsisStudioExecutionIpcDeps,
  type SsisViewerExportTarget
} from './execution'
export { SsisDeployCoordinator, registerSsisStudioDeployIpc, type SsisStudioDeployIpcDeps } from './deploy-handlers'
export {
  SsisExtensionsService,
  registerSsisStudioExtensionsIpc,
  type SsisExtensionsServiceDeps,
  type SsisStudioExtensionsIpcDeps
} from './extensions'
export {
  SsisDiagnosticsUntrustedError,
  SsisDiagnosticsService,
  registerSsisStudioDiagnosticsIpc,
  type SsisDiagnosticsServiceDeps,
  type SsisStudioDiagnosticsIpcDeps
} from './diagnostics'
export {
  findSsisReferences,
  registerSsisStudioSearchIpc,
  searchSsisSolution,
  type SsisStudioSearchIpcDeps
} from './search'
export {
  applySsisEnvSync,
  generateSsisEnvSyncScript,
  loadSsisEnvMatrix,
  registerSsisStudioEnvMatrixIpc,
  type SsisStudioEnvMatrixIpcDeps
} from './env-matrix'
export {
  deleteSsisBlueprint,
  getSsisBlueprint,
  insertSsisSharedScript,
  instantiateSsisBlueprint,
  listSsisBlueprints,
  registerSsisStudioBlueprintsIpc,
  saveSsisBlueprint,
  type SsisStudioBlueprintsIpcDeps
} from './blueprints'
export {
  GitDiffRunner,
  SsisGitSecurityError,
  SsisGitUntrustedWorkspaceError,
  assertValidGitRevspec,
  buildScrubbedGitEnv,
  inferSsisDiffFileKind,
  isPathInsideRoot,
  isUncOrNtDevicePath,
  matchPrToVerifiedRemote,
  normalizeGitRelativePath,
  parseDiffTreeNameStatusZ,
  parseForEachRef,
  parseGitRemoteUrl,
  parseGitRemotesOutput,
  parsePorcelainStatusZ,
  parsePrInput,
  resolveExternalExecutable,
  toGitRelativePath,
  validateWorkspaceGitEntry,
  type GitCommandResult,
  type GitCommandSpec,
  type GitDiffRunnerOptions,
  type ParsedPrInput
} from './git-diff-runner'
export {
  SsisDiffService,
  registerSsisStudioDiffIpc,
  type SsisDiffServiceDeps,
  type SsisStudioDiffIpcDeps
} from './diff'
export {
  listSsisPerfRuns,
  loadSsisPerfRun,
  registerSsisStudioPerfIpc,
  type SsisStudioPerfIpcDeps
} from './perf'
export {
  LocalCrossPlatformPreviewProvider,
  SsisExecutionRouter,
  createPinnedExecutionTransport,
  createRoutedSsisHostTransport,
  type ISsisExecutionProvider,
  type SsisExecutionRouterOptions
} from './execution-router'
export {
  LocalWindowsExecutionProvider,
  type LocalWindowsExecutionProviderOptions,
  type LocalWindowsHostLike
} from './local-windows-provider'
export {
  LOCAL_CP_REQUIRED_METHODS,
  LocalCrossPlatformExecutionProvider,
  type LocalCrossPlatformExecutionProviderOptions
} from './local-cp-provider'
export {
  SsisPortabilityService,
  SsisPortabilityUntrustedError,
  registerSsisStudioPortabilityIpc,
  type SsisPortabilityServiceDeps,
  type SsisStudioPortabilityIpcDeps
} from './portability'
export {
  SsisPluginsService,
  SsisPluginUntrustedError,
  registerSsisStudioPluginsIpc,
  type SsisPluginsServiceDeps,
  type SsisStudioPluginsIpcDeps
} from './plugins'
export {
  SshTunnelRunner,
  SshTunnelValidationError,
  allocateEphemeralLoopbackPort,
  buildHardenedSshArgs,
  buildScrubbedSshEnv,
  resolveDefaultSshBinary,
  type ActiveSshTunnel,
  type SshTunnelConfig,
  type SshTunnelRunnerDeps
} from './ssh-tunnel'
export {
  LocalWindowsRemoteHostManager,
  RemoteHostRegistry,
  connectPinnedHttp2,
  generateEcdsaP256KeyAndCsr,
  verifyPinnedServerCert,
  type DecryptedRemoteHostCredentials,
  type LocalWindowsRemoteHostManagerDeps,
  type PinnedHttp2ConnectOptions,
  type RemoteHostRegistryDeps
} from './remote-hosts'
export {
  REMOTE_REQUIRED_METHODS,
  RemoteWindowsExecutionProvider
} from './remote-windows-provider'
export {
  SsisRemoteExtensionEditorService,
  SsisRemoteExtensionUntrustedError,
  type SsisRemoteExtensionEditorServiceDeps
} from './remote-extension-editor'
export {
  HYBRID_LOCAL_ORIGIN,
  HybridExecutionCoordinator,
  filterNonSensitiveHybridMutations,
  formatRemoteHostOrigin,
  type HybridEligibilityPlan,
  type HybridExecutionCoordinatorOptions,
  type HybridLeafCompleteParams,
  type HybridLocalProviderLike
} from './hybrid-coordinator'
export {
  registerSsisStudioRemoteHostsIpc,
  syncRemoteHostsToRouter,
  type SsisStudioRemoteHostsIpcDeps
} from './remote-hosts-ipc'
export {
  RemoteWinFormsClient,
  SsisRemoteWinFormsUntrustedError,
  buildSanitizedRdpFile,
  resolveRdpClientLaunchSpec,
  writeHardenedTempRdpFile,
  type HardenedTempRdpHandle,
  type RdpLaunchSpec,
  type RdpProcessLike,
  type RemoteWinFormsClientDeps,
  type SanitizedRdpConfig
} from './remote-winforms-client'
