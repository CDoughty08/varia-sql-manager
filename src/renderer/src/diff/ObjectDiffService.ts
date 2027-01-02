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
import { connectionLabels } from '../connection-labels'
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
  readonly stale?: boolean
  readonly error?: string
  readonly warnings?: readonly string[]
}

export type ObjectDiffStatus = 'loading' | 'ready' | 'cancelled' | 'error'

export interface ObjectDiffView {
  readonly id: string
  readonly left: DiffSideState
  readonly right: DiffSideState
  readonly status: ObjectDiffStatus
  /** True while a refresh is in flight over already-loaded DDL. */
  readonly refreshing: boolean
  readonly sideBySide: boolean
  readonly ignoreWhitespace: boolean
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
  /** BigQuery's shared cost prompts before billed CREATE DDL runs (`BigQueryCostService.beforeScript`). */
  readonly billedGate?: (
    connectionId: string,
    estimate: BigQueryDryRunResult,
    signal: AbortSignal
  ) => Promise<{ readonly run: boolean; readonly maximumBytesBilled?: number }>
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

async function settled<T>(promise: Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  try { return await promise }
  catch (error) { return { ok: false, error: error instanceof Error && error.message ? error.message : 'The request failed.' } }
}

interface BilledEstimate {
  readonly initialSide: 'left' | 'right'
  readonly target: DiffObjectTarget
  readonly estimate: BigQueryDryRunResult
}

interface ActiveFlight {
  readonly token: number
  readonly mode: 'initial' | 'refresh'
  readonly abort: AbortController
  leftConnectionId?: string
  rightConnectionId?: string
  readonly scriptRequestIds: Set<string>
  readonly explorerRequestIds: Set<string>
  /** Toggled whenever `swapSides` runs while this flight is active so in-flight side results map to the swapped slot. */
  swapped: boolean
}

/**
 * Powers QOL-14 (1-Click Object / Schema Diff Across Servers):
 * - Fast Quick-Picker defaulting to same-name objects on other connected servers/databases via IndexLookup (`language.lookup`)
 *   and Search Objects (`explorer.search`), while supporting searching any scriptable object.
 * - BigQuery cost protection: free `bigquery.properties` for views/mviews/routines, and free `estimateOnly` dry run
 *   plus Varia's shared `BigQueryCostService` prompts (`billedGate`) before executing billed BigQuery table DDL queries.
 * - Owns `objectDiff` custom documents: Swap Sides, Open Left/Right in Query, Ignore Whitespace, Inline,
 *   Refresh, Copy Unified Diff, and clean request cancellation on tab close or dispose.
 */
export class ObjectDiffService extends SnapshotStore<ObjectDiffSnapshot> implements CustomDocumentProvider, Disposable {
  readonly kind = 'objectDiff' as const
  readonly inSaveAll = false
  readonly saves = false
  private readonly timers: Timers
  private readonly newId: () => string
  private readonly registration: Disposable
  private readonly connectionSubscription: () => void
  private readonly flights = new Map<string, ActiveFlight>()
  private nextFlightToken = 0
  private disposed = false

