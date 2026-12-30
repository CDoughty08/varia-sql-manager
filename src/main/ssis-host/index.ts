export { SsisHostConnection, ssisHostConnectionLimits, type SsisHostConnectionDeps, type SsisHostConnectionLimits, type SsisHostHello, type SsisHostLoss, type SsisHostSendOptions } from './connection'
export {
  Http2ProtocolTransport,
  StdioProtocolTransport,
  type Http2ProtocolTransportOptions,
  type ProtocolStreamTransport,
  type ProtocolTransportCloseInfo
} from './transport'
export { SsisHostError, ssisHostFailureMessage, ssisHostSentences } from './errors'
export {
  runWillQuitShutdown,
  shutdownRemoteSsisResources,
  type RemoteSsisShutdownDeps,
  type WillQuitShutdownDeps
} from './shutdown'
export { ssisHostSpawnSpec, type SsisHostSpawnSpec } from './spawn-spec'
export {
  SsisHostSupervisor,
  execRunResultSchema,
  extensionsInspectResultSchema,
  extensionsApplyResultSchema,
  validateSsisHostResult,
  type SsisHostRequestOptions,
  type SsisHostSupervisorDeps
} from './supervisor'
export {
  WinFormsModalCoordinator,
  grantWin32ForegroundPermission,
  type LoadedWinFormsPackageXml,
  type SsisHostWinFormsClient,
  type WinFormsModalCoordinatorDeps,
  type WinFormsModalOpenParams
} from './winforms-modal'
export { SsisHostMetadataClient, type HostMetadataRefreshInput, type HostMetadataRefreshResult, type SsisHostMetadataRefreshClientDeps } from './metadata-client'
export {
  SsisHostExecutionClient,
  type HostExecutionStartParams,
  type SsisHostExecutionClientDeps,
  type SsisHostExecutionTransport
} from './execution-client'
export {
  SsisHostExtensionsClient,
  type HostListExtensionsOptions,
  type SsisHostExtensionsClientDeps
} from './extensions-client'
export {
  SsisHostValidateClient,
  type HostValidateProjectParams,
  type HostValidateStandaloneParams,
  type SsisHostValidateClientDeps,
  type SsisHostValidateTransport
} from './validate-client'
