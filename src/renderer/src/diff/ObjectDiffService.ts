import { formatBytes, formatDollars } from '../../../shared/bigquery/cost'
import type { BigQueryDryRunResult } from '../../../shared/bigquery/dry-run'
import { bigQueryPath } from '../../../shared/bigquery/names'
import { isBigQueryPropertyKind, type BigQueryDetailKind, type BigQueryRoutineInfo } from '../../../shared/bigquery/objects'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { kindSpecs, type NodeKind, type NodeSubtype } from '../../../shared/explorer/catalog'
import { displayText, refKey, type ExplorerTarget, type ObjectRef } from '../../../shared/explorer/refs'
import { isSearchOnlyKind, objectSearchLimits, searchKindFilters, type ObjectSearchHit, type SearchKindFilter } from '../../../shared/explorer/search'
import type { IconId } from '../../../shared/icons'
import { jumpLookupLimits, languageLookupLimits, type LanguageLookupItem } from '../../../shared/language-lookup'
import type { ProviderId } from '../../../shared/providers'
import { scriptMenuState } from '../../../shared/scripting/catalog'
import { defaultScriptingOptions, type ScriptingOptions } from '../../../shared/scripting/options'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable, ExternalStore } from '../core/types'
import { catalogSubtypeOf } from '../search/hit-actions'
import type { ObjectMenuNode } from '../menus/targets'
import type { QuickInputMessage, QuickInputService, QuickPickAnswerItem, QuickPickItem } from '../quickinput/QuickInputService'
import { isBigQueryConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import type { CustomDocumentProvider, DocumentService } from '../services/documents'
import type { NotificationService } from '../core/notifications'
import { buildUnifiedDiff, type DiffResult } from './unified-diff'

/** A comparable database object on a specific connected server/database. */
export interface DiffObjectTarget {
  readonly connectionId: string
  readonly targetId?: string
  readonly provider: ProviderId
  /** Server display name or BigQuery billing project label. */
  readonly serverLabel: string
  readonly environment?: string
  /** SQL Server database name or BigQuery `project.dataset`. */
  readonly database: string
  readonly ref: ObjectRef
  readonly subtype?: NodeSubtype
  /** Qualified display name, e.g. `dbo.Orders` or `` `proj.ds.orders` ``. */
  readonly displayName: string
}

/** Where a side's DDL text came from. */
export type DiffDdlSource = 'script' | 'bigQueryProperties'

export type DiffSideStatus = 'idle' | 'loading' | 'ready' | 'notFound' | 'error'

export interface DiffSideState {
  readonly target: DiffObjectTarget
  readonly status: DiffSideStatus
  readonly text: string
  readonly source?: DiffDdlSource
  readonly truncated?: boolean
  readonly error?: string
  readonly warnings?: readonly string[]
}

export interface BilledDdlItem {
  readonly side: 'left' | 'right'
  readonly target: DiffObjectTarget
  readonly estimate?: BigQueryDryRunResult
  readonly estimateText: string
  readonly costText?: string
  readonly incomplete?: boolean
  readonly maximumBytesBilled?: number
}

export interface DiffCostConfirmation {
  readonly mode: 'initial' | 'refresh'
  readonly items: readonly BilledDdlItem[]
  readonly totalBytes: number
  readonly totalBytesText: string
  readonly totalCostText?: string
  readonly hasUnknownEstimate?: boolean
}

export type ObjectDiffStatus = 'loading' | 'confirming' | 'ready' | 'cancelled' | 'error'

export interface ObjectDiffView {
  readonly id: string
  readonly left: DiffSideState
  readonly right: DiffSideState
  readonly status: ObjectDiffStatus
  /** True while a refresh is in flight over already-loaded DDL. */
  readonly refreshing: boolean
  readonly sideBySide: boolean
  readonly ignoreWhitespace: boolean
  readonly costConfirmation?: DiffCostConfirmation
  readonly error?: string
  readonly version: number
}

export interface ObjectDiffSnapshot {
  readonly views: Readonly<Record<string, ObjectDiffView>>
}

export interface ObjectDiffServiceOptions {
  readonly api: Pick<VariaApi, 'scriptObjects' | 'writeClipboardText'>
    & Partial<Pick<VariaApi, 'cancelScripting' | 'bigQueryProperties' | 'languageLookup' | 'explorerSearch' | 'explorerCancel'>>
  readonly documents: Pick<DocumentService, 'openCustom' | 'registerProvider' | 'update' | 'get' | 'newQuery' | 'focusActive'>
  readonly connections: ExternalStore<readonly LiveConnection[]> & {
    get(id: string): LiveConnection | undefined
    isLive(id: string): boolean
    live(): LiveConnection[]
  }
  readonly quickInput: Pick<QuickInputService, 'show' | 'setAnswer' | 'hide' | 'setMessage'>
  readonly scriptingOptions?: ExternalStore<{ readonly options: ScriptingOptions }>
  readonly notifications?: Pick<NotificationService, 'notify'>
  /** Optional connection/settings cap for billed BigQuery DDL scripts (bytes). */
  readonly maximumBytesBilledFor?: (connectionId: string) => number | undefined
  readonly focus?: (id: string) => void
  readonly focusQueryEditor?: () => void
  readonly timers?: Timers
  readonly newId?: () => string
}

export interface DiffQuickPickItem extends QuickPickItem {
  readonly target: DiffObjectTarget
}

const sameObjectGroup = 'Same object on other servers & databases'
const otherObjectsGroup = 'All scriptable objects'
const pickerDebounceMs = 150
const maxLookupDatabasesPerServer = 64

/** BigQuery kinds whose SQL definition is read for free via `bigquery.properties` (tables.get / routines.get, 0 bytes billed). */
export function isBigQueryFreeMetadataKind(kind: NodeKind): kind is 'bqView' | 'bqMaterializedView' | 'bqRoutine' {
  return kind === 'bqView' || kind === 'bqMaterializedView' || kind === 'bqRoutine'
}

/** Whether a target belongs to BigQuery (by provider or ref shape), used to fail closed on billing guards. */
export function isBigQueryTarget(target: Pick<DiffObjectTarget, 'provider' | 'ref'>): boolean {
  return target.provider === 'bigquery' || target.ref.project !== undefined
}

/** BigQuery kinds whose CREATE DDL requires a billed INFORMATION_SCHEMA query via `scripting.script`. */
export function isBigQueryBilledDdlKind(kind: NodeKind): kind is 'bqTable' | 'bqExternalTable' {
  return kind === 'bqTable' || kind === 'bqExternalTable'
}

function searchKindsFor(kind: NodeKind): readonly SearchKindFilter[] {
  if (kind === 'bqTable') return ['bqTable', 'bqTable:snapshot', 'bqTable:clone']
  if (kind === 'bqRoutine') return ['bqRoutine', 'bqRoutine:procedure', 'bqRoutine:tableValued']
  if ((searchKindFilters as readonly string[]).includes(kind)) return [kind as SearchKindFilter]
  return []
}

function formatBigQueryRoutineDefinition(routine: BigQueryRoutineInfo | undefined, definition: string): string {
  if (!routine) return definition
  const lines: string[] = []
  const meta = [
    routine.routineType && `Type: ${routine.routineType}`,
    routine.language && `Language: ${routine.language}`,
    routine.determinism && `Determinism: ${routine.determinism}`
  ].filter((part): part is string => !!part)
  if (meta.length > 0) lines.push(`-- ${meta.join(' | ')}`)
  if (routine.signature) lines.push(`-- Signature: ${routine.signature}`)
  if (routine.returnType) lines.push(`-- Returns: ${routine.returnType}`)
  return lines.length > 0 ? `${lines.join('\n')}\n${definition}` : definition
}

/** Whether an Object Explorer node or Search hit can be compared (scriptable with DDL / CREATE enabled). */
export function canCompareObject(target: Pick<ExplorerTarget, 'kind' | 'subtype' | 'ref'> | undefined): boolean {
  if (!target || target.kind === 'folder' || target.ref.type !== 'object') return false
  const spec = kindSpecs[target.kind]
  if (!spec?.scriptable) return false
  return scriptMenuState({ kind: target.kind, subtype: target.subtype, parentKind: target.ref.object.parent?.kind }).verbs.create === 'enabled'
}

/** Stable identity key for a comparable target on a connection. */
export function diffTargetKey(target: Pick<DiffObjectTarget, 'connectionId' | 'ref'>): string {
  return refKey(target.connectionId, { type: 'object', object: target.ref })
}

/** Human-readable qualified name for an object reference. */
export function qualifiedObjectName(ref: ObjectRef): string {
  if (ref.project !== undefined) {
    const parts = [ref.project, ref.dataset, ref.name].filter((part): part is string => !!part)
    return displayText(parts.join('.'))
  }
  if (ref.parent) {
    return displayText(`${ref.parent.schema}.${ref.parent.name}.${ref.name ?? ''}`)
  }
  if (ref.schema) {
    return displayText(`${ref.schema}.${ref.name ?? ''}`)
  }
  return displayText(ref.name ?? kindSpecs[ref.kind]?.title ?? ref.kind)
}

function serverLabelOf(connection: LiveConnection): string {
  return displayText(connection.displayName || connection.server)
}

function databaseLabelOf(ref: ObjectRef, connection: LiveConnection): string {
  if (ref.project !== undefined) {
    return displayText(ref.dataset ? `${ref.project}.${ref.dataset}` : ref.project)
  }
  if (ref.kind === 'database') return displayText(ref.name ?? connection.database)
  return displayText(ref.database ?? connection.database ?? '')
}

/** Builds a `DiffObjectTarget` from an Object Explorer or Search hit node and its connection. */
export function diffTargetFromNode(node: Pick<ExplorerTarget, 'connectionId' | 'kind' | 'subtype' | 'ref'>, connection: LiveConnection): DiffObjectTarget | undefined {
  if (!canCompareObject(node) || node.ref.type !== 'object') return undefined
  const provider: ProviderId = isBigQueryConnection(connection) ? 'bigquery' : 'sqlserver'
  const ref = node.ref.object
  return {
    connectionId: connection.id,
    ...connection.targetId ? { targetId: connection.targetId } : {},
    provider,
    serverLabel: serverLabelOf(connection),
    ...connection.environment ? { environment: connection.environment } : {},
    database: databaseLabelOf(ref, connection),
    ref,
    ...node.subtype ? { subtype: node.subtype } : {},
    displayName: qualifiedObjectName(ref)
  }
}

/** Builds a `DiffObjectTarget` from a Search Objects hit. */
export function diffTargetFromSearchHit(hit: ObjectSearchHit, connection: LiveConnection): DiffObjectTarget | undefined {
  if (isSearchOnlyKind(hit.object.kind) || !Object.hasOwn(kindSpecs, hit.object.kind)) return undefined
  const kind = hit.object.kind as NodeKind
  const subtype = catalogSubtypeOf(kind, hit.subtype)
  const ref = hit.object as ObjectRef
  return diffTargetFromNode({ connectionId: connection.id, kind, ...subtype ? { subtype } : {}, ref: { type: 'object', object: ref } }, connection)
}

function diffTargetFromLookupItem(
  connection: LiveConnection,
  item: LanguageLookupItem,
  context: { readonly database?: string; readonly schema?: string; readonly project?: string; readonly dataset?: string }
): DiffObjectTarget | undefined {
  if (!Object.hasOwn(kindSpecs, item.kind)) return undefined
  const kind = item.kind as NodeKind
  const subtype = catalogSubtypeOf(kind, item.subtype)
  let ref: ObjectRef
  if (isBigQueryConnection(connection)) {
    const project = item.project ?? context.project
    const dataset = item.dataset ?? context.dataset
    if (!project || !dataset) return undefined
    ref = { kind, project, dataset, name: item.name }
  } else {
    if (!context.database) return undefined
    ref = context.schema
      ? { kind, database: context.database, schema: context.schema, name: item.name }
      : { kind, database: context.database, name: item.name }
  }
  return diffTargetFromNode({ connectionId: connection.id, kind, ...subtype ? { subtype } : {}, ref: { type: 'object', object: ref } }, connection)
}

function tabTitleFor(left: DiffObjectTarget, right: DiffObjectTarget): string {
  if (left.displayName.toLowerCase() === right.displayName.toLowerCase()) {
    return `Diff: ${left.displayName}`
  }
  return `Diff: ${left.displayName} ↔ ${right.displayName}`
}

function sideHeaderLabel(target: DiffObjectTarget): string {
  const parts = [target.serverLabel]
  if (target.database) parts.push(target.database)
  parts.push(target.displayName)
  return parts.join(' / ')
}

function iconForTarget(target: DiffObjectTarget): IconId {
  const spec = kindSpecs[target.ref.kind]
  if (target.subtype && spec?.subtypeIcons?.[target.subtype]) return spec.subtypeIcons[target.subtype]!
  return spec?.icon ?? 'git-compare'
}

function formatEstimateSummary(estimate: BigQueryDryRunResult | undefined): { readonly estimateText: string; readonly costText?: string; readonly incomplete?: boolean } {
  if (!estimate) return { estimateText: 'Billed INFORMATION_SCHEMA query (at least 10 MiB)' }
  const bytes = estimate.bytesProcessed
  const estimateText = bytes > 0 ? `~${formatBytes(bytes)}` : 'Minimum 10 MiB billed query'
  const costText = bytes > 0 ? formatDollars(bytes) : undefined
  return { estimateText, ...costText ? { costText } : {}, ...estimate.incomplete ? { incomplete: true } : {} }
}

async function settled<T>(promise: Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  try { return await promise }
  catch (error) { return { ok: false, error: error instanceof Error && error.message ? error.message : 'The request failed.' } }
}

interface ActiveFlight {
  readonly token: number
  readonly mode: 'initial' | 'refresh'
  readonly abort: AbortController
  readonly scriptRequestIds: Set<string>
  readonly explorerRequestIds: Set<string>
  /** Toggled whenever `swapSides` runs while this flight is active so in-flight side results map to the swapped slot. */
  swapped: boolean
  /** Sides already resolved before cost confirmation (free SQL Server / BigQuery metadata sides). */
  leftResolved?: DiffSideState
  rightResolved?: DiffSideState
  /** Pending billed BigQuery table targets awaiting user confirmation. */
  pendingBilled?: readonly BilledDdlItem[]
}

/**
 * Powers QOL-14 (1-Click Object / Schema Diff Across Servers):
 * - Fast Quick-Picker defaulting to same-name objects on other connected servers/databases via IndexLookup (`language.lookup`)
 *   and Search Objects (`explorer.search`), while supporting searching any scriptable object.
 * - BigQuery zero-surprise-billing guard: free `bigquery.properties` for views/mviews/routines, and mandatory
 *   dry-run + explicit user cost confirmation before executing billed BigQuery table DDL queries.
 * - Owns `objectDiff` custom documents: Swap Sides, Open Left/Right in Query, Ignore Whitespace, Side-by-Side/Inline,
 *   Refresh, Copy Unified Diff, and clean request cancellation on tab close or dispose.
 */
export class ObjectDiffService extends SnapshotStore<ObjectDiffSnapshot> implements CustomDocumentProvider, Disposable {
  readonly kind = 'objectDiff' as const
  readonly inSaveAll = false
  readonly saves = false
  private readonly timers: Timers
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly flights = new Map<string, ActiveFlight>()
  private nextFlightToken = 0
  private disposed = false

  constructor(private readonly o: ObjectDiffServiceOptions) {
    super({ views: {} })
    this.timers = o.timers ?? browserTimers
    this.newId = o.newId ?? (() => crypto.randomUUID())
    this.registration = o.documents.registerProvider(this)
  }

  view(id: string): ObjectDiffView | undefined { return this.getSnapshot().views[id] }

  canCompare(node: ObjectMenuNode | undefined): boolean {
    return !!node && !node.lost && this.o.connections.isLive(node.connectionId) && canCompareObject(node)
  }

  /**
   * Finds matching objects with the same name across connected servers & databases using `language.lookup` (IndexLookup)
   * and `explorer.search`, excluding the source object itself.
   */
  async findSameObjectMatches(left: DiffObjectTarget, signal?: AbortSignal): Promise<{ readonly items: readonly DiffObjectTarget[]; readonly unindexedServers: number }> {
    const live = this.o.connections.live().filter(conn => (isBigQueryConnection(conn) ? 'bigquery' : 'sqlserver') === left.provider)
    const leftKey = diffTargetKey(left)
    const found = new Map<string, DiffObjectTarget>()
    let unindexedServers = 0

    const add = (candidate: DiffObjectTarget | undefined) => {
      if (!candidate) return
      const key = diffTargetKey(candidate)
      if (key === leftKey || found.has(key)) return
      found.set(key, candidate)
    }

    const name = left.ref.name?.trim()
    if (!name) return { items: [], unindexedServers: 0 }

    const lookupTasks = live.map(async connection => {
      if (signal?.aborted) return
      let checkedIndexViaLookup = false
      if (this.o.api.languageLookup) {
        if (left.provider === 'sqlserver' && left.ref.schema) {
          const dbResp = await settled(this.o.api.languageLookup({
            connectionId: connection.id,
            requests: [{ path: [], limit: languageLookupLimits.defaultItems }]
          }))
          if (signal?.aborted) return
          if (dbResp.ok) {
            checkedIndexViaLookup = true
            if (dbResp.value.index === 'none') {
              unindexedServers++
            } else {
              const databases = dbResp.value.answers[0]?.items
                .filter(item => item.kind === 'database')
                .map(item => item.name) ?? []
              // Prioritize same database name on another server first, then remaining databases.
              const prioritized = [...databases].sort((a, b) => {
                const aSame = left.ref.database && a.toLowerCase() === left.ref.database.toLowerCase() ? 0 : 1
                const bSame = left.ref.database && b.toLowerCase() === left.ref.database.toLowerCase() ? 0 : 1
                return aSame - bSame || a.localeCompare(b)
              }).slice(0, maxLookupDatabasesPerServer)

              for (let start = 0; start < prioritized.length; start += languageLookupLimits.requests) {
                if (signal?.aborted) return
                const batch = prioritized.slice(start, start + languageLookupLimits.requests)
                const objResp = await settled(this.o.api.languageLookup({
                  connectionId: connection.id,
                  requests: batch.map(db => ({ path: [db, left.ref.schema!], prefix: name, exact: true, limit: 16 }))
                }))
                if (signal?.aborted) return
                if (objResp.ok) {
                  objResp.value.answers.forEach((answer, idx) => {
                    const dbName = answer.path[0] ?? batch[idx]
                    const schemaName = answer.path[1] ?? left.ref.schema!
                    for (const item of answer.items) {
                      add(diffTargetFromLookupItem(connection, item, { database: dbName, schema: schemaName }))
                    }
                  })
                }
              }
            }
          }
        } else if (left.provider === 'bigquery') {
          const requests: Parameters<NonNullable<VariaApi['languageLookup']>>[0]['requests'] = []
          if (name.length >= jumpLookupLimits.minPrefixChars && name.length <= jumpLookupLimits.maxPrefixChars) {
            requests.push({ path: [], mode: 'jump', prefix: name, limit: jumpLookupLimits.items })
          }
          if (left.ref.dataset && connection.server) {
            requests.push({ path: [connection.server, left.ref.dataset], prefix: name, exact: true, limit: 16 })
          }
          if (requests.length > 0) {
            const resp = await settled(this.o.api.languageLookup({ connectionId: connection.id, requests }))
            if (signal?.aborted) return
            if (resp.ok) {
              checkedIndexViaLookup = true
              if (resp.value.index === 'none') unindexedServers++
              for (const answer of resp.value.answers) {
                for (const item of answer.items) {
                  if (item.name.toLowerCase() !== name.toLowerCase()) continue
                  add(diffTargetFromLookupItem(connection, item, {
                    project: item.project ?? answer.path[0],
                    dataset: item.dataset ?? answer.path[1]
                  }))
                }
              }
            }
          }
        }
      }

      // Complement with Search Objects index (covers server-level, database-level, child objects, and single-char BigQuery names).
      if (this.o.api.explorerSearch && !signal?.aborted && name.length <= objectSearchLimits.text) {
        const requestId = this.newId()
        const onAbort = () => { void this.o.api.explorerCancel?.([requestId]).catch(() => {}) }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          const kinds = searchKindsFor(left.ref.kind)
          const searchResp = await settled(this.o.api.explorerSearch({
            connectionId: connection.id,
            requestId,
            text: name,
            in: 'names',
            match: 'exact',
            ...(kinds.length > 0 ? { kinds: [...kinds] } : {}),
            limit: 50,
            surface: 'quick'
          }))
          if (signal?.aborted) return
          if (searchResp.ok) {
            if (searchResp.value.index.state === 'none' && !checkedIndexViaLookup) unindexedServers++
            for (const hit of searchResp.value.hits) {
              if ((hit.object.name ?? '').toLowerCase() !== name.toLowerCase()) continue
              if (left.ref.schema && hit.object.schema && hit.object.schema.toLowerCase() !== left.ref.schema.toLowerCase()) continue
              add(diffTargetFromSearchHit(hit, connection))
            }
          }
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      }
    })

    await Promise.all(lookupTasks)
    if (signal?.aborted) return { items: [], unindexedServers: 0 }

    const sorted = [...found.values()].sort((a, b) => {
      const aOtherServer = a.connectionId !== left.connectionId ? 0 : 1
      const bOtherServer = b.connectionId !== left.connectionId ? 0 : 1
      if (aOtherServer !== bOtherServer) return aOtherServer - bOtherServer
      const aSameKind = a.ref.kind === left.ref.kind ? 0 : 1
      const bSameKind = b.ref.kind === left.ref.kind ? 0 : 1
      if (aSameKind !== bSameKind) return aSameKind - bSameKind
      const aSameDb = a.database.toLowerCase() === left.database.toLowerCase() ? 0 : 1
      const bSameDb = b.database.toLowerCase() === left.database.toLowerCase() ? 0 : 1
      if (aSameDb !== bSameDb) return aSameDb - bSameDb
      return a.serverLabel.localeCompare(b.serverLabel) || a.database.localeCompare(b.database) || a.displayName.localeCompare(b.displayName)
    })

    return { items: sorted, unindexedServers }
  }

  /** Searches any scriptable object across all connected servers (same or different provider/database) for the Quick-Picker. */
  async searchCandidates(left: DiffObjectTarget, query: string, signal?: AbortSignal): Promise<readonly DiffObjectTarget[]> {
    const trimmed = query.trim()
    if (!trimmed) return []
    const live = this.o.connections.live()
    const leftKey = diffTargetKey(left)
    const found = new Map<string, DiffObjectTarget>()
    const add = (candidate: DiffObjectTarget | undefined) => {
      if (!candidate) return
      const key = diffTargetKey(candidate)
      if (key === leftKey || found.has(key)) return
      found.set(key, candidate)
    }

    await Promise.all(live.map(async connection => {
      if (signal?.aborted) return
      if (this.o.api.explorerSearch && trimmed.length <= objectSearchLimits.text) {
        const requestId = this.newId()
        const onAbort = () => { void this.o.api.explorerCancel?.([requestId]).catch(() => {}) }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          const resp = await settled(this.o.api.explorerSearch({
            connectionId: connection.id,
            requestId,
            text: trimmed,
            in: 'names',
            match: 'fuzzy',
            limit: 40,
            surface: 'quick'
          }))
          if (signal?.aborted || !resp.ok) return
          for (const hit of resp.value.hits) add(diffTargetFromSearchHit(hit, connection))
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      } else if (this.o.api.languageLookup && isBigQueryConnection(connection) && trimmed.length >= jumpLookupLimits.minPrefixChars && trimmed.length <= jumpLookupLimits.maxPrefixChars) {
        const resp = await settled(this.o.api.languageLookup({
          connectionId: connection.id,
          requests: [{ path: [], mode: 'jump', prefix: trimmed, limit: jumpLookupLimits.items }]
        }))
        if (signal?.aborted || !resp.ok) return
        for (const answer of resp.value.answers) {
          for (const item of answer.items) {
            add(diffTargetFromLookupItem(connection, item, { project: item.project, dataset: item.dataset }))
          }
        }
      }
    }))

    if (signal?.aborted) return []
    return [...found.values()].sort((a, b) => {
      const aSameProvider = a.provider === left.provider ? 0 : 1
      const bSameProvider = b.provider === left.provider ? 0 : 1
      if (aSameProvider !== bSameProvider) return aSameProvider - bSameProvider
      const aSameKind = a.ref.kind === left.ref.kind ? 0 : 1
      const bSameKind = b.ref.kind === left.ref.kind ? 0 : 1
      if (aSameKind !== bSameKind) return aSameKind - bSameKind
      return a.displayName.localeCompare(b.displayName) || a.serverLabel.localeCompare(b.serverLabel)
    })
  }

  /** Opens the Quick-Picker for `sourceNode`, defaulting to same-name matches across connected servers/databases. */
  pickAndCompare(sourceNode: ObjectMenuNode | undefined): void {
    if (this.disposed) return
    if (!sourceNode || sourceNode.lost || !this.o.connections.isLive(sourceNode.connectionId)) {
      this.o.notifications?.notify({ severity: 'warning', message: 'Connect to the server before comparing objects.' })
      return
    }
    const connection = this.o.connections.get(sourceNode.connectionId)
    const left = connection ? diffTargetFromNode(sourceNode, connection) : undefined
    if (!left) {
      this.o.notifications?.notify({ severity: 'warning', message: 'This object cannot be compared.' })
      return
    }

    const toPickItem = (target: DiffObjectTarget, group: string, prefix: string): DiffQuickPickItem => {
      const env = target.environment ? ` [${target.environment}]` : ''
      const location = [target.serverLabel + env, target.database].filter(Boolean).join(' · ')
      const kindTitle = kindSpecs[target.ref.kind]?.title ?? target.ref.kind
      return {
        id: `${prefix}:${diffTargetKey(target)}`,
        label: target.displayName,
        description: `${location} — ${kindTitle}`,
        icon: iconForTarget(target),
        group,
        target
      }
    }

    let closed = false
    let searchTimer: unknown
    let searchAbort: AbortController | undefined
    let defaultTargets = new Set<string>()
    let currentValue = ''
    let latestSearchResults: readonly DiffObjectTarget[] = []
    let emptyHint: QuickInputMessage | undefined

    const cancelPendingSearch = () => {
      if (searchTimer !== undefined) { this.timers.clearTimeout(searchTimer); searchTimer = undefined }
      searchAbort?.abort()
      searchAbort = undefined
    }

    const emitFilteredSearch = (results: readonly DiffObjectTarget[]) => {
      const items: (QuickPickAnswerItem & { readonly target: DiffObjectTarget })[] = results
        .filter(target => !defaultTargets.has(diffTargetKey(target)))
        .map(target => toPickItem(target, otherObjectsGroup, 'search'))
      this.o.quickInput.setAnswer({ items, busy: false })
    }

    this.o.quickInput.show<DiffQuickPickItem>({
      ariaLabel: `Compare ${left.displayName} with another object`,
      title: `Compare ${left.displayName} (${left.serverLabel}) With…`,
      placeholder: 'Choose a matching object on another server/database, or type to search any object…',
      noun: 'objects',
      sort: 'grouped',
      matchOnDescription: true,
      items: async signal => {
        const { items, unindexedServers } = await this.findSameObjectMatches(left, signal)
        if (signal.aborted || closed) return []
        defaultTargets = new Set(items.map(diffTargetKey))
        if (unindexedServers > 0) {
          emptyHint = {
            text: `${unindexedServers === 1 ? '1 connected server has' : `${unindexedServers} connected servers have`} no search index yet: run Rebuild Search Index to list more objects.`,
            severity: 'info'
          }
        } else if (items.length === 0) {
          emptyHint = {
            text: `No other connected server or database has an indexed “${left.displayName}”. Type a name to compare with any scriptable object.`,
            severity: 'info'
          }
        }
        if (!currentValue.trim()) {
          if (emptyHint) this.o.quickInput.setMessage(emptyHint)
        } else if (latestSearchResults.length > 0) {
          emitFilteredSearch(latestSearchResults)
        }
        return items.map(target => toPickItem(target, sameObjectGroup, 'same'))
      },
      onDidChangeValue: value => {
        currentValue = value
        cancelPendingSearch()
        const trimmed = value.trim()
        if (!trimmed) {
          latestSearchResults = []
          this.o.quickInput.setAnswer({ items: [], ...(emptyHint ? { message: emptyHint } : {}) })
          return
        }
        this.o.quickInput.setAnswer({ items: [], busy: true })
        searchTimer = this.timers.setTimeout(() => {
          searchTimer = undefined
          if (closed) return
          const abort = new AbortController()
          searchAbort = abort
          void this.searchCandidates(left, trimmed, abort.signal).then(results => {
            if (closed || abort.signal.aborted) return
            latestSearchResults = results
            emitFilteredSearch(results)
          }, error => {
            if (closed || abort.signal.aborted) return
            onUnexpectedError(error)
            this.o.quickInput.setAnswer({
              items: [],
              busy: false,
              message: { text: 'Could not search objects. Try again.', severity: 'error' }
            })
          })
        }, pickerDebounceMs)
      },
      onDidHide: () => {
        closed = true
        cancelPendingSearch()
      },
      onDidAccept: item => {
        if (!item.target) return
        void this.openDiff(left, item.target)
      }
    })
  }

  /** Opens an Object Diff tab for `left` and `right` and begins loading their DDL (respecting BigQuery billing guards). */
  openDiff(left: DiffObjectTarget, right: DiffObjectTarget): string {
    const title = tabTitleFor(left, right)
    const document = this.o.documents.openCustom('objectDiff', title, left.connectionId, left.database)
    const initial: ObjectDiffView = {
      id: document.id,
      left: { target: left, status: 'loading', text: '' },
      right: { target: right, status: 'loading', text: '' },
      status: 'loading',
      refreshing: false,
      sideBySide: true,
      ignoreWhitespace: false,
      version: 1
    }
    this.setView(document.id, initial)
    void this.loadBoth(document.id, 'initial')
    return document.id
  }

  /** Confirms a pending BigQuery table billed DDL prompt and executes the billed script(s). */
  async confirmBilledDdl(id: string): Promise<void> {
    const view = this.view(id)
    const flight = this.flights.get(id)
    if (this.disposed || !view || !flight || !flight.pendingBilled?.length || !view.costConfirmation) return
    const pending = flight.pendingBilled
    flight.pendingBilled = undefined
    const swappedAtConfirm = flight.swapped

    const isRefresh = view.costConfirmation.mode === 'refresh'
    this.setView(id, {
      ...view,
      costConfirmation: undefined,
      status: isRefresh ? view.status : 'loading',
      refreshing: isRefresh,
      left: !isRefresh && pending.some(item => item.side === 'left') ? { ...view.left, status: 'loading', error: undefined } : view.left,
      right: !isRefresh && pending.some(item => item.side === 'right') ? { ...view.right, status: 'loading', error: undefined } : view.right
    })

    const results = await Promise.all(pending.map(async item => ({
      sideAtConfirm: item.side,
      state: await this.executeScriptDdl(item.target, flight, item.maximumBytesBilled)
    })))

    if (!this.isFlightActive(id, flight)) return
    const latest = this.view(id)
    if (!latest) return
    const swappedDuringConfirm = flight.swapped !== swappedAtConfirm
    let leftState = flight.leftResolved ?? latest.left
    let rightState = flight.rightResolved ?? latest.right
    for (const entry of results) {
      const currentSide = swappedDuringConfirm
        ? (entry.sideAtConfirm === 'left' ? 'right' : 'left')
        : entry.sideAtConfirm
      if (currentSide === 'left') leftState = entry.state
      else rightState = entry.state
    }
    this.finishFlight(id, flight, leftState, rightState)
  }

  /** Cancels a pending BigQuery table billed DDL prompt without executing any billed query. */
  cancelBilledDdl(id: string): void {
    const view = this.view(id)
    const flight = this.flights.get(id)
    if (!view || !view.costConfirmation) return
    const mode = view.costConfirmation.mode
    if (flight) {
      flight.abort.abort()
      this.flights.delete(id)
    }
    if (mode === 'refresh') {
      this.setView(id, { ...view, costConfirmation: undefined, refreshing: false })
      this.o.notifications?.notify({ severity: 'info', message: 'Refresh cancelled — no BigQuery bytes were billed.' })
    } else {
      this.setView(id, {
        ...view,
        costConfirmation: undefined,
        status: 'cancelled',
        refreshing: false,
        left: view.left.status === 'loading' ? { ...view.left, status: 'idle' } : view.left,
        right: view.right.status === 'loading' ? { ...view.right, status: 'idle' } : view.right
      })
    }
  }

  /** Re-scripts both sides (still enforcing BigQuery table cost confirmation). */
  async refresh(id: string): Promise<void> {
    const view = this.view(id)
    if (this.disposed || !view) return
    const hasLoadedContent = view.status === 'ready'
    await this.loadBoth(id, hasLoadedContent ? 'refresh' : 'initial')
  }

  /** Swaps the left and right sides and updates the tab title. */
  swapSides(id: string): void {
    const view = this.view(id)
    if (!view) return
    const nextLeft = view.right
    const nextRight = view.left
    const nextConfirmation = view.costConfirmation
      ? {
          ...view.costConfirmation,
          items: view.costConfirmation.items.map(item => ({
            ...item,
            side: item.side === 'left' ? 'right' as const : 'left' as const
          }))
        }
      : undefined
    const flight = this.flights.get(id)
    if (flight) {
      flight.swapped = !flight.swapped
      const prevLeft = flight.leftResolved
      flight.leftResolved = flight.rightResolved
      flight.rightResolved = prevLeft
      if (flight.pendingBilled) {
        flight.pendingBilled = flight.pendingBilled.map(item => ({
          ...item,
          side: item.side === 'left' ? 'right' as const : 'left' as const
        }))
      }
    }
    this.setView(id, {
      ...view,
      left: nextLeft,
      right: nextRight,
      ...(nextConfirmation ? { costConfirmation: nextConfirmation } : {}),
      version: view.version + 1
    })
    if (this.o.documents.get(id)) {
      try { this.o.documents.update(id, { name: tabTitleFor(nextLeft.target, nextRight.target) }) } catch (error) { onUnexpectedError(error) }
    }
  }

  toggleIgnoreWhitespace(id: string): void {
    const view = this.view(id)
    if (!view) return
    this.setView(id, { ...view, ignoreWhitespace: !view.ignoreWhitespace })
  }

  toggleSideBySide(id: string): void {
    const view = this.view(id)
    if (!view) return
    this.setView(id, { ...view, sideBySide: !view.sideBySide })
  }

  setSideBySide(id: string, sideBySide: boolean): void {
    const view = this.view(id)
    if (!view || view.sideBySide === sideBySide) return
    this.setView(id, { ...view, sideBySide })
  }

  /** Opens either side's DDL in a SQL query tab bound to that side's connection and database/dataset. */
  openInQuery(id: string, side: 'left' | 'right'): boolean {
    const view = this.view(id)
    if (!view) return false
    const chosen = side === 'left' ? view.left : view.right
    if (!chosen.text) {
      this.o.notifications?.notify({ severity: 'info', message: `No SQL definition is loaded for ${chosen.target.displayName}.` })
      return false
    }
    const connection = this.resolveLiveConnection(chosen.target)
    const nonAnonymousDataset = (dataset: string | undefined): string | undefined =>
      dataset && !dataset.startsWith('_') ? dataset : undefined
    const database = chosen.target.provider === 'bigquery'
      ? (connection
          ? (chosen.target.ref.project === connection.server
              ? nonAnonymousDataset(chosen.target.ref.dataset)
              : undefined) ?? nonAnonymousDataset(connection.database) ?? ''
          : '')
      : (chosen.target.ref.kind === 'database' ? chosen.target.ref.name : chosen.target.ref.database) ?? connection?.database
    const fileName = `${chosen.target.displayName.replace(/[^\w.-]+/g, '_')}.sql`
    this.o.documents.newQuery(chosen.text, fileName, connection ? connection.id : null, database, false, chosen.target.provider)
    if (this.o.focusQueryEditor) this.o.focusQueryEditor()
    else this.o.documents.focusActive()
    return true
  }

  /** Computes the unified diff for `id` (respecting `ignoreWhitespace`). */
  computeDiff(id: string): DiffResult | undefined {
    const view = this.view(id)
    if (!view) return undefined
    return buildUnifiedDiff(view.left.text, view.right.text, {
      leftLabel: sideHeaderLabel(view.left.target),
      rightLabel: sideHeaderLabel(view.right.target),
      ignoreWhitespace: view.ignoreWhitespace
    })
  }

  /** Copies the unified diff for `id` to the clipboard. */
  async copyDiff(id: string): Promise<boolean> {
    const diff = this.computeDiff(id)
    if (!diff) return false
    if (diff.identical) {
      this.o.notifications?.notify({ severity: 'info', message: 'Both objects are identical — no differences to copy.' })
      return false
    }
    const result = await settled(this.o.api.writeClipboardText(diff.unified))
    if (!result.ok) {
      this.o.notifications?.notify({ severity: 'error', message: `Could not copy diff: ${result.error}` })
      return false
    }
    this.o.notifications?.notify({ severity: 'info', message: 'Unified diff copied to clipboard.' })
    return true
  }

  // --- CustomDocumentProvider ------------------------------------------------------------------------------------------
  save(): Promise<boolean> { return Promise.resolve(false) }
  canClose(): string | undefined { return undefined }
  revision(): number { return 0 }
  focus(id: string): void { this.o.focus?.(id) }
  follows(): boolean { return false }
  closed(id: string): void {
    this.stopFlight(id)
    if (!this.view(id)) return
    const { [id]: _removed, ...views } = this.getSnapshot().views
    this.publish({ views })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const id of [...this.flights.keys()]) this.stopFlight(id)
    this.registration.dispose()
    this.clearListeners()
  }

  // --- Internal scripting & billing-guard pipeline ---------------------------------------------------------------------

  private resolveLiveConnection(target: DiffObjectTarget): LiveConnection | undefined {
    if (this.o.connections.isLive(target.connectionId)) return this.o.connections.get(target.connectionId)
    if (target.targetId) {
      return this.o.connections.live().find(connection => connection.targetId === target.targetId)
    }
    return undefined
  }

  private rebindTarget(target: DiffObjectTarget, connection: LiveConnection): DiffObjectTarget {
    if (connection.id === target.connectionId) return target
    return {
      ...target,
      connectionId: connection.id,
      serverLabel: serverLabelOf(connection),
      ...(connection.environment ? { environment: connection.environment } : {})
    }
  }

  private mapFlightSide(flight: ActiveFlight, initialSide: 'left' | 'right'): 'left' | 'right' {
    return flight.swapped ? (initialSide === 'left' ? 'right' : 'left') : initialSide
  }

  private async loadBoth(id: string, mode: 'initial' | 'refresh'): Promise<void> {
    const current = this.view(id)
    if (!current || this.disposed) return
    this.stopFlight(id)
    const flight: ActiveFlight = {
      token: ++this.nextFlightToken,
      mode,
      abort: new AbortController(),
      scriptRequestIds: new Set(),
      explorerRequestIds: new Set(),
      swapped: false
    }
    this.flights.set(id, flight)

    this.setView(id, {
      ...current,
      status: mode === 'initial' ? 'loading' : current.status,
      refreshing: mode === 'refresh',
      costConfirmation: undefined,
      error: mode === 'initial' ? undefined : current.error,
      left: mode === 'initial' ? { ...current.left, status: 'loading', error: undefined } : current.left,
      right: mode === 'initial' ? { ...current.right, status: 'loading', error: undefined } : current.right
    })

    // Fail-closed BigQuery billing guard: any BigQuery target not explicitly covered by free metadata requires cost confirmation.
    const leftNeedsConfirm = isBigQueryTarget(current.left.target) && !isBigQueryFreeMetadataKind(current.left.target.ref.kind)
    const rightNeedsConfirm = isBigQueryTarget(current.right.target) && !isBigQueryFreeMetadataKind(current.right.target.ref.kind)

    const [leftPlan, rightPlan] = await Promise.all([
      leftNeedsConfirm ? this.prepareBilledBigQuery('left', current.left.target, flight) : this.fetchFreeSide(current.left.target, flight),
      rightNeedsConfirm ? this.prepareBilledBigQuery('right', current.right.target, flight) : this.fetchFreeSide(current.right.target, flight)
    ])

    if (!this.isFlightActive(id, flight)) return

    const billedItems: BilledDdlItem[] = []
    const assignPlan = (initialSide: 'left' | 'right', plan: { readonly billed: BilledDdlItem } | { readonly state: DiffSideState }) => {
      const mappedSide = this.mapFlightSide(flight, initialSide)
      if ('billed' in plan) {
        billedItems.push({ ...plan.billed, side: mappedSide })
      } else if (mappedSide === 'left') {
        flight.leftResolved = plan.state
      } else {
        flight.rightResolved = plan.state
      }
    }
    assignPlan('left', leftPlan)
    assignPlan('right', rightPlan)
    billedItems.sort((a, b) => (a.side === 'left' ? 0 : 1) - (b.side === 'left' ? 0 : 1))

    if (billedItems.length > 0) {
      flight.pendingBilled = billedItems
      const totalBytes = billedItems.reduce((sum, item) => sum + (item.estimate?.bytesProcessed ?? 0), 0)
      const hasUnknownEstimate = billedItems.some(item => !item.estimate)
      const totalBytesText = hasUnknownEstimate && totalBytes > 0
        ? `~${formatBytes(totalBytes)} + unknown`
        : totalBytes > 0
          ? `~${formatBytes(totalBytes)}`
          : 'Minimum 10 MiB per query'
      const totalCostText = totalBytes > 0
        ? (hasUnknownEstimate ? `${formatDollars(totalBytes)}+` : formatDollars(totalBytes))
        : undefined
      const latest = this.view(id)
      if (!latest) return
      this.setView(id, {
        ...latest,
        status: mode === 'initial' ? 'confirming' : latest.status,
        refreshing: false,
        // For refresh over an already-loaded diff, keep pre-refresh sides untouched until confirmation succeeds so Cancel preserves them cleanly.
        left: mode === 'refresh' ? latest.left : (flight.leftResolved ?? latest.left),
        right: mode === 'refresh' ? latest.right : (flight.rightResolved ?? latest.right),
        costConfirmation: {
          mode,
          items: billedItems,
          totalBytes,
          totalBytesText,
          ...(totalCostText ? { totalCostText } : {}),
          ...(hasUnknownEstimate ? { hasUnknownEstimate: true } : {})
        }
      })
      return
    }

    this.finishFlight(id, flight, flight.leftResolved!, flight.rightResolved!)
  }

  private async fetchFreeSide(target: DiffObjectTarget, flight: ActiveFlight): Promise<{ readonly state: DiffSideState }> {
    const connection = this.resolveLiveConnection(target)
    if (!connection) {
      return { state: { target, status: 'error', text: '', error: `${target.serverLabel} is disconnected.` } }
    }
    const effective = this.rebindTarget(target, connection)
    // Fail-closed BigQuery billing guard: never call `executeScriptDdl` from `fetchFreeSide` for any BigQuery target.
    if (isBigQueryTarget(effective)) {
      if (isBigQueryFreeMetadataKind(effective.ref.kind)) {
        return { state: await this.fetchBigQueryFreeMetadata(effective, flight) }
      }
      return { state: { target: effective, status: 'error', text: '', error: `BigQuery DDL for ${effective.displayName} requires cost confirmation before scripting.` } }
    }
    // SQL Server scriptable objects: read DDL via `scripting.script` (SMO/catalog, no cloud billing).
    return { state: await this.executeScriptDdl(effective, flight) }
  }

  private async fetchBigQueryFreeMetadata(target: DiffObjectTarget, flight: ActiveFlight): Promise<DiffSideState> {
    const bigQueryProperties = this.o.api.bigQueryProperties
    const { kind, project, dataset, name } = target.ref
    if (!bigQueryProperties || !isBigQueryPropertyKind(kind) || !project || !dataset || !name) {
      return { target, status: 'error', text: '', error: `BigQuery metadata lookup is unavailable for ${target.displayName}.` }
    }
    const requestId = this.newId()
    flight.explorerRequestIds.add(requestId)
    try {
      const resp = await settled(bigQueryProperties({
        connectionId: target.connectionId,
        requestId,
        kind: kind as BigQueryDetailKind,
        project,
        dataset,
        name
      }))
      if (flight.abort.signal.aborted) return { target, status: 'idle', text: '' }
      if (!resp.ok) {
        const notFound = resp.code === 'NOT_FOUND' || /\bnot found\b/i.test(resp.error)
        return { target, status: notFound ? 'notFound' : 'error', text: '', error: resp.error }
      }
      const definition = resp.value.definition
      if (definition === undefined) {
        return {
          target,
          status: 'error',
          text: '',
          source: 'bigQueryProperties',
          error: `BigQuery returned no SQL definition for ${bigQueryPath(project, dataset, name)}.`
        }
      }
      const text = kind === 'bqRoutine'
        ? formatBigQueryRoutineDefinition(resp.value.routine, definition)
        : definition
      return {
        target,
        status: 'ready',
        text,
        source: 'bigQueryProperties',
        truncated: !!(resp.value.definitionCut || resp.value.definitionTruncated)
      }
    } finally {
      flight.explorerRequestIds.delete(requestId)
    }
  }

  private async prepareBilledBigQuery(
    side: 'left' | 'right',
    target: DiffObjectTarget,
    flight: ActiveFlight
  ): Promise<{ readonly billed: BilledDdlItem } | { readonly state: DiffSideState }> {
    const connection = this.resolveLiveConnection(target)
    if (!connection) {
      return { state: { target, status: 'error', text: '', error: `${target.serverLabel} is disconnected.` } }
    }
    const effective = this.rebindTarget(target, connection)
    const options = this.o.scriptingOptions?.getSnapshot().options ?? defaultScriptingOptions
    const requestId = this.newId()
    flight.scriptRequestIds.add(requestId)
    try {
      const resp = await settled(this.o.api.scriptObjects({
        connectionId: effective.connectionId,
        requestId,
        targets: [effective.ref],
        verb: 'create',
        options,
        estimateOnly: true
      }))
      if (flight.abort.signal.aborted) return { state: { target: effective, status: 'idle', text: '' } }
      if (!resp.ok) {
        const notFound = resp.code === 'NOT_FOUND' || /\bnot found\b/i.test(resp.error)
        return { state: { target: effective, status: notFound ? 'notFound' : 'error', text: '', error: resp.error } }
      }
      if (resp.value.error) {
        const notFound = resp.value.error.code === 'NOT_FOUND'
        return { state: { target: effective, status: notFound ? 'notFound' : 'error', text: '', error: resp.value.error.message } }
      }
      const summary = formatEstimateSummary(resp.value.estimate)
      const cap = this.o.maximumBytesBilledFor?.(effective.connectionId)
      return {
        billed: {
          side,
          target: effective,
          ...resp.value.estimate ? { estimate: resp.value.estimate } : {},
          ...summary,
          ...cap !== undefined ? { maximumBytesBilled: cap } : {}
        }
      }
    } finally {
      flight.scriptRequestIds.delete(requestId)
    }
  }

  private async executeScriptDdl(target: DiffObjectTarget, flight: ActiveFlight, maximumBytesBilled?: number): Promise<DiffSideState> {
    const connection = this.resolveLiveConnection(target)
    if (!connection) {
      return { target, status: 'error', text: '', error: `${target.serverLabel} is disconnected.` }
    }
    const effective = this.rebindTarget(target, connection)
    const options = this.o.scriptingOptions?.getSnapshot().options ?? defaultScriptingOptions
    const requestId = this.newId()
    flight.scriptRequestIds.add(requestId)
    try {
      const resp = await settled(this.o.api.scriptObjects({
        connectionId: effective.connectionId,
        requestId,
        targets: [effective.ref],
        verb: 'create',
        options,
        ...maximumBytesBilled !== undefined ? { maximumBytesBilled } : {}
      }))
      if (flight.abort.signal.aborted) return { target: effective, status: 'idle', text: '' }
      if (!resp.ok) {
        const notFound = resp.code === 'NOT_FOUND' || /\bnot found\b/i.test(resp.error)
        return { target: effective, status: notFound ? 'notFound' : 'error', text: '', error: resp.error }
      }
      if (resp.value.error) {
        const notFound = resp.value.error.code === 'NOT_FOUND'
        return { target: effective, status: notFound ? 'notFound' : 'error', text: '', error: resp.value.error.message }
      }
      if (resp.value.text === undefined) {
        return { target: effective, status: 'error', text: '', error: `No DDL script was returned for ${effective.displayName}.` }
      }
      return {
        target: effective,
        status: 'ready',
        text: resp.value.text,
        source: 'script',
        ...(resp.value.warnings.length ? { warnings: resp.value.warnings } : {})
      }
    } finally {
      flight.scriptRequestIds.delete(requestId)
    }
  }

  private finishFlight(id: string, flight: ActiveFlight, left: DiffSideState, right: DiffSideState): void {
    const view = this.view(id)
    if (!view || !this.isFlightActive(id, flight)) return
    this.flights.delete(id)

    const leftOk = left.status === 'ready' || left.status === 'notFound'
    const rightOk = right.status === 'ready' || right.status === 'notFound'
    const bothMissing = left.status === 'notFound' && right.status === 'notFound'
    const anyReady = left.status === 'ready' || right.status === 'ready'

    if (!anyReady || bothMissing) {
      const messages = [left.error && `Left (${left.target.serverLabel}): ${left.error}`, right.error && `Right (${right.target.serverLabel}): ${right.error}`].filter(Boolean)
      const combined = messages.join('\n') || 'Could not script either object for comparison.'
      if (flight.mode === 'refresh' && view.status === 'ready') {
        this.setView(id, { ...view, refreshing: false, costConfirmation: undefined })
        this.o.notifications?.notify({ severity: 'error', message: `Refresh failed: ${combined}` })
      } else {
        this.setView(id, { ...view, left, right, status: 'error', refreshing: false, costConfirmation: undefined, error: combined, version: view.version + 1 })
      }
      return
    }

    // One side succeeded and the other had a hard error: keep showing the diff with a toast warning about the failed side.
    if (!leftOk || !rightOk) {
      const failed = !leftOk ? left : right
      this.o.notifications?.notify({ severity: 'warning', message: `Could not script ${failed.target.displayName} on ${failed.target.serverLabel}: ${failed.error ?? 'Unknown error'}` })
    }

    this.setView(id, {
      ...view,
      left,
      right,
      status: 'ready',
      refreshing: false,
      costConfirmation: undefined,
      error: undefined,
      version: view.version + 1
    })
  }

  private isFlightActive(id: string, flight: ActiveFlight): boolean {
    return !this.disposed && !flight.abort.signal.aborted && this.flights.get(id) === flight && !!this.view(id)
  }

  private stopFlight(id: string): void {
    const flight = this.flights.get(id)
    if (!flight) return
    this.flights.delete(id)
    flight.abort.abort()
    if (flight.scriptRequestIds.size > 0) {
      void this.o.api.cancelScripting?.([...flight.scriptRequestIds]).catch(() => {})
    }
    if (flight.explorerRequestIds.size > 0) {
      void this.o.api.explorerCancel?.([...flight.explorerRequestIds]).catch(() => {})
    }
  }

  private setView(id: string, view: ObjectDiffView): void {
    if (this.disposed) return
    this.publish({ views: { ...this.getSnapshot().views, [id]: view } })
  }
}