  constructor(private readonly o: ObjectDiffServiceOptions) {
    super({ views: {} })
    this.timers = o.timers ?? browserTimers
    this.newId = o.newId ?? (() => crypto.randomUUID())
    this.registration = o.documents.registerProvider(this)
    this.connectionSubscription = o.connections.subscribe(() => {
      try { this.connectionsChanged() } catch (error) { onUnexpectedError(error) }
    })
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
    const labels = connectionLabels(this.o.connections.getSnapshot())
    const leftKey = diffTargetKey(left)
    const found = new Map<string, DiffObjectTarget>()
    let unindexedServers = 0

    const add = (candidate: DiffObjectTarget | undefined) => {
      if (!candidate) return
      const key = diffTargetKey(candidate)
      if (key === leftKey || found.has(key)) return
      found.set(key, { ...candidate, serverLabel: labels.get(candidate.connectionId)?.shortLabel ?? candidate.serverLabel })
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
    const labels = connectionLabels(this.o.connections.getSnapshot())
    const leftKey = diffTargetKey(left)
    const found = new Map<string, DiffObjectTarget>()
    const add = (candidate: DiffObjectTarget | undefined) => {
      if (!candidate) return
      const key = diffTargetKey(candidate)
      if (key === leftKey || found.has(key)) return
      found.set(key, { ...candidate, serverLabel: labels.get(candidate.connectionId)?.shortLabel ?? candidate.serverLabel })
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
    const initial = connection ? diffTargetFromNode(sourceNode, connection) : undefined
    const left = initial && connection ? this.rebindTarget(initial, connection) : undefined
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

  /** The server and database a tab takes from its left side. A disconnected side keeps its database, but no dead connection. */
  private documentContextFor(target: DiffObjectTarget): { readonly connectionId: string | undefined; readonly targetId: string | undefined; readonly database: string } {
    const live = this.resolveLiveConnection(target)
    const { ref } = target
    let database: string
    if (target.provider === 'bigquery') {
      // Only a dataset of the billing project can be a default dataset, and never an anonymous one.
      const connection = live ?? this.o.connections.get(target.connectionId) ?? (target.targetId ? this.o.connections.get(target.targetId) : undefined)
      database = connection && ref.project === connection.server && ref.dataset && !ref.dataset.startsWith('_') ? ref.dataset : ''
    } else database = (ref.kind === 'database' ? ref.name : ref.database) ?? ''
    return { connectionId: live?.id, targetId: live?.targetId ?? target.targetId, database }
  }

  /** Opens an Object Diff tab for `left` and `right` and begins loading their DDL (respecting BigQuery billing guards). */
  openDiff(left: DiffObjectTarget, right: DiffObjectTarget): string {
    const title = tabTitleFor(left, right)
    const { connectionId, targetId, database } = this.documentContextFor(left)
    const document = this.o.documents.openCustom('objectDiff', title, connectionId, database)
    // A page of a disconnected server still names it, so New Query never moves to another one.
    if (!connectionId && targetId) this.o.documents.update(document.id, { targetId })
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

  /** Rebind each SQL side independently, including one reconnected through its original target. */
  databaseRenamed(connections: ReadonlySet<string>, database: string, newName: string): void {
    const move = (side: DiffSideState): DiffSideState => {
      const { target } = side
      if (isBigQueryTarget(target) || !connections.has(this.resolveLiveConnection(target)?.id ?? target.connectionId)) return side
      const isDatabase = target.ref.kind === 'database'
      if ((isDatabase ? target.ref.name : target.ref.database) !== database) return side
      const ref = isDatabase ? { ...target.ref, name: newName } : { ...target.ref, database: newName }
      return { ...side, target: { ...target, ref, database: displayText(newName), displayName: qualifiedObjectName(ref) } }
    }
    for (const view of Object.values(this.getSnapshot().views)) {
      const { id } = view
      const left = move(view.left), right = move(view.right)
      if (left === view.left && right === view.right) continue
      this.stopFlight(id)
      this.setView(id, {
        ...view, left, right, version: view.version + 1, refreshing: false,
        status: view.status === 'loading' ? 'cancelled' : view.status
      })
      if (this.o.documents.get(id)) {
        this.o.documents.update(id, { name: tabTitleFor(left.target, right.target), ...this.documentContextFor(left.target) })
      }
      // A SQL rename must never request another billed script from a BigQuery counterpart.
      if (!isBigQueryTarget(left.target) && !isBigQueryTarget(right.target)) void this.refresh(id)
    }
  }

  /** Re-scripts both sides (still routing billed BigQuery table DDL through `billedGate`). */
  async refresh(id: string): Promise<void> {
    const view = this.view(id)
    if (this.disposed || !view) return
    const hasLoadedContent = view.status === 'ready'
    await this.loadBoth(id, hasLoadedContent ? 'refresh' : 'initial')
  }

  /** Swaps the left and right sides and updates the tab title and document context. */
  swapSides(id: string): void {
    const view = this.view(id)
    if (!view) return
    const nextLeft = view.right
    const nextRight = view.left
    const flight = this.flights.get(id)
    if (flight) {
      flight.swapped = !flight.swapped
    }
    this.setView(id, {
      ...view,
      left: nextLeft,
      right: nextRight,
      version: view.version + 1
    })
    if (this.o.documents.get(id)) {
      const { connectionId, targetId, database } = this.documentContextFor(nextLeft.target)
      try { this.o.documents.update(id, { name: tabTitleFor(nextLeft.target, nextRight.target), connectionId, targetId, database }) } catch (error) { onUnexpectedError(error) }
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

  /** Computes the unified diff for `id` (respecting `ignoreWhitespace`). Returns `undefined` while either side is in `error`. */
  computeDiff(id: string): DiffResult | undefined {
    const view = this.view(id)
    if (!view || view.left.status === 'error' || view.right.status === 'error') return undefined
    return buildUnifiedDiff(view.left.text, view.right.text, {
      leftLabel: sideHeaderLabel(view.left.target),
      rightLabel: sideHeaderLabel(view.right.target),
      ignoreWhitespace: view.ignoreWhitespace
    })
  }

  /** Copies the unified diff for `id` to the clipboard. */
  async copyDiff(id: string): Promise<boolean> {
    const view = this.view(id)
    if (!view) return false
    if (view.status !== 'ready' || view.left.status === 'error' || view.right.status === 'error') {
      this.o.notifications?.notify({ severity: 'warning', message: 'Cannot copy diff while one side failed to load.' })
      return false
    }
    let diff: DiffResult | undefined
    try {
      diff = this.computeDiff(id)
    } catch (error) {
      onUnexpectedError(error)
      const detail = error instanceof Error && error.message ? error.message : 'Unexpected diff failure.'
      this.o.notifications?.notify({ severity: 'error', message: `Could not compute diff: ${detail}` })
      return false
    }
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
    this.connectionSubscription()
    this.registration.dispose()
    this.clearListeners()
  }

  /** Aborts any active flight (including open `billedGate` prompts) whose live connection disconnects. */
  private connectionsChanged(): void {
    if (this.disposed || this.flights.size === 0) return
    for (const [id, flight] of [...this.flights.entries()]) {
      const lostSides = new Set<'left' | 'right'>()
      if (flight.leftConnectionId && !this.o.connections.isLive(flight.leftConnectionId)) {
        lostSides.add(this.mapFlightSide(flight, 'left'))
      }
      if (flight.rightConnectionId && !this.o.connections.isLive(flight.rightConnectionId)) {
        lostSides.add(this.mapFlightSide(flight, 'right'))
      }
      if (lostSides.size === 0) continue
      this.stopFlight(id)
      const view = this.view(id)
      if (!view) continue
      const leftLost = lostSides.has('left')
      const rightLost = lostSides.has('right')
      const disconnectedSide = leftLost ? view.left : view.right
      const message = `${disconnectedSide.target.serverLabel} was disconnected before scripting finished.`
      if (flight.mode === 'refresh' && view.status === 'ready') {
        this.setView(id, {
          ...view,
          left: leftLost && view.left.status === 'ready' ? { ...view.left, stale: true, error: message } : view.left,
          right: rightLost && view.right.status === 'ready' ? { ...view.right, stale: true, error: message } : view.right,
          refreshing: false
        })
        this.o.notifications?.notify({ severity: 'error', message: `Refresh failed: ${message}` })
      } else {
        this.setView(id, {
          ...view,
          status: 'error',
          refreshing: false,
          error: message,
          left: leftLost ? { ...view.left, status: 'error', error: message } : (view.left.status === 'loading' ? { ...view.left, status: 'idle' } : view.left),
          right: rightLost ? { ...view.right, status: 'error', error: message } : (view.right.status === 'loading' ? { ...view.right, status: 'idle' } : view.right),
          version: view.version + 1
        })
      }
    }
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
    const serverLabel = connectionLabels(this.o.connections.getSnapshot()).get(connection.id)?.shortLabel ?? serverLabelOf(connection)
    if (connection.id === target.connectionId && serverLabel === target.serverLabel) return target
    return {
      ...target,
      connectionId: connection.id,
      serverLabel,
      ...(connection.environment ? { environment: connection.environment } : {})
    }
  }

  private mapFlightSide(flight: ActiveFlight, initialSide: 'left' | 'right'): 'left' | 'right' {
    return flight.swapped ? (initialSide === 'left' ? 'right' : 'left') : initialSide
  }

  /** Strips non-schema noise (`USE [db]` and timestamped SMO headers) so identical objects compare cleanly across databases and servers. */
  private diffScriptingOptions(): ScriptingOptions {
    const base = this.o.scriptingOptions?.getSnapshot().options ?? defaultScriptingOptions
    return { ...base, scriptUseDatabase: false, includeHeaders: false }
  }

  private recordFlightConnection(flight: ActiveFlight, initialSide: 'left' | 'right', connectionId: string): void {
    if (initialSide === 'left') flight.leftConnectionId = connectionId
    else flight.rightConnectionId = connectionId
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
      error: mode === 'initial' ? undefined : current.error,
      left: mode === 'initial' ? { ...current.left, status: 'loading', error: undefined, stale: undefined } : current.left,
      right: mode === 'initial' ? { ...current.right, status: 'loading', error: undefined, stale: undefined } : current.right
    })

    // Fail-closed BigQuery billing guard: any BigQuery target not explicitly covered by free metadata runs estimateOnly + billedGate.
    const leftNeedsBilled = isBigQueryTarget(current.left.target) && !isBigQueryFreeMetadataKind(current.left.target.ref.kind)
    const rightNeedsBilled = isBigQueryTarget(current.right.target) && !isBigQueryFreeMetadataKind(current.right.target.ref.kind)

    const [leftPlan, rightPlan] = await Promise.all([
      leftNeedsBilled ? this.prepareBilledBigQuery('left', current.left.target, flight) : this.fetchFreeSide('left', current.left.target, flight),
      rightNeedsBilled ? this.prepareBilledBigQuery('right', current.right.target, flight) : this.fetchFreeSide('right', current.right.target, flight)
    ])

    if (!this.isFlightActive(id, flight)) return

    let initialLeft: DiffSideState | undefined
    let initialRight: DiffSideState | undefined
    const billedItems: BilledEstimate[] = []
    if ('billed' in leftPlan) billedItems.push(leftPlan.billed)
    else initialLeft = leftPlan.state
    if ('billed' in rightPlan) billedItems.push(rightPlan.billed)
    else initialRight = rightPlan.state

    // Skip BigQuery cost prompts and billed execution if the paired side already resolved to a hard error.
    const pairedSideErrored = initialLeft?.status === 'error' || initialRight?.status === 'error'
    if (billedItems.length > 0 && pairedSideErrored) {
      for (const item of billedItems) {
        const skipped: DiffSideState = { target: item.target, status: 'idle', text: '' }
        if (item.initialSide === 'left') initialLeft = skipped
        else initialRight = skipped
      }
    } else if (billedItems.length > 0) {
      const gate = this.o.billedGate
      if (!gate) {
        for (const item of billedItems) {
          const err: DiffSideState = { target: item.target, status: 'error', text: '', error: `BigQuery cost confirmation is unavailable for ${item.target.displayName}.` }
          if (item.initialSide === 'left') initialLeft = err
          else initialRight = err
        }
      } else {
        const ordered = [...billedItems].sort((a, b) => {
          const sideA = this.mapFlightSide(flight, a.initialSide)
          const sideB = this.mapFlightSide(flight, b.initialSide)
          return (sideA === 'left' ? 0 : 1) - (sideB === 'left' ? 0 : 1)
        })
        const approved: Array<{ readonly item: BilledEstimate; readonly maximumBytesBilled?: number }> = []
        for (const item of ordered) {
          let answer: { readonly run: boolean; readonly maximumBytesBilled?: number }
          try {
            answer = await gate(item.target.connectionId, item.estimate, flight.abort.signal)
          } catch {
            answer = { run: false }
          }
          if (!this.isFlightActive(id, flight)) return
          if (!answer.run) {
            this.cancelFlightAfterDecline(id, flight, initialLeft, initialRight)
            return
          }
          approved.push({
            item,
            ...(answer.maximumBytesBilled !== undefined ? { maximumBytesBilled: answer.maximumBytesBilled } : {})
          })
        }
        const billedResults = await Promise.all(approved.map(async ({ item, maximumBytesBilled }) => ({
          initialSide: item.initialSide,
          state: await this.executeScriptDdl(item.initialSide, item.target, flight, maximumBytesBilled)
        })))
        if (!this.isFlightActive(id, flight)) return
        for (const entry of billedResults) {
          if (entry.initialSide === 'left') initialLeft = entry.state
          else initialRight = entry.state
        }
      }
    }

    const finalLeft = flight.swapped ? initialRight! : initialLeft!
    const finalRight = flight.swapped ? initialLeft! : initialRight!
    this.finishFlight(id, flight, finalLeft, finalRight)
  }

  private cancelFlightAfterDecline(
    id: string,
    flight: ActiveFlight,
    initialLeft: DiffSideState | undefined,
    initialRight: DiffSideState | undefined
  ): void {
    const view = this.view(id)
    if (!view || !this.isFlightActive(id, flight)) return
    this.flights.delete(id)
    flight.abort.abort()
    if (flight.mode === 'refresh' && view.status === 'ready') {
      this.setView(id, { ...view, refreshing: false })
      this.o.notifications?.notify({ severity: 'info', message: 'Refresh canceled — no BigQuery bytes were billed.' })
      return
    }
    const leftCandidate = flight.swapped ? initialRight : initialLeft
    const rightCandidate = flight.swapped ? initialLeft : initialRight
    this.setView(id, {
      ...view,
      status: 'cancelled',
      refreshing: false,
      left: leftCandidate ?? (view.left.status === 'loading' ? { ...view.left, status: 'idle' } : view.left),
      right: rightCandidate ?? (view.right.status === 'loading' ? { ...view.right, status: 'idle' } : view.right)
    })
  }

  private async fetchFreeSide(initialSide: 'left' | 'right', target: DiffObjectTarget, flight: ActiveFlight): Promise<{ readonly state: DiffSideState }> {
    const connection = this.resolveLiveConnection(target)
    if (!connection) {
      return { state: { target, status: 'error', text: '', error: `${target.serverLabel} is disconnected.` } }
    }
    const effective = this.rebindTarget(target, connection)
    this.recordFlightConnection(flight, initialSide, effective.connectionId)
    // Fail-closed BigQuery billing guard: never call `executeScriptDdl` from `fetchFreeSide` for any BigQuery target.
    if (isBigQueryTarget(effective)) {
      if (isBigQueryFreeMetadataKind(effective.ref.kind)) {
        return { state: await this.fetchBigQueryFreeMetadata(effective, flight) }
      }
      return { state: { target: effective, status: 'error', text: '', error: `BigQuery DDL for ${effective.displayName} requires cost confirmation before scripting.` } }
    }
    // SQL Server scriptable objects: read DDL via `scripting.script` (SMO/catalog, no cloud billing).
    return { state: await this.executeScriptDdl(initialSide, effective, flight) }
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
    initialSide: 'left' | 'right',
    target: DiffObjectTarget,
    flight: ActiveFlight
  ): Promise<{ readonly billed: BilledEstimate } | { readonly state: DiffSideState }> {
    const connection = this.resolveLiveConnection(target)
    if (!connection) {
      return { state: { target, status: 'error', text: '', error: `${target.serverLabel} is disconnected.` } }
    }
    const effective = this.rebindTarget(target, connection)
    this.recordFlightConnection(flight, initialSide, effective.connectionId)
    if (!this.o.billedGate) {
      return { state: { target: effective, status: 'error', text: '', error: `BigQuery cost confirmation is unavailable for ${effective.displayName}.` } }
    }
    const options = this.diffScriptingOptions()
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
      const estimate: BigQueryDryRunResult = resp.value.estimate ?? { bytesProcessed: 0, incomplete: 'unknown' }
      return {
        billed: {
          initialSide,
          target: effective,
          estimate
        }
      }
    } finally {
      flight.scriptRequestIds.delete(requestId)
    }
  }

  private async executeScriptDdl(initialSide: 'left' | 'right', target: DiffObjectTarget, flight: ActiveFlight, maximumBytesBilled?: number): Promise<DiffSideState> {
    const connection = this.resolveLiveConnection(target)
    if (!connection) {
      return { target, status: 'error', text: '', error: `${target.serverLabel} is disconnected.` }
    }
    const effective = this.rebindTarget(target, connection)
    this.recordFlightConnection(flight, initialSide, effective.connectionId)
    const options = this.diffScriptingOptions()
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

    const isRefresh = flight.mode === 'refresh' && view.status === 'ready'
    const leftOk = left.status === 'ready' || left.status === 'notFound'
    const rightOk = right.status === 'ready' || right.status === 'notFound'
    const bothMissing = left.status === 'notFound' && right.status === 'notFound'
    const anyReady = left.status === 'ready' || right.status === 'ready'

    if (!anyReady || bothMissing) {
      const messages = [left.error && `Left (${left.target.serverLabel}): ${left.error}`, right.error && `Right (${right.target.serverLabel}): ${right.error}`].filter(Boolean)
      const combined = messages.join('\n') || 'Could not script either object for comparison.'
      if (isRefresh) {
        const staleOnRefresh = (prev: DiffSideState, fresh: DiffSideState): DiffSideState => {
          if (prev.status !== 'ready') return prev
          if (fresh.status === 'error') return { ...prev, stale: true, error: fresh.error }
          if (fresh.status === 'notFound') return { ...prev, stale: true, error: fresh.error ?? 'Object no longer exists on this target.' }
          return prev
        }
        this.setView(id, {
          ...view,
          left: staleOnRefresh(view.left, left),
          right: staleOnRefresh(view.right, right),
          refreshing: false
        })
        this.o.notifications?.notify({ severity: 'error', message: `Refresh failed: ${combined}` })
      } else {
        this.setView(id, { ...view, left, right, status: 'error', refreshing: false, error: combined, version: view.version + 1 })
      }
      return
    }

    // On refresh, preserve the previous loaded DDL for any side that errored and mark it stale rather than wiping it.
    const nextLeft = isRefresh && left.status === 'error' && view.left.status === 'ready'
      ? { ...view.left, stale: true, error: left.error }
      : left
    const nextRight = isRefresh && right.status === 'error' && view.right.status === 'ready'
      ? { ...view.right, stale: true, error: right.error }
      : right

    if (!leftOk || !rightOk) {
      const failed = !leftOk ? left : right
      const retained = isRefresh && ((!leftOk && view.left.status === 'ready') || (!rightOk && view.right.status === 'ready'))
      this.o.notifications?.notify({
        severity: 'warning',
        message: retained
          ? `Could not refresh ${failed.target.displayName} on ${failed.target.serverLabel} (showing previous definition): ${failed.error ?? 'Unknown error'}`
          : `Could not script ${failed.target.displayName} on ${failed.target.serverLabel}: ${failed.error ?? 'Unknown error'}`
      })
    }

    // Surface scripting warnings (such as missing VIEW DEFINITION permissions) so gaps are never silent.
    for (const side of [left, right]) {
      if (side.status === 'ready' && side.warnings && side.warnings.length > 0) {
        this.o.notifications?.notify({
          severity: 'warning',
          message: `Scripted ${side.target.displayName} (${side.target.serverLabel}) with a warning: ${side.warnings[0]}`
        })
      }
    }

    this.setView(id, {
      ...view,
      left: nextLeft,
      right: nextRight,
      status: 'ready',
      refreshing: false,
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

