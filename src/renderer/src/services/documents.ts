import type { editor } from 'monaco-editor'
import type { DocumentKind, LineEnding, RecoveredDocument, RestoredDocument, VariaApi } from '../../../shared/contracts'
import { cleanTabName, isKeptCustomKind, type KeptDocumentKind, type QueryPosition, type QueryPositions } from '../../../shared/files/session'
import { parseCrossEngineSql, serializeCrossEngineSql, type ParseCrossEngineResult } from '../../../shared/multi-query'
import { bigQueryCommitTimeout, type SessionCloseNote, type SessionEnd, type SessionPlanEntry } from '../../../shared/sessions'
import type { SettingsValues } from '../../../shared/settings/catalog'
import type { ProviderId } from '../../../shared/providers'
import { afterClose, documentInfo, isCustomKind, isQueryDocument, queryLanguages, type CustomDocumentKind, type MultiDocumentTarget, type QueryDocument } from '../documents'
import { EventBus } from '../core/events'
import { focusWindowOf } from '../core/focus'
import { focusHeld } from '../core/modal'
import { mainDocument, windows } from '../core/windows'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { gridLimits } from '../grid/constants'
import { computeMinimalTextEdit, lineNumberChars } from '../editor/text-ops'

export const documentUri = (id: string): string => `varia-sql://query/${id}`
export const secondaryDocumentUri = (id: string): string => `varia-sql://query/${id}/secondary`

/** Execution accepts comments before the sections and flexible headers. The two pane models cannot store them. */
function splitForEditing(text: string): ParseCrossEngineResult {
  const parsed = parseCrossEngineSql(text)
  if (!parsed.ok) return parsed
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  if (serializeCrossEngineSql(parsed.sqlserver, parsed.bigquery, eol) !== text) {
    return { ok: false, reason: 'Split would change text outside the two dialects. Keep File view to preserve comments, blank lines and the original headers.' }
  }
  return parsed
}

/** The query a first launch opens. It names its result with a `#Name` marker, so the first run shows a named result
 *  (docs/named-result-sets-scope.md, The default query). */
export const welcomeQueryText = '-- Connect this query to a server and press F5 to execute.\n-- A #Name comment names the result that follows it.\n\n/* #Name="Sample Query" */\nSELECT\n    @@SERVERNAME AS server_name,\n    DB_NAME() AS database_name,\n    SYSDATETIME() AS server_time;\n'
/** The welcome query before it named its result. A session that hot exit kept with it keeps that text, as it keeps every
 *  restored tab's text, and it is still recognised as untouched, so analysing it is still skipped. */
export const previousWelcomeQueryText = '-- Connect this query to a server and press F5 to execute.\n\nSELECT\n    @@SERVERNAME AS server_name,\n    DB_NAME() AS database_name,\n    SYSDATETIME() AS server_time;\n'
/** What it becomes when its first connection is BigQuery's, so F5 runs there too. It reads no table, so it bills nothing. */
export const bigQueryWelcomeQueryText = '-- Connect this query to a BigQuery project and press F5 to execute.\n-- A #Name comment names the result that follows it.\n\n/* #Name="Sample Query" */\nSELECT\n    @@project_id AS project_id,\n    SESSION_USER() AS user_name,\n    CURRENT_TIMESTAMP() AS server_time;\n'
const welcomeTexts = [welcomeQueryText, previousWelcomeQueryText, bigQueryWelcomeQueryText].map(text => ({ text, lines: text.split('\n').length - 1 }))
const welcomeLength = (welcome: (typeof welcomeTexts)[number], length: number) => length >= welcome.text.length && length <= welcome.text.length + welcome.lines
/** Whether a text of `length` characters could be that query, with LF or CRLF line ends: a caller holding a model reads
 *  its text to compare only then. */
export const mayBeWelcomeQuery = (length: number): boolean => welcomeTexts.some(welcome => welcomeLength(welcome, length))
/** Whether `text` is still that query (or BigQuery's, or the one before them), whatever its line endings. Only a text whose length one of
 *  them could have is compared. */
export const isWelcomeQuery = (text: string): boolean => welcomeTexts.some(welcome => welcomeLength(welcome, text.length) && text.replace(/\r\n/g, '\n') === welcome.text)
/** A Monaco model for a document's text in its language ('sql', 'xml' or 'json'). */
export type ModelFactory = (text: string, uri: string, language: string) => editor.ITextModel
/** A large text still being appended, one chunk a frame; edits the user makes meanwhile keep the document dirty. */
interface Fill { appending: boolean; userEdited: boolean; done: Promise<void>; finish: () => void }
/** Monaco's own `lineNumbersMinChars`, which the query editors keep. */
const defaultNumberChars = 5
/** A reopened query has just its coordinates until the first editor shows it. Thereafter Monaco owns its view. */
type SavedView = editor.ICodeEditorViewState | QueryPosition

function boundedPosition(model: editor.ITextModel, position: QueryPosition): QueryPosition {
  const lines = model.getLineCount()
  const line = Math.min(lines, position.line)
  const column = Math.min(model.getLineMaxColumn(line), position.column)
  const firstLine = Math.min(lines, position.firstLine)
  return { line, column, firstLine }
}

function queryPosition(model: editor.ITextModel, view: SavedView | null | undefined): QueryPosition | undefined {
  if (!view) return
  if ('line' in view) return boundedPosition(model, view)
  const caret = view.cursorState?.[0]?.position
  if (caret) return boundedPosition(model, { line: caret.lineNumber, column: caret.column, firstLine: view.viewState.firstPosition.lineNumber })
}

function collapsedCursor(lineNumber: number, column: number): editor.ICursorState {
  const position = { lineNumber, column }
  return { inSelectionMode: false, selectionStart: position, position }
}

function editorView(model: editor.ITextModel, view: SavedView, instance: editor.IStandaloneCodeEditor): editor.ICodeEditorViewState {
  if (!('line' in view)) return view
  const { line, column, firstLine } = boundedPosition(model, view)
  // The first line's normal padding belongs above it. A later line goes at the top even if the caret is elsewhere.
  const firstPositionDeltaTop = firstLine === 1 ? instance.getTopForLineNumber(1) : 0
  return {
    cursorState: [collapsedCursor(line, column)],
    viewState: { scrollLeft: 0, firstPosition: { lineNumber: firstLine, column: 1 }, firstPositionDeltaTop },
    contributionsState: {}
  }
}

/** `plain`: a large value document, shown without bracket matching and colours. `numberChars`: the width of its line numbers
 *  once it is filled. */
interface DocumentEntry {
  model: editor.ITextModel
  subscription: Disposable
  secondaryModel?: editor.ITextModel
  secondarySubscription?: Disposable
  savedSecondaryVersionId?: number | null
  savedCrossBaseline?: { readonly text: string; readonly eol: LineEnding }
  retiredSecondaryVersions: number
  viewState?: SavedView | null
  secondaryViewState?: SavedView | null
  fill?: Fill
  plain?: boolean
  numberChars?: number
  edits: number
  syncing?: boolean
}
/** A text document opened from a value: its tab name, its text, and what it holds. */
export interface TextDocument { readonly name: string; readonly text: string; readonly kind: Exclude<DocumentKind, 'sql'>; readonly file?: QueryDocument['file']; readonly eol?: LineEnding; readonly connectionId?: string; readonly database?: string }
export interface OpenMultiQueryOptions {
  readonly mode: 'same' | 'cross'
  readonly targets: readonly MultiDocumentTarget[]
  readonly name?: string
  readonly baseName?: string
  readonly sql?: string
  readonly bigQuerySql?: string
  readonly crossView?: 'split' | 'file'
  readonly unsaved?: boolean
  readonly file?: QueryDocument['file']
  readonly eol?: LineEnding
  readonly pinned?: boolean
  readonly provider?: ProviderId
}
export interface ModelLanguageContext {
  readonly documentId: string
  readonly provider: ProviderId
  readonly connectionId?: string
  readonly database: string
  readonly suspended?: boolean
}
export type CrossViewSwitchResult = { readonly ok: true } | { readonly ok: false; readonly reason: string }
export interface DocumentSnapshot { readonly documents: readonly QueryDocument[]; readonly activeId: string; readonly busy: boolean; readonly unsavedFill?: boolean }
export const closedQueryLimits = { count: 20, characters: 4_000_000 } as const
interface ClosedQuery {
  readonly name: string
  readonly baseName?: string
  readonly text: string
  readonly database: string
  readonly lastServer?: string
  readonly provider?: ProviderId
  readonly eol: LineEnding
  readonly viewState?: SavedView
  readonly secondaryViewState?: SavedView
  readonly multiMode?: 'same' | 'cross'
  readonly multiTargets?: readonly MultiDocumentTarget[]
  readonly crossView?: 'split' | 'file'
}
type DocumentPatch = Partial<Pick<QueryDocument, 'name' | 'connectionId' | 'targetId' | 'attachWanted' | 'database' | 'file' | 'sessionNotice' | 'lastServer' | 'includeActualPlan' | 'includeLivePlan' | 'includeClientStatistics' | 'jobKey' | 'bigQueryMode' | 'readOnlyLock'>>
type DocumentApi = Pick<VariaApi, 'saveSqlFile' | 'closeQuerySession'>
/**
 * What a document without text in the editor (a table designer) needs from its owner: Save (true when it saved), why it
 * cannot close now (a save running), a revision that moves with every change (the close prompt's "changed while
 * confirming"), focus, and notice that it closed. The provider owns the document's content; DocumentService owns its tab.
 */
export interface CustomDocumentProvider {
  readonly kind: CustomDocumentKind
  /** Whether File › Save All saves it too (a table designer), or only its own Save does (Database Properties' Apply). */
  readonly inSaveAll: boolean
  /** False for a document with nothing to save (an Activity Monitor): File › Save is not offered on it. */
  readonly saves?: boolean
  save(id: string, saveAs: boolean): Promise<boolean>
  canClose(id: string): string | undefined
  revision(id: string): number
  focus(id: string): void
  closed(id: string): void
  /** Whether the document moves with a reconnect to a connection on `server`. */
  follows(id: string, server: string): boolean
  canFollowTarget?(id: string, targetId: string): boolean
  /** Main proved these target identities equivalent; migrate only this provider's existing binding. */
  coalesceTarget?(id: string, fromTargetId: string, toTargetId: string): boolean
  /** Explicitly rebinds a disconnected restored document to a live SQL Server connection and its durable target. */
  rebindKeptTarget?(id: string, connectionId: string, targetId: string): boolean
  /** Hot exit and AutoRecover (SQL Server Agent documents and Table Designer drafts): its unsaved state as bounded JSON with no secret in it, or undefined
   *  when there is nothing it can keep (the tab is then asked about on close, as before hot exit). */
  keep?(id: string): string | undefined
  /** Reopens a kept state, disconnected, on its kept connection target (DocumentService.openKeptCustom). Throws when the state is unreadable. */
  reopenKept?(kept: KeptCustomDocument): QueryDocument
  /** A reopened document that has not read its object since: it follows its target when that reconnects on its own, as a query that
   *  wants to attach does (TargetService.attachTarget). */
  attachesOnReconnect?(id: string): boolean
}
/** A kept custom document as hot exit or AutoRecover give it back: its tab name, state, target and database. */
export interface KeptCustomDocument { readonly name: string; readonly state: string; readonly targetId?: string; readonly database?: string; readonly replaceId?: string }
/** A model's indentation and bracket pair colorization, from Tools › Options. */
export interface ModelOptions {
  readonly tabSize: number
  readonly indentSize: number
  readonly insertSpaces: boolean
  readonly bracketColorizationOptions?: { readonly enabled: boolean; readonly independentColorPoolPerBracketType: boolean }
}
/** Options from settings; `refreshOptions` applies them again after they change. */
export interface DocumentOptions {
  /** Applied to every model when it is created, so Monaco's indentation detection never decides, as in SSMS. */
  readonly modelOptions?: () => ModelOptions
  /** Automatic delimiter highlighting; large values never match brackets, whatever it says. */
  readonly matchBrackets?: () => boolean | 'always' | 'near' | 'never'
  /** A new query's line ending (the platform's); without it, Monaco's default (LF). */
  readonly newLineEnding?: LineEnding
  /** A closed query remembers its server's name, never its live connection or SQL session. */
  readonly server?: (connectionId: string) => string | undefined
  /** Resolves only an exact current backend handle, never a server-name match. */
  readonly target?: (connectionId: string) => string | undefined
  /** The engine of a connection, live or lost, by its handle or target; a query on it takes that engine (with its language). Undefined for an unknown one. */
  readonly provider?: (connectionId: string) => ProviderId | undefined
  /** A live connection's default database (or default dataset on BigQuery); undefined for an unknown handle. */
  readonly database?: (connectionId: string) => string | undefined
  /** Whether a backend connection handle is currently live (used by `languageContext` when resolving multi-server targets). */
  readonly isLive?: (connectionId: string) => boolean
  /** Puts a model in another language and clears its markers, which belonged to the old one. */
  readonly setLanguage?: (model: editor.ITextModel, language: string) => void
  /** A query with text changed engine with its connection: the editor says so, since its SQL is unlikely to run as is. */
  readonly providerChanged?: (document: QueryDocument) => void
  /** Whether a live connection defaults newly opened/attached tabs to Read-Only Lock (QOL-02). */
  readonly readOnly?: (connectionId: string) => boolean
}
/** The document options Tools › Options sets. Keep tabs (SSMS's default) inserts tab characters. */
export function settingsDocumentOptions(values: () => SettingsValues): Required<Pick<DocumentOptions, 'modelOptions' | 'matchBrackets'>> {
  return {
    modelOptions: () => {
      const current = values()
      const tabSize = current['textEditor.sql.tabSize'], insertSpaces = current['textEditor.sql.tabs'] === 'spaces'
      return {
        tabSize,
        // Keep outdent and formatting aligned with the tab stops used by Monaco's Tab command.
        indentSize: insertSpaces ? current['textEditor.sql.indentSize'] : tabSize,
        insertSpaces,
        bracketColorizationOptions: { enabled: current['textEditor.monaco.bracketPairColorization'], independentColorPoolPerBracketType: false }
      }
    },
    matchBrackets: () => {
      const current = values()
      return current['textEditor.delimiterHighlighting'] ? current['textEditor.monaco.matchBracketsMode'] : 'never'
    }
  }
}

