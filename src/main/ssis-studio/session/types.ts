import type { BackendState } from '../../../shared/contracts'
import type { SsisHostState, SsisHostTargetBand } from '../../../shared/ssis-host/methods'
import type {
  SsisHostStatusView,
  SsisPackageNode,
  SsisProjectSummary,
  SsisRecentView,
  SsisScriptNode,
  SsisSecretSlotKind,
  SsisStudioBackendMethod,
  SsisStudioMainMethods,
  SsisTargetServerVersion,
  SsisWorkspaceSnapshot
} from '../../../shared/ssis-studio/contracts.ts'
import type { SsisProjectVault } from '../../ssis-project-vault'
import type { SsisRecentStore } from '../../ssis-recent'
import type {
  ExternalProjectAuthorizationRequest,
  RegisteredSsisHandle,
  SsisWorkspaceRegistry
} from '../../ssis-workspace-registry'
import type { SsisWorkspaceTrustStore } from '../../ssis-workspace-trust'

export interface SsisBackendClient {
  request<M extends SsisStudioBackendMethod>(
    method: M,
    params: SsisStudioMainMethods[M]['params'],
    options?: { onSent?: (id: number, generation: number) => void }
  ): Promise<SsisStudioMainMethods[M]['result']>
  cancel?(generation: number, id: number): void
  onState?(listener: (state: BackendState) => void): () => void
}

export interface SsisHostLifecycleClient {
  readonly supported: boolean
  readonly state: SsisHostState
  probe(targetBand?: SsisHostTargetBand): Promise<{
    readonly supported: boolean
    readonly bands?: readonly { readonly band: SsisHostTargetBand; readonly installed: boolean }[]
  }>
  reset(): Promise<void>
  restart?(): Promise<void>
  onState(listener: (state: SsisHostState) => void): () => void
}

export interface SsisStudioSessionDeps {
  readonly backend: SsisBackendClient
  readonly registry: SsisWorkspaceRegistry
  readonly trust: SsisWorkspaceTrustStore
  readonly vault: SsisProjectVault
  readonly recent: SsisRecentStore
  readonly host?: SsisHostLifecycleClient
  readonly authorizeExternalProject: (request: ExternalProjectAuthorizationRequest) => Promise<boolean>
  readonly onWorkspaceChanged?: (snapshot: SsisWorkspaceSnapshot) => void
  readonly onRecentChanged?: (items: readonly SsisRecentView[]) => void
  readonly onConnectionSecretSet?: (projectId: string, ownerId: string, value: string) => void
  readonly onProjectSecretsCleared?: (projectId?: string) => void
  readonly getConnectionSecretEntries?: () => Iterable<readonly [projectId: string, ownerId: string, value: string]>
  /**
   * Invoked whenever a single open solution is closed or replaced so sibling services tear down strictly that
   * solution's runs, builds, WinForms, diff, and deploy state (running full global resets only when `remainingSolutions === 0`).
   */
  readonly onSolutionClosed?: (
    solutionId: string,
    projectIds: readonly string[],
    packageIds: readonly string[],
    remainingSolutions: number
  ) => void | Promise<void>
  /** Legacy global close hook retained for backward compatibility when `onSolutionClosed` is not provided or on `reset()`. */
  readonly onWorkspaceClosed?: () => void | Promise<void>
  /** Invoked whenever a loaded project is unloaded or re-locked so its active runs, builds, WinForms, and Roslyn sessions stop. */
  readonly onProjectUnloaded?: (projectId: string, packageIds: readonly string[]) => void | Promise<void>
}

export interface ActiveProjectRecord {
  readonly handle: RegisteredSsisHandle
  readonly projectKey: string
  readonly relativePath: string
  name: string
  summary: SsisProjectSummary
}

export interface OpenSolutionRecord {
  readonly kind: 'solution' | 'project' | 'standalone'
  readonly solutionId: string
  readonly solutionSessionId: string
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly name: string
  readonly displayLocation: string
  readonly format?: 'sln' | 'slnx'
  startupProjectId?: string
  readonly projects: Map<string, ActiveProjectRecord>
  standalonePackage?: SsisPackageNode
  readonly ownedHandleIds: Set<string>
}

export interface StagedSecretSlot {
  readonly solutionId: string
  readonly projectId: string
  readonly projectKey: string
  readonly slotKind: SsisSecretSlotKind
  readonly ownerId: string
  readonly secretName: string
  readonly buffer: Buffer
  /** A save has used it since the user set it. */
  readonly saved?: boolean
}

