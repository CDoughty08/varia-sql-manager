// What the Integration Services document's package and run pages read: one package's runs (ssis.packageRuns) and one run's page
// (ssis.execution), each held under its history entry's key, so Back and Forward show a page as it was left without reading it
// again. The document (SsisOperationsService) owns the history and says which keys to keep; this service reads, refreshes,
// cancels and forgets. Failures are values in the snapshot (a purged execution, no catalog, no access); nothing throws into React.
import type { ApiResult, ErrorDetails, VariaApi } from '../../../shared/contracts'
import type { ErrorCode } from '../../../shared/ipc/wire/protocol'
import { ssisLimits } from '../../../shared/ssis/catalog.ts'
import { executionRunning } from '../../../shared/ssis/execution.ts'
import type { SsisExecutionModel, SsisExecutionResult, SsisPackageRun, SsisPackageRunsModel } from '../../../shared/ssis/schema.ts'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { GridViewState } from '../results/ResultsService'

/** A read that failed: the backend's SSIS error value, or main's failure (BACKEND_LOST, CANCELLED, …), as a value. */
export interface SsisPlaceError { readonly code: string; readonly message: string; readonly retryable: boolean; readonly details?: ErrorDetails }

const emptyGrid = (): GridViewState => ({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false })

/**
 * One page's read. `loading` is a read in flight (the first, a Refresh or a new filter over the last good model, which stays
 * shown); `error` is the last read's failure; `gone` means the execution or the catalog is not there (purged by the catalog's
 * retention, or hidden from the login), so the page drops its model.
 */
interface PlaceRead<M> {
  readonly key: string
  readonly connectionId: string
  /** A restored handle can keep its id while peer tabs still hold the previous connection's snapshots. */
  readonly generation?: number
  readonly loading: boolean
  readonly model?: M
  readonly error?: SsisPlaceError
  readonly gone: boolean
  readonly loadedAt?: number
}
export interface SsisRunState extends PlaceRead<SsisExecutionModel> {
  readonly kind: 'execution'
  readonly executionId: number
  /** The filters the stored `model` was fetched with (`undefined` means unfiltered); used to decide when finished runs filter locally. */
  readonly fetchedTypes?: readonly number[]
  readonly fetchedSource?: string
  /** The messages', data flows' and parameters' grid views (scroll, widths, selection, sort), mutated by the grids. */
  readonly grids: { readonly messages: GridViewState; readonly dataFlows: GridViewState; readonly parameters: GridViewState }
}
export interface SsisPackageState extends PlaceRead<SsisPackageRunsModel> {
  readonly kind: 'package'
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly grid: GridViewState
}
export interface SsisCompareModels {
  readonly left: SsisExecutionModel
  readonly right: SsisExecutionModel
}
export interface SsisCompareState extends PlaceRead<SsisCompareModels> {
  readonly kind: 'compare'
  readonly leftExecutionId: number
  readonly rightExecutionId: number
  /** Grid views (scroll, widths, selection, sort) for the compare page's Parameters and Data Flows LocalGrids. */
  readonly grids: { readonly parameters: GridViewState; readonly dataFlows: GridViewState }
}
export type SsisPlaceState = SsisRunState | SsisPackageState | SsisCompareState
export interface SsisPlacesSnapshot { readonly places: Readonly<Record<string, SsisPlaceState>> }

export interface SsisPlacesServiceOptions {
  readonly api: Pick<VariaApi, 'executionSsis' | 'packageRunsSsis' | 'cancelSsis'>
  readonly newId?: () => string
  readonly now?: () => number
}

const goneCodes: ReadonlySet<string> = new Set(['NOT_FOUND', 'CATALOG_MISSING', 'NOT_SUPPORTED'])
/** Main's failures that a second read can get past (as for the SSIS properties documents). */
const retryableCodes: ReadonlySet<ErrorCode> = new Set(['BACKEND_LOST', 'BACKEND_UNAVAILABLE', 'BACKEND_CRASH', 'CONNECTION_LOST', 'SESSION_LOST', 'TIMEOUT', 'BUSY', 'TOO_MANY_REQUESTS', 'DUPLICATE_REQUEST'])

