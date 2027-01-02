import type {
  SsisEnvApplySyncView,
  SsisEnvCellStatus,
  SsisEnvMatrixLoadView
} from '../../../../shared/ssis-studio/env-matrix'
import type { Disposable } from '../../core/types'
import { isCellSensitive } from '../env-matrix-merge'
import type {
  SsisEnvServerColumnSpec,
  SsisMultiServerCellView,
  SsisMultiServerRowView
} from '../env-matrix-merge'

export interface EnvMatrixQueuedCellSync {
  readonly key: string
  readonly row: SsisMultiServerRowView
  readonly cell: SsisMultiServerCellView
  readonly actionKind: 'createVariable' | 'setVariableValue' | 'bindParameterToEnvVar'
  readonly draftValue: string
  /** Only an explicit edit may sync an empty String, never a missing design value. */
  readonly draftEdited?: boolean
  readonly selectedAutomatically?: boolean
}

export interface EnvMatrixSession {
  readonly projectId: string
  projectName: string
  columnSpecs: readonly SsisEnvServerColumnSpec[]
  resultsByGroup: Readonly<Record<string, SsisEnvMatrixLoadView>>
  catalogByConn: Readonly<Record<string, SsisEnvMatrixLoadView>>
  includePackageParams: boolean
  statusFilter: SsisEnvCellStatus | 'all'
  searchFilter: string
  queuedMap: Readonly<Record<string, EnvMatrixQueuedCellSync>>
  applyResultsByConn: Readonly<Record<string, SsisEnvApplySyncView>>
  autoDiscoveredKey: string
  autoPinnedSignature: string | null
  loading: boolean
  applying: boolean
  scripting: boolean
  error: string
  notice: string
  applyModalError: string
  loadGen: number
  readonly groupLoadSeq: Map<string, number>
  activeLoads: number
  readonly draftOverrides: Map<string, string>
  readonly connIdentity: Map<string, { readonly targetId?: string; readonly server: string; readonly serverLabel: string }>
  disposed: boolean
}

/**
 * Durable per-project SSISDB Environment Matrix session store owned by `SsisDocumentService`.
 * Preserves multi-server `columnSpecs`, `resultsByGroup`, `queuedMap`, `applyResultsByConn`, and
 * in-flight `applyEnvSync` completion state across React unmounts. Write-only `sensitiveDrafts`
 * NEVER live in this store; they stay strictly ephemeral inside the Apply modal and are cleared
 * immediately on close, unmount, or before IPC dispatch.
 */
export class EnvMatrixSessionStore implements Disposable {
  private readonly sessions = new Map<string, EnvMatrixSession>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private disposed = false

  get(projectId: string): EnvMatrixSession | undefined {
    return this.sessions.get(projectId)
  }

  has(projectId: string): boolean {
    return this.sessions.has(projectId)
  }

  listProjectIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  ensure(
    projectId: string,
    projectName: string,
    seed?: {
      readonly initialColumns?: readonly SsisEnvServerColumnSpec[]
      readonly initialResultsByGroup?: Readonly<Record<string, SsisEnvMatrixLoadView>>
      readonly initialCatalogByConn?: Readonly<Record<string, SsisEnvMatrixLoadView>>
    }
  ): EnvMatrixSession {
    const existing = this.sessions.get(projectId)
    if (existing && !existing.disposed) {
      if (projectName) existing.projectName = projectName
      return existing
    }
    const created: EnvMatrixSession = {
      projectId,
      projectName,
      columnSpecs: seed?.initialColumns ? [...seed.initialColumns] : [],
      resultsByGroup: seed?.initialResultsByGroup ? { ...seed.initialResultsByGroup } : {},
      catalogByConn: seed?.initialCatalogByConn ? { ...seed.initialCatalogByConn } : {},
      includePackageParams: true,
      statusFilter: 'all',
      searchFilter: '',
      queuedMap: {},
      applyResultsByConn: {},
      autoDiscoveredKey: '',
      autoPinnedSignature: null,
      loading: false,
      applying: false,
      scripting: false,
      error: '',
      notice: '',
      applyModalError: '',
      loadGen: 0,
      groupLoadSeq: new Map(),
      activeLoads: 0,
      draftOverrides: new Map(),
      connIdentity: new Map(),
      disposed: false
    }
    this.sessions.set(projectId, created)
    return created
  }

  subscribe(projectId: string, listener: () => void): () => void {
    let set = this.listeners.get(projectId)
    if (!set) {
      set = new Set()
      this.listeners.set(projectId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) this.listeners.delete(projectId)
    }
  }

  notify(projectId: string): void {
    const set = this.listeners.get(projectId)
    if (!set) return
    for (const listener of [...set]) listener()
  }

  update(projectId: string, mutate: (session: EnvMatrixSession) => void): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || this.disposed) return
    mutate(session)
    this.notify(projectId)
  }

  /** Flushes any pending debounced non-sensitive draft overrides into `queuedMap` so unmount never drops typed cell edits. */
  flushDraftOverrides(projectId: string): void {
    const session = this.sessions.get(projectId)
    if (!session || session.disposed || session.draftOverrides.size === 0) return
    let changed = false
    const nextQueued: Record<string, EnvMatrixQueuedCellSync> = { ...session.queuedMap }
    for (const [key, value] of session.draftOverrides.entries()) {
      const existing = nextQueued[key]
      if (existing && !isCellSensitive(existing.cell) && (existing.draftValue !== value || !existing.draftEdited)) {
        nextQueued[key] = { ...existing, draftValue: value, draftEdited: true }
        changed = true
      }
    }
    session.draftOverrides.clear()
    if (changed) {
      session.queuedMap = nextQueued
      this.notify(projectId)
    }
  }

  disposeProject(projectId: string): void {
    const session = this.sessions.get(projectId)
    if (!session) return
    session.disposed = true
    session.loadGen += 1
    session.groupLoadSeq.clear()
    session.draftOverrides.clear()
    session.connIdentity.clear()
    session.queuedMap = {}
    session.applyResultsByConn = {}
    session.resultsByGroup = {}
    session.catalogByConn = {}
    session.columnSpecs = []
    this.sessions.delete(projectId)
    this.listeners.delete(projectId)
  }

  disposeAll(): void {
    for (const projectId of [...this.sessions.keys()]) {
      this.disposeProject(projectId)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeAll()
    this.listeners.clear()
  }
}
