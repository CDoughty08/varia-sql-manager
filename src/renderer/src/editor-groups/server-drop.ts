// Dragging a server or database from Object Explorer onto a query (its tab or its editor) moves the query there, through
// the same path as Query › Change Connection…; dropping on a tab strip's empty space opens a new query on it. A drag of a
// server that is part of Object Explorer's multi-selection carries the whole selection: on a single-server query it
// replaces the query's server with the set (Shift keeps the server and adds them), making it a multi-server query; on a
// tab strip it opens a new multi-server query. On multi-server and Cross-Engine tabs, drops add targets (or update a
// target's database/dataset) while enforcing engine and Cross-Engine dialect pane compatibility. docs/connections-explorer.md
// describes the behaviour.
import type { ProviderId } from '../../../shared/providers'
import { isQueryDocument, type MultiDocumentTarget, type QueryDocument } from '../documents'
import { isBigQueryConnection, isLiveConnection } from '../services/connection-availability'
import type { ConnectionService } from '../services/connections'
import type { DocumentService } from '../services/documents'
import type { QueryService } from '../services/queries'
import type { TargetService } from '../services/targets'
import type { ResultsService } from '../results/ResultsService'
import { SnapshotStore } from '../core/store'

export const maxMultiTargets = 32

/** The drag type a server or database row carries while it can retarget a query. Its data is empty: the drag lives here. */
export const explorerTargetDragType = 'application/x-varia-explorer-target'

/** One server a drag carries. */
export interface ServerDragMember {
  readonly connectionId: string
  /** The server's display name. */
  readonly server: string
  readonly database?: string
}
/** The server (and, for a database row, the database) being dragged. */
export interface ServerDrag {
  readonly connectionId: string
  readonly database?: string
  /** What the card and the flying chip show: the server's display name, the database's, or the selection's count. */
  readonly label: string
  readonly server: string
  /** Two or more servers when the dragged server is part of Object Explorer's multi-selection, the dragged one first. */
  readonly members?: readonly ServerDragMember[]
}
/** The servers a drag carries: its selection, or the one dragged. */
export const dragMembers = (drag: ServerDrag): readonly ServerDragMember[] => drag.members && drag.members.length > 1
  ? drag.members
  : [{ connectionId: drag.connectionId, server: drag.server, ...drag.database ? { database: drag.database } : {} }]

/** What dropping the drag on a document would do. */
export type DropVerdict =
  | { readonly accept: true; readonly action: 'move' | 'database' | 'addTarget' | 'updateTargetDatabase' | 'replace' | 'upgrade' }
  | { readonly accept: false; readonly reason: 'notQuery' | 'running' | 'same' | 'disconnected' | 'busy' | 'wrongEngine' | 'wrongDialectPane' | 'targetLimit' }

