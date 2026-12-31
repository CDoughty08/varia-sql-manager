import type { ApiResult, DocumentKind, OpenFileKind, OpenedFiles, OpenSqlFile, OpenSsisLaunchFile, SqlFile, VariaApi } from '../../../shared/contracts'
import { lineEndingLabel } from '../../../shared/files/encoding'
import { parseCrossEngineSql } from '../../../shared/multi-query'
import type { ProviderId } from '../../../shared/providers'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { documentInfo, type QueryDocument } from '../documents'
import { DocumentService } from './documents'
import type { QueryService } from './queries'
import type { UnsavedDocument } from './unsaved-review'
import { requireKeptPins, type KeptSession, type KeptSessionCache } from './session'
import { quitStoppingNotes, sessionCloseNoteText, type SessionCloseNote } from '../../../shared/sessions'

type FileApi = Pick<VariaApi, 'openSqlFiles' | 'saveSqlFile' | 'releaseSqlFile' | 'confirmClose' | 'closeWindow' | 'closeWindowCancelled'> & Partial<Pick<VariaApi, 'keepJobsAtQuit'>>
  & Partial<Pick<VariaApi, 'openRecentFile' | 'checkSqlFiles' | 'reloadSqlFile' | 'keepSqlFile' | 'confirmReload' | 'keepSession'>>
/** A dirty SSIS Studio document tracked outside Monaco's query tabs (for window close / solution close guards). */
export interface SsisDirtyDocument {
  readonly id: string
  readonly name: string
  readonly revision: number
  readonly projectId?: string
  readonly packageId?: string
  /** Relative to the solution. The same shared file can be open through more than one script. */
  readonly scriptFile?: { readonly path: string; readonly shared: boolean }
  /** The connection manager the edits are for, by its listed id. One inside a package belongs to that package's file. */
  readonly connection?: { readonly id: string; readonly packageId?: string }
}
export interface SsisDirtyCloseGuard {
  /** Dirty SSIS Studio documents to confirm before the window closes. */
  dirtyDocuments(): readonly SsisDirtyDocument[]
  /** Saves a dirty SSIS document; returns false if the user cancelled or the save failed. */
  saveDocument(id: string): Promise<boolean>
  /** Current edit revision of a dirty SSIS document, or undefined if it is no longer dirty/open. */
  documentRevision(id: string): number | undefined
  /**
   * Called when a close stops: `id` is the document whose question was canceled, if one was, and `answered` are those the
   * user had already let go with Don't Save. An open editor among them comes forward, and the others get their focus back.
   */
  cancelClose?(id: string | undefined, answered?: readonly string[]): void
  /** Called before asking about a dirty SSIS document: its editor commits a field still being typed in, so that is not taken for a later edit. */
  prepareClose?(id: string): void
  /** Called once Don't Save is answered for a dirty SSIS document, while later questions can still stop the close. What its editor was applying stops there; ends when that has. */
  leaveDocument?(id: string): Promise<void>
  /** Waits for the shared scripts that are still being linked or wait for that, as a close would cut their requests off. Tells whether there were any: they can leave new changes to ask about. */
  whenLinked?(): Promise<boolean>
}
export interface FileServiceOptions {
  /** Tools › Options › Environment › Documents › Reload modified files unless there are unsaved changes. */
  readonly autoReload?: () => boolean
  /** Hot exit (Restore open queries on startup): the tabs a close keeps instead of asking, or undefined while it is off. */
  /** What hot exit keeps. `final` is false for the close's first look, before its prompts can still cancel it. */
  readonly hotExit?: (final?: boolean, cache?: KeptSessionCache) => KeptSession | undefined
  /** Asks once about several unsaved documents a command closes: the ids to save (the rest close without saving), or undefined for Cancel. */
  readonly reviewUnsaved?: (documents: readonly UnsavedDocument[]) => Promise<ReadonlySet<string> | undefined>
  /** Dirty SSIS Studio documents that must be confirmed or saved before the window closes. */
  readonly ssisDirty?: SsisDirtyCloseGuard
  /** SSIS Studio files (.sln, .slnx, .dtproj, .dtsx, .ispac) received via drag-and-drop, CLI, or OS open-file. */
  readonly onSsisLaunchFiles?: (files: readonly OpenSsisLaunchFile[]) => Promise<void> | void
  /** Optional format-on-save hook invoked before saving an already-saved SQL query file (returns undefined when inactive to preserve synchronous save dispatch; may return a rollback callback invoked if save is cancelled). */
  readonly beforeSave?: (id: string) => Promise<(() => void) | void> | undefined
}
/** The file banner: an error, or a warning that changes nothing (a file whose line endings were mixed). */
export interface FileSnapshot { readonly error: string; readonly kind: 'error' | 'warning' }
/** A complete dirty-file review. It closes nothing and is only valid while every reviewed document stays unchanged. */
export interface PreparedQueryClose { readonly documents: readonly { readonly document: QueryDocument; readonly revision: number }[] }
/** What the question about several unsaved documents settled for one of them, at the revision it had then. */
interface ReviewedClose { readonly decision: 'save' | 'discard'; readonly revision: number }
const unwrap = <T>(result: ApiResult<T>): T => { if (!result.ok) throw new Error(result.error); return result.value }
/** What a document keeps of an opened file: everything but its text and line endings, which the model holds. */
export const registeredFile = ({ id, name, path, encoding, codePage, readOnly }: OpenSqlFile | SqlFile): SqlFile => ({ id, name, path, encoding, ...codePage ? { codePage } : {}, readOnly })
/** Queries Close All or Disconnect All Queries left as they were: `running` ones, of which `unsent` are still in their
 *  checks or prompts, so nothing of them was sent. */