export class SsisPlacesService extends SnapshotStore<SsisPlacesSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly now: () => number
  private readonly requests = new Map<string, readonly string[]>()
  private disposed = false

  constructor(private readonly options: SsisPlacesServiceOptions) {
    super({ places: {} })
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.now = options.now ?? Date.now
  }

  get(key: string | undefined): SsisPlaceState | undefined { return key === undefined ? undefined : this.getSnapshot().places[key] }
  run(key: string | undefined): SsisRunState | undefined { const state = this.get(key); return state?.kind === 'execution' ? state : undefined }
  package(key: string | undefined): SsisPackageState | undefined { const state = this.get(key); return state?.kind === 'package' ? state : undefined }
  compare(key: string | undefined): SsisCompareState | undefined { const state = this.get(key); return state?.kind === 'compare' ? state : undefined }

  /** A run page shown: read it unless its read is kept (Back to it) on this connection. */
  showRun(key: string, connectionId: string, executionId: number, types: readonly number[] | undefined, source: string | undefined, generation?: number, grids?: SsisRunState['grids']): void {
    const state = this.run(key)
    if (state && state.connectionId === connectionId && state.generation === generation && state.executionId === executionId
      && (state.loading || state.model || state.error || state.gone)) return
    this.put({ kind: 'execution', key, connectionId, generation, executionId, loading: false, gone: false, grids: grids ?? state?.grids ?? { messages: emptyGrid(), dataFlows: emptyGrid(), parameters: emptyGrid() } })
    void this.read(key, types, source)
  }
  /** A package page shown: read it unless its read is kept on this connection (or `forceRefresh` is requested). */
  showPackage(key: string, connectionId: string, folder: string, project: string, name: string, options?: { readonly generation?: number; readonly forceRefresh?: boolean }): void {
    const state = this.package(key)
    if (state && state.connectionId === connectionId) {
      if (options?.forceRefresh) void this.read(key)
      return
    }
    this.put({ kind: 'package', key, connectionId, generation: options?.generation, folder, project, package: name, loading: false, gone: false, grid: emptyGrid() })
    void this.read(key)
  }


  /** Finds an already-loaded finished execution model on this connection so compare can reuse it without re-reading. */
  private findLoadedExecution(connectionId: string, executionId: number, generation?: number): SsisExecutionModel | undefined {
    for (const place of Object.values(this.getSnapshot().places)) {
      if (place.connectionId !== connectionId || place.generation !== generation || place.gone || place.error || place.loading || !place.model) continue
      if (place.kind === 'execution' && place.executionId === executionId && place.model.overview.id === executionId && !executionRunning(place.model.overview.status)) {
        return place.model
      }
      if (place.kind === 'compare') {
        if (place.model.left.overview.id === executionId && !executionRunning(place.model.left.overview.status)) return place.model.left
        if (place.model.right.overview.id === executionId && !executionRunning(place.model.right.overview.status)) return place.model.right
      }
    }
    return undefined
  }

  /**
   * Fetches a package's recent runs for one-shot candidate pickers (e.g. Operations list "Compare With…").
   * Cancels the backend read if `signal` aborts; surfaces errors when `throwOnError` is true.
   */
  async fetchPackageRuns(
    connectionId: string,
    folder: string,
    project: string,
    pkg: string,
    options?: { readonly signal?: AbortSignal; readonly throwOnError?: boolean }
  ): Promise<readonly SsisPackageRun[]> {
    if (this.disposed || options?.signal?.aborted) return []
    const requestId = this.newId()
    const onAbort = () => { this.cancel([requestId]) }
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await this.options.api.packageRunsSsis({ connectionId, requestId, folder, project, package: pkg })
      if (this.disposed || options?.signal?.aborted) return []
      if (!res.ok) {
        if (options?.throwOnError) throw new Error(res.error || 'Could not read package runs.')
        return []
      }
      if (res.value.error) {
        if (options?.throwOnError) throw new Error(res.value.error.message || 'Could not read package runs.')
        return []
      }
      return res.value.model ? res.value.model.runs : []
    } catch (failure) {
      if (options?.signal?.aborted) return []
      if (options?.throwOnError) throw failure instanceof Error ? failure : new Error('Could not read package runs.')
      return []
    } finally {
      options?.signal?.removeEventListener('abort', onAbort)
    }
  }

  /** A compare page shown: reuses any already-loaded finished side and reads missing side(s) in lean summaryOnly mode. */
  showCompare(key: string, connectionId: string, leftExecutionId: number, rightExecutionId: number, generation?: number): void {
    const state = this.compare(key)
    if (state && state.connectionId === connectionId && state.generation === generation && state.leftExecutionId === leftExecutionId && state.rightExecutionId === rightExecutionId) return
    const seededLeft = this.findLoadedExecution(connectionId, leftExecutionId, generation)
    const seededRight = this.findLoadedExecution(connectionId, rightExecutionId, generation)
    const grids = { parameters: emptyGrid(), dataFlows: emptyGrid() }
    if (seededLeft && seededRight) {
      const pending = this.requests.get(key)
      if (pending?.length) {
        this.requests.delete(key)
        this.cancel(pending)
      }
      this.put({
        kind: 'compare',
        key,
        connectionId,
        generation,
        leftExecutionId,
        rightExecutionId,
        loading: false,
        gone: false,
        model: { left: seededLeft, right: seededRight },
        loadedAt: this.now(),
        grids
      })
      return
    }
    this.put({ kind: 'compare', key, connectionId, generation, leftExecutionId, rightExecutionId, loading: false, gone: false, grids })
    void this.read(key, undefined, undefined, { ...(seededLeft ? { left: seededLeft } : {}), ...(seededRight ? { right: seededRight } : {}) })
  }

  /**
   * Swaps baseline (left) and target (right) executions in place without discarding already-loaded models
   * or issuing redundant SQL round-trips (works instantaneously even when offline).
   */
  swapCompare(key: string, canReadIfUnloaded = false): boolean {
    const state = this.compare(key)
    if (!state || this.disposed) return false
    const pending = this.requests.get(key)
    if (pending?.length) {
      this.requests.delete(key)
      this.cancel(pending)
    }
    const nextModel = state.model ? { left: state.model.right, right: state.model.left } : undefined
    this.put({
      ...state,
      leftExecutionId: state.rightExecutionId,
      rightExecutionId: state.leftExecutionId,
      loading: false,
      ...(nextModel ? { model: nextModel, error: undefined, gone: false } : {})
    })
    if (!nextModel && canReadIfUnloaded) void this.read(key)
    return true
  }

  /** Refresh (F5), Retry, a run page's new filters: read once more; the shown model stays until the answer. */
  refresh(key: string, types?: readonly number[], source?: string): void { if (this.get(key)) void this.read(key, types, source) }

  /** Transfer a kept view, never its in-flight read. Back to the source later gets a fresh read. */
  transferRun(from: string, to: string): void {
    const run = this.run(from)
    if (!run || this.get(to)) return
    const request = this.requests.get(from)
    this.requests.delete(from)
    if (request) this.cancel(request)
    const { [from]: _old, ...places } = this.getSnapshot().places
    const ready = !run.loading && run.model && !run.error
    this.publish({ places: ready ? { ...places, [to]: { ...run, key: to } } : places })
  }

  /** Reads still going on a connection that went away end, and their pages keep what they showed. */
  stopReads(keys: Iterable<string>): void {
    for (const key of keys) {
      const requestIds = this.requests.get(key)
      if (!requestIds?.length) continue
      this.requests.delete(key)
      this.cancel(requestIds)
      this.patch(key, { loading: false })
    }
  }

  /** Forget every key but these: the history moved on, or its document closed. A read on its way is cancelled. */
  keepOnly(keep: ReadonlySet<string>, among: Iterable<string>): void {
    const drop = [...among].filter(key => !keep.has(key) && this.get(key))
    if (!drop.length) return
    this.cancel(drop.flatMap(key => { const ids = this.requests.get(key); this.requests.delete(key); return ids ? [...ids] : [] }))
    this.publish({ places: Object.fromEntries(Object.entries(this.getSnapshot().places).filter(([key]) => !drop.includes(key))) })
  }

  private async read(
    key: string,
    types?: readonly number[],
    source?: string,
    seededCompare?: { readonly left?: SsisExecutionModel; readonly right?: SsisExecutionModel }
  ): Promise<void> {
    const state = this.get(key)
    if (!state || this.disposed) return
    const previous = this.requests.get(key)
    if (previous?.length) this.cancel(previous)
    if (state.kind === 'compare') {
      const seededLeft = seededCompare?.left?.overview.id === state.leftExecutionId ? seededCompare.left : undefined
      const seededRight = seededCompare?.right?.overview.id === state.rightExecutionId ? seededCompare.right : undefined
      const leftReqId = seededLeft ? undefined : this.newId()
      const rightReqId = seededRight ? undefined : this.newId()
      const pair = [leftReqId, rightReqId].filter((id): id is string => id !== undefined)
      this.requests.set(key, pair)
      this.patch(key, { loading: true })
      const fetchOne = async (executionId: number, requestId: string): Promise<ApiResult<SsisExecutionResult>> => {
        try {
          return await this.options.api.executionSsis({ connectionId: state.connectionId, requestId, executionId, summaryOnly: true })
        } catch (failure) {
          return { ok: false as const, error: failure instanceof Error ? failure.message : 'The request failed.' }
        }
      }
      const seededResult = (model: SsisExecutionModel): Promise<ApiResult<SsisExecutionResult>> =>
        Promise.resolve({ ok: true, value: { model, elapsedMs: 0 } })
      const [leftRes, rightRes] = await Promise.all([
        seededLeft ? seededResult(seededLeft) : fetchOne(state.leftExecutionId, leftReqId!),
        seededRight ? seededResult(seededRight) : fetchOne(state.rightExecutionId, rightReqId!)
      ])
      if (this.disposed || this.requests.get(key) !== pair) return
      this.requests.delete(key)
      const current = this.get(key)
      if (!current || current.kind !== 'compare' || current.connectionId !== state.connectionId
        || current.leftExecutionId !== state.leftExecutionId || current.rightExecutionId !== state.rightExecutionId) return
      const leftModel = leftRes.ok ? leftRes.value.model : undefined
      const rightModel = rightRes.ok ? rightRes.value.model : undefined
      if (leftModel && rightModel && leftModel.overview.id === current.leftExecutionId && rightModel.overview.id === current.rightExecutionId) {
        this.patch(key, { loading: false, model: { left: leftModel, right: rightModel }, error: undefined, gone: false, loadedAt: this.now() } as Partial<SsisPlaceState>)
        return
      }
      const failedRes = !leftModel ? leftRes : rightRes
      const error: SsisPlaceError = failedRes.ok
        ? failedRes.value.error ?? { code: 'BACKEND_ERROR', message: 'The SSIS Catalog sent no answer.', retryable: true }
        : { code: failedRes.code ?? 'BACKEND_ERROR', message: failedRes.error, retryable: failedRes.code !== undefined && retryableCodes.has(failedRes.code), ...failedRes.details ? { details: failedRes.details } : {} }
      const gone = goneCodes.has(error.code)
      this.patch(key, { loading: false, error, gone, ...gone ? { model: undefined, loadedAt: undefined } : {} })
      return
    }
    const requestId = this.newId()
    const pair = [requestId] as const
    this.requests.set(key, pair)
    this.patch(key, { loading: true })
    let result: Awaited<ReturnType<VariaApi['executionSsis']>> | Awaited<ReturnType<VariaApi['packageRunsSsis']>>
    try {
      result = state.kind === 'execution'
        ? await this.options.api.executionSsis({ connectionId: state.connectionId, requestId, executionId: state.executionId, ...types ? { types: [...types] } : {}, ...source ? { source } : {} })
        : await this.options.api.packageRunsSsis({ connectionId: state.connectionId, requestId, folder: state.folder, project: state.project, package: state.package })
    } catch (failure) { result = { ok: false, error: failure instanceof Error ? failure.message : 'The request failed.' } }
    if (this.disposed || this.requests.get(key) !== pair) return
    this.requests.delete(key)
    const current = this.get(key)
    if (!current || current.connectionId !== state.connectionId) return
    const model = result.ok ? result.value.model : undefined
    if (model) {
      if (current.kind === 'execution' && (model as SsisExecutionModel).overview.id !== current.executionId) {
        // A contradictory identity invalidates the saved path even if the last good read was running.
        const error = { code: 'BACKEND_ERROR', message: 'The catalog returned a different execution. Refresh to check the run.', retryable: true }
        this.patch(key, { loading: false, model: undefined, loadedAt: undefined, gone: false, error })
        return
      }
      const filterMeta = current.kind === 'execution'
        ? { fetchedTypes: types ? [...types] : undefined, fetchedSource: source }
        : {}
      this.patch(key, { loading: false, model, error: undefined, gone: false, loadedAt: this.now(), ...filterMeta } as Partial<SsisPlaceState>)
      return
    }
    const error: SsisPlaceError = result.ok
      ? result.value.error ?? { code: 'BACKEND_ERROR', message: 'The SSIS Catalog sent no answer.', retryable: true }
      : { code: result.code ?? 'BACKEND_ERROR', message: result.error, retryable: result.code !== undefined && retryableCodes.has(result.code), ...result.details ? { details: result.details } : {} }
    // A purged execution drops what was shown: it no longer describes anything in the catalog.
    const gone = goneCodes.has(error.code)
    this.patch(key, { loading: false, error, gone, ...gone ? { model: undefined, loadedAt: undefined } : {} })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancel([...this.requests.values()].flatMap(ids => [...ids]))
    this.requests.clear()
    this.clearListeners()
  }

  private patch(key: string, patch: Partial<SsisPlaceState>): void {
    const state = this.get(key)
    if (!state || this.disposed) return
    const next = { ...state, ...patch } as SsisPlaceState & Record<string, unknown>
    for (const name of Object.keys(patch)) if (next[name] === undefined) delete next[name]
    this.put(next)
  }
  private put(state: SsisPlaceState): void { this.publish({ places: { ...this.getSnapshot().places, [state.key]: state } }) }
  private cancel(ids: readonly string[]): void {
    for (let start = 0; start < ids.length; start += ssisLimits.cancelIds) {
      try { void this.options.api.cancelSsis(ids.slice(start, start + ssisLimits.cancelIds)).then(result => { if (!result.ok) onUnexpectedError(new Error(result.error)) }, onUnexpectedError) } catch (failure) { onUnexpectedError(failure) }
    }
  }
}