export interface DropRect { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
export type DropPlace = 'tab' | 'strip' | 'editor'
export interface DropHover {
  readonly place: DropPlace
  /** The document under the pointer; none over a tab strip's empty space. */
  readonly tabId?: string
  /** In Cross-Engine Split mode, which dialect pane the pointer is over (`sqlserver` or `bigquery`). */
  readonly dialect?: ProviderId
  readonly verdict: DropVerdict
  /** Ctrl (⌥ on macOS) over the editor: the editor's own drop inserts the name instead. */
  readonly insert: boolean
  /** Shift: a single-server query keeps its server and takes the dragged ones beside it (or replaces it with them). */
  readonly shift?: boolean
  /** The tab, strip or editor, in viewport pixels. */
  readonly rect: DropRect
  /** Owning window ID (`'main'` or popout UUID), so only the hovered window renders the overlay. */
  readonly windowId?: string
  /** Document of the editor area window being hovered, so only that window renders the overlay. */
  readonly ownerDocument?: Document
}
/**
 * A drop on a query: the chip flies from `from` into its tab at once; once the query has moved (`arrived`, after any
 * transaction prompt), the tab plays its swap. A cancelled or failed move drops the landing.
 */
export interface DropLanding { readonly seq: number; readonly tabId: string; readonly from: DropRect; readonly label: string; readonly connectionId: string; readonly arrived: boolean; readonly windowId?: string }
export interface ServerDropSnapshot {
  readonly drag?: ServerDrag
  readonly hover?: DropHover
  readonly landing?: DropLanding
}

type Documents = Pick<DocumentService, 'get' | 'activate' | 'newQuery' | 'getSnapshot'> & Partial<Pick<DocumentService, 'setMultiTargets' | 'openMultiQuery'>>
export interface ServerDropOptions {
  readonly documents: Documents
  readonly queries: Pick<QueryService, 'isRunning'> & Partial<Pick<QueryService, 'forget'>>
  readonly targets: Pick<TargetService, 'changeConnection' | 'changeDatabase'> & Partial<Pick<TargetService, 'targetForConnection' | 'toMultiServer'>>
  readonly connections: Pick<ConnectionService, 'get'>
  readonly results?: Pick<ResultsService, 'release' | 'addMessage' | 'getSnapshot'>
  /** Says which dropped servers were skipped (already targeted, or over the 32-server limit). */
  readonly notify?: (message: string) => void
}

// One object per verdict, so a hover that did not change publishes nothing while the pointer moves.
export const verdicts = Object.freeze({
  move: Object.freeze({ accept: true, action: 'move' }),
  database: Object.freeze({ accept: true, action: 'database' }),
  addTarget: Object.freeze({ accept: true, action: 'addTarget' }),
  updateTargetDatabase: Object.freeze({ accept: true, action: 'updateTargetDatabase' }),
  replace: Object.freeze({ accept: true, action: 'replace' }),
  upgrade: Object.freeze({ accept: true, action: 'upgrade' }),
  notQuery: Object.freeze({ accept: false, reason: 'notQuery' }),
  running: Object.freeze({ accept: false, reason: 'running' }),
  same: Object.freeze({ accept: false, reason: 'same' }),
  disconnected: Object.freeze({ accept: false, reason: 'disconnected' }),
  busy: Object.freeze({ accept: false, reason: 'busy' }),
  wrongEngine: Object.freeze({ accept: false, reason: 'wrongEngine' }),
  wrongDialectPane: Object.freeze({ accept: false, reason: 'wrongDialectPane' }),
  targetLimit: Object.freeze({ accept: false, reason: 'targetLimit' })
} satisfies Record<string, DropVerdict>)

export interface DropContext {
  readonly dragProvider?: ProviderId
  readonly dragTargetId?: string
  readonly dropDialect?: ProviderId
  /** Shift is held: a single-server query keeps its server and adds the dragged ones. */
  readonly shift?: boolean
  /** A connection's durable target, so a detached multi-server target is matched by identity. */
  readonly targetIdOf?: (connectionId: string) => string | undefined
  /** The database a new target starts on when the drag names none: the connection's own. */
  readonly databaseOf?: (connectionId: string) => string | undefined
}

/** A server a drop brings to a multi-server query: `database` only when the drag named one (a database row). */
export interface IncomingTarget {
  readonly connectionId: string
  readonly targetId?: string
  readonly provider: ProviderId
  readonly database?: string
  /** Where a new target starts when `database` is absent. */
  readonly defaultDatabase: string
  readonly server?: string
}
/** What merging dropped servers into a target list does. Connection IDs, in the order they were dropped. */
export interface TargetMerge {
  readonly targets: readonly MultiDocumentTarget[]
  /** New targets, and unchecked or detached targets enabled again. */
  readonly added: readonly string[]
  /** Already targeted ones whose database the drag changed. */
  readonly updated: readonly string[]
  /** Already targeted, unchanged. */
  readonly duplicate: readonly string[]
  /** Left out: the query would pass `max` enabled targets. */
  readonly overLimit: readonly string[]
}
/**
 * Merges dropped servers into a multi-server query's targets: a server it already has (by connection, or by durable target
 * for a detached one) is enabled again or takes the dragged database, never added twice; unchecked targets make room
 * before a new one is refused at `max`.
 */
export function mergeTargets(existing: readonly MultiDocumentTarget[], incoming: readonly IncomingTarget[], max = maxMultiTargets): TargetMerge {
  const next = [...existing]
  const added: string[] = [], updated: string[] = [], duplicate: string[] = [], overLimit: string[] = []
  const enabled = () => next.filter(target => target.enabled).length
  for (const item of incoming) {
    const index = next.findIndex(target => target.connectionId === item.connectionId || (!!item.targetId && target.targetId === item.targetId))
    const identity = item.targetId ? { targetId: item.targetId, attachWanted: true } : {}
    if (index >= 0) {
      const target = next[index]!
      if (!target.enabled || target.connectionId !== item.connectionId) {
        if (!target.enabled && enabled() >= max) { overLimit.push(item.connectionId); continue }
        next[index] = { ...target, ...identity, connectionId: item.connectionId, enabled: true, database: item.database ?? target.database }
        added.push(item.connectionId)
      } else if (item.database !== undefined && item.database !== target.database) {
        next[index] = { ...target, database: item.database }
        updated.push(item.connectionId)
      } else duplicate.push(item.connectionId)
      continue
    }
    if (enabled() >= max) { overLimit.push(item.connectionId); continue }
    while (next.length >= max) {
      const disabled = next.findIndex(target => !target.enabled)
      if (disabled < 0) break
      next.splice(disabled, 1)
    }
    if (next.length >= max) { overLimit.push(item.connectionId); continue }
    next.push({ ...identity, connectionId: item.connectionId, database: item.database ?? item.defaultDatabase, enabled: true, provider: item.provider, ...item.server ? { lastServer: item.server } : {} })
    added.push(item.connectionId)
  }
  return { targets: next, added, updated, duplicate, overLimit }
}

type DropDocument = Pick<QueryDocument, 'kind' | 'connectionId' | 'database' | 'provider' | 'multiMode' | 'multiTargets'> & Partial<Pick<QueryDocument, 'targetId'>>

/** The servers a drag brings, as targets of `provider`. */
export function incomingOf(drag: ServerDrag, provider: ProviderId, context: DropContext = {}): IncomingTarget[] {
  return dragMembers(drag).map(member => {
    const targetId = context.targetIdOf?.(member.connectionId) ?? (member.connectionId === drag.connectionId ? context.dragTargetId : undefined)
    const fallback = context.databaseOf?.(member.connectionId)
    return {
      connectionId: member.connectionId, provider, server: member.server, ...targetId ? { targetId } : {},
      ...member.database ? { database: member.database } : {},
      defaultDatabase: fallback || (provider === 'bigquery' ? '' : 'master')
    }
  })
}
/** The query's own server as a multi-server target, for a drop that keeps it (Shift). */
export function currentTarget(document: DropDocument): MultiDocumentTarget | undefined {
  if (!document.connectionId) return undefined
  return { ...document.targetId ? { targetId: document.targetId, attachWanted: true } : {}, connectionId: document.connectionId, database: document.database, enabled: true, provider: document.provider ?? 'sqlserver' }
}

/**
 * What a drop of `drag` on `document` does, and the target list it leaves for a multi-server result: refused for
 * non-queries, running queries, wrong engine/dialect pane, or when nothing would change.
 */
export function planDrop(document: DropDocument | undefined, drag: ServerDrag, state: { readonly running: boolean; readonly live: boolean; readonly busy: boolean },
  context: DropContext = {}): { readonly verdict: DropVerdict; readonly merge?: TargetMerge } {
  if (!document || !isQueryDocument(document)) return { verdict: verdicts.notQuery }
  if (!state.live) return { verdict: verdicts.disconnected }
  if (state.running) return { verdict: verdicts.running }
  if (state.busy) return { verdict: verdicts.busy }
  const dragProvider: ProviderId = context.dragProvider ?? 'sqlserver'
  const several = dragMembers(drag).length > 1
  const settle = (merge: TargetMerge, accept: DropVerdict) => ({
    verdict: merge.added.length ? accept : merge.updated.length ? verdicts.updateTargetDatabase : merge.overLimit.length ? verdicts.targetLimit : verdicts.same,
    merge
  })
  if (document.multiMode) {
    if (document.multiMode === 'same') {
      const tabProvider: ProviderId = document.provider ?? document.multiTargets?.[0]?.provider ?? 'sqlserver'
      if (dragProvider !== tabProvider) return { verdict: verdicts.wrongEngine }
    } else if (context.dropDialect && dragProvider !== context.dropDialect) {
      return { verdict: verdicts.wrongDialectPane }
    }
    return settle(mergeTargets(document.multiTargets ?? [], incomingOf(drag, dragProvider, context)), verdicts.addTarget)
  }
  const keep = context.shift ? currentTarget(document) : undefined
  if (keep) {
    if (dragProvider !== keep.provider) return { verdict: verdicts.wrongEngine }
    const merge = mergeTargets([keep], incomingOf(drag, dragProvider, context))
    // Shift with the query's own server (or its database row) does what a plain drop does.
    if (merge.added.length || several) return settle(merge, verdicts.upgrade)
  }
  if (several) {
    const merge = mergeTargets([], incomingOf(drag, dragProvider, context))
    return merge.added.length ? { verdict: verdicts.replace, merge } : { verdict: verdicts.targetLimit, merge }
  }
  if (document.connectionId === drag.connectionId) return { verdict: drag.database && drag.database !== document.database ? verdicts.database : verdicts.same }
  return { verdict: verdicts.move }
}
/** What a drop of `drag` on `document` does (planDrop's verdict). */
export function dropVerdict(document: DropDocument | undefined, drag: ServerDrag, state: { readonly running: boolean; readonly live: boolean; readonly busy: boolean }, context: DropContext = {}): DropVerdict {
  return planDrop(document, drag, state, context).verdict
}

/** The server drag in flight, what is under it, and the landing a drop plays. */
export class ServerDropService extends SnapshotStore<ServerDropSnapshot> {
  private seq = 0
  constructor(private readonly options: ServerDropOptions) { super({}) }

