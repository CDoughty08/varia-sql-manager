import type { ApiResult, RecoveredDocument, RecoveryEntry, SqlFile, VariaApi } from '../../../shared/contracts'
import { findMatchingLiveSqlServerTarget } from '../../../shared/connection-targets'
import { recoveryLimits, recoveryTargetOf, type MultiTargetRecoveryEntry, type RecoveryTarget } from '../../../shared/files/recovery'
import { isKeptCustomKind, keptCustomMaxChars, type RestoredDocument, type SessionQueryBinding } from '../../../shared/files/session'
import { keptAgentText } from '../../../shared/agent/kept'
import { keptDesignerText } from '../../../shared/designer/kept'
import type { SettingsValues } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable, ExternalStore } from '../core/types'
import { isCustomKind, type QueryDocument } from '../documents'
import type { ConnectionTargetService } from './connection-targets'
import type { DocumentService } from './documents'
import type { FileService } from './files'
import type { QueryService } from './queries'

type RecoveryApi = Pick<VariaApi, 'writeRecovery' | 'discardRecovery' | 'listRecovery' | 'takeRecovery'> & Partial<Pick<VariaApi, 'settleSessionDocument'>>
/** What earlier runs and pages left to recover (`hasRecoveryFiles`), and whether the Recover dialog shows them. */
export interface RecoverySnapshot { readonly entries: readonly RecoveryEntry[]; readonly open: boolean }
export interface RecoveryServiceOptions {
  readonly api: RecoveryApi
  readonly documents: DocumentService
  readonly files: Pick<FileService, 'later' | 'release' | 'exiting'>
  readonly settings: ExternalStore<{ readonly values: SettingsValues }>
  /** The server a connection is to, as the Recover dialog names it. */
  readonly server?: (connectionId: string) => string | undefined
  /** Non-secret SQL Server target registration kept alongside `targetId` for kept custom documents. */
  readonly target?: (targetId: string) => RecoveryTarget | undefined
  /** Resolves a recovered custom document's target against already-live targets (exact destination + verified account only). */
  readonly matchTarget?: (targetId: string, target: RecoveryTarget) => string | undefined
  /** Registers a recovered custom document's non-secret target offline after reopening, if not already in the workspace. */
  readonly registerTarget?: (targetId: string, target: RecoveryTarget) => void
  /** A banner warning; AutoRecover reports its first failure in a session and keeps going. */
  readonly warn: (message: string) => void
  readonly timers?: Timers
  readonly newId?: () => string
  /** A recovered BigQuery query's jobs, to re-attach to once it connects (QueryService.restoreJobs). */
  readonly restoredJobs?: (tabId: string, jobs: NonNullable<RecoveredDocument['jobs']>) => void
  /** A postponed recovery may find the tab in use. End its live session before taking the copy. */
  readonly queries?: Pick<QueryService, 'isRunning' | 'confirmSessions' | 'sessionNote'>
}
/** Shared non-secret target callbacks wiring `RecoveryService` to `ConnectionTargetService`. */
export function recoveryTargetBindings(
  connectionTargets: Pick<ConnectionTargetService, 'get' | 'getSnapshot' | 'add'>
): Pick<RecoveryServiceOptions, 'target' | 'matchTarget' | 'registerTarget'> {
  return {
    target: targetId => recoveryTargetOf(connectionTargets.get(targetId)),
    matchTarget: (targetId, target) => {
      if (connectionTargets.get(targetId)?.lifecycle.state === 'connected') return targetId
      return findMatchingLiveSqlServerTarget(connectionTargets.getSnapshot(), target)?.id
    },
    registerTarget: (targetId, target) => {
      if (connectionTargets.get(targetId)) return
      connectionTargets.add({
        id: targetId,
        options: target.options,
        details: target.details ?? { autoReconnect: 'inherit' },
        inExplorer: false,
        resumeWanted: false,
        ...target.profileId ? { profileId: target.profileId } : {},
        ...target.expectedPrincipal ? { expectedPrincipal: target.expectedPrincipal } : {}
      })
    }
  }
}
/** When a copy was saved, as the Recover dialog says it: "just now", "5 minutes ago", "yesterday", "3 days ago". */
export function savedAgo(savedAt: string, now: number = Date.now()): string {
  const time = Date.parse(savedAt)
  if (Number.isNaN(time)) return ''
  const seconds = Math.round((time - now) / 1000), format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  if (seconds > -60) return 'just now'
  if (seconds > -3600) return format.format(Math.round(seconds / 60), 'minute')
  if (seconds > -86_400) return format.format(Math.round(seconds / 3600), 'hour')
  return format.format(Math.round(seconds / 86_400), 'day')
}
/** A query's record, and the combined edit revision, engine, displayed metadata, and multi-target signature it holds (none until a write succeeded). */
interface Kept { readonly id: string; version?: number; provider?: string; jobKey?: string; name?: string; fileId?: string; eol?: 'lf' | 'crlf'; server?: string; database?: string; state?: string; targetId?: string; targetSignature?: string; multiSignature?: string }
const minuteMs = 60_000
const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }
const failed = (error: unknown) => error instanceof Error ? error.message : 'The operation failed.'
function queryBinding(tab: QueryDocument): SessionQueryBinding {
  const { provider, database, targetId, multiMode, jobKey } = tab
  if (multiMode) return {
    provider, multiMode,
    multiTargets: (tab.multiTargets ?? []).map(target => ({
      provider: target.provider, database: target.database, enabled: target.enabled,
      ...target.targetId ? { targetId: target.targetId, attachWanted: target.attachWanted ?? !!target.connectionId } : {}
    }))
  }
  return { provider, database, jobKey, ...targetId ? { targetId, attachWanted: tab.attachWanted ?? !!tab.connectionId } : {} }
}