export interface SsisResolvedConnectionProject {
  readonly solutionId?: string
  readonly solutionSessionId: string
  readonly projectId: string
  readonly projectName: string
  readonly projectKey: string
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly isStandalone: boolean
  readonly targetServerVersion?: SsisTargetServerVersion
  readonly packages: readonly SsisPackageNode[]
}

export interface SsisResolvedPackageTarget {
  readonly solutionId?: string
  readonly packageId: string
  readonly projectId?: string
  readonly projectKey?: string
  readonly solutionSessionId?: string
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly relativePath: string
  readonly targetServerVersion?: SsisTargetServerVersion
}

export interface SsisResolvedSearchWorkspace {
  readonly solutionId?: string
  readonly solutionSessionId: string
  readonly projects: readonly {
    readonly projectId: string
    readonly projectKey: string
    readonly projectName: string
    readonly rootPath: string
    readonly projectPath: string
    readonly locked: boolean
    readonly unloaded: boolean
    readonly packages: readonly SsisPackageNode[]
    readonly externalScripts: readonly SsisScriptNode[]
  }[]
  readonly standalonePackage?: {
    readonly packageId: string
    readonly packageName: string
    readonly rootPath: string
    readonly packagePath: string
    readonly relativePath: string
    readonly locked: boolean
  }
}

export type SsisRequestBackendFn = <M extends SsisStudioBackendMethod>(
  method: M,
  params: SsisStudioMainMethods[M]['params'],
  requestId?: string,
  internalOptions?: { readonly bypassRehydrateWait?: boolean }
) => Promise<SsisStudioMainMethods[M]['result']>

export class SsisWorkspaceOpenSupersededError extends Error {
  readonly code = 'SSIS_OPEN_SUPERSEDED' as const
  constructor(message = 'Opening the SSIS workspace was superseded by a newer workspace request.') {
    super(message)
    this.name = 'SsisWorkspaceOpenSupersededError'
  }
}

export class SsisTooManySolutionsError extends Error {
  readonly code = 'SSIS_MAX_SOLUTIONS' as const
  constructor(maxOpenSolutions: number) {
    super(`At most ${maxOpenSolutions} SSIS solutions can be open at once. Close an open solution before opening another.`)
    this.name = 'SsisTooManySolutionsError'
  }
}

export function targetBandFor(version: SsisTargetServerVersion | undefined): SsisHostTargetBand | undefined {
  if (version === 'SQLServer2019') return '15.0'
  if (version === 'SQLServer2022') return '16.0'
  if (version === 'SQLServer2025') return '17.0'
  return undefined
}

export function mapHostState(
  host: SsisHostLifecycleClient | undefined,
  installedBands?: readonly SsisHostTargetBand[]
): SsisHostStatusView {
  if (!host || !host.supported) {
    return { supported: false, status: 'unsupported' }
  }
  const state = host.state
  return {
    supported: true,
    status: state.status,
    ...('targetBand' in state && state.targetBand ? { targetBand: state.targetBand } : {}),
    ...('pid' in state && typeof state.pid === 'number' ? { pid: state.pid } : {}),
    ...(installedBands ? { installedBands } : {})
  }
}

export function collectSolutionHandleIds(solution: OpenSolutionRecord): Set<string> {
  const ids = new Set<string>(solution.ownedHandleIds)
  ids.add(solution.solutionId)
  if (solution.standalonePackage) ids.add(solution.standalonePackage.id)
  for (const rec of solution.projects.values()) {
    ids.add(rec.handle.id)
    for (const pkg of rec.summary.packages) ids.add(pkg.id)
    for (const cm of rec.summary.connectionManagers) ids.add(cm.id)
    for (const script of rec.summary.externalScripts) ids.add(script.id)
    for (const layout of rec.summary.variaLayouts) ids.add(layout.id)
  }
  return ids
}

export function collectSolutionProjectAndPackageIds(solution: OpenSolutionRecord): {
  readonly projectIds: readonly string[]
  readonly packageIds: readonly string[]
} {
  const projectIds = new Set<string>()
  const packageIds = new Set<string>()
  if (solution.kind === 'standalone') {
    projectIds.add(solution.solutionId)
    if (solution.standalonePackage) {
      projectIds.add(solution.standalonePackage.id)
      packageIds.add(solution.standalonePackage.id)
    }
  } else {
    for (const rec of solution.projects.values()) {
      projectIds.add(rec.handle.id)
      for (const pkg of rec.summary.packages) {
        packageIds.add(pkg.id)
      }
    }
  }
  return { projectIds: [...projectIds], packageIds: [...packageIds] }
}