  start(drag: ServerDrag): void { this.publish({ drag }) }
  /** The drag ended (dropped anywhere, or cancelled); a landing already started keeps playing. */
  end(): void {
    const { landing } = this.getSnapshot()
    this.publish(landing ? { landing } : {})
  }
  get drag(): ServerDrag | undefined { return this.getSnapshot().drag }

  providerOf(connectionId: string): ProviderId {
    const connection = this.options.connections.get(connectionId)
    return connection && isBigQueryConnection(connection) ? 'bigquery' : 'sqlserver'
  }

  private targetIdOf(connectionId: string): string | undefined {
    return this.options.targets.targetForConnection?.(connectionId) ?? this.options.connections.get(connectionId)?.targetId
  }

  /** What dropping the drag on the tab does, with the target list a multi-server result gets. */
  plan(tabId: string | undefined, drag = this.drag, dropDialect?: ProviderId, shift = false): { readonly verdict: DropVerdict; readonly merge?: TargetMerge } {
    if (!drag || tabId === undefined) return { verdict: verdicts.notQuery }
    const { documents, queries, connections } = this.options
    const connection = connections.get(drag.connectionId)
    return planDrop(
      documents.get(tabId),
      drag,
      { running: queries.isRunning(tabId), live: isLiveConnection(connection), busy: documents.getSnapshot().busy },
      {
        dragProvider: this.providerOf(drag.connectionId), dragTargetId: this.targetIdOf(drag.connectionId), dropDialect, shift,
        targetIdOf: id => this.targetIdOf(id), databaseOf: id => connections.get(id)?.database
      }
    )
  }
  verdict(tabId: string | undefined, drag = this.drag, dropDialect?: ProviderId, shift = false): DropVerdict {
    return this.plan(tabId, drag, dropDialect, shift).verdict
  }
  /** Over a strip's empty space: a new query can open while the server is connected. */
  stripVerdict(drag = this.drag): DropVerdict {
    return drag && isLiveConnection(this.options.connections.get(drag.connectionId)) ? verdicts.move : verdicts.disconnected
  }