/**
 * AutoRecover, as SSMS has it (Tools › Options › Environment › AutoRecover): every n minutes it gives main a copy of
 * each query whose text changed since its last copy and that has unsaved changes, and deletes the copy as soon as the
 * query is saved, reverted, reloaded or closed. Main keeps the copies, and offers those an earlier run or page left in
 * the Recover dialog. Calls to main run one at a time, so a copy is never deleted before the write that made it.
 */
export class RecoveryService extends SnapshotStore<RecoverySnapshot> implements Disposable {
  /** Each tab's record, by tab id. */
  private kept = new Map<string, Kept>()
  /** A clean restored tab still needs its id for the first edit. A pending copy belongs to the previous run. */
  private sessionCopies = new Map<string, { id: string; pendingRevision?: number; restored?: boolean; file?: SqlFile }>()
  private queue: Promise<void> = Promise.resolve()
  private timer: unknown
  /** The interval the timer runs at, in minutes; 0 while AutoRecover is off. */
  private interval = -1
  private warned = false
  private disposed = false
  private readonly unsubscribe: (() => void)[]
  constructor(private readonly options: RecoveryServiceOptions) {
    super({ entries: [], open: false })
    this.unsubscribe = [options.documents.subscribe(() => this.documentsChanged()), options.settings.subscribe(() => this.reschedule())]
    this.reschedule()
  }
  private get timers(): Timers { return this.options.timers ?? browserTimers }
  private values(): SettingsValues { return this.options.settings.getSnapshot().values }
  private serial(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task)
    this.queue = next.catch(() => {})
    return next
  }
  private warnOnce(message: string): void {
    if (this.warned || this.disposed) return
    this.warned = true
    this.options.warn(message)
  }

  /** Lists what earlier runs and pages left, and opens the Recover dialog when there is any: the workbench's start. */
  async start(): Promise<void> {
    if ((await this.refresh()).length && !this.disposed) this.openDialog()
  }
  /** Asks main again what there is to recover. */
  async refresh(): Promise<readonly RecoveryEntry[]> {
    let entries: readonly RecoveryEntry[]
    try { entries = unwrap(await this.options.api.listRecovery()) } catch (error) {
      this.warnOnce(`AutoRecover could not list the documents it kept: ${failed(error)}`)
      return this.getSnapshot().entries
    }
    if (!this.disposed) this.publish({ ...this.getSnapshot(), entries })
    return entries
  }
  openDialog(): void { if (!this.disposed) this.publish({ ...this.getSnapshot(), open: true }) }
  closeDialog(): void { if (!this.disposed && this.getSnapshot().open) this.publish({ ...this.getSnapshot(), open: false }) }

  copyId(tabId: string): string | undefined { return this.kept.get(tabId)?.id }
  reloadId(tabId: string): string | undefined { return this.copyId(tabId) ?? this.sessionCopies.get(tabId)?.id }
  sessionId(tabId: string): string {
    const active = this.copyId(tabId)
    const reserved = this.sessionCopies.get(tabId)
    if (reserved) return active ?? reserved.id
    const id = active ?? this.options.newId?.() ?? crypto.randomUUID()
    this.sessionCopies.set(tabId, { id })
    return id
  }
  private multiTargetsOf(document: QueryDocument): MultiTargetRecoveryEntry[] | undefined {
    if (!document.multiMode) return undefined
    return (document.multiTargets ?? []).slice(0, recoveryLimits.multiTargets).map(target => {
      const serverName = target.connectionId ? this.options.server?.(target.connectionId) ?? target.lastServer : target.lastServer
      const trimmedServer = serverName ? serverName.slice(0, recoveryLimits.serverChars) : undefined
      const dbLimit = target.provider === 'bigquery' ? recoveryLimits.datasetChars : recoveryLimits.databaseChars
      return {
        provider: target.provider,
        database: target.database.slice(0, dbLimit),
        enabled: target.enabled,
        ...trimmedServer ? { lastServer: trimmedServer } : {}
      }
    })
  }
  private multiSignatureOf(document: QueryDocument): string | undefined {
    if (!document.multiMode) return undefined
    return JSON.stringify([document.multiMode, document.multiMode === 'cross' ? document.crossView ?? 'split' : undefined, this.multiTargetsOf(document)])
  }
  /** A disk session reserves its id even before a copy exists. A reload pin already owns its verified copy. */
  resumeSession(tabId: string, id: string, state?: RestoredDocument['recoveryState']): void {
    this.sessionCopies.set(tabId, { id, restored: true, file: this.options.documents.get(tabId)?.file,
      ...state === 'pending' ? { pendingRevision: this.options.documents.editRevision(tabId) } : {} })
    if (!state || state === 'current') this.resume(tabId, id)
  }
  /** Future edits replace the owned copy and closing removes it. */
  resume(tabId: string, id: string, matchedMetadata = false): void {
    const document = this.options.documents.get(tabId), model = this.options.documents.getModel(tabId)
    // A kept custom document's copy, or one resumed after a reload whose metadata main did not verify, is refreshed at the next interval.
    if (!matchedMetadata || isKeptCustomKind(document?.kind)) { this.kept.set(tabId, { id }); return }
    const provider = document && !document.kind ? document.provider : undefined
    const bigQuery = provider === 'bigquery'
    const server = !document?.multiMode ? (document?.connectionId ? this.options.server?.(document.connectionId) : document?.lastServer)?.slice(0, recoveryLimits.serverChars) : undefined
    const database = server && document?.database ? document.database.slice(0, bigQuery ? recoveryLimits.datasetChars : recoveryLimits.databaseChars) : undefined
    const multiSignature = document && !document.kind ? this.multiSignatureOf(document) : undefined
    this.kept.set(tabId, {
      id, version: this.options.documents.editRevision(tabId), provider, jobKey: !document?.multiMode && bigQuery ? document?.jobKey : undefined,
      name: document?.name.slice(0, recoveryLimits.nameChars), fileId: document?.file?.id, eol: model ? (model.getEOL() === '\r\n' ? 'crlf' : 'lf') : undefined,
      server, database, multiSignature, targetId: document?.targetId
    })
  }

  /**
   * Gives main a copy of every query with unsaved changes whose text changed since its last copy (the timer's work, and
   * the smoke tests' `__variaRecovery.flush()`). A failure is reported once a session; the rest are still written.
   */
  flush(): Promise<void> {
    return this.serial(async () => {
      if (!this.values()['environment.autoRecover.enabled']) return
      for (const { id } of this.options.documents.getSnapshot().documents) {
        // A confirmed exit has handled every query; main deletes this page's copies as the window closes.
        if (this.disposed || this.options.files.exiting) return
        await this.keep(id)
      }
    })
  }
  private async keep(tabId: string): Promise<void> {
    const { documents } = this.options, document = documents.get(tabId), model = documents.getModel(tabId)
    if (!document?.dirty) return
    const version = documents.editRevision(tabId), current = this.kept.get(tabId)
    // Never replace an undecided copy with the older session. Edits after dismissing the dialog get their own copy.
    const pending = this.sessionCopies.get(tabId)?.pendingRevision
    if (pending === version) return
    if (isKeptCustomKind(document.kind)) return this.keepCustomDocument(tabId, pending !== undefined)
    if (!model || isCustomKind(document.kind)) return
    const provider = !document.kind ? document.provider : undefined
    const bigQuery = provider === 'bigquery'
    const jobKey = !document.multiMode && bigQuery ? document.jobKey : undefined
    const name = document.name.slice(0, recoveryLimits.nameChars), fileId = document.file?.id, eol: 'lf' | 'crlf' = model.getEOL() === '\r\n' ? 'crlf' : 'lf'
    const rawServer = !document.multiMode ? (document.connectionId ? this.options.server?.(document.connectionId) : document.lastServer) : undefined
    const targetId = !document.kind && !document.multiMode && (document.connectionId || document.attachWanted) ? document.targetId : undefined
    const server = rawServer ? rawServer.slice(0, recoveryLimits.serverChars) : undefined
    const database = server && document.database ? document.database.slice(0, bigQuery ? recoveryLimits.datasetChars : recoveryLimits.databaseChars) : undefined
    const multiTargets = !document.kind ? this.multiTargetsOf(document) : undefined
    const multiSignature = !document.kind ? this.multiSignatureOf(document) : undefined
    if (current?.version === version && current.provider === provider && current.jobKey === jobKey
      && current.name === name && current.fileId === fileId && current.eol === eol && current.server === server && current.database === database
      && current.targetId === targetId && current.multiSignature === multiSignature) return
    // Kept before the write, so a save or close meanwhile deletes the copy after it is written.
    const kept: Kept = current ?? { id: pending === undefined ? this.sessionId(tabId) : this.options.newId?.() ?? crypto.randomUUID() }
    this.kept.set(tabId, kept)
    const text = documents.getText(tabId)
    try {
      unwrap(await this.options.api.writeRecovery({
        id: kept.id, name, kind: !document.kind || isCustomKind(document.kind) ? 'sql' : document.kind, ...fileId ? { fileId } : {},
        eol, ...server ? { server } : {}, ...database ? { database } : {},
        ...targetId ? { targetId } : {},
        ...bigQuery ? { provider: 'bigquery' as const, ...jobKey ? { jobKey } : {} } : {},
        ...document.multiMode ? { multiMode: document.multiMode, multiTargets: multiTargets ?? [], ...document.multiMode === 'cross' ? { crossView: document.crossView ?? 'split' } : {} } : {},
        text
      }))
      kept.version = version
      kept.provider = provider
      kept.jobKey = jobKey
      kept.targetId = targetId
      kept.name = name
      kept.fileId = fileId
      kept.eol = eol
      kept.server = server
      kept.database = database
      kept.multiSignature = multiSignature
    } catch (error) { this.warnOnce(`AutoRecover could not save ${document.name}: ${failed(error)}`) }
  }
  /** A kept custom document (SQL Server Agent document or Table Designer) with unsaved changes: its state (no secrets) and connection target, when either changed. */
  private async keepCustomDocument(tabId: string, pending: boolean): Promise<void> {
    const { documents } = this.options, document = documents.get(tabId)
    const state = documents.keepCustom(tabId)
    // A document with no durable target could never connect again once recovered, so it is not copied.
    if (!document || !isKeptCustomKind(document.kind) || state === undefined || state.length > keptCustomMaxChars(document.kind) || !document.targetId) return
    const current = this.kept.get(tabId), targetId = document.targetId
    const target = this.options.target?.(targetId)
    const targetSignature = target ? JSON.stringify(target) : undefined
    const name = document.name.slice(0, recoveryLimits.nameChars)
    const rawServer = document.connectionId ? this.options.server?.(document.connectionId) : undefined
    const server = rawServer ? rawServer.slice(0, recoveryLimits.serverChars) : undefined
    const database = document.database ? document.database.slice(0, recoveryLimits.databaseChars) : undefined
    if (current?.state === state && current.targetId === targetId && current.targetSignature === targetSignature && current.name === name && current.server === server && current.database === database) return
    const kept: Kept = current ?? { id: pending ? this.options.newId?.() ?? crypto.randomUUID() : this.sessionId(tabId) }
    this.kept.set(tabId, kept)
    try {
      unwrap(await this.options.api.writeRecovery({
        id: kept.id, name, kind: document.kind, eol: 'lf', ...server ? { server } : {},
        ...database ? { database } : {}, ...targetId ? { targetId } : {}, ...target ? { target } : {}, text: state
      }))
      kept.state = state
      kept.targetId = targetId
      kept.targetSignature = targetSignature
      kept.name = name
      kept.server = server
      kept.database = database
    } catch (error) { this.warnOnce(`AutoRecover could not save ${document.name}: ${failed(error)}`) }
  }
  /** A query that has no unsaved changes any more, or closed, needs no copy. */
  private documentsChanged(): void {
    if (this.disposed) return
    for (const [tabId, copy] of this.sessionCopies) {
      const tab = this.options.documents.get(tabId)
      if (!tab) this.sessionCopies.delete(tabId)
      if (!copy.restored || this.options.files.exiting || !this.options.api.settleSessionDocument) continue
      // A successful Save, Save As or Reload installs a new registration object, even when
      // edits made during the write mean the tab stays dirty. A canceled save installs nothing.
      if (tab && isKeptCustomKind(tab.kind)) {
        // A clean designer or Agent draft has no file to reopen. Retire its previous dirty snapshot once.
        if (tab.dirty) continue
        copy.restored = false
      } else if (tab && (!tab.file || tab.file === copy.file)) continue
      copy.file = tab?.file
      void this.options.api.settleSessionDocument({
        recoveryId: copy.id, ...tab?.file ? { fileId: tab.file.id } : {},
        ...tab?.file && !tab.kind ? { query: queryBinding(tab) } : {}
      })
        .then(unwrap).catch(() => this.warnOnce('The previous session could not be updated. After a crash, an older tab may reopen.'))
    }
    const ids: string[] = []
    for (const [tabId, kept] of this.kept) {
      if (this.options.documents.get(tabId)?.dirty) continue
      this.kept.delete(tabId)
      ids.push(kept.id)
    }
    if (ids.length) void this.remove(ids)
  }
  private remove(ids: readonly string[]): Promise<void> {
    return this.serial(async () => {
      try {
        for (let at = 0; at < ids.length; at += recoveryLimits.discardIds) unwrap(await this.options.api.discardRecovery(ids.slice(at, at + recoveryLimits.discardIds)))
      } catch (error) { this.warnOnce(`AutoRecover could not delete a copy it no longer needs: ${failed(error)}`) }
    })
  }
  /** Follows Options: a new interval starts from now; turning AutoRecover off stops it and deletes this page's copies. */
  private reschedule(): void {
    const values = this.values(), interval = values['environment.autoRecover.enabled'] ? values['environment.autoRecover.intervalMinutes'] : 0
    if (this.disposed || interval === this.interval) return
    this.interval = interval
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined
    if (interval) { this.arm(); return }
    const ids = [...this.kept.values()].map(kept => kept.id)
    this.kept.clear()
    if (ids.length) void this.remove(ids)
  }
  private arm(): void {
    const interval = this.interval
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined
      // The next save is counted from the end of this one, at whatever interval Options then says.
      void this.flush().finally(() => { if (!this.disposed && this.timer === undefined && this.interval === interval && interval) this.arm() })
    }, interval * minuteMs)
  }

  private async prepareQuery(id: string): Promise<boolean> {
    const { queries, documents } = this.options
    if (queries?.isRunning(id)) throw new Error('Wait for the query to finish before recovering this tab.')
    if (!documents.get(id)?.connectionId) return true
    const plan = await queries?.confirmSessions('disconnectQuery', [id])
    if (!plan) return false
    const note = await documents.endSession(id, plan.get(id))
    if (note) queries?.sessionNote(id, note)
    return true
  }

  /**
   * Recover Selected: opens each kept query as an unsaved query with its target hints, its line ending, and its original
   * file when that still exists, as a file task. The copy stays until the query is saved or closed. A copy that cannot be
   * taken is reported; the others still open.
   */
  async recover(ids: readonly string[]): Promise<void> {
    await this.options.files.later(async () => {
      const problems: string[] = [], files: SqlFile[] = []
      try {
        for (const id of ids) {
          if (this.disposed) return
          // Already open (a second Recover Selected that waited for the first): one record, one tab.
          if ([...this.kept.values()].some(kept => kept.id === id)) continue
          const linked = [...this.sessionCopies].find(([, copy]) => copy.pendingRevision !== undefined && copy.id === id)
          let taken
          try {
            if (linked && isKeptCustomKind(this.options.documents.get(linked[0])?.kind)) {
              const [tabId, copy] = linked
              const refusal = this.options.documents.closeRefusal(tabId)
              if (refusal) throw new Error(refusal)
              if (this.options.documents.editRevision(tabId) !== copy.pendingRevision)
                throw new Error('The open draft has changed. Save or close it before recovering the earlier copy.')
            }
            if (linked && !this.options.documents.get(linked[0])?.kind && !await this.prepareQuery(linked[0])) continue
            taken = unwrap(await this.options.api.takeRecovery(id))
          } catch (error) { problems.push(failed(error)); continue }
          if (taken.file) files.push(taken.file)
          // A kept custom document's copy reopens through its own service, on the target it was kept with.
          if (isKeptCustomKind(taken.kind)) {
            const text = taken.kind === 'tableDesigner' ? keptDesignerText : keptAgentText
            const targetId = taken.targetId && taken.target ? this.options.matchTarget?.(taken.targetId, taken.target) ?? taken.targetId : taken.targetId
            // Recheck after the asynchronous read. Never overwrite a draft edited while it was in flight.
            const replaceId = linked && this.options.documents.get(linked[0])?.kind === taken.kind
              && this.options.documents.editRevision(linked[0]) === linked[1].pendingRevision
              && !this.options.documents.closeRefusal(linked[0]) ? linked[0] : undefined
            let reopened
            try { reopened = this.options.documents.reopenKept(taken.kind, {
              name: taken.name, state: taken.text, database: taken.database, targetId, replaceId
            }) } catch { problems.push(text.unreadable(taken.name)); continue }
            if (taken.targetId && taken.target && targetId === taken.targetId) this.options.registerTarget?.(taken.targetId, taken.target)
            if (linked) this.sessionCopies.delete(linked[0])
            this.resumeSession(reopened.id, id, 'current')
            continue
          }
          if (linked) {
            const [tabId, copy] = linked
            if (this.options.documents.recoverText(tabId, taken)) {
              delete copy.pendingRevision
              const previous = this.kept.get(tabId)
              this.resume(tabId, id)
              if (previous && previous.id !== id) void this.remove([previous.id])
              if (taken.jobs?.length) this.options.restoredJobs?.(tabId, taken.jobs)
              continue
            }
            this.sessionCopies.delete(tabId)
          }
          const multi = taken.multiMode ? { multiMode: taken.multiMode, multiTargets: taken.multiTargets ?? [], ...taken.crossView ? { crossView: taken.crossView } : {} } : undefined
          const file = taken.file && !this.options.documents.getSnapshot().documents.some(doc => doc.file?.id === taken.file?.id) ? taken.file : undefined
          const document = this.options.documents.restore(taken.name, taken.text, taken.kind, taken.eol, file, taken.provider, taken.jobKey, multi)
          if (taken.kind === 'sql' && !multi && taken.server) this.options.documents.update(document.id, {
            lastServer: taken.server, database: taken.database ?? document.database
          })
          this.resume(document.id, id, true)
          if (taken.jobs?.length) this.options.restoredJobs?.(document.id, taken.jobs)
        }
      } finally { await this.options.files.release(files) }
      if (problems.length) throw new Error(problems.join(' '))
    })
    await this.refresh()
  }
  /** Discard Selected: deletes the copies for good. */
  async discard(ids: readonly string[]): Promise<void> {
    await this.serial(async () => {
      for (let at = 0; at < ids.length; at += recoveryLimits.discardIds) {
        const batch = ids.slice(at, at + recoveryLimits.discardIds)
        unwrap(await this.options.api.discardRecovery(batch))
        for (const [tabId, copy] of this.sessionCopies) {
          if (!batch.includes(copy.id)) continue
          delete copy.pendingRevision
          const newer = this.kept.get(tabId)
          if (!newer || newer.id === copy.id) continue
          // The previous session still names this id. Put the deferred edits back under it before removing
          // their temporary copy, so another crash cannot separate the newer text from its file again.
          this.kept.delete(tabId)
          await this.keep(tabId)
          const replacement = this.kept.get(tabId)
          if (!replacement || (replacement.version === undefined && replacement.state === undefined)) this.kept.set(tabId, newer)
          else unwrap(await this.options.api.discardRecovery([newer.id]))
        }
      }
    })
    await this.refresh()
  }

  dispose(): void {
    // First, before the documents go: a page that unloads (a reload, a crash's reload) leaves its copies to be offered.
    this.disposed = true
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer)
    this.timer = undefined
    this.unsubscribe.forEach(unsubscribe => unsubscribe())
    this.clearListeners()
  }
}