export const stillBusy = (running: number, unsent: number, stayed: 'open' | 'connected'): string => {
  const sent = running - unsent
  return [sent ? sent === 1 ? `1 query is still running and stayed ${stayed}.` : `${sent} queries are still running and stayed ${stayed}.` : '',
    unsent ? unsent === 1 ? `1 query is being checked or waits for your answer and stayed ${stayed}.` : `${unsent} queries are being checked or wait for your answer and stayed ${stayed}.` : ''].filter(Boolean).join(' ')
}
/** Queries that were running when the prompt opened, and finished since with a transaction: they were not asked about,
 *  so they stay (`open` or `connected`) rather than have it rolled back without asking. */
export const unfinished = (count: number, stayed: 'open' | 'connected'): string => !count ? ''
  : count === 1 ? `1 query finished with an open transaction while this ran and stayed ${stayed}; run it again to be asked about it.`
    : `${count} queries finished with open transactions while this ran and stayed ${stayed}; run it again to be asked about them.`

export class FileService extends SnapshotStore<FileSnapshot> implements Disposable {
  private disposed = false
  private readonly waiters = new Set<() => void>()
  private closing: Promise<void> | undefined
  private restoring: Promise<void> | undefined
  private checking: Promise<void> | undefined
  /** True once the exit flow has confirmed all documents and asked main to close the window. */
  exiting = false
  /** Also covers the wait for accepted reconnects or another document task before close can take the lock. */
  get windowClosing(): boolean { return !!this.closing || this.exiting }
  /** Only closing and reloading need a complete SSIS session. SQL file tasks can run as soon as their tabs reopen. */
  get pendingSessionRestore(): Promise<void> | undefined { return this.restoring }
  deferSessionCapture(until: Promise<void>): void {
    this.restoring = until.catch(error => {
      this.reportError(error instanceof Error ? error.message : 'The session restore could not be confirmed.')
    }).finally(() => { this.restoring = undefined })
  }
  constructor(private documents: DocumentService, private queries: Pick<QueryService, 'isRunning' | 'mayHaveTransaction' | 'confirmSessions'> & Partial<Pick<QueryService, 'sessionNote' | 'holdsJob' | 'isGated' | 'restoredCancelsSettled'>>, private api: FileApi, private readonly options: FileServiceOptions = {}) {
    super({ error: '', kind: 'error' })
  }
  canRun(): boolean { return !this.disposed && !this.documents.getSnapshot().busy }
  /** Save for the tab a command targets (a tab's menu names it), else the active one; never for a document with nothing to save. */
  canSave(id = this.documents.getSnapshot().activeId): boolean { return this.canClose(id) && this.documents.savable(id) }
  /** A query still executing can close too: main asks to cancel it first. */
  canClose(id = this.documents.getSnapshot().activeId): boolean { return this.canRun() && !!this.documents.get(id) }
  reportError(error: string, kind: FileSnapshot['kind'] = 'error'): void {
    const current = this.getSnapshot()
    if (!this.disposed && (error !== current.error || kind !== current.kind)) this.publish({ error, kind })
  }
  /** Save All: a document task, and some document it saves has unsaved changes. */
  canSaveAll(): boolean { return this.canRun() && this.documents.getSnapshot().documents.some(document => this.documents.hasUnsavedEdits(document.id) && this.documents.inSaveAll(document.id)) }
  clearError(): void { this.reportError('') }
  /** Resolves once no file task runs, or on disposal. */
  private idle(): Promise<void> {
    return new Promise(resolve => {
      const done = () => { unsubscribe(); this.waiters.delete(done); resolve() }
      const unsubscribe = this.documents.subscribe(() => { if (!this.documents.getSnapshot().busy) done() })
      this.waiters.add(done)
    })
  }
  private async perform(action: () => Promise<void>): Promise<void> {
    if (!this.canRun()) return
    this.clearError()
    try { await this.documents.runTask(action) }
    catch (error) { this.reportError(error instanceof Error ? error.message : 'The file operation failed.') }
  }
  /** A new query holding `sql` on the active query's connection, or on `connectionId` (`null` for disconnected) and `database`. */
  newFile(connectionId?: string | null, database?: string, sql = '', provider?: ProviderId): boolean {
    if (!this.canRun()) return false
    this.clearError()
    this.documents.newQuery(sql, undefined, connectionId, database, false, provider)
    return true
  }
  private async releaseUnclaimed(files: readonly SqlFile[]): Promise<void> {
    const owned = new Set(this.documents.getSnapshot().documents.map(document => document.file?.id))
    for (const id of new Set(files.map(file => file.id))) if (!owned.has(id)) unwrap(await this.api.releaseSqlFile(id))
  }
  /**
   * Opens files main read into tabs, on `target`'s connection and database (the query active when the open began): a
   * file already open activates its tab, and ids no tab claims are released. What could not be opened is reported, and
   * mixed line endings get a notice. Tells `onOpened`, also when something else could not be opened, whether a document
   * was opened or activated and no SSIS file took the user to SSIS Studio.
   */
  private async openFiles({ files, errors, ssisFiles }: OpenedFiles, target: QueryDocument | undefined, onOpened: (opened: boolean) => void): Promise<void> {
    const mixed: string[] = []
    let opened = false, openedSsis = false
    try {
      try {
        if (this.disposed) return
        for (const file of files) {
          // Main gives a file one id, however its path was spelled or linked.
          const existing = this.documents.getSnapshot().documents.find(document => document.file?.id === file.id)
          if (existing) { this.documents.activate(existing.id); opened = true; continue }
          if (file.kind === 'sqlplan' || file.kind === 'xdl') this.documents.openText({ name: file.name, text: file.content, kind: file.kind, file: registeredFile(file), eol: file.eol })
          else if (parseCrossEngineSql(file.content).ok) {
            // Canonical -- #Dialect file: auto-activate Cross-Engine Split without inheriting the active single-server tab's target/connection.
            this.documents.openMultiQuery({
              mode: 'cross', targets: [], name: file.name, sql: file.content, crossView: 'split', unsaved: false, file: registeredFile(file), eol: file.eol
            })
          } else {
            const provider = this.documents.inheritedProvider(target)
            this.documents.create(file.name, file.content, this.documents.inheritedDatabase(target, target?.connectionId, provider), target?.connectionId, false, registeredFile(file), file.eol, provider)
          }
          opened = true
          if (file.mixedEol) mixed.push(`Line endings in ${file.name} were mixed; it will be saved with ${lineEndingLabel(file.eol)} line endings.`)
        }
      } finally { await this.releaseUnclaimed(files) }
      const allErrors = [...errors]
      if (!this.disposed && ssisFiles?.length) {
        if (this.options.onSsisLaunchFiles) {
          try { await this.options.onSsisLaunchFiles(ssisFiles); openedSsis = true }
          catch (error) { allErrors.push(error instanceof Error ? error.message : 'Could not open SSIS file.') }
        } else {
          allErrors.push('SSIS Studio is unavailable in this session.')
        }
      }
      if (allErrors.length) throw new Error([...allErrors, ...mixed].join(' '))
      // Visual Studio asks; this is a notice, and the text opens with one kind of line ending, which Save writes.
      if (mixed.length) this.reportError(mixed.join(' '), 'warning')
    } finally {
      onOpened(!this.disposed && opened && !openedSsis)
    }
  }
  async open(preferredKind?: OpenFileKind): Promise<boolean> {
    const target = this.documents.active
    let opened = false
    await this.perform(async () => { await this.openFiles(unwrap(await this.api.openSqlFiles(preferredKind)), target, value => { opened = value }) })
    return opened
  }
  /** File › Recent Files: one entry, by the id main gave its path. */
  async openRecent(id: string): Promise<boolean> {
    const target = this.documents.active, openRecentFile = this.api.openRecentFile
    if (!openRecentFile) return false
    let opened = false
    await this.perform(async () => { await this.openFiles(unwrap(await openRecentFile(id)), target, value => { opened = value }) })
    return opened
  }
  /**
   * Files main opened by itself (the command line, a second instance, macOS, a drop, the macOS menu's Recent Files).
   * They arrive whenever main has read them, so behind another file task they wait their turn.
   */
  async adopt(opened: OpenedFiles): Promise<boolean> {
    let adopted = false
    await this.later(async target => { await this.openFiles(opened, target, value => { adopted = value }) })
    return adopted
  }
  /**
   * Runs `action` as a file task once no other one runs (an open or save dialog, a close prompt), with the query active
   * then; a failure goes to the file banner. AutoRecover's Recover opens its queries this way.
   */
  async later(action: (target: QueryDocument | undefined) => Promise<void>): Promise<void> {
    while (!this.disposed && this.documents.getSnapshot().busy) await this.idle()
    if (this.disposed) return
    const target = this.documents.active
    await this.perform(() => action(target))
  }
  /** Releases main's registrations of `files` that no tab holds. */
  release(files: readonly SqlFile[]): Promise<void> { return this.releaseUnclaimed(files) }
  /**
   * Visual Studio's check for files changed outside the environment, run when the window gets focus while Tools ›
   * Options says to. In tab order: a changed file asks whether to reload it (Yes to All and No to All answer for the
   * rest of this check), or reloads without asking when it has no unsaved changes and Reload modified files unless
   * there are unsaved changes is on; a deleted file's query becomes unsaved, with a notice, so Save writes it again. A
   * file not reloaded is asked about again when it next changes, and its next Save asks first (main's File changed).
   * One check runs at a time, after any other file task.
   */
  checkExternalChanges(): Promise<void> {
    if (this.checking) return this.checking
    const checking = this.checking = (async () => {
      while (!this.disposed && this.documents.getSnapshot().busy) await this.idle()
      if (this.disposed || !this.documents.getSnapshot().documents.some(document => document.file)) return
      await this.perform(() => this.reviewChanges())
    })()
    // Cleared once it is the one held: a check with nothing to do ends before it is assigned.
    void checking.finally(() => { if (this.checking === checking) this.checking = undefined })
    return checking
  }
  private async reviewChanges(): Promise<void> {
    const { checkSqlFiles, confirmReload } = this.api
    if (!checkSqlFiles || !confirmReload) return
    const changes = new Map(unwrap(await checkSqlFiles()).map(change => [change.fileId, change.change]))
    const changeOf = (document: QueryDocument | undefined) => document?.file ? changes.get(document.file.id) : undefined
    const silent = (document: QueryDocument) => !this.documents.hasUnsavedEdits(document.id) && !!this.options.autoReload?.()
    const ids = this.documents.getSnapshot().documents.filter(document => changeOf(document)).map(document => document.id)
    const deleted: string[] = [], failed: string[] = []
    let all: 'yes' | 'no' | undefined
    for (const [index, id] of ids.entries()) {
      const document = this.documents.get(id), change = changeOf(document)
      if (this.disposed) return
      if (!document?.file || !change) continue
      if (change === 'deleted') {
        this.documents.markUnsaved(id)
        deleted.push(`${document.name} was deleted or moved outside Varia SQL Manager. Save it to keep it.`)
        continue
      }
      // Main has moved every reported file's stamp, so a file left out here is not reported again: one that fails is
      // reported and the rest are still asked about.
      try {
        const fileId = document.file.id
        const ask = async (dirty: boolean) => {
          // Once Yes to All answers for the rest, a question asked again about an edit has no "All" buttons to undo it.
          const later = !all && ids.slice(index + 1).map(other => this.documents.get(other)).some(other => !!other && changeOf(other) === 'modified' && !silent(other))
          const answer = unwrap(await confirmReload({ fileId, dirty, more: later }))
          if (answer === 'yesToAll') all = 'yes'
          if (answer === 'noToAll') all = 'no'
          return answer === 'yes' || answer === 'yesToAll'
        }
        if (!(silent(document) || all === 'yes' || (!all && await ask(this.documents.hasUnsavedEdits(id))))) continue
        // The read is awaited: an edit made meanwhile was covered by no answer (and a silent reload is only for a clean
        // query), so the text read replaces it only once File changed asks again and the user says so. A large file's
        // fill still appending is not an edit, and an edit undone back to the saved text loses nothing.
        const revision = this.documents.editRevision(id), read = await this.readAgain(id)
        if (!read || this.disposed || !this.documents.get(id)) continue
        // Main took the read as the file's new baseline: unless the text read goes in, the one before is put back (even
        // when the question fails), so the next Save asks first.
        let apply = this.documents.editRevision(id) === revision || !this.documents.hasUnsavedEdits(id)
        try { if (!apply) apply = await ask(true) }
        finally { if (!apply) unwrap(await this.api.keepSqlFile?.(fileId) ?? { ok: true, value: undefined }) }
        if (apply) this.applyReload(id, read)
      } catch (error) { failed.push(`${document.name} was not reloaded: ${error instanceof Error ? error.message : 'The file could not be read.'}`) }
    }
    if (failed.length) throw new Error([...failed, ...deleted].join(' '))
    if (deleted.length) this.reportError(deleted.join(' '), 'warning')
  }
  /** Reads the query's file again, for `applyReload`. */
  private async readAgain(id: string): Promise<OpenSqlFile | undefined> {
    const file = this.documents.get(id)?.file, reloadSqlFile = this.api.reloadSqlFile
    if (!file || !reloadSqlFile) return undefined
    return unwrap(await reloadSqlFile(file.id))
  }
  /** Puts a file read again into its query while the query still holds that file: one undoable edit that leaves it clean. */
  private applyReload(id: string, opened: OpenSqlFile): void {
    if (this.disposed || this.documents.get(id)?.file?.id !== opened.id) return
    this.documents.reload(id, opened.content, opened.eol, registeredFile(opened))
  }
  /** Returns a `beforeSave` promise only for already-saved files on plain Save (never untitled first saves or Save As), preserving zero microtask latency when skipped. */
  private beforeSavePromise(id: string, saveAs = false): Promise<(() => void) | void> | undefined {
    if (saveAs || !this.documents.get(id)?.file) return undefined
    return this.options.beforeSave?.(id)
  }
  /** Runs `beforeSave` before `documents.save` and invokes any returned rollback if a file-backed save prompt is cancelled (`false`). */
  private async saveWithBeforeSave(id: string, saveAs = false): Promise<boolean> {
    const pending = this.beforeSavePromise(id, saveAs)
    const rollback = pending ? await pending : undefined
    const saved = await this.documents.save(id, saveAs)
    if (!saved && typeof rollback === 'function' && !this.disposed) rollback()
    return saved
  }
  async save(id = this.documents.getSnapshot().activeId, saveAs = false): Promise<void> {
    if (!this.canSave(id)) return
    // A table designer's save is DDL that can wait on locks: it must not hold the document task, which would block every
    // other file operation until it ends. Its provider allows one save at a time and reports its own failures.
    if (this.documents.isCustom(id)) {
      this.clearError()
      try { await this.documents.save(id, saveAs) } catch (error) { this.reportError(error instanceof Error ? error.message : 'The save failed.') }
      return
    }
    await this.perform(async () => {
      await this.saveWithBeforeSave(id, saveAs)
    })
  }
  /**
   * File › Save All: the queries with unsaved changes, in tab order, as one task. A query never saved asks for its file
   * in turn, as SSMS does; cancelling that dialog stops the rest, and so does a save that fails. Database Properties is
   * left out: its Apply is DDL that can wait on locks, which would hold the task (and every file command) with its Stop
   * in a tab nobody is looking at.
   */
  async saveAll(): Promise<void> {
    if (!this.canSaveAll()) return
    await this.perform(async () => {
      for (const { id } of this.documents.getSnapshot().documents) {
        if (this.disposed) return
        if (!this.documents.hasUnsavedEdits(id) || !this.documents.inSaveAll(id)) continue
        if (!await this.saveWithBeforeSave(id)) return
      }
    })
  }
  /**
   * Saves text to a file the user picks (Script … to File…), without opening it as a query. Resolves with the saved
   * file, or undefined when the user cancelled or the save failed (reported like any file error). A script arrives
   * whenever its request ends, so behind another file task (a Save dialog, Open, a close prompt) it waits its turn.
   */
  async saveCopy(name: string, content: string, kind?: DocumentKind): Promise<SqlFile | undefined> {
    while (!this.disposed && this.documents.getSnapshot().busy) await this.idle()
    let saved: SqlFile | undefined
    await this.perform(async () => {
      const file = unwrap(await this.api.saveSqlFile({ name, content, saveAs: true, ...kind ? { kind } : {} }))
      if (file) { unwrap(await this.api.releaseSqlFile(file.id)); saved = file }
    })
    return saved
  }
  private requireClosable(id: string, approved?: number): void {
    const refusal = this.documents.closeRefusal(id)
    if (refusal) throw new Error(refusal)
    if (approved !== undefined && this.documents.editRevision(id) !== approved)
      throw new Error('The tab changed while confirming close. Review the latest changes before closing it.')
  }
  /** Forms such as Execute Package have no Save prompt. Capture their revisions before any other tab can prompt. */
  private closeRevisions(ids: readonly string[]): Map<string, number> {
    const revisions = new Map<string, number>()
    for (const id of ids) {
      this.requireClosable(id)
      revisions.set(id, this.documents.editRevision(id))
    }
    return revisions
  }
  /** Return the revision actually approved, or undefined for Cancel. A save can advance the provider's revision. */
  private async confirmClose(id: string, initial = this.documents.editRevision(id), reviewed?: ReviewedClose): Promise<number | undefined> {
    this.requireClosable(id)
    const document = this.documents.get(id)
    if (!document || !this.documents.hasUnsavedEdits(id)) return initial
    const revision = reviewed?.revision ?? this.documents.editRevision(id), noun = document.kind === 'tableDesigner' ? 'table' : document.kind === 'databaseProperties' ? 'database properties' : document.kind === 'tableProperties' ? 'table properties' : document.kind === 'agentJob' ? 'job' : document.kind === 'agentAlert' ? 'alert' : document.kind === 'agentOperator' ? 'operator' : document.kind === 'agentOperators' ? 'notifications' : document.kind === 'agentSchedules' ? 'schedule' : document.kind === 'agentProxy' ? 'proxy' : document.kind === 'credential' ? 'credential' : 'query'
    const decision = reviewed?.decision ?? unwrap(await this.api.confirmClose(document.name))
    if (this.disposed || decision === 'cancel') return undefined
    if (!this.documents.get(id)) return revision
    if (decision === 'save') {
      if (!await this.saveWithBeforeSave(id)) return undefined
      if (this.documents.hasUnsavedEdits(id)) throw new Error(`The ${noun} changed while saving. Review the latest changes before closing it.`)
      return this.documents.editRevision(id)
    }
    if (this.documents.editRevision(id) !== revision) throw new Error(`The ${noun} changed while confirming close. Review the latest changes before closing it.`)
    return revision
  }
  /**
   * One question about every unsaved document among `ids`: what was chosen for each, or undefined for Cancel. A single one
   * is asked about by its own prompt, as Close asks, but before any other document closes.
   */
  private async reviewUnsaved(ids: readonly string[]): Promise<ReadonlyMap<string, ReviewedClose> | undefined> {
    const unsaved = this.documents.getSnapshot().documents.filter(document => ids.includes(document.id) && this.documents.hasUnsavedEdits(document.id))
    const revisions = new Map(unsaved.map(({ id }) => [id, this.documents.editRevision(id)])), [only] = unsaved
    if (only && unsaved.length === 1) {
      const decision = unwrap(await this.api.confirmClose(only.name))
      return decision === 'cancel' ? undefined : new Map([[only.id, { decision, revision: revisions.get(only.id)! }]])
    }
    if (!only || !this.options.reviewUnsaved) return new Map()
    const save = await this.options.reviewUnsaved(unsaved.map(document => ({
      id: document.id, name: document.name, place: document.file?.path ?? (document.kind ? documentInfo(document).label : 'Not saved to a file')
    })))
    return save && new Map([...revisions].map(([id, revision]) => [id, { decision: save.has(id) ? 'save' : 'discard', revision }]))
  }
  /** The disconnect coordinator holds the document task. All save choices finish before any session or tab ends. */
  async prepareQueryClose(ids: readonly string[]): Promise<PreparedQueryClose | undefined> {
    const approved: { document: QueryDocument; revision: number }[] = []
    for (const id of ids) {
      const document = this.documents.get(id)
      if (!document || document.kind) throw new Error('The affected query tabs changed. Review the disconnect again.')
      const revision = await this.confirmClose(id)
      if (revision === undefined || this.disposed) return undefined
      const current = this.documents.get(id)
      if (!current) throw new Error('The affected query tabs changed. Review the disconnect again.')
      approved.push({ document: current, revision })
    }
    const plan = { documents: approved }
    this.validateQueryClose(plan)
    return plan
  }
  /** What the user approved: this text, under this name and file, on this connection. Not the document object: a run that
   *  settles once it is cancelled updates its document too (the database it was in, a notice it could not show). */
  validateQueryClose(plan: PreparedQueryClose): void {
    if (this.disposed || plan.documents.some(({ document, revision }) => {
      const now = this.documents.get(document.id)
      return !now || now.name !== document.name || now.file !== document.file || now.targetId !== document.targetId || now.connectionId !== document.connectionId || this.documents.editRevision(document.id) !== revision
    }))
      throw new Error('A query changed while confirming disconnect. Review the latest changes before disconnecting.')
  }
  /** After transport teardown, close locally through DocumentService's normal events, then release unclaimed files. */
  closeDisconnectedQueries(plan: PreparedQueryClose, closeLocal: (approved: readonly { readonly id: string; readonly revision: number }[]) => void): void {
    this.validateQueryClose(plan)
    const files = plan.documents.flatMap(({ document }) => document.file ? [document.file] : [])
    closeLocal(plan.documents.map(({ document, revision }) => ({ id: document.id, revision })))
    void this.releaseUnclaimed(files).catch(error => { this.reportError(error instanceof Error ? error.message : 'A closed query file could not be released.') })
  }
  /**
   * Asks about unsaved changes, then about an open transaction (SSMS's Yes, No, Cancel) or a query still executing
   * (cancel it, or keep it running), and closes the query. Saving first means a later Cancel leaves nothing undone but a
   * saved file. A commit that fails is reported and the query stays open, with its transaction.
   */
  async close(id = this.documents.getSnapshot().activeId): Promise<void> {
    if (!this.canClose(id)) return
    await this.perform(async () => {
      const approved = await this.confirmClose(id)
      if (approved === undefined || this.disposed) return
      const plan = await this.queries.confirmSessions('close', [id])
      if (!plan || this.disposed || !this.documents.get(id)) return
      this.requireClosable(id, approved)
      const { file, name } = this.documents.get(id)!
      const note = await this.documents.close(id, plan.get(id), { direct: true })
      if (note) this.queries.sessionNote?.(id, note, name, true)
      if (!this.documents.get(id) && file) await this.releaseUnclaimed([file])
    })
  }
  /**
   * Closes the queries in tab order as one task, after asking once about the unsaved ones; Cancel closes none, as in SSMS.
   * Cancelling the file dialog of a query to save stops there. Open transactions are asked about once, first, and each is committed or rolled back as its query closes.
   * Running queries stay open and are reported once the others are closed, and so does one that was running when the
   * prompt opened and has finished since with a transaction nobody was asked about.
   */
  async closeMany(ids: readonly string[]): Promise<void> {
    const wanted = new Set(ids)
    await this.perform(async () => {
      const revisions = this.closeRevisions(ids)
      // A BigQuery query holding a job (running, or left running) stays open, as a running query does.
      const holding = new Set((await Promise.all(ids.map(async id => await this.queries.holdsJob?.(id) ? [id] : []))).flat())
      const asked = new Set(ids.filter(id => !this.queries.isRunning(id) && !holding.has(id)))
      const plan = await this.queries.confirmSessions('closeAll', [...asked])
      if (!plan || this.disposed) return
      const reviewed = await this.reviewUnsaved([...asked])
      if (!reviewed || this.disposed) return
      let running = 0, unsent = 0, unasked = 0
      for (const { id } of this.documents.getSnapshot().documents.filter(document => wanted.has(document.id))) {
        if (!this.documents.get(id)) continue
        if (this.queries.isRunning(id) || holding.has(id) && await this.queries.holdsJob?.(id)) { running++; if (this.queries.isGated?.(id)) unsent++; continue }
        if (!asked.has(id) && await this.queries.mayHaveTransaction(id)) { unasked++; continue }
        const approved = await this.confirmClose(id, revisions.get(id), reviewed.get(id))
        if (approved === undefined || this.disposed) return
        // The query may have closed while its prompt was open.
        const document = this.documents.get(id)
        if (!document) continue
        this.requireClosable(id, approved)
        const { file, name } = document
        const note = await this.documents.close(id, plan.get(id))
        if (note) this.queries.sessionNote?.(id, note, name)
        if (!this.documents.get(id) && file) await this.releaseUnclaimed([file])
      }
      const kept = [stillBusy(running, unsent, 'open'), unfinished(unasked, 'open')]
      if (running || unasked) throw new Error(kept.filter(Boolean).join(' '))
    })
  }
  /**
   * Asks about each unsaved query, then once about every open transaction and running query, then closes the window. A close or quit that arrives while a file task runs (a Script
   * As File… waiting behind another dialog) waits for it rather than being dropped, so the app exits once the dialogs
   * are answered; requests made meanwhile are the same close. A close that ends without closing tells main, which
   * otherwise hands a close it asked for to the next page if this one reloads or crashes first. `refusal` names work that closing would
   * cut short (a running Create Catalog): the close is then refused with that message, before anything is asked and again before it closes.
   */
  closeWindow(beforeClose: () => Promise<void>, refusal: () => string | undefined = () => undefined, ssisDirty?: SsisDirtyCloseGuard, reconnectsSettled?: Promise<void>): Promise<void> {
    this.closing ??= (async () => {
      try {
        if (reconnectsSettled) await reconnectsSettled
        // A close during the initial read can encounter the SSIS restore as the file task releases its lock.
        while (!this.disposed && (this.restoring || this.documents.getSnapshot().busy)) await (this.restoring ?? this.idle())
        await this.closeDocuments(beforeClose, refusal, ssisDirty ?? this.options.ssisDirty)
      } finally {
        this.closing = undefined
        if (!this.exiting && !this.disposed) this.api.closeWindowCancelled()
      }
    })()
    return this.closing
  }
  private async closeDocuments(beforeClose: () => Promise<void>, refusal: () => string | undefined, ssisDirty?: SsisDirtyCloseGuard): Promise<void> {
    const approvedSsis = new Map<string, number>()
    let canceledSsis: string | undefined
    await this.perform(async () => {
      const refuse = () => { const reason = refusal(); if (reason) throw new Error(reason) }
      refuse()
      const approved = this.closeRevisions(this.documents.getSnapshot().documents.map(document => document.id))
      // Hot exit keeps the tabs it can instead of asking about them; the rest (a designer, a tab past its caps) still ask.
      const keepSession = this.api.keepSession, cache: KeptSessionCache | undefined = keepSession ? new Map() : undefined
      const kept = keepSession ? this.options.hotExit?.(false, cache)?.kept : undefined
      if (kept) requireKeptPins(this.documents.getSnapshot().documents, kept)
      for (const [id, initial] of approved) {
        if (kept?.has(id)) continue
        const revision = await this.confirmClose(id, initial)
        if (this.disposed || revision === undefined) return
        if (this.documents.get(id)) approved.set(id, revision)
        else approved.delete(id)
      }
      // Confirm any unsaved SSIS Studio documents before ending SQL sessions or closing the window.
      // Re-reads dirtyDocuments() each step so applying an open task/component editor (which can dirty or bump
      // its package/data-flow entry) prompts for that updated package before quitting.
      const skippedSsis = new Set<string>()
      if (ssisDirty) do {
        for (;;) {
          const next = ssisDirty.dirtyDocuments().find(entry => !approvedSsis.has(entry.id) && !skippedSsis.has(entry.id))
          if (!next) break
          ssisDirty.prepareClose?.(next.id)
          const doc = ssisDirty.dirtyDocuments().find(entry => entry.id === next.id) ?? next
          const decision = unwrap(await this.api.confirmClose(doc.name))
          if (this.disposed) return
          if (decision === 'cancel') {
            canceledSsis = doc.id
            return
          }
          if (decision === 'save') {
            if (!await ssisDirty.saveDocument(doc.id)) return
            if (ssisDirty.documentRevision(doc.id) !== undefined)
              throw new Error(`${doc.name} changed while saving. Review the latest changes before closing it.`)
            continue
          }
          await ssisDirty.leaveDocument?.(doc.id)
          if (this.disposed) return
          const currentRevision = ssisDirty.documentRevision(doc.id)
          if (currentRevision !== undefined && currentRevision !== doc.revision)
            throw new Error(`${doc.name} changed while confirming close. Review the latest changes before closing it.`)
          if (currentRevision !== undefined) approvedSsis.set(doc.id, currentRevision)
          else skippedSsis.add(doc.id)
        }
      } while (await ssisDirty.whenLinked?.() && !this.disposed)
      if (this.disposed) return
      // A kept single-server BigQuery tab's job keeps running and re-attaches at the next start (docs/bigquery.md, Quitting Varia leaves
      // jobs running): it is not asked about, and its session is not ended. Multi-target tabs are excluded so Quit always prompts to cancel them.
      const keptQueries = [...kept ?? []].flatMap(id => { const document = this.documents.get(id); return document && !document.kind && !document.multiMode && document.provider === 'bigquery' ? [document] : [] })
      const keys = keptQueries.flatMap(document => document.jobKey ? [document.jobKey] : [])
      if (keys.length && this.api.keepJobsAtQuit) { const held = await this.api.keepJobsAtQuit(keys); if (!held.ok) throw new Error(held.error) }
      const keptHolding = new Set((await Promise.all(keptQueries.map(async document => await this.queries.holdsJob?.(document.id) ? [document.id] : []))).flat())
      if (this.disposed) return
      const plan = await this.queries.confirmSessions('exit', [...approved.keys()].filter(id => !keptHolding.has(id)))
      if (!plan || this.disposed) return
      /** Throws when something changed that the user was not asked about. False once this service is gone. */
      const unchanged = async (): Promise<boolean> => {
        // An editor in a window of its own can link a script while the close waits for something else.
        await ssisDirty?.whenLinked?.()
        if (this.disposed) return false
        refuse()
        const current = this.documents.getSnapshot().documents
        for (const document of current) this.requireClosable(document.id)
        if (current.length !== approved.size || current.some(document => approved.get(document.id) !== this.documents.editRevision(document.id)))
          throw new Error('A tab changed while closing the window. Review the latest changes before closing it.')
        if (ssisDirty) {
          const currentSsis = ssisDirty.dirtyDocuments()
          if (currentSsis.length !== approvedSsis.size || currentSsis.some(doc => approvedSsis.get(doc.id) !== doc.revision))
            throw new Error('An SSIS Studio document changed while closing the window. Review the latest changes before closing it.')
        }
        return true
      }
      if (!await unchanged()) return
      await beforeClose()
      if (!await unchanged()) return
      // Each transaction ends in its own session as the user chose; a commit that fails is reported and the window stays.
      // A BigQuery commit refused at quit keeps the window (abortOnRefusedCommit false), since a closing app could show no
      // note; a commit or session end whose note matters stops the quit so it can be read, and quitting again proceeds.
      const stopping: [string, SessionCloseNote][] = []
      try {
        for (const [id, transaction] of plan) {
          if (!this.documents.get(id)) continue
          const note = await this.documents.endSession(id, transaction, { abortOnRefusedCommit: false })
          if (note && quitStoppingNotes.has(note.code)) stopping.push([id, note])
          else if (note) this.queries.sessionNote?.(id, note)
        }
      } catch (error) {
        // A later query's failure stops the quit too; the notes already collected still show.
        for (const [id, note] of stopping) this.queries.sessionNote?.(id, note)
        throw error
      }
      // Cancel the job for jobs the backend does not follow goes through main: the quit waits for it, and stays open when it
      // reported something (a commit before the cancel, a job not cancelled) that a closing app could not show.
      const cancelSaid = await this.queries.restoredCancelsSettled?.()
      if (this.disposed) return
      if (cancelSaid && !stopping.length) throw new Error('Varia SQL Manager stayed open so you can read what became of the canceled BigQuery jobs; close it again to quit.')
      if (stopping.length) {
        for (const [id, note] of stopping) this.queries.sessionNote?.(id, note)
        throw new Error(`Varia SQL Manager stayed open so you can read this; close it again to quit. ${stopping.map(([id, note]) => sessionCloseNoteText(this.documents.get(id)?.name ?? 'A query', note)).join(' ')}`)
      }
      // The editors stay editable while commits wait on SQL Server: an edit made meanwhile was never confirmed.
      if (!await unchanged()) return
      if (kept && keepSession) {
        // Written last, with each tab's text as it is now; a tab whose prompt was skipped must still be kept.
        const now = this.options.hotExit?.(true, cache)
        if (now) requireKeptPins(this.documents.getSnapshot().documents, now.kept)
        if (!now || [...kept].some(id => this.documents.get(id) && !now.kept.has(id))) throw new Error('A query changed while closing the window. Review the latest changes before closing it.')
        const result = await keepSession(now.session)
        if (!result.ok) throw new Error(`The open queries could not be kept for the next start: ${result.error} Try saving or closing some queries before closing the window again.`)
        // What was kept is the text as it was when written; an edit made while writing it would be lost.
        if (!await unchanged()) return
        if (!now.checkpointCurrent())
          throw new Error('A connection target changed while closing the window. Review the latest changes before closing it.')
      }
      // The user has confirmed every document, so unloading must no longer be blocked.
      this.exiting = true
      try { await this.api.closeWindow() } catch (error) { this.exiting = false; throw error }
    })
    if (!this.exiting && !this.disposed) ssisDirty?.cancelClose?.(canceledSsis, [...approvedSsis.keys()])
  }
  dispose(): void {
    this.disposed = true
    for (const done of [...this.waiters]) done()
    this.clearListeners()
    this.publish({ error: '', kind: 'error' })
  }
}
