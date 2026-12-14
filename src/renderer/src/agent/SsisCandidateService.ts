// A job step's execution number is a hint. Only an explicit choice of a live connection may resolve it.
import type { VariaApi } from '../../../shared/contracts'
import { displayText } from '../../../shared/explorer/refs'
import { isExecutionId } from '../../../shared/ssis/execution'
import type { SsisExecutionModel, SsisExecutionOverview } from '../../../shared/ssis/schema'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import { documentOwner } from '../live/LiveService'
import type { GridViewState } from '../results/ResultsService'
import { isBigQueryConnection, isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentTargetOptions } from '../services/custom-document-targets'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { EditorGroupService } from '../services/editor-groups'
import type { PaneService } from '../services/panes'
import { placeRunTab } from '../services/run-tab-placement'

interface CandidateOptions extends CustomDocumentTargetOptions {
  readonly api: Pick<VariaApi, 'executionSsis' | 'cancelSsis'>
  readonly documents: Pick<DocumentService, 'openCustom' | 'activate' | 'get' | 'registerProvider' | 'subscribe' | 'getSnapshot'>
  readonly panes: Pick<PaneService, 'getSnapshot' | 'subscribe'>
  readonly groups?: EditorGroupService
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly notify?: (toast: ToastInput) => void
  readonly focus?: (id: string) => void
}

interface Binding {
  readonly connectionId: string
  readonly server: string
  readonly targetId?: string
  readonly generation: number
}

type Identity = Pick<SsisExecutionOverview, 'folder' | 'project' | 'package' | 'created' | 'started'>
type CandidateDetail = Pick<SsisExecutionModel, 'overview' | 'messages' | 'truncated'> & {
  readonly key: string
  readonly grid: GridViewState
  readonly selected?: number
}

export interface SsisCandidateState extends Binding {
  readonly id: string
  readonly executionId: number
  readonly label: string
  readonly status: 'hidden' | 'loading' | 'ready' | 'unavailable' | 'disconnected' | 'changed'
  readonly observed?: Identity
  readonly detail?: CandidateDetail
  readonly error?: string
}

const disconnected = 'The connection changed. Choose the connected server again from the job step.'
const changed = 'The catalog response no longer matches this execution. Check the job step and choose the server again.'
const unavailable = 'This execution is unavailable. It may have been removed or hidden from your login.'
const retired = (state: SsisCandidateState) => state.status === 'disconnected' || state.status === 'changed'
const same = (first: Identity, next: Identity) => first.folder === next.folder && first.project === next.project
  && first.package === next.package && first.created === next.created && (!first.started || first.started === next.started)

/** Apply the same server, login and ordinal in the picker and in a newly opened tab, regardless of opening order. */
export function catalogChoices(connections: readonly LiveConnection[]) {
  const live = connections.filter(connection => isLiveConnection(connection) && !isBigQueryConnection(connection))
  const bases = live.map(({ displayName, server }) => displayText(displayName && displayName !== server ? `${displayName} · ${server}` : server))
  const used = new Set<string>()
  return live.map((connection, index) => {
    const base = bases[index]
    const name = connection.login && bases.indexOf(base) !== bases.lastIndexOf(base) ? `${base} · ${displayText(connection.login)}` : base
    let label = name
    for (let ordinal = 2; used.has(label); ordinal++) label = `${name} (${ordinal})`
    used.add(label)
    return { connection, label }
  })
}

/** Candidate documents never register with Operations or its commands, reconnect, auto-refresh or submit catalog actions. */
export class SsisCandidateService extends SnapshotStore<{ documents: Readonly<Record<string, SsisCandidateState>> }> implements Disposable, CustomDocumentProvider {
  readonly kind = 'ssisCandidate' as const
  readonly inSaveAll = false
  readonly saves = false
  private readonly registration: Disposable
  private readonly unsubscribe: () => void
  private readonly requests = new Map<string, string>()
  private readonly opening = new Set<string>()
  private disposed = false

  constructor(private readonly options: CandidateOptions) {
    super({ documents: {} })
    this.registration = options.documents.registerProvider(this)
    const follow = () => this.sync()
    const stopDocuments = documentOwner('', options.documents, options.panes, options.groups).subscribe(follow)
    const stopConnections = options.connections.subscribe(follow)
    this.unsubscribe = () => { stopDocuments(); stopConnections() }
  }

  get(id: string): SsisCandidateState | undefined { return this.getSnapshot().documents[id] }