export class DocumentService extends SnapshotStore<DocumentSnapshot> implements Disposable {
  private entries = new Map<string, DocumentEntry>()
  /** Custom documents' ids, by kind; they have no model. */
  private readonly customs = new Map<string, CustomDocumentKind>()
  private readonly providers = new Map<CustomDocumentKind, CustomDocumentProvider>()
  /**
   * The editors showing documents, and the document + pane each shows ('' for none). Each editor group has one (`showIn`);
   * `bindEditor` / `bindSecondaryEditor` instead follow the active document (`follower` / `secondaryFollower`).
   */
  private readonly shown = new Map<editor.IStandaloneCodeEditor, { readonly id: string; readonly pane: 'primary' | 'secondary' }>()
  private follower?: editor.IStandaloneCodeEditor
  private secondaryFollower?: editor.IStandaloneCodeEditor
  /** Tab-level content change listeners surviving File <-> Split transitions (`onDidChangeContent`). */
  private readonly contentListeners = new Map<string, Set<() => void>>()
  /**
   * A text document focus was asked for before an editor showed it (its group's editor moves in as React renders the
   * panel). It lapses when focus moves elsewhere first (`dropPendingFocus`), so an editor area shown later takes no focus.
   */
  private pendingFocus = ''
  /** The user's input when the focus began to wait (`focusWaiting`). */
  private pendingFocusInput = 0
  private pendingReveal?: { readonly id: string; readonly line: number; readonly revision: number; readonly dialect?: ProviderId }
  /** Set when `activate` switched the active document passively (`reveal: false`), so Object Explorer does not scroll mid-gesture. */
  private passiveActivation?: { readonly id: string; readonly connectionId?: string }
  private textFocus?: (id: string) => boolean
  /** The document a closing active one hands over to: the next in its own editor group (`useCloseSuccessor`). */
  private successor?: (closing: string) => string | undefined
  /** The bracket matching mode applied to each editor, so it changes only when it must. */
  private readonly matching = new Map<editor.IStandaloneCodeEditor, 'always' | 'near' | 'never'>()
  /** The `lineNumbersMinChars` last applied to each editor. */
  private readonly numbering = new Map<editor.IStandaloneCodeEditor, number>()
  private disposed = false
  private queryCounter = 1
  private readonly closedQueries: ClosedQuery[] = []
  private closedCharacters = 0
  /** `frame` schedules the next chunk of a large text document: an animation frame in the app. */
  constructor(private createModel: ModelFactory, private api: DocumentApi, private events: EventBus, private frame: (callback: () => void) => void = callback => { requestAnimationFrame(() => callback()) },
    private readonly options: DocumentOptions = {}) {
    super({ documents: [], activeId: '', busy: false })
  }
  get(id: string): QueryDocument | undefined { return this.getSnapshot().documents.find(document => document.id === id) }
  get active(): QueryDocument | undefined { return this.get(this.getSnapshot().activeId) }
  /** Whether `id` (on `connectionId`, when given) became active passively (`reveal: false`) and has not changed since. */
  isPassiveActivation(id: string, connectionId?: string): boolean {
    return !!this.passiveActivation
      && this.passiveActivation.id === id
      && (connectionId === undefined || this.passiveActivation.connectionId === connectionId)
  }
  getModel(id: string): editor.ITextModel | undefined { return this.entries.get(id)?.model }
  getSecondaryModel(id: string): editor.ITextModel | undefined { return this.entries.get(id)?.secondaryModel }
  ownsModel(id: string, model: editor.ITextModel | null | undefined): boolean {
    if (!model) return false
    const entry = this.entries.get(id)
    return !!entry && (entry.model === model || entry.secondaryModel === model)
  }
  activeModel(id: string): editor.ITextModel | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    const document = this.get(id)
    if (document?.multiMode === 'cross' && document.crossView !== 'file' && document.activePane === 'secondary' && entry.secondaryModel) return entry.secondaryModel
    return entry.model
  }
  modelFor(id: string, dialect?: ProviderId): editor.ITextModel | undefined {
    const entry = this.entries.get(id)
    if (!entry) return undefined
    const document = this.get(id)
    if (dialect === 'bigquery' && document?.multiMode === 'cross' && document.crossView !== 'file' && entry.secondaryModel) return entry.secondaryModel
    if (dialect === 'sqlserver') return entry.model
    return this.activeModel(id)
  }
  /** Canonical serialized text: single-model text, or `-- #Dialect` combined text for Cross-Engine Split tabs. */
  getText(id: string): string {
    const document = this.get(id), entry = this.entries.get(id)
    if (!document || !entry) return ''
    if (document.multiMode === 'cross' && document.crossView !== 'file' && entry.secondaryModel) {
      const eol = entry.model.getEOL() === '\r\n' ? '\r\n' : '\n'
      return serializeCrossEngineSql(entry.model.getValue(), entry.secondaryModel.getValue(), eol)
    }
    return entry.model.getValue()
  }
  /** Extracts T-SQL and GoogleSQL scripts (and 1-based start lines) for a Cross-Engine tab in either Split or File mode. */
  getCrossEngineScripts(id: string): ParseCrossEngineResult {
    const document = this.get(id), entry = this.entries.get(id)
    if (!document || !entry || document.multiMode !== 'cross') return { ok: false, reason: 'Not a Cross-Engine query tab.' }
    if (document.crossView !== 'file' && entry.secondaryModel) {
      return { ok: true, sqlserver: entry.model.getValue(), bigquery: entry.secondaryModel.getValue(), sqlServerStartLine: 1, bigQueryStartLine: 1 }
    }
    return parseCrossEngineSql(entry.model.getValue())
  }
  /** Resolves `{ documentId, provider, connectionId, database }` for any query model (single-server, multi-server, or Cross-Engine pane). */
  languageContext(model: editor.ITextModel, isLive: (connectionId: string) => boolean = this.options.isLive ?? (() => true)): ModelLanguageContext | undefined {
    for (const document of this.getSnapshot().documents) {
      const entry = this.entries.get(document.id)
      if (!entry || (entry.model !== model && entry.secondaryModel !== model)) continue
      if (!isQueryDocument(document)) return undefined
      if (document.multiMode === 'cross' && document.crossView === 'file') {
        return { documentId: document.id, provider: 'sqlserver', database: '', suspended: true }
      }
      const provider: ProviderId = entry.secondaryModel === model
        ? 'bigquery'
        : document.multiMode === 'cross'
          ? 'sqlserver'
          : document.provider ?? 'sqlserver'
      if (document.multiMode) {
        const targets = document.multiTargets ?? []
        const liveTarget = targets.find(target => target.enabled && target.provider === provider && !!target.connectionId && isLive(target.connectionId))
        const fallbackTarget = liveTarget ?? targets.find(target => target.enabled && target.provider === provider)
        return {
          documentId: document.id,
          provider,
          ...liveTarget?.connectionId ? { connectionId: liveTarget.connectionId } : {},
          database: fallbackTarget?.database ?? (provider === 'bigquery' ? '' : 'master')
        }
      }
      return {
        documentId: document.id,
        provider,
        ...document.connectionId ? { connectionId: document.connectionId } : {},
        database: document.database
      }
    }
    return undefined
  }
  /** Subscribes to content changes across primary and secondary models, surviving File <-> Split transitions. */
  onDidChangeContent(tabId: string, listener: () => void): Disposable {
    let set = this.contentListeners.get(tabId)
    if (!set) { set = new Set(); this.contentListeners.set(tabId, set) }
    set.add(listener)
    return { dispose: () => {
      const current = this.contentListeners.get(tabId)
      if (!current) return
      current.delete(listener)
      if (!current.size) this.contentListeners.delete(tabId)
    } }
  }
  private notifyContentChanged(tabId: string): void {
    const listeners = this.contentListeners.get(tabId)
    if (!listeners?.size) return
    for (const listener of [...listeners]) listener()
  }
  /** Updates the focused pane of a Cross-Engine Split tab synchronously so ContextKeyService recomputes activeDocumentProvider immediately. */
  setActivePane(id: string, pane: 'primary' | 'secondary'): void {
    const document = this.get(id)
    if (this.disposed || !document || document.multiMode !== 'cross' || document.crossView === 'file') return
    if ((document.activePane ?? 'primary') === pane) return
    this.replace(id, { activePane: pane })
  }
  /** Switches a Cross-Engine tab between dual-dialect Split mode and canonical single-file `-- #Dialect` mode without pushing a destructive wipe onto the undo stack. */
  setCrossView(id: string, view: 'split' | 'file'): CrossViewSwitchResult {
    if (this.getSnapshot().busy) return { ok: false, reason: 'Wait for the current document operation to finish before switching views.' }
    return this.switchCrossView(id, view)
  }
  private switchCrossView(id: string, view: 'split' | 'file'): CrossViewSwitchResult {
    const document = this.get(id), entry = this.entries.get(id)
    if (this.disposed || !document || !entry || document.multiMode !== 'cross') return { ok: false, reason: 'Not a Cross-Engine query tab.' }
    const currentView = document.crossView ?? 'split'
    if (currentView === view) return { ok: true }
    const wasDirty = document.dirty
    const eol: LineEnding = entry.model.getEOL() === '\r\n' ? 'crlf' : 'lf'
    if (view === 'file') {
      const combined = serializeCrossEngineSql(entry.model.getValue(), entry.secondaryModel?.getValue() ?? '', eol === 'crlf' ? '\r\n' : '\n')
      this.disposeSecondaryModel(id, entry)
      entry.syncing = true
      try { this.replaceModelValue(entry.model, combined, eol) }
      finally { entry.syncing = false }
      entry.edits++
      const matchesSaved = !wasDirty || (entry.savedCrossBaseline !== undefined && entry.savedCrossBaseline.eol === eol && entry.model.getValue() === entry.savedCrossBaseline.text)
      const savedVersionId = matchesSaved ? entry.model.getAlternativeVersionId() : null
      const dirty = this.isEntryDirty({ ...document, savedVersionId }, entry)
      this.replace(id, { crossView: 'file', activePane: 'primary', savedVersionId, dirty })
      this.notifyContentChanged(id)
      return { ok: true }
    }
    const parsed = splitForEditing(entry.model.getValue())
    if (!parsed.ok) return parsed
    const secondary = this.createSecondaryModel(id, parsed.bigquery, eol)
    entry.secondaryModel = secondary.model
    entry.secondarySubscription = secondary.subscription
    entry.syncing = true
    try { this.replaceModelValue(entry.model, parsed.sqlserver, eol) }
    finally { entry.syncing = false }
    entry.edits++
    const savedParsed = entry.savedCrossBaseline && entry.savedCrossBaseline.eol === eol ? splitForEditing(entry.savedCrossBaseline.text) : undefined
    const primaryMatchesSaved = !wasDirty || (!!savedParsed?.ok && parsed.sqlserver === savedParsed.sqlserver)
    const secondaryMatchesSaved = !wasDirty || (!!savedParsed?.ok && parsed.bigquery === savedParsed.bigquery)
    entry.savedSecondaryVersionId = secondaryMatchesSaved ? secondary.model.getAlternativeVersionId() : null
    const savedVersionId = primaryMatchesSaved ? entry.model.getAlternativeVersionId() : null
    const dirty = this.isEntryDirty({ ...document, savedVersionId }, entry)
    this.replace(id, { crossView: 'split', activePane: 'primary', savedVersionId, dirty })
    if (this.secondaryFollower && this.getSnapshot().activeId === id) this.showModel(this.secondaryFollower, id, 'secondary')
    this.notifyContentChanged(id)
    return { ok: true }
  }
  /** Restored tabs acquire their connection defaults on attachment. An explicit unlock stays with the tab. */
  private multiReadOnlyDefault(targets: readonly MultiDocumentTarget[], previous?: QueryDocument): Pick<QueryDocument, 'readOnlyLock'> {
    const readOnly = this.options.readOnly
    if (!readOnly || previous?.multiMode === 'cross' || previous?.readOnlyLock !== undefined) return {}
    const enabled = new Set(previous?.multiTargets?.filter(target => target.enabled).map(target => target.connectionId))
    return targets.some(target => target.enabled && target.connectionId && !enabled.has(target.connectionId) && readOnly(target.connectionId))
      ? { readOnlyLock: true } : {}
  }
  setMultiTargets(id: string, targets: readonly MultiDocumentTarget[]): void {
    const document = this.get(id)
    if (this.disposed || !document || !document.multiMode) return
    this.replace(id, { multiTargets: targets.map(target => ({ ...target })), ...this.multiReadOnlyDefault(targets, document) })
  }
  /**
   * Makes a single-server query a same-engine multi-server query on `targets` (TargetService.toMultiServer, which has ended
   * its session): its connection, database and single-server-only options go, and it takes the targets' engine and language.
   */
  toMultiServer(id: string, targets: readonly MultiDocumentTarget[]): void {
    const document = this.get(id), model = this.entries.get(id)?.model, provider = targets[0]?.provider
    if (this.disposed || !document || !isQueryDocument(document) || document.multiMode || !provider) return
    const switched = provider !== (document.provider ?? 'sqlserver')
    if (switched && model) this.options.setLanguage?.(model, queryLanguages[provider])
    const welcomed = switched && this.welcomeFor(id, provider)
    this.replace(id, {
      multiMode: 'same', multiTargets: targets.map(target => ({ ...target })), provider: provider === 'sqlserver' ? undefined : provider,
      ...this.multiReadOnlyDefault(targets, document),
      connectionId: undefined, targetId: undefined, attachWanted: undefined, database: '', lastServer: undefined, sessionNotice: undefined,
      includeActualPlan: undefined, includeLivePlan: undefined, includeClientStatistics: undefined
    })
    const now = switched && this.get(id)
    if (now && !welcomed && (model?.getValueLength() ?? 0) > 0) this.options.providerChanged?.(now)
  }
  updateMultiTarget(id: string, match: number | ((target: MultiDocumentTarget, index: number) => boolean),
    patch: Partial<MultiDocumentTarget> | ((target: MultiDocumentTarget) => MultiDocumentTarget)): void {
    const document = this.get(id)
    if (this.disposed || !document || !document.multiMode || !document.multiTargets) return
    let changed = false
    const next = document.multiTargets.map((target, index) => {
      const hit = typeof match === 'number' ? index === match : match(target, index)
      if (!hit) return target
      changed = true
      return typeof patch === 'function' ? patch(target) : { ...target, ...patch }
    })
    if (changed) this.replace(id, { multiTargets: next, ...this.multiReadOnlyDefault(next, document) })
  }
  canReopenClosed(): boolean { return !this.disposed && this.closedQueries.length > 0 }
  /** Reopens a safe unsaved copy: no file registration, connection, results, or previous SQL session follows it. */
  reopenClosed(): QueryDocument | undefined {
    if (this.disposed || this.getSnapshot().busy) return
    const closed = this.closedQueries.pop()
    if (!closed) return
    this.closedCharacters -= closed.text.length
    const { name, text, database, eol, viewState, secondaryViewState, baseName, lastServer, provider, multiMode, multiTargets, crossView } = closed
    const document = multiMode
      ? this.openMultiQuery({
        mode: multiMode,
        targets: multiTargets ?? [],
        name,
        ...baseName !== undefined ? { baseName } : {},
        sql: text,
        ...crossView ? { crossView } : {},
        unsaved: true,
        eol,
        ...provider ? { provider } : {}
      }, viewState, secondaryViewState)
      : this.add(name, text, database, undefined, true, undefined, undefined, false, eol,
        { ...baseName !== undefined ? { baseName } : {}, ...lastServer ? { lastServer } : {}, ...provider ? { provider } : {} }, viewState)
    this.focusActive()
    return document
  }
  private keepClosed(id: string, entry: DocumentEntry): void {
    const document = this.get(id)
    if (!isQueryDocument(document) || !document) return
    const text = this.getText(id)
    if (text.length > closedQueryLimits.characters) return
    const primaryView = this.editorOf(id, 'primary') ?? (this.follower?.getModel() === entry.model ? this.follower : undefined)
    if (primaryView) this.rememberView(primaryView)
    const secondaryView = entry.secondaryModel ? this.editorOf(id, 'secondary') ?? (this.secondaryFollower?.getModel() === entry.secondaryModel ? this.secondaryFollower : undefined) : undefined
    if (secondaryView) this.rememberView(secondaryView)
    const trimState = (state: SavedView | null | undefined) => state && 'cursorState' in state ? { ...state, cursorState: state.cursorState.slice(0, 1), contributionsState: {} } : state ?? undefined
    // Only the first caret and viewport: contributions can retain large folding or extension state.
    const viewState = trimState(entry.viewState), secondaryViewState = trimState(entry.secondaryViewState)
    const lastServer = document.connectionId ? this.options.server?.(document.connectionId) : document.lastServer
    const multiTargets = document.multiMode ? (document.multiTargets ?? []).map((target): MultiDocumentTarget => {
      const server = target.connectionId ? this.options.server?.(target.connectionId) ?? target.lastServer : target.lastServer
      return { provider: target.provider, database: target.database, enabled: target.enabled, ...server ? { lastServer: server } : {} }
    }) : undefined
    this.closedQueries.push({
      name: document.name, ...document.baseName !== undefined ? { baseName: document.baseName } : {}, text, database: document.database,
      ...lastServer ? { lastServer } : {}, ...document.provider ? { provider: document.provider } : {},
      ...document.multiMode ? { multiMode: document.multiMode, multiTargets, ...document.crossView ? { crossView: document.crossView } : {} } : {},
      eol: entry.model.getEOL() === '\r\n' ? 'crlf' : 'lf', viewState, ...secondaryViewState ? { secondaryViewState } : {}
    })
    this.closedCharacters += text.length
    while (this.closedQueries.length > closedQueryLimits.count || this.closedCharacters > closedQueryLimits.characters) this.closedCharacters -= this.closedQueries.shift()!.text.length
  }
  /** Whether the document is a custom one (a table designer): no model, and its provider saves and closes it. */
  isCustom(id: string): boolean { return this.customs.has(id) }
  private provider(id: string): CustomDocumentProvider | undefined { const kind = this.customs.get(id); return kind ? this.providers.get(kind) : undefined }
  registerProvider(provider: CustomDocumentProvider): Disposable {
    if (this.providers.has(provider.kind)) throw new Error(`A ${provider.kind} provider is already registered.`)
    this.providers.set(provider.kind, provider)
    return { dispose: () => { if (this.providers.get(provider.kind) === provider) this.providers.delete(provider.kind) } }
  }
  /** Opens a custom document's tab at once, active, clean, with no model: the editor shows nothing while it is active. */
  openCustom(kind: CustomDocumentKind, name: string, connectionId: string | undefined, database: string): QueryDocument {
    if (this.disposed) throw new Error('The document service is disposed.')
    if (!this.providers.has(kind)) throw new Error(`No ${kind} provider is registered.`)
    const targetId = connectionId ? this.options.target?.(connectionId) : undefined
    const document: QueryDocument = { id: crypto.randomUUID(), name, database, connectionId, ...targetId ? { targetId } : {}, dirty: false, savedVersionId: null, kind }
    this.customs.set(document.id, kind)
    this.changed({ ...this.getSnapshot(), documents: [...this.getSnapshot().documents, document] })
    this.activate(document.id)
    return document
  }
  /** A kept custom document reopened (AG-6g): active, unsaved, on its connection target with no live connection until that target connects. */
  openKeptCustom(kind: CustomDocumentKind, name: string, database: string, targetId: string | undefined, replaceId?: string): QueryDocument {
    if (this.disposed) throw new Error('The document service is disposed.')
    if (!this.providers.has(kind)) throw new Error(`No ${kind} provider is registered.`)
    // Providers call here after decoding the new draft. Retire outstanding reads, bindings and
    // mounted control state before the provider installs the replacement under the same tab ID.
    if (replaceId) {
      const existing = this.get(replaceId)
      if (existing?.kind !== kind || this.closeRefusal(replaceId)) throw new Error('This draft cannot be replaced.')
      this.provider(replaceId)!.closed(replaceId)
      this.replace(replaceId, { name, database, targetId, connectionId: undefined, dirty: true,
        draftGeneration: (existing.draftGeneration ?? 0) + 1 })
      this.activate(replaceId)
      return this.get(replaceId)!
    }
    const document: QueryDocument = { id: crypto.randomUUID(), name, database, ...targetId ? { targetId } : {}, dirty: true, savedVersionId: null, kind }
    this.customs.set(document.id, kind)
    this.changed({ ...this.getSnapshot(), documents: [...this.getSnapshot().documents, document] })
    this.activate(document.id)
    return document
  }
  /** What hot exit and AutoRecover keep of a custom document: its provider's state, if it keeps one. */
  keepCustom(id: string): string | undefined { return this.provider(id)?.keep?.(id) }
  /** Reopens a kept custom document through its kind's provider; throws when none keeps that kind or the state is unreadable. */
  reopenKept(kind: CustomDocumentKind, kept: KeptCustomDocument): QueryDocument {
    const provider = this.providers.get(kind)
    if (!provider?.reopenKept) throw new Error(`${kept.name} could not be reopened.`)
    return provider.reopenKept(kept)
  }
  /** Whether a reopened custom document follows its target's automatic reconnect. */
  attachesOnReconnect(id: string): boolean { return this.provider(id)?.attachesOnReconnect?.(id) ?? false }
  /** A custom document's unsaved state, as its provider says. */
  setDirty(id: string, dirty: boolean): void { if (this.customs.has(id) && this.get(id)?.dirty !== dirty) this.replace(id, { dirty }) }
  /** What changes with every edit: strictly monotonic across primary, secondary, and retired secondary models (equal to model.getVersionId() for single-model tabs). */
  revision(id: string): number {
    const entry = this.entries.get(id)
    if (entry) return entry.model.getVersionId() + (entry.secondaryModel?.getVersionId() ?? 0) + entry.retiredSecondaryVersions
    return this.provider(id)?.revision(id) ?? 0
  }
  /** What changes with every edit to a text document but not with its fill's chunks: an edit someone made since it was taken. */
  editRevision(id: string): number { return this.entries.get(id)?.edits ?? this.revision(id) }
  /** Whether a document has changes Save would keep, counting typing during its fill, which marks it dirty only once the fill ends. */
  hasUnsavedEdits(id: string): boolean { return !!this.get(id)?.dirty || !!this.entries.get(id)?.fill?.userEdited }
  /** Whether a custom document moves to a reconnected connection on `server` (a designer only to its own server). */
  follows(id: string, server: string): boolean { return this.provider(id)?.follows(id, server) ?? false }
  canFollowTarget(id: string, targetId: string): boolean { return this.provider(id)?.canFollowTarget?.(id, targetId) ?? false }
  coalesceTarget(id: string, fromTargetId: string, toTargetId: string): boolean { return this.provider(id)?.coalesceTarget?.(id, fromTargetId, toTargetId) ?? false }
  rebindCustomTarget(id: string, connectionId: string, targetId: string): boolean { return this.provider(id)?.rebindKeptTarget?.(id, connectionId, targetId) ?? false }
  /** Whether File › Save All saves the document: every text document, and the custom ones whose provider says so. */
  inSaveAll(id: string): boolean { return this.provider(id)?.inSaveAll ?? true }
  /** Whether File › Save means anything for the document: every text document does, a custom one unless its provider says not. */
  savable(id: string): boolean { return !this.isFilling(id) && this.provider(id)?.saves !== false }
  /** Why the document cannot close now (a custom document saving), or undefined. */
  closeRefusal(id: string): string | undefined { return this.provider(id)?.canClose(id) }
  /**
   * Why a connection cannot be disconnected now: a custom document on it is running DDL (an Apply or a Save), which a
   * disconnect would cancel partway without asking. Undefined when none is.
   */
  connectionBusy(connectionId: string): string | undefined {
    for (const document of this.getSnapshot().documents) {
      const refusal = document.connectionId === connectionId ? this.closeRefusal(document.id) : undefined
      if (refusal) return refusal
    }
    return undefined
  }
  /** The editor area focuses a text document's visible view, which may be a plan graph. False defers until it renders. */
  useTextFocus(focus: (id: string) => boolean): Disposable {
    this.textFocus = focus
    return { dispose: () => { if (this.textFocus === focus) this.textFocus = undefined } }
  }
  /** Focus to the active document's visible view, or wait until its editor group renders it. */
  focusActive(): void {
    const id = this.getSnapshot().activeId, provider = this.provider(id)
    if (provider) { focusWindowOf(mainDocument()); provider.focus(id); return }
    if (this.textFocus) { this.pendingFocus = this.textFocus(id) ? '' : id; this.pendingFocusInput = windows.inputRevision; return }
    const editor = this.boundEditor, targetModel = this.activeModel(id)
    if (editor && targetModel && editor.getModel() === targetModel && (this.follower === editor || this.secondaryFollower === editor || this.shown.get(editor)?.id === id)) {
      this.pendingFocus = ''
      focusWindowOf(editor.getContainerDomNode?.())
      editor.focus()
    } else this.pendingFocus = id
  }
  /** For a document that draws what takes its focus only once its whole text is read (a deadlock graph): gives it the focus that
   *  waits for it, unless the user has done something since, which that focus then never overrides. */
  focusWaiting(id: string): void {
    if (this.pendingFocus !== id || this.getSnapshot().activeId !== id) return
    if (focusHeld() || this.pendingFocusInput !== windows.inputRevision) this.pendingFocus = ''
    else this.focusActive()
  }
  /** Focus to custom document `id`, if it is still the active one, for a read that lands after it opened: inside its window only, which does not
   *  come forward, as the user may be in another application or window by then. */
  focusAfterRead(id: string): void { if (this.getSnapshot().activeId === id) this.provider(id)?.focus(id) }
  /** Focus went somewhere other than the editor area (Object Explorer, a toast): a focus still waiting for an editor lapses. */
  dropPendingFocus(): void { this.pendingFocus = ''; this.pendingReveal = undefined }
  /** Inserts `text` at the caret or selection of `id`'s active SQL model as one undoable edit. */
  insertAtCaret(id: string, text: string): boolean {
    const entry = this.entries.get(id), document = this.get(id)
    if (this.disposed || !entry || !document || !isQueryDocument(document)) return false
    const model = this.activeModel(id)
    if (!model) return false
    const view = this.editorOf(id) ?? (this.follower?.getModel() === model ? this.follower : this.secondaryFollower?.getModel() === model ? this.secondaryFollower : undefined)
    if (view) {
      const sel = view.getSelection()
      const pos = view.getPosition() ?? { lineNumber: model.getLineCount(), column: model.getLineMaxColumn(model.getLineCount()) }
      const range = sel ?? { startLineNumber: pos.lineNumber, startColumn: pos.column, endLineNumber: pos.lineNumber, endColumn: pos.column }
      view.pushUndoStop()
      view.executeEdits('queryHistory', [{ range, text, forceMoveMarkers: true }])
      view.pushUndoStop()
      this.activate(id)
      this.focusActive()
      return true
    }
    const isSecondary = document.multiMode === 'cross' && document.crossView !== 'file' && document.activePane === 'secondary'
    const saved = isSecondary ? entry.secondaryViewState : entry.viewState
    const savedCursor = saved && 'line' in saved ? collapsedCursor(saved.line, saved.column) : saved?.cursorState?.[0]
    const lineCount = model.getLineCount()
    const startLine = savedCursor ? Math.min(Math.max(1, savedCursor.selectionStart.lineNumber), lineCount) : lineCount
    const startCol = savedCursor ? Math.min(Math.max(1, savedCursor.selectionStart.column), model.getLineMaxColumn(startLine)) : model.getLineMaxColumn(lineCount)
    const endLine = savedCursor ? Math.min(Math.max(1, savedCursor.position.lineNumber), lineCount) : lineCount
    const endCol = savedCursor ? Math.min(Math.max(1, savedCursor.position.column), model.getLineMaxColumn(endLine)) : model.getLineMaxColumn(endLine)
    const forward = startLine < endLine || (startLine === endLine && startCol <= endCol)
    const range = forward
      ? { startLineNumber: startLine, startColumn: startCol, endLineNumber: endLine, endColumn: endCol }
      : { startLineNumber: endLine, startColumn: endCol, endLineNumber: startLine, endColumn: startCol }
    model.pushStackElement()
    model.pushEditOperations([], [{ range, text }], () => null)
    model.pushStackElement()
    // M5: Update saved viewState with post-insert end position so activating the tab places the caret after the inserted SQL.
    const insertedLines = text.split(/\r\n|\r|\n/)
    const postLine = range.startLineNumber + insertedLines.length - 1
    const postCol = insertedLines.length === 1
      ? range.startColumn + insertedLines[0]!.length
      : insertedLines[insertedLines.length - 1]!.length + 1
    const nextCursor = collapsedCursor(postLine, postCol)
    const nextViewState: SavedView = saved
      ? 'line' in saved ? { ...saved, line: postLine, column: postCol } : { ...saved, cursorState: [nextCursor] }
      : {
          cursorState: [nextCursor],
          viewState: { scrollLeft: 0, firstPosition: { lineNumber: postLine, column: 1 }, firstPositionDeltaTop: 0 },
          contributionsState: {}
        }
    if (isSecondary) entry.secondaryViewState = nextViewState
    else entry.viewState = nextViewState
    this.activate(id)
    this.focusActive()
    return true
  }
  /** Reveals an execution's source only while its revision still matches; a hidden group's or sibling pane's editor can arrive later. */
  revealLine(id: string, line: number, revision: number, dialect?: ProviderId): boolean {
    const entry = this.entries.get(id), document = this.get(id)
    if (this.disposed || !entry || !document || this.revision(id) !== revision) return false
    const model = this.modelFor(id, dialect)
    if (!model || !Number.isInteger(line) || line < 1 || line > model.getLineCount()) return false
    if (document.multiMode === 'cross' && document.crossView !== 'file' && dialect) {
      this.setActivePane(id, dialect === 'bigquery' ? 'secondary' : 'primary')
    }
    this.pendingReveal = { id, line, revision, ...dialect ? { dialect } : {} }
    this.pendingFocus = id
    this.activate(id)
    const view = this.editorOf(id) ?? (this.follower?.getModel() === model ? this.follower : this.secondaryFollower?.getModel() === model ? this.secondaryFollower : undefined)
    if (view) this.applyPendingReveal(view, id)
    this.focusActive()
    return true
  }
  private applyPendingReveal(instance: editor.IStandaloneCodeEditor, id: string): void {
    const pending = this.pendingReveal
    if (!pending || pending.id !== id) return
    if (this.revision(id) !== pending.revision) {
      this.pendingReveal = undefined
      if (this.pendingFocus === id) this.pendingFocus = ''
      return
    }
    const targetModel = this.modelFor(id, pending.dialect)
    if (!targetModel || instance.getModel() !== targetModel) return
    this.pendingReveal = undefined
    instance.setPosition({ lineNumber: pending.line, column: 1 })
    instance.revealLineInCenter(pending.line)
  }
  /** Which document shows after the active one closes; without one (or when it names none open), the next in order. */
  useCloseSuccessor(successor: (closing: string) => string | undefined): Disposable {
    this.successor = successor
    return { dispose: () => { if (this.successor === successor) this.successor = undefined } }
  }
  /** The tabs and active document once `id` closes: `afterClose`'s, with the active one handed to the successor. */
  private closing(id: string): { tabs: QueryDocument[]; activeId: string } {
    const current = this.getSnapshot(), next = afterClose(current.documents, current.activeId, id)
    if (current.activeId !== id) return next
    const preferred = this.successor?.(id)
    return preferred && preferred !== id && next.tabs.some(document => document.id === preferred) ? { ...next, activeId: preferred } : next
  }
  private hasUnsavedFill(): boolean {
    for (const entry of this.entries.values()) if (entry.fill?.userEdited) return true
    return false
  }
  private changed(snapshot: DocumentSnapshot): void {
    if (this.passiveActivation) {
      const active = snapshot.documents.find(document => document.id === snapshot.activeId)
      if (snapshot.activeId !== this.passiveActivation.id || active?.connectionId !== this.passiveActivation.connectionId) {
        this.passiveActivation = undefined
      }
    }
    const unsavedFill = this.hasUnsavedFill()
    const { unsavedFill: _previous, ...base } = snapshot
    this.publish(unsavedFill ? { ...base, unsavedFill: true } : base)
    this.events.emit({ type: 'documents.changed' })
  }
  private replace(id: string, patch: Partial<Omit<QueryDocument, 'id'>>): void {
    if (!this.get(id) || this.disposed) return
    const current = this.getSnapshot()
    this.changed({ ...current, documents: current.documents.map(document => document.id === id ? { ...document, ...patch } : document) })
  }
  /** A name change from the document's owner (a save, a designer's table name) goes under the user's rename, if any. */
  update(id: string, patch: DocumentPatch): void {
    const { name, ...rest } = patch
    const previous = this.get(id)
    const switched = patch.connectionId ? this.switchProvider(id, patch.connectionId) : undefined
    const welcomed = !!switched && this.welcomeFor(id, switched)
    const applyDefaultReadOnly = patch.connectionId && patch.connectionId !== previous?.connectionId
      && previous?.readOnlyLock === undefined && patch.readOnlyLock === undefined
      && !previous?.multiMode && !isCustomKind(previous?.kind) && this.options.readOnly?.(patch.connectionId)
    this.replace(id, { ...rest, ...applyDefaultReadOnly ? { readOnlyLock: true } : {}, ...name === undefined ? {} : this.named(id, name), ...switched ? { provider: switched === 'sqlserver' ? undefined : switched } : {} })
    const document = switched && this.get(id)
    if (document && !welcomed && (this.entries.get(id)?.model.getValueLength() ?? 0) > 0) this.options.providerChanged?.(document)
  }
  /** Gives an untouched welcome query its new engine's own sample, and says whether it was one. Its text is Varia's, so no undo brings the
   *  other engine's back and the tab stays as saved as it was. Called before the new connection is published: what follows the text of a
   *  connected tab (BigQuery's dry runs) would take the swap for the user's edit. */
  private welcomeFor(id: string, provider: ProviderId): boolean {
    const document = this.get(id), model = this.entries.get(id)?.model
    if (!document || document.file || !model || !mayBeWelcomeQuery(model.getValueLength()) || !isWelcomeQuery(model.getValue())) return false
    const text = provider === 'bigquery' ? bigQueryWelcomeQueryText : welcomeQueryText
    model.setValue(text.replace(/\n/g, model.getEOL()))
    if (!document.dirty) this.replace(id, { savedVersionId: model.getAlternativeVersionId(), dirty: false })
    return true
  }
  /**
   * A query that moves to a connection of another engine takes that engine and its language, and its markers go; it
   * keeps both when it disconnects. Returns the new engine, or undefined when it did not change.
   */
  private switchProvider(id: string, connectionId: string): ProviderId | undefined {
    const document = this.get(id), model = this.entries.get(id)?.model, provider = this.options.provider?.(connectionId)
    if (this.disposed || !document || document.multiMode || !model || !provider || !isQueryDocument(document) || provider === (document.provider ?? 'sqlserver')) return undefined
    this.options.setLanguage?.(model, queryLanguages[provider])
    return provider
  }
  private named(id: string, name: string): Pick<QueryDocument, 'name'> | Pick<QueryDocument, 'baseName'> {
    return this.get(id)?.baseName !== undefined ? { baseName: name } : { name }
  }
  /**
   * Rename Tab: the tab shows `value` (trimmed, without control characters, at most 128 characters) until it is renamed
   * again; an empty name, or the name it would have anyway, takes the rename away. Returns whether the name changed.
   */
  rename(id: string, value: string): boolean {
    const document = this.get(id)
    if (!document || this.disposed) return false
    const name = cleanTabName(value), base = document.baseName ?? document.name
    if (!name || name === base) {
      if (document.baseName === undefined) return false
      this.replace(id, { name: base, baseName: undefined })
      return true
    }
    if (name === document.name && document.baseName !== undefined) return false
    this.replace(id, { name, baseName: base })
    return true
  }
  /** Moves a text tab to the boundary between the shelves, keeping the rest in their current order. */
  setPinned(id: string, pinned: boolean): boolean {
    const current = this.getSnapshot(), document = this.get(id)
    if (!document || (!this.entries.has(id) && !isKeptCustomKind(document.kind)) || this.disposed || (pinned && this.isFilling(id)) || !!document.pinned === pinned) return false
    const documents = current.documents.filter(tab => tab.id !== id)
    const firstUnpinned = documents.findIndex(tab => !tab.pinned)
    documents.splice(firstUnpinned < 0 ? documents.length : firstUnpinned, 0, { ...document, pinned })
    this.changed({ ...current, documents })
    return true
  }
  /** Where a new tab on `connectionId` starts when nothing names a database: the connection's own default database or
   *  dataset when it has one, otherwise `master` on SQL Server and `''` (no default dataset) on BigQuery. */
  defaultDatabase(connectionId: string | undefined, provider?: ProviderId): string {
    if (!connectionId) return provider === 'bigquery' ? '' : 'master'
    const database = this.options.database?.(connectionId)
    if (database) return database
    return (this.options.provider?.(connectionId) ?? provider) === 'bigquery' ? '' : 'master'
  }
  /** The engine `source`'s database belongs to, which a new query or opened file takes from it: its server's, connected or
   *  not (a page of a disconnected server keeps its target), else a single-server query's own. Undefined when it names none. */
  inheritedProvider(source: QueryDocument | undefined): ProviderId | undefined {
    if (!source) return undefined
    const server = source.connectionId ?? source.targetId
    return (server ? this.options.provider?.(server) : undefined) ?? (isQueryDocument(source) && !source.multiMode ? source.provider : undefined)
  }
  /** Database (or BigQuery dataset) a new query or opened file inherits from `source` on `connectionId`; `provider` overrides
   *  the source's engine. A single-server BigQuery query tab's `''` is an explicit `<no default dataset>` choice and is kept;
   *  a page of no known server, or a tab of another engine, has no usable database, so it falls back to `defaultDatabase`. */
  inheritedDatabase(source: QueryDocument | undefined, connectionId: string | undefined, provider?: ProviderId): string {
    const known = this.inheritedProvider(source)
    const effective = (connectionId ? this.options.provider?.(connectionId) : undefined) ?? provider ?? known
    const fallback = this.defaultDatabase(connectionId, effective)
    if (!source || !known && !connectionId && !isQueryDocument(source)) return fallback
    if ((known ?? 'sqlserver') !== (effective ?? 'sqlserver')) return fallback
    if (isQueryDocument(source) && !source.multiMode && effective === 'bigquery') return source.database
    return source.database || fallback
  }
  newQuery(sql = '', name?: string, connectionId?: string | null, database?: string, unsaved = false, provider?: ProviderId): QueryDocument {
    const conn = connectionId === undefined ? this.active?.connectionId : (connectionId ?? undefined)
    const inheritActive = connectionId === undefined || (conn !== undefined && conn === this.active?.connectionId)
    const resolvedProvider = (conn ? this.options.provider?.(conn) : undefined) ?? provider ?? (inheritActive ? this.inheritedProvider(this.active) : undefined)
    const db = database ?? (inheritActive ? this.inheritedDatabase(this.active, conn, resolvedProvider) : this.defaultDatabase(conn, resolvedProvider))
    return this.create(name ?? `SQLQuery${++this.queryCounter}.sql`, sql, db, conn, unsaved, undefined, undefined, resolvedProvider)
  }
  /** `eol` is an opened file's line ending: the model takes it, normalizing a file whose line endings were mixed. */
  create(name: string, sql: string, database: string, connectionId?: string, unsaved = false, file?: QueryDocument['file'], eol?: LineEnding, provider?: ProviderId): QueryDocument {
    return this.add(name, sql, database, connectionId, unsaved, file, undefined, false, eol ?? this.options.newLineEnding, provider ? { provider } : {})
  }
  /** Opens a Same-Engine Multi-Server or Cross-Engine SELECT query tab. */
  openMultiQuery(o: OpenMultiQueryOptions, viewState?: SavedView, secondaryViewState?: SavedView): QueryDocument {
    if (this.disposed) throw new Error('The document service is disposed.')
    const id = crypto.randomUUID()
    const name = o.name ?? `SQLQuery${++this.queryCounter}.sql`
    const eol = o.eol ?? this.options.newLineEnding
    const targets = o.targets.map(target => ({ ...target }))
    if (o.mode === 'same') {
      const resolvedProvider: ProviderId = o.provider ?? targets[0]?.provider ?? 'sqlserver'
      const provider = resolvedProvider === 'sqlserver' ? undefined : resolvedProvider
      const text = o.sql ?? ''
      const model = this.createModel(text, documentUri(id), queryLanguages[resolvedProvider])
      if (this.options.modelOptions) model.updateOptions(this.options.modelOptions())
      if (eol) model.setEOL(eol === 'crlf' ? 1 : 0)
      const dirty = !!o.unsaved && (!!o.file || text.length > 0)
      const document: QueryDocument = {
        id, name, ...o.baseName !== undefined ? { baseName: o.baseName } : {}, database: '', file: o.file,
        dirty, savedVersionId: dirty ? null : model.getAlternativeVersionId(),
        ...provider ? { provider } : {}, ...o.pinned ? { pinned: true } : {},
        ...this.multiReadOnlyDefault(targets),
        multiMode: 'same', multiTargets: targets
      }
      const subscription = model.onDidChangeContent(() => this.handleModelContentChange(id, model))
      this.entries.set(id, { model, subscription, retiredSecondaryVersions: 0, viewState, edits: model.getVersionId() })
      this.insertDocument(document)
      return document
    }
    let crossView: 'split' | 'file' = o.crossView ?? 'split'
    let primaryText = o.sql ?? ''
    let secondaryText: string | undefined = o.bigQuerySql
    if (crossView === 'split') {
      if (secondaryText === undefined) {
        if (primaryText.length > 0) {
          const parsed = splitForEditing(primaryText)
          if (parsed.ok) {
            primaryText = parsed.sqlserver
            secondaryText = parsed.bigquery
          } else {
            crossView = 'file'
          }
        } else {
          secondaryText = ''
        }
      }
    } else if (secondaryText !== undefined) {
      primaryText = serializeCrossEngineSql(primaryText, secondaryText, eol === 'crlf' ? '\r\n' : '\n')
    }
    const model = this.createModel(primaryText, documentUri(id), queryLanguages.sqlserver)
    if (this.options.modelOptions) model.updateOptions(this.options.modelOptions())
    if (eol) model.setEOL(eol === 'crlf' ? 1 : 0)
    const secondary = crossView === 'split' ? this.createSecondaryModel(id, secondaryText ?? '', eol) : undefined
    const hasText = primaryText.length > 0 || (secondary?.model.getValueLength() ?? 0) > 0
    const dirty = !!o.unsaved && (!!o.file || hasText)
    const document: QueryDocument = {
      id, name, ...o.baseName !== undefined ? { baseName: o.baseName } : {}, database: '', file: o.file,
      dirty, savedVersionId: dirty ? null : model.getAlternativeVersionId(),
      ...o.pinned ? { pinned: true } : {},
      multiMode: 'cross', multiTargets: targets, crossView, activePane: 'primary'
    }
    const subscription = model.onDidChangeContent(() => this.handleModelContentChange(id, model))
    const actualEol: LineEnding = model.getEOL() === '\r\n' ? 'crlf' : 'lf'
    const savedCrossBaseline = dirty ? undefined : {
      text: secondary ? serializeCrossEngineSql(model.getValue(), secondary.model.getValue(), actualEol === 'crlf' ? '\r\n' : '\n') : model.getValue(),
      eol: actualEol
    }
    this.entries.set(id, {
      model, subscription,
      ...secondary ? { secondaryModel: secondary.model, secondarySubscription: secondary.subscription, savedSecondaryVersionId: dirty ? null : secondary.model.getAlternativeVersionId() } : {},
      ...savedCrossBaseline ? { savedCrossBaseline } : {},
      retiredSecondaryVersions: 0, viewState, ...secondaryViewState ? { secondaryViewState } : {}, edits: model.getVersionId() + (secondary?.model.getVersionId() ?? 0)
    })
    this.insertDocument(document)
    return document
  }
  /** Moves `queryCounter` past `SQLQueryN.sql` names so later new queries never duplicate a reopened or recovered tab. */
  private noteQueryName(name: string): void {
    const number = /^SQLQuery(\d+)\.sql$/i.exec(name)?.[1]
    if (number && Number(number) < 1_000_000) this.queryCounter = Math.max(this.queryCounter, Number(number))
  }
  /** Finds an untouched welcome tab with the same name as a recovered query so recovery never creates duplicate tab names. */
  private findCollidingWelcomeTab(name: string): QueryDocument | undefined {
    const target = name.toLowerCase()
    return this.getSnapshot().documents.find(doc => {
      if (doc.name.toLowerCase() !== target || !isQueryDocument(doc) || doc.dirty || doc.file || doc.pinned || doc.multiMode || doc.baseName !== undefined) return false
      const entry = this.entries.get(doc.id)
      return !!entry && !entry.fill && mayBeWelcomeQuery(entry.model.getValueLength()) && isWelcomeQuery(entry.model.getValue())
    })
  }
  /**
   * Opens a query AutoRecover kept: its text, unsaved, with no connection, its line ending, and its original file when
   * main registered it again. A large value has no bracket matching or colours, as `openText` opens it.
   */
  restore(name: string, text: string, kind: KeptDocumentKind, eol: LineEnding, file?: QueryDocument['file'], provider?: ProviderId, jobKey?: string,
    multi?: { readonly multiMode: 'same' | 'cross'; readonly multiTargets: readonly MultiDocumentTarget[]; readonly crossView?: 'split' | 'file' }): QueryDocument {
    // A kept custom document's copy is its state, which its service reopens (reopenKept), never as text.
    if (isKeptCustomKind(kind)) throw new Error(`${name} could not be reopened.`)
    this.noteQueryName(name)
    const colliding = this.findCollidingWelcomeTab(name)
    const document = kind === 'sql' && multi
      ? this.openMultiQuery({
        mode: multi.multiMode,
        targets: multi.multiTargets,
        name,
        sql: text,
        ...multi.crossView ? { crossView: multi.crossView } : {},
        unsaved: true,
        file,
        eol,
        ...provider ? { provider } : {}
      })
      : this.add(name, text, kind !== 'sql' || provider === 'bigquery' ? '' : 'master', undefined, true, file, kind === 'sql' ? undefined : kind, kind !== 'sql' && text.length > gridLimits.documentBracketChars, eol, { ...provider ? { provider } : {}, ...kind === 'sql' && jobKey ? { jobKey } : {} })
    if (colliding) {
      if (!colliding.connectionId && !colliding.targetId) {
        const entry = this.entries.get(colliding.id)
        if (entry) this.closeText(colliding.id, entry, false)
      } else {
        this.replace(colliding.id, { name: `SQLQuery${++this.queryCounter}.sql` })
      }
    }
    return document
  }
  /**
   * Opens a value from the results as a text document: no connection, not dirty, in its language. A long text opens
   * with its first 16,384 characters and appends 131,072 a frame without undo stops, so a 4 MB value never blocks the
   * window; the document counts as saved once the last chunk is in. A value over 65,536 characters has no bracket
   * matching or bracket colours, which Monaco would compute over all of it at once.
   */
  openText(o: TextDocument): QueryDocument {
    const first = chunkEnd(o.text, 0, gridLimits.documentFirstChunk)
    const document = this.add(o.name, o.text.slice(0, first), o.database ?? '', o.connectionId, false, o.file, o.kind, o.text.length > gridLimits.documentBracketChars, o.eol)
    if (first < o.text.length) this.fill(document.id, o.text, first)
    return document
  }
  /**
   * Opens a tab hot exit kept: its name (and the user's rename), text, line ending, file, unsaved state and database,
   * with no connection; `lastServer` remembers its server. New queries are numbered after the reopened ones.
   */
  reopen(o: RestoredDocument): QueryDocument {
    if (isKeptCustomKind(o.kind)) throw new Error(`${o.name} could not be reopened.`)
    const kind = o.kind === 'sql' ? undefined : o.kind
    this.noteQueryName(o.baseName ?? o.name)
    if (!kind && o.multiMode) {
      const targets: MultiDocumentTarget[] = (o.multiTargets ?? []).map(target => ({
        ...target.targetId !== undefined ? { targetId: target.targetId, attachWanted: target.attachWanted ?? false } : {},
        provider: target.provider,
        database: target.database,
        enabled: target.enabled,
        ...target.lastServer ? { lastServer: target.lastServer } : {}
      }))
      return this.openMultiQuery({
        mode: o.multiMode,
        targets,
        name: o.name,
        ...o.baseName ? { baseName: o.baseName } : {},
        sql: o.text,
        ...o.crossView ? { crossView: o.crossView } : {},
        unsaved: o.dirty,
        file: o.file,
        eol: o.eol,
        ...o.pinned ? { pinned: true } : {},
        ...o.provider ? { provider: o.provider } : {}
      }, o.position, o.secondaryPosition)
    }
    const extra = { ...o.baseName ? { baseName: o.baseName } : {}, ...!kind && o.server ? { lastServer: o.server } : {}, ...o.provider ? { provider: o.provider } : {}, ...!kind && o.jobKey ? { jobKey: o.jobKey } : {}, ...!kind && o.targetId ? { targetId: o.targetId, attachWanted: o.attachWanted ?? false, sessionNotice: 'restarted' as const } : {}, ...o.pinned ? { pinned: true } : {} }
    return this.add(o.name, o.text, kind ? '' : o.database ?? (o.provider === 'bigquery' ? '' : 'master'), undefined, o.dirty, o.file, kind, !!kind && o.text.length > gridLimits.documentBracketChars, o.eol, extra, kind ? undefined : o.position)
  }
  /** Whether a large value is still being appended to the document: its text is not all there yet. */
  isFilling(id: string): boolean { return !!this.entries.get(id)?.fill }
  private isEntryDirty(document: QueryDocument, entry: DocumentEntry): boolean {
    if (document.multiMode === 'cross' && entry.savedCrossBaseline
      && (document.savedVersionId === null || (!!entry.secondaryModel && (entry.savedSecondaryVersionId === null || entry.savedSecondaryVersionId === undefined)))) {
      if (!document.file && entry.model.getValueLength() === 0 && (entry.secondaryModel?.getValueLength() ?? 0) === 0) return false
      const eol: LineEnding = entry.model.getEOL() === '\r\n' ? 'crlf' : 'lf'
      if (eol !== entry.savedCrossBaseline.eol) return true
      const current = entry.secondaryModel
        ? serializeCrossEngineSql(entry.model.getValue(), entry.secondaryModel.getValue(), eol === 'crlf' ? '\r\n' : '\n')
        : entry.model.getValue()
      return current !== entry.savedCrossBaseline.text
    }
    const primaryDirty = document.savedVersionId === null
      ? !!document.file || entry.model.getValueLength() > 0 || (entry.secondaryModel?.getValueLength() ?? 0) > 0
      : entry.model.getAlternativeVersionId() !== document.savedVersionId
    if (primaryDirty) return true
    if (!entry.secondaryModel) return false
    return entry.savedSecondaryVersionId === null || entry.savedSecondaryVersionId === undefined
      ? !!document.file || entry.model.getValueLength() > 0 || entry.secondaryModel.getValueLength() > 0
      : entry.secondaryModel.getAlternativeVersionId() !== entry.savedSecondaryVersionId
  }
  private handleModelContentChange(id: string, model: editor.ITextModel): void {
    const entry = this.entries.get(id)
    if (!entry || (entry.model !== model && entry.secondaryModel !== model)) return
    if (entry.syncing) return
    if (this.pendingReveal?.id === id) this.dropPendingFocus()
    const fill = entry.fill
    if (!fill?.appending) entry.edits++
    this.notifyContentChanged(id)
    const current = this.get(id)
    if (!current) return
    if (fill) {
      if (!fill.appending && !fill.userEdited) {
        fill.userEdited = true
        this.changed(this.getSnapshot())
      }
      return
    }
    const dirty = this.isEntryDirty(current, entry)
    // SQL never enters a React snapshot; ordinary typing only publishes a dirty transition.
    if (dirty !== current.dirty) this.replace(id, { dirty })
  }
  private createSecondaryModel(id: string, text: string, eol?: LineEnding): { model: editor.ITextModel; subscription: Disposable } {
    const model = this.createModel(text, secondaryDocumentUri(id), queryLanguages.bigquery)
    if (this.options.modelOptions) model.updateOptions(this.options.modelOptions())
    if (eol) model.setEOL(eol === 'crlf' ? 1 : 0)
    const subscription = model.onDidChangeContent(() => this.handleModelContentChange(id, model))
    return { model, subscription }
  }
  private disposeSecondaryModel(id: string, entry: DocumentEntry): void {
    if (!entry.secondaryModel) return
    const secondary = entry.secondaryModel
    entry.retiredSecondaryVersions += secondary.getVersionId()
    for (const [instance, shown] of this.shown) {
      if (shown.id === id && shown.pane === 'secondary') {
        this.rememberView(instance)
        instance.setModel(null)
        this.shown.set(instance, { id: '', pane: 'secondary' })
      }
    }
    entry.secondarySubscription?.dispose()
    secondary.dispose()
    entry.secondaryModel = undefined
    entry.secondarySubscription = undefined
    entry.savedSecondaryVersionId = undefined
    entry.secondaryViewState = undefined
  }
  private insertDocument(document: QueryDocument): void {
    const current = this.getSnapshot(), documents = [...current.documents]
    const firstUnpinned = document.pinned ? documents.findIndex(tab => !tab.pinned) : -1
    documents.splice(firstUnpinned < 0 ? documents.length : firstUnpinned, 0, document)
    this.changed({ ...current, documents })
    this.activate(document.id)
  }
  private add(name: string, text: string, database: string, connectionId: string | undefined, unsaved: boolean, file: QueryDocument['file'], kind?: Exclude<DocumentKind, 'sql'>, plain = false, eol?: LineEnding,
    extra: Pick<QueryDocument, 'baseName' | 'lastServer' | 'pinned' | 'targetId' | 'attachWanted' | 'sessionNotice' | 'provider' | 'jobKey'> = {}, viewState?: SavedView): QueryDocument {
    if (this.disposed) throw new Error('The document service is disposed.')
    const id = crypto.randomUUID()
    // A query opened on a connection takes its engine; one without keeps the engine it was given. SQL Server is the
    // absence of one, so only a value or a SQL Server query carries none.
    const { provider: given, ...rest } = extra
    const provider = kind ? undefined : (connectionId ? this.options.provider?.(connectionId) : undefined) ?? given
    extra = provider && provider !== 'sqlserver' ? { ...rest, provider } : rest
    const model = this.createModel(text, documentUri(id), documentInfo({ kind, provider: extra.provider }).language)
    const modelOptions = this.options.modelOptions?.()
    if (plain) model.updateOptions({ ...modelOptions, bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } })
    else if (modelOptions) model.updateOptions(modelOptions)
    // Before the saved version is read: setting the line ending is a change, though not one Undo reverts.
    if (eol) model.setEOL(eol === 'crlf' ? 1 : 0)
    const targetId = !kind && connectionId ? this.options.target?.(connectionId) : undefined
    const readOnlyLock = !kind && connectionId && this.options.readOnly?.(connectionId) ? true : undefined
    // A recovered file can have an unsaved deletion of its entire contents.
    const dirty = unsaved && (!!file || text.length > 0)
    const document: QueryDocument = { id, name, database, connectionId, file, dirty, savedVersionId: dirty ? null : model.getAlternativeVersionId(), ...kind ? { kind } : {}, ...targetId ? { targetId, attachWanted: true } : {}, ...readOnlyLock ? { readOnlyLock } : {}, ...extra }
    const subscription = model.onDidChangeContent(() => this.handleModelContentChange(id, model))
    this.entries.set(id, { model, subscription, retiredSecondaryVersions: 0, plain, viewState, edits: model.getVersionId() })
    this.insertDocument(document)
    return document
  }
  /** Appends `text` from `at`, a chunk a frame, until the end or until the document closes. */
  private fill(id: string, text: string, at: number): void {
    const entry = this.entries.get(id)
    if (!entry) return
    let finish = () => {}
    const done = new Promise<void>(resolve => { finish = resolve })
    const fill: Fill = entry.fill = { appending: false, userEdited: false, done, finish }
    entry.numberChars = lineNumberChars(text, defaultNumberChars)
    for (const [instance, shown] of this.shown) if (shown.id === id) this.sizeNumbers(instance, entry)
    const step = () => {
      if (this.disposed || this.entries.get(id) !== entry || entry.fill !== fill) { fill.finish(); return }
      const { model } = entry, end = chunkEnd(text, at), line = model.getLineCount(), column = model.getLineMaxColumn(line)
      fill.appending = true
      try { model.applyEdits([{ range: { startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column }, text: text.slice(at, end) }]) }
      finally { fill.appending = false }
      at = end
      if (at < text.length) { this.frame(step); return }
      entry.fill = undefined
      // Typing during the fill is not part of the value, so it leaves the document dirty.
      this.replace(id, { savedVersionId: fill.userEdited ? null : model.getAlternativeVersionId(), dirty: fill.userEdited })
      fill.finish()
    }
    this.frame(step)
  }
  /** Live editors and tabs set aside in any group or window share the same per-pane view states. */
  queryPositions(id: string): QueryPositions | undefined {
    const entry = this.entries.get(id)
    if (!entry) return
    for (const [instance, shown] of this.shown) if (shown.id === id) this.rememberView(instance)
    const position = queryPosition(entry.model, entry.viewState)
    const secondaryPosition = entry.secondaryModel && queryPosition(entry.secondaryModel, entry.secondaryViewState)
    if (position || secondaryPosition) return { ...position ? { position } : {}, ...secondaryPosition ? { secondaryPosition } : {} }
  }
  /** Keeps where `instance` was in the document it shows (caret, selection, scroll), for when it shows it again. */
  private rememberView(instance: editor.IStandaloneCodeEditor): void {
    const shown = this.shown.get(instance)
    if (!shown) return
    const entry = this.entries.get(shown.id)
    if (!entry) return
    try {
      if (shown.pane === 'secondary') {
        if (entry.secondaryModel && instance.getModel() === entry.secondaryModel) {
          const state = instance.saveViewState()
          if (state) entry.secondaryViewState = state
        }
      } else if (instance.getModel() === entry.model) {
        const state = instance.saveViewState()
        if (state) entry.viewState = state
      }
    } catch { /* Editor DOM may already belong to a closing child window. */ }
  }
  /** Matching is an editor option: on while the setting is and the document is not a large value. It changes before the
   *  model does, so it never runs over a large value. An editor about to show nothing keeps its option until the next
   *  document: changing it would redraw the one it is closing. */
  private matchBrackets(instance: editor.IStandaloneCodeEditor, entry: DocumentEntry | undefined): void {
    if (!entry) return
    const configured = this.options.matchBrackets?.() ?? true
    const mode: 'always' | 'near' | 'never' = entry.plain ? 'never' : configured === true ? 'always' : configured === false ? 'never' : configured
    if (mode !== (this.matching.get(instance) ?? 'always')) { this.matching.set(instance, mode); instance.updateOptions({ matchBrackets: mode }) }
  }
  /** Whether the editor's line numbers are not yet as wide as `entry` needs. */
  private numbersDiffer(instance: editor.IStandaloneCodeEditor, entry: DocumentEntry | undefined): boolean {
    return (entry?.numberChars ?? defaultNumberChars) !== (this.numbering.get(instance) ?? defaultNumberChars)
  }
  private sizeNumbers(instance: editor.IStandaloneCodeEditor, entry: DocumentEntry | undefined): void {
    if (!this.numbersDiffer(instance, entry)) return
    const chars = entry?.numberChars ?? defaultNumberChars
    this.numbering.set(instance, chars)
    instance.updateOptions({ lineNumbersMinChars: chars })
  }
  private showModel(instance: editor.IStandaloneCodeEditor, id: string, pane: 'primary' | 'secondary' = 'primary'): void {
    const entry = this.entries.get(id)
    const model = pane === 'secondary' ? entry?.secondaryModel : entry?.model
    this.matchBrackets(instance, entry)
    this.shown.set(instance, model ? { id, pane } : { id: '', pane })
    // A new width lays out whatever the editor holds again, so it is set between the two models. Monaco keeps the focus from
    // one model to the next, but not over none.
    const resize = this.numbersDiffer(instance, entry), focused = resize && !!model && instance.hasTextFocus()
    if (resize) { instance.setModel(null); this.sizeNumbers(instance, entry) }
    instance.setModel(model ?? null)
    if (focused) instance.focus()
    const viewState = pane === 'secondary' ? entry?.secondaryViewState : entry?.viewState
    if (model && viewState) instance.restoreViewState(editorView(model, viewState, instance))
    if (model) this.applyPendingReveal(instance, id)
  }
  private restoreDepth = 0
  get restoring(): boolean { return this.restoreDepth > 0 }
  /** Only the synchronous installation of restored documents is passive, never a user's action during I/O. */
  restorePassively(install: () => void): void {
    ++this.restoreDepth
    try { install() } finally { --this.restoreDepth }
  }
  activate(id: string, options?: { readonly reveal?: boolean }): void {
    if (id && !this.entries.has(id) && !this.customs.has(id)) return
    if (this.pendingReveal && this.pendingReveal.id !== id) this.dropPendingFocus()
    const passive = options?.reveal === false
    const event = passive ? { type: 'documents.activated' as const, tabId: id, reveal: false } : { type: 'documents.activated' as const, tabId: id }
    if (id === this.getSnapshot().activeId) {
      if (!passive && this.passiveActivation?.id === id) this.passiveActivation = undefined
      this.events.emit(event)
      return
    }
    this.passiveActivation = passive ? { id, connectionId: this.get(id)?.connectionId } : undefined
    if (this.pendingFocus !== id) this.pendingFocus = ''
    if (this.follower) { this.rememberView(this.follower); this.showModel(this.follower, id, 'primary') }
    if (this.secondaryFollower) { this.rememberView(this.secondaryFollower); this.showModel(this.secondaryFollower, id, 'secondary') }
    this.changed({ ...this.getSnapshot(), activeId: id })
    this.events.emit(event)
  }
  /**
   * Puts the documents in `ids`' order (documents it leaves out keep theirs, after it), as the editor groups show them:
   * each group's tabs in turn. Returns whether anything moved.
   */
  reorder(ids: readonly string[]): boolean {
    if (this.disposed) return false
    const current = this.getSnapshot(), place = new Map(ids.map((id, index) => [id, index]))
    const documents = [...current.documents].sort((a, b) => (place.get(a.id) ?? ids.length) - (place.get(b.id) ?? ids.length))
    if (documents.every((document, index) => document === current.documents[index])) return false
    this.changed({ ...current, documents })
    return true
  }
  /**
   * Moves a tab to `index` in the strip (clamped to its ends), as dragging it or Move Left/Right does; the order is what
   * Next and Previous Query follow. Returns whether anything moved.
   */
  move(id: string, index: number): boolean {
    const current = this.getSnapshot(), from = current.documents.findIndex(document => document.id === id)
    if (from < 0 || this.disposed || !Number.isFinite(index)) return false
    const to = Math.min(current.documents.length - 1, Math.max(0, Math.trunc(index)))
    if (to === from || !!current.documents[to].pinned !== !!current.documents[from].pinned) return false
    const documents = current.documents.filter(document => document.id !== id)
    documents.splice(to, 0, current.documents[from])
    this.changed({ ...current, documents })
    return true
  }
  /** Applies changed settings: indentation and bracket pair colorization to every open model (keeping large values uncolored), and bracket matching to the editor. */
  refreshOptions(): void {
    const options = this.options.modelOptions?.()
    if (options) {
      const plainOptions: ModelOptions = { ...options, bracketColorizationOptions: { enabled: false, independentColorPoolPerBracketType: false } }
      for (const entry of this.entries.values()) {
        entry.model.updateOptions(entry.plain ? plainOptions : options)
        entry.secondaryModel?.updateOptions(options)
      }
    }
    for (const [instance, shown] of this.shown) this.matchBrackets(instance, this.entries.get(shown.id))
  }
  /** One editor that shows whichever document is active (the single-editor workbench, and tests). */
  bindEditor(instance: editor.IStandaloneCodeEditor): Disposable {
    if (this.follower) throw new Error('A query editor is already bound.')
    this.follower = instance
    this.matching.set(instance, 'always')
    this.showModel(instance, this.getSnapshot().activeId, 'primary')
    return { dispose: () => {
      if (this.follower !== instance) return
      this.releaseEditor(instance)
      this.follower = undefined
    } }
  }
  /** Binds a secondary-pane editor (either pinned to `id`, or following the active Cross-Engine Split tab when `id` is omitted). */
  bindSecondaryEditor(instance: editor.IStandaloneCodeEditor, id?: string): Disposable {
    if (id !== undefined) {
      this.showIn(instance, id, 'secondary')
      return { dispose: () => { this.unbindSecondaryEditor(instance) } }
    }
    if (this.secondaryFollower) throw new Error('A secondary query editor is already bound.')
    this.secondaryFollower = instance
    this.matching.set(instance, 'always')
    this.showModel(instance, this.getSnapshot().activeId, 'secondary')
    return { dispose: () => { this.unbindSecondaryEditor(instance) } }
  }
  unbindSecondaryEditor(instance: editor.IStandaloneCodeEditor): void {
    if (this.secondaryFollower === instance) this.secondaryFollower = undefined
    this.releaseEditor(instance)
  }
  /** An editor group's editor shows `id` (a text document; anything else shows nothing), keeping where it was in the last one. */
  showIn(instance: editor.IStandaloneCodeEditor, id: string, pane: 'primary' | 'secondary' = 'primary'): void {
    if (this.disposed) return
    if (!this.matching.has(instance)) this.matching.set(instance, 'always')
    const entry = this.entries.get(id)
    const targetModel = (pane === 'secondary' ? entry?.secondaryModel : entry?.model) ?? null
    const previous = this.shown.get(instance)
    if (previous?.id !== id || previous.pane !== pane || instance.getModel() !== targetModel) {
      this.rememberView(instance)
      this.showModel(instance, id, pane)
    }
    this.applyPendingReveal(instance, id)
    if (this.pendingFocus === id && instance.getModel() === this.activeModel(id)) this.focusActive()
  }
  /** The editor no longer shows documents (its group closed): where it was is kept, and it lets go of the model. */
  releaseEditor(instance: editor.IStandaloneCodeEditor): void {
    if (!this.shown.has(instance)) return
    try {
      this.rememberView(instance)
      try { instance.setModel(null) } catch { /* Closing child window may already have torn down Monaco DOM. */ }
    } finally {
      this.shown.delete(instance)
      this.matching.delete(instance)
      this.numbering.delete(instance)
    }
  }
  /**
   * Saves view states and detaches every mounted editor currently displaying `id` (primary and Cross-Engine secondary)
   * before moving the document across OS windows so old-window unmount cleanup cannot overwrite saved view states.
   */
  detachDocument(id: string): void {
    if (!id || this.disposed) return
    for (const [instance, shown] of [...this.shown]) {
      if (shown.id !== id) continue
      this.rememberView(instance)
      this.shown.set(instance, { id: '', pane: shown.pane })
      try { instance.setModel(null) } catch { /* Closing popout window may already have torn down Monaco DOM. */ }
    }
  }
  /** The editor showing document `id` (matching the active pane's model when `pane` is omitted), if one does. */
  editorOf(id: string, pane?: 'primary' | 'secondary'): editor.IStandaloneCodeEditor | undefined {
    if (!id) return undefined
    const entry = this.entries.get(id)
    const targetModel = pane === 'secondary' ? entry?.secondaryModel : pane === 'primary' ? entry?.model : this.activeModel(id)
    if (!targetModel) return undefined
    for (const [instance, shown] of this.shown) {
      if (shown.id === id && instance.getModel() === targetModel) return instance
    }
    return undefined
  }
  /** All mounted editors currently showing document `id` (primary and secondary panes). */
  activeEditors(id = this.getSnapshot().activeId): readonly editor.IStandaloneCodeEditor[] {
    if (!id) return this.follower ? [this.follower] : []
    const editors: editor.IStandaloneCodeEditor[] = []
    for (const [instance, shown] of this.shown) if (shown.id === id) editors.push(instance)
    return editors
  }
  /** Finds the mounted query editor whose container or hosted widgets contain `element`. */
  editorContaining(element: Element | null): { readonly editor: editor.IStandaloneCodeEditor; readonly tabId: string; readonly pane: 'primary' | 'secondary' } | undefined {
    if (!element) return undefined
    const editorId = typeof element.closest === 'function' ? element.closest('[data-query-editor-id]')?.getAttribute('data-query-editor-id') : null
    for (const [instance, shown] of this.shown) {
      const dom = instance.getContainerDomNode?.()
      if ((dom && dom.contains(element)) || (editorId && instance.getId?.() === editorId)) {
        return { editor: instance, tabId: shown.id, pane: shown.pane }
      }
    }
    return undefined
  }
  /** The active document's focused-pane editor: the follower showing its active model, else the group editor showing it. */
  get boundEditor(): editor.IStandaloneCodeEditor | undefined {
    const activeId = this.getSnapshot().activeId
    if (!activeId) return this.follower
    const targetModel = this.activeModel(activeId)
    if (!targetModel) return this.follower
    if (this.secondaryFollower && this.secondaryFollower.getModel() === targetModel) return this.secondaryFollower
    if (this.follower && this.follower.getModel() === targetModel) return this.follower
    return this.editorOf(activeId)
  }
  getExecuteText(id = this.getSnapshot().activeId): { sql: string; startLine: number; startColumn: number } {
    const document = this.get(id), entry = this.entries.get(id)
    if (!document || !entry) return { sql: '', startLine: 1, startColumn: 1 }
    if (document.multiMode === 'cross') return { sql: this.getText(id), startLine: 1, startColumn: 1 }
    const model = entry.model
    const view = this.editorOf(id, 'primary') ?? this.follower
    const selection = view?.getModel() === model ? view.getSelection() : null
    // Any non-empty selection wins, even whitespace: an accidental one-character selection must not run the whole document.
    return selection && !selection.isEmpty() ? { sql: model.getValueInRange(selection), startLine: selection.startLineNumber, startColumn: selection.startColumn } : { sql: model.getValue(), startLine: 1, startColumn: 1 }
  }
  async runTask(action: () => Promise<unknown>): Promise<void> {
    if (this.disposed || this.getSnapshot().busy) return
    this.changed({ ...this.getSnapshot(), busy: true })
    try { await action() }
    finally { if (!this.disposed) this.changed({ ...this.getSnapshot(), busy: false }) }
  }
  /** Replaces `model`'s buffer cleanly without pushing a structural view switch onto the undo stack, preserving EOL. */
  private replaceModelValue(model: editor.ITextModel, text: string, eol: LineEnding): void {
    const sequence = eol === 'crlf' ? '\r\n' : '\n'
    const next = text.replace(/\r\n|\r|\n/g, sequence)
    model.setValue(next)
    if (model.getEOL() !== sequence) model.setEOL(eol === 'crlf' ? 1 : 0)
  }
  /** Replaces `model`'s text with one minimal undoable edit (`pushEditOperations` with explicit undo stops, never `setValue`). */
  private applyTextEdit(model: editor.ITextModel, text: string, eol: LineEnding): void {
    const sequence = eol === 'crlf' ? '\r\n' : '\n'
    model.pushStackElement()
    if (model.getEOL() !== sequence) model.pushEOL(eol === 'crlf' ? 1 : 0)
    const current = model.getValue(), next = text.replace(/\r\n|\r|\n/g, sequence)
    const minimal = computeMinimalTextEdit(current, next)
    if (minimal) {
      const from = model.getPositionAt(minimal.startOffset), to = model.getPositionAt(minimal.endOffset)
      model.pushEditOperations([], [{ range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column }, text: minimal.text }], () => null)
    }
    model.pushStackElement()
  }
  /**
   * Puts a file's text, as read again, in its document (File changed's Yes): one undoable edit of only the part that
   * changed, so the caret stays where it can, with the file's line ending; the document is clean afterwards.
   * A Cross-Engine file that cannot round-trip through both panes stays intact in File view.
   */
  reload(id: string, text: string, eol: LineEnding, file: NonNullable<QueryDocument['file']>): void {
    const document = this.get(id), entry = this.entries.get(id), model = entry?.model
    if (!document || !model || this.disposed) return
    if (entry) { entry.fill?.finish(); entry.fill = undefined }
    if (this.pendingReveal?.id === id) this.dropPendingFocus()
    if (document.multiMode === 'cross' && document.crossView !== 'file' && entry.secondaryModel) {
      const parsed = splitForEditing(text)
      if (parsed.ok) {
        entry.syncing = true
        try {
          this.applyTextEdit(model, parsed.sqlserver, eol)
          this.applyTextEdit(entry.secondaryModel, parsed.bigquery, eol)
        } finally { entry.syncing = false }
        entry.edits++
        entry.savedSecondaryVersionId = entry.secondaryModel.getAlternativeVersionId()
        entry.savedCrossBaseline = { text: serializeCrossEngineSql(model.getValue(), entry.secondaryModel.getValue(), eol === 'crlf' ? '\r\n' : '\n'), eol }
        this.replace(id, { file, ...this.named(id, file.name), savedVersionId: model.getAlternativeVersionId(), dirty: false })
        this.notifyContentChanged(id)
        return
      }
      const previous = this.getText(id)
      this.disposeSecondaryModel(id, entry)
      entry.syncing = true
      try {
        // Undo of Reload must restore the entire previous file, including GoogleSQL.
        this.replaceModelValue(model, previous, model.getEOL() === '\r\n' ? 'crlf' : 'lf')
        this.applyTextEdit(model, text, eol)
      }
      finally { entry.syncing = false }
      entry.edits++
      entry.savedCrossBaseline = { text: model.getValue(), eol }
      this.replace(id, { file, ...this.named(id, file.name), crossView: 'file', activePane: 'primary', savedVersionId: model.getAlternativeVersionId(), dirty: false })
      this.notifyContentChanged(id)
      return
    }
    this.applyTextEdit(model, text, eol)
    if (document.multiMode === 'cross') entry.savedCrossBaseline = { text: model.getValue(), eol }
    this.replace(id, { file, ...this.named(id, file.name), savedVersionId: model.getAlternativeVersionId(), dirty: false })
  }
  /** Keep the restored editor, file and undo history. Both halves of a cross-engine query undo together in File view. */
  recoverText(id: string, recovered: RecoveredDocument): boolean {
    const document = this.get(id), entry = this.entries.get(id)
    if (!document || !entry || this.disposed || entry.fill) return false
    const { kind, file, name, text, eol, jobKey, multiMode, multiTargets } = recovered
    if ((document.kind ?? 'sql') !== kind || document.file?.id !== file?.id) return false
    if (document.multiMode === 'cross' && !this.switchCrossView(id, 'file').ok) return false
    // Keep only the existing verified association, never attach from a server hint. Detach first so
    // automatic dry runs cannot use an earlier target after a switch of server, account or database.
    if (kind === 'sql') {
      const provider = recovered.provider ?? (multiMode === 'same' ? multiTargets?.[0]?.provider : undefined) ?? 'sqlserver'
      const server = document.connectionId ? this.options.server?.(document.connectionId) : document.lastServer
      const database = multiMode ? '' : recovered.database ?? (provider === 'bigquery' ? '' : 'master')
      const sameTarget = !multiMode && !document.multiMode && provider === (document.provider ?? 'sqlserver')
        && recovered.targetId && recovered.targetId === document.targetId && recovered.server && recovered.server === server
        && (!document.connectionId || this.options.target?.(document.connectionId) === document.targetId)
        && (recovered.database ?? '') === document.database
      if (provider !== (document.provider ?? 'sqlserver')) this.options.setLanguage?.(entry.model, queryLanguages[provider])
      this.replace(id, {
        ...sameTarget ? {} : { connectionId: undefined, targetId: undefined, attachWanted: undefined, lastServer: multiMode ? undefined : recovered.server, sessionNotice: undefined },
        provider: provider === 'sqlserver' ? undefined : provider, jobKey, bigQueryMode: undefined,
        database, multiMode, multiTargets: multiMode ? multiTargets ?? [] : undefined,
        crossView: multiMode === 'cross' ? 'file' : undefined, activePane: multiMode === 'cross' ? 'primary' : undefined,
        includeActualPlan: undefined, includeLivePlan: undefined, includeClientStatistics: undefined
      })
    }
    this.applyTextEdit(entry.model, text, eol)
    if (document.name !== name) this.rename(id, name)
    if (!this.get(id)?.dirty) this.markUnsaved(id)
    this.activate(id)
    return true
  }
  /** The document's file was deleted outside: it has unsaved changes until Save writes the file again. */
  markUnsaved(id: string): void {
    const entry = this.entries.get(id)
    if (entry?.secondaryModel) entry.savedSecondaryVersionId = null
    if (entry) entry.savedCrossBaseline = undefined
    this.replace(id, { savedVersionId: null, dirty: true })
  }
  async save(id: string, saveAs = false): Promise<boolean> {
    const provider = this.provider(id)
    if (provider) return provider.save(id, saveAs)
    // A value still filling is not all there: Save waits for its last chunk, so it never writes part of it and marks it saved.
    const fill = this.entries.get(id)?.fill
    if (fill) await fill.done
    const document = this.get(id), entry = this.entries.get(id), model = entry?.model
    if (!document || !entry || !model) return false
    model.pushStackElement()
    entry.secondaryModel?.pushStackElement()
    const secondaryModel = entry.secondaryModel, crossView = document.crossView
    const savedEol: LineEnding = model.getEOL() === '\r\n' ? 'crlf' : 'lf'
    const content = this.getText(id), savedVersionId = model.getAlternativeVersionId(), savedSecondaryVersionId = secondaryModel?.getAlternativeVersionId() ?? null
    const kind = isCustomKind(document.kind) ? undefined : document.kind
    const result = await this.api.saveSqlFile({ fileId: document.file?.id, name: document.name, content, saveAs, ...kind ? { kind } : {} })
    if (!result.ok) throw new Error(result.error)
    if (!result.value || this.disposed || this.entries.get(id)?.model !== model) return false
    model.pushStackElement()
    entry.secondaryModel?.pushStackElement()
    const sameView = this.get(id)?.crossView === crossView && entry.secondaryModel === secondaryModel
    if (entry.secondaryModel) entry.savedSecondaryVersionId = sameView ? savedSecondaryVersionId : null
    if (document.multiMode === 'cross') entry.savedCrossBaseline = sameView ? { text: content, eol: savedEol } : undefined
    const nextSavedVersionId = sameView ? savedVersionId : null
    const dirty = !sameView || model.getAlternativeVersionId() !== savedVersionId || (!!entry.secondaryModel && entry.secondaryModel.getAlternativeVersionId() !== savedSecondaryVersionId)
    this.replace(id, { file: result.value, ...this.named(id, result.value.name), savedVersionId: nextSavedVersionId, dirty })
    return true
  }
  /**
   * Ends a query's session, committing or rolling back its open transaction first (`transaction`). A commit that fails
   * throws and leaves the session open with its transaction. A session found lost has ended all the same: SQL Server
   * rolled its transaction back. Resolves to a BigQuery close's note (docs/bigquery.md, Sessions), which the caller shows.
   * A BigQuery close refused with JOB_RUNNING also leaves a Messages line in the query, saying the answer was not carried
   * out; a BigQuery commit cut off by main's deadline says its outcome is unknown.
   */
  async endSession(id: string, entry?: SessionPlanEntry, options: { readonly abortOnRefusedCommit?: boolean; readonly direct?: boolean } = {}): Promise<SessionCloseNote | undefined> {
    // Multi-server and cross-engine queries use ephemeral per-run sessions only: never call query.session.close.
    if (this.get(id)?.multiMode) return undefined
    // A BigQuery job is left running (keepJob: the session is not aborted) or cancelled and waited for (cancelJob).
    const transaction: SessionEnd | undefined = entry === 'commit' || entry === 'leaveCommit' ? 'commit' : entry === 'rollback' || entry === 'leaveRollback' ? 'rollback' : undefined
    // A save, another tab's close or a quit hook can run after the transaction prompt. Never change a commit to rollback.
    if (transaction === 'commit' && this.get(id)?.readOnlyLock)
      throw new Error('This tab is Read-Only. Roll back the transaction or unlock the tab to commit.')
    const params = { ...transaction ? { transaction } : {}, ...entry === 'leave' ? { keepJob: true as const } : entry === 'cancelJob' ? { cancelJob: true as const } : {},
      ...options.abortOnRefusedCommit === undefined ? {} : { abortOnRefusedCommit: options.abortOnRefusedCommit } }
    const result = Object.keys(params).length ? await this.api.closeQuerySession(id, params) : await this.api.closeQuerySession(id)
    if (result.ok) this.sessionHooks?.ended?.(id, entry)
    if (result.ok || result.code === 'SESSION_LOST') this.events.emit({ type: 'session.ended', tabId: id })
    if (!result.ok) {
      if (result.code === 'JOB_RUNNING') this.sessionHooks?.message(id, result.error, 'error', options.direct)
      if (result.code === 'TIMEOUT' && transaction === 'commit' && this.sessionHooks?.bigQuery(id)) throw new Error(bigQueryCommitTimeout)
      throw new Error(result.error)
    }
    return result.value.note
  }
  /** What ending a BigQuery session needs from the rest of the workbench: a Messages line for a query that stays, and
   *  whether a query is on BigQuery. Set once the workbench is built. */
  sessionHooks?: {
    readonly message: (id: string, text: string, kind?: 'info' | 'error', direct?: boolean) => void; readonly bigQuery: (id: string) => boolean; readonly note?: (id: string, note: SessionCloseNote, direct?: boolean) => void
    /** The session ended as planned: a BigQuery job left running is reported with its id (QueryService.sessionClosed). */
    readonly ended?: (id: string, entry: SessionPlanEntry | undefined) => void
  }
  // The caller holds runTask and has confirmed dirty state, open transactions (`transaction`) and running queries.
  /** Resolves to the BigQuery close's note, for the caller to show once the query has closed. */
  async close(id: string, transaction?: SessionPlanEntry, options: { readonly abortOnRefusedCommit?: boolean; readonly direct?: boolean } = {}): Promise<SessionCloseNote | undefined> {
    if (this.customs.has(id)) { this.closeCustom(id); return }
    const entry = this.entries.get(id)
    if (!entry) return
    const version = entry.edits
    const document = this.get(id)
    // Only a single-server query has a persistent session to end.
    const note = isQueryDocument(document) && !document?.multiMode ? await this.endSession(id, transaction, options) : undefined
    if (this.disposed || this.entries.get(id) !== entry) return note
    if (version !== entry.edits) {
      // The session has ended all the same, so what became of it shows in the query that stays.
      if (note) this.sessionHooks?.note?.(id, note, options.direct)
      throw new Error('The query changed while closing. Close it again to review the latest changes.')
    }
    this.closeText(id, entry)
    return note
  }
  /** Sessions and the transport have ended. Validate the complete reviewed query set before the first local close. */
  closeDisconnectedQueries(approved: readonly { readonly id: string; readonly revision: number }[]): void {
    if (this.disposed || !this.getSnapshot().busy || new Set(approved.map(item => item.id)).size !== approved.length || approved.some(({ id, revision }) =>
      !isQueryDocument(this.get(id)) || !this.entries.has(id) || this.editRevision(id) !== revision))
      throw new Error('The approved queries changed before local close. All tabs stayed open.')
    for (const { id } of approved) this.closeText(id, this.entries.get(id)!)
  }
  private closeText(id: string, entry: DocumentEntry, remember = true): void {
    if (remember) this.keepClosed(id, entry)
    const current = this.getSnapshot(), next = this.closing(id)
    this.unshow(id, current.activeId === id ? next.activeId : undefined)
    entry.fill?.finish()
    entry.fill = undefined
    entry.subscription.dispose()
    entry.model.dispose()
    entry.secondarySubscription?.dispose()
    entry.secondaryModel?.dispose()
    this.entries.delete(id)
    this.contentListeners.delete(id)
    this.changed({ ...current, documents: next.tabs, activeId: next.activeId })
    this.events.emit({ type: 'documents.closed', tabId: id })
    if (current.activeId !== next.activeId) this.events.emit({ type: 'documents.activated', tabId: next.activeId })
  }
  /** A custom document has no session to end and no model to dispose; its provider forgets it. */
  private closeCustom(id: string): void {
    const provider = this.provider(id), current = this.getSnapshot(), next = this.closing(id)
    this.customs.delete(id)
    this.unshow(id, current.activeId === id ? next.activeId : undefined)
    this.changed({ ...current, documents: next.tabs, activeId: next.activeId })
    provider?.closed(id)
    this.events.emit({ type: 'documents.closed', tabId: id })
    if (current.activeId !== next.activeId) this.events.emit({ type: 'documents.activated', tabId: next.activeId })
  }
  /** A closing document leaves the editors: the following one moves to `next`, a group's shows nothing until its group shows another. */
  private unshow(id: string, next: string | undefined): void {
    if (this.pendingReveal?.id === id) this.dropPendingFocus()
    for (const [instance, shown] of this.shown) {
      if (instance === this.follower) { if (next !== undefined) this.showModel(instance, next, 'primary') }
      else if (instance === this.secondaryFollower) { if (next !== undefined) this.showModel(instance, next, 'secondary') }
      else if (shown.id === id) this.showModel(instance, '', shown.pane)
    }
  }
  dispose(): void {
    this.disposed = true
    this.pendingReveal = undefined
    this.passiveActivation = undefined
    this.closedQueries.length = 0
    this.closedCharacters = 0
    this.textFocus = undefined
    this.customs.clear()
    this.contentListeners.clear()
    for (const instance of this.shown.keys()) {
      try { instance.setModel(null) } catch { /* Closing child window may already have torn down Monaco DOM. */ }
    }
    this.shown.clear()
    this.follower = undefined
    this.secondaryFollower = undefined
    for (const entry of this.entries.values()) {
      entry.fill?.finish()
      entry.fill = undefined
      entry.subscription.dispose()
      entry.model.dispose()
      entry.secondarySubscription?.dispose()
      entry.secondaryModel?.dispose()
    }
    this.entries.clear()
    this.clearListeners()
    this.publish({ documents: [], activeId: '', busy: false })
  }
}

/** Where the chunk of `text` that starts at `at` ends: never inside a surrogate pair or a CRLF, which the model would split. */
function chunkEnd(text: string, at: number, size: number = gridLimits.documentChunk): number {
  let end = Math.min(text.length, at + size)
  if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
  if (end < text.length && text.charCodeAt(end - 1) === 13 && text.charCodeAt(end) === 10) end--
  return end
}
