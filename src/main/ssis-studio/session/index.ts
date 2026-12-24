export { SsisStudioSessionService } from './session-service'
export { SsisSecretStagingManager } from './secret-staging'
export { SsisSolutionLoader } from './solution-loader'
export { SsisProjectHydrator } from './project-hydration'
export { SsisProjectLifecycle, type SsisTrustRequest } from './project-lifecycle'
export { SsisBackendRequestTracker } from './request-tracker'
export { SsisPackageOps } from './package-ops'
export {
  SsisTooManySolutionsError,
  SsisWorkspaceOpenSupersededError,
  collectSolutionHandleIds,
  collectSolutionProjectAndPackageIds,
  mapHostState,
  targetBandFor,
  type ActiveProjectRecord,
  type OpenSolutionRecord,
  type SsisBackendClient,
  type SsisHostLifecycleClient,
  type SsisRequestBackendFn,
  type SsisResolvedConnectionProject,
  type SsisResolvedPackageTarget,
  type SsisResolvedSearchWorkspace,
  type SsisStudioSessionDeps,
  type StagedSecretSlot
} from './types'