  private bind(connectionId?: string): Binding | undefined {
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId)
    if (!isLiveConnection(connection) || isBigQueryConnection(connection)) return
    return {
      connectionId: connection.id, server: connection.server, generation: connection.generation,
      targetId: this.options.targetIdOf?.(connection.id) ?? connection.targetId
    }
  }

  private matches(binding: Binding): boolean {
    const current = this.bind(binding.connectionId)
    return !!current && current.generation === binding.generation && current.targetId === binding.targetId && current.server === binding.server
  }

  private bound(state: SsisCandidateState): boolean {
    return this.options.documents.get(state.id)?.connectionId === state.connectionId && this.matches(state)
  }

  open(sourceId: string, connectionId: string, executionId: number, beside: boolean, stillSelected: (opened?: boolean) => boolean): string {
    if (this.disposed || !isExecutionId(executionId)) throw new Error('Choose a valid SSIS execution number.')
    const { documents, groups, notify } = this.options
    const source = this.bind(documents.get(sourceId)?.connectionId)
    const target = this.bind(connectionId)
    if (!target) throw new Error('Choose a connected SQL Server.')
    const valid = (opened = false) => !this.disposed && !!source && documents.get(sourceId)?.connectionId === source.connectionId
      && this.matches(source) && this.matches(target) && stillSelected(opened)
    if (!valid()) throw new Error('The job step or connection changed. Select the step again.')
    const existing = Object.values(this.getSnapshot().documents).find(item => item.executionId === executionId
      && item.connectionId === connectionId && !retired(item) && this.bound(item))
    const activate = (id: string) => documents.activate(id)
    const create = () => {
      const key = JSON.stringify([connectionId, target.generation, executionId])
      if (this.opening.has(key)) throw new Error('This candidate is already opening.')
      this.opening.add(key)
      try {
        const choice = catalogChoices(this.options.connections.getSnapshot()).find(item => item.connection.id === connectionId)
        if (!choice || !this.matches(target)) throw new Error(disconnected)
        const server = choice.label
        const used = new Set(Object.values(this.getSnapshot().documents).filter(item => item.executionId === executionId).map(item => item.label))
        let label = server
        for (let index = 2; used.has(label); index++) label = `${server} (${index})`
        const { id } = documents.openCustom(this.kind, `SSIS candidate #${executionId} - ${displayText(label)}`, connectionId, 'SSISDB')
        if (this.disposed || !documents.get(id)) throw new Error('The candidate tab has closed.')
        const current = valid(true)
        this.put({ ...target, id, executionId, label, status: current ? 'hidden' : 'disconnected', error: current ? undefined : disconnected })
        this.sync()
        return id
      } finally { this.opening.delete(key) }
    }
    if (beside) return placeRunTab({ groups, sourceId, existingId: existing?.id, create, activate, valid: () => valid(true), notify })
    if (!existing) return create()
    activate(existing.id)
    return existing.id
  }

  private visible(id: string): boolean {
    return documentOwner(id, this.options.documents, this.options.panes, this.options.groups).visible()
  }

  private sync(): void {
    if (this.disposed) return
    for (const id of Object.keys(this.getSnapshot().documents)) {
      const state = this.get(id)
      if (!state || retired(state)) continue
      if (!this.bound(state)) {
        this.cancel(id)
        this.put({ ...state, status: 'disconnected', detail: undefined, error: disconnected })
      } else if (!this.visible(id)) {
        if (state.status !== 'loading') continue
        this.cancel(id)
        this.put({ ...state, status: state.detail ? 'ready' : 'hidden', error: undefined })
      } else if (state.status === 'hidden') this.refresh(id)
    }
  }

  selectMessage(id: string, key: string, row?: number): void {
    const state = this.get(id)
    const detail = state?.detail
    if (!state || !detail || detail.key !== key) return
    // Message IDs are optional. LocalGrid reports the original snapshot row through sort and filter.
    const selected = row !== undefined && detail.messages[row] ? row : undefined
    if (detail.selected !== selected) this.put({ ...state, detail: { ...detail, selected } })
  }

  refresh(id: string): void {
    const state = this.get(id)
    if (this.disposed || !state || retired(state) || this.requests.has(id) || !this.bound(state) || !this.visible(id)) return
    const requestId = crypto.randomUUID()
    this.requests.set(id, requestId)
    const pending: SsisCandidateState = { ...state, status: 'loading', error: undefined }
    this.put(pending)
    if (this.requests.get(id) === requestId) void this.read(pending, requestId)
  }

  private async read(state: SsisCandidateState, requestId: string): Promise<void> {
    const { id, connectionId, executionId } = state
    let result: Awaited<ReturnType<VariaApi['executionSsis']>>
    try {
      result = await this.options.api.executionSsis({ connectionId, requestId, executionId })
    } catch {
      result = { ok: false, error: 'The SSIS Catalog could not be read. Refresh to try again.' }
    }
    if (this.requests.get(id) !== requestId) return
    this.requests.delete(id)
    if (!this.bound(state) || !this.visible(id)) { this.sync(); return }
    const model = result.ok && !result.value.error ? result.value.model : undefined
    if (!model) {
      const error = result.ok ? result.value.error : result
      const message = error?.code === 'NOT_FOUND' ? unavailable : result.ok ? result.value.error?.message : result.error
      this.put({ ...state, status: 'unavailable', detail: undefined, error: message || unavailable })
      return
    }
    const { overview, messages, truncated } = model
    if (overview.id !== executionId || (state.observed && !same(state.observed, overview))) {
      this.put({ ...state, status: 'changed', detail: undefined, error: changed })
      return
    }
    const { folder, project, package: name, created, started } = overview
    this.put({ ...state, status: 'ready', error: undefined, observed: { folder, project, package: name, created, started },
      detail: { overview, messages, truncated, key: requestId, grid: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false } } })
  }

  private put(state: SsisCandidateState): void {
    this.publish({ documents: { ...this.getSnapshot().documents, [state.id]: state } })
  }

  private cancel(id: string): void {
    const request = this.requests.get(id)
    if (!request) return
    this.requests.delete(id)
    try { void this.options.api.cancelSsis([request]).catch(onUnexpectedError) } catch (error) { onUnexpectedError(error) }
  }

  save(): Promise<boolean> { return Promise.resolve(true) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  follows(): boolean { return false }
  focus(id: string): void { this.options.focus?.(id) }
  closed(id: string): void {
    this.cancel(id)
    const { [id]: _closed, ...documents } = this.getSnapshot().documents
    this.publish({ documents })
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.registration.dispose()
    for (const id of this.requests.keys()) this.cancel(id)
    this.publish({ documents: {} })
    this.clearListeners()
  }
}