  hover(hover: DropHover | undefined): void {
    const current = this.getSnapshot()
    if (!current.drag) return
    const same = hover && current.hover && hover.place === current.hover.place && hover.tabId === current.hover.tabId && hover.dialect === current.hover.dialect
      && hover.insert === current.hover.insert && !!hover.shift === !!current.hover.shift && hover.verdict === current.hover.verdict && hover.windowId === current.hover.windowId && hover.ownerDocument === current.hover.ownerDocument && sameRect(hover.rect, current.hover.rect)
    if (same || (!hover && !current.hover)) return
    this.publish({ ...current, hover })
  }

  /**
   * Moves a single-server query (via Change Connection), turns it into a multi-server query (several servers, or Shift),
   * or additively adds/updates targets on a multi-server or Cross-Engine query tab. Returns whether the drop applied.
   */
  async moveQuery(tabId: string, from: DropRect, drag = this.drag, dropDialect?: ProviderId, windowId?: string, shift = false): Promise<boolean> {
    const { verdict, merge } = this.plan(tabId, drag, dropDialect, shift)
    this.end()
    if (!drag || !verdict.accept) return false
    const { documents, targets } = this.options
    const landing: DropLanding = { seq: ++this.seq, tabId, from, label: drag.label, connectionId: drag.connectionId, arrived: false, ...windowId ? { windowId } : {} }
    this.publish({ ...this.getSnapshot(), landing })
    const arrive = () => {
      documents.activate(tabId)
      if (this.getSnapshot().landing?.seq === landing.seq) this.publish({ ...this.getSnapshot(), landing: { ...landing, arrived: true } })
      return true
    }
    const fail = () => { this.finishLanding(landing.seq); return false }
    try {
      if (verdict.action === 'addTarget' || verdict.action === 'updateTargetDatabase') {
        const doc = documents.get(tabId)
        if (!doc?.multiMode || !merge || !documents.setMultiTargets) return fail()
        documents.setMultiTargets(tabId, merge.targets)
        this.skipped(doc.name, merge)
        return arrive()
      }
      if (verdict.action === 'replace' || verdict.action === 'upgrade') {
        const doc = documents.get(tabId)
        if (!doc || doc.multiMode || !merge || !targets.toMultiServer) return fail()
        const provider = merge.targets[0]?.provider ?? 'sqlserver'
        const from = doc.connectionId ? this.serverName(doc.connectionId) : undefined
        const results = this.options.results
        const converted = await targets.toMultiServer(tabId, merge.targets, () => {
          const had = !!results?.getSnapshot()[tabId]
          // Its single-server run (summary, results, plans) is released: the query starts afresh as a multi-server one.
          this.options.queries.forget?.(tabId)
          results?.release(tabId)
          const count = merge.targets.length, noun = provider === 'bigquery' ? count === 1 ? 'BigQuery project' : 'BigQuery projects' : count === 1 ? 'SQL Server' : 'SQL Servers'
          const ended = from ? ` Its session on ${from} ended${had ? ' and its results were closed' : ''}.` : had ? ' Its results were closed.' : ''
          results?.addMessage(tabId, `${doc.name} now targets ${count} ${noun}.${ended}`, 'info', true)
        }, true)
        if (!converted) return fail()
        this.skipped(doc.name, merge)
        return arrive()
      }
      if (verdict.action === 'move') await targets.changeConnection(tabId, drag.connectionId, true)
      const now = documents.get(tabId)
      if (!now || now.connectionId !== drag.connectionId) return fail()
      if (drag.database && now.database !== drag.database) targets.changeDatabase(tabId, drag.database)
      return arrive()
    } catch (error) {
      this.finishLanding(landing.seq)
      throw error
    }
  }
  private serverName(connectionId: string): string {
    const connection = this.options.connections.get(connectionId)
    return connection?.displayName || connection?.server || 'its server'
  }
  /** Says which dropped servers were left out, once the rest have been added. */
  private skipped(name: string, merge: TargetMerge): void {
    if (!this.options.notify || (!merge.duplicate.length && !merge.overLimit.length)) return
    const names = (ids: readonly string[]) => listNames(ids.map(id => this.serverName(id)))
    const parts = [
      merge.duplicate.length ? `${names(merge.duplicate)} ${merge.duplicate.length === 1 ? 'was' : 'were'} already targeted` : '',
      merge.overLimit.length ? `${names(merge.overLimit)} would pass the limit of ${maxMultiTargets} servers` : ''
    ].filter(Boolean)
    this.options.notify(`Added ${merge.added.length} of ${merge.added.length + merge.duplicate.length + merge.overLimit.length} servers to ${name}: ${parts.join('; ')}.`)
  }
  /** A new query on the dragged server (and database), or a multi-server query on the dragged selection, in the active group. */
  openQuery(drag = this.drag): boolean {
    this.end()
    const connection = drag && this.options.connections.get(drag.connectionId)
    if (!drag || !isLiveConnection(connection)) return false
    const members = dragMembers(drag)
    if (members.length > 1 && this.options.documents.openMultiQuery) {
      const provider = this.providerOf(drag.connectionId)
      const { targets } = mergeTargets([], incomingOf({ ...drag, members: members.filter(member => isLiveConnection(this.options.connections.get(member.connectionId))) }, provider, {
        targetIdOf: id => this.targetIdOf(id), databaseOf: id => this.options.connections.get(id)?.database
      }))
      if (targets.length) { this.options.documents.openMultiQuery({ mode: 'same', provider, targets }); return true }
    }
    this.options.documents.newQuery('', undefined, connection.id, drag.database ?? connection.database)
    return true
  }
  /** The landing finished playing (or the move did not happen). */
  finishLanding(seq: number): void {
    const current = this.getSnapshot()
    if (current.landing?.seq !== seq) return
    const { landing: _landing, ...rest } = current
    this.publish(rest)
  }
}

/** Up to three names, then how many more: `A, B, C and 2 more`. */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
}

const sameRect = (a: DropRect, b: DropRect): boolean => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
