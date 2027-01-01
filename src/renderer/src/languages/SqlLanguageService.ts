import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { VariaApi } from '../../../shared/contracts'
import type { QueryHintId } from '../../../shared/query-hints/catalog'
import { hintAnalysisLimits, type QueryHintsRequest, type QueryHintsResult } from '../../../shared/query-hints/ipc'
import { googleSqlLanguageId } from './googlesql'
import { escapeMarkdown, sqlLoadingMarkdown, sqlObjectMarkdown } from '../../../shared/completion/hover'
import { LookupCache, type LookupAskOptions } from '../../../shared/completion/lookup-cache'
import { languageLimits, type DatabaseProviderId, type LanguageContext, type LanguageRange, type LanguageRequest, type LanguageStatus, type LanguageDiagnosticResult, type LanguageDefinition, type LanguageCompletionItem, type LanguageCompletions } from '../../../shared/language-service'
import { languageLookupLimits, type LanguageLookupPath } from '../../../shared/language-lookup'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import { isQueryDocument } from '../documents'
import { peekModelContext } from '../explorer/peek-editor'
import type { DocumentService } from '../services/documents'
import type { ConnectionService } from '../services/connections'
import { isLiveConnection } from '../services/connection-availability'
import type { BackendStateService } from '../services/backend'
import type { IndexStateStore } from './IndexCompletionService'
import { definitionErrors } from './definition'
import { appendDocumentWords, type WordContext } from './document-words'
import { contextualKeywords, keywordLikeWords, reservedKeywords, systemTypeNames } from '../../../shared/sql/lexer'
import { markListed, rankKeywordsFirst, watchSuggestFocus, type DialectNames } from './suggest-enter'

/** How much of the script before the word Enter's ranking reads: enough for a clause keyword, linear to read. */
const rankTailCharacters = 4000
/** T-SQL's names for Enter (suggest-enter.ts): a regular identifier may also start with @ or # and hold $. */
const tsqlNames: DialectNames = {
  reserved: reservedKeywords, plain: /^[\p{L}_@#][\p{L}\p{N}_@#$]*$/u,
  complete: new Set([...reservedKeywords, ...contextualKeywords, ...keywordLikeWords, ...systemTypeNames]), types: systemTypeNames,
  // Words that can come first where an object's name goes: MERGE INTO, DELETE FROM, UPDATE TOP, FROM OPENJSON.
  openers: new Set(['INTO', 'FROM', 'TOP', 'OPENJSON', 'OPENROWSET', 'OPENQUERY', 'OPENXML', 'OPENDATASOURCE']),
  operandFollowers: new Set(`AND OR NOT IS IN LIKE BETWEEN ASC DESC THEN ELSE END FROM WHERE GROUP HAVING ORDER UNION EXCEPT INTERSECT AS ON JOIN
    INNER LEFT RIGHT FULL CROSS OUTER APPLY COLLATE ESCAPE OVER OPTION FOR INTO PIVOT UNPIVOT WITH`.split(/\s+/)),
  statementStarters: new Set(`SELECT WITH INSERT UPDATE DELETE MERGE DECLARE SET CREATE ALTER DROP TRUNCATE EXEC EXECUTE USE BEGIN IF ELSE WHILE
    BREAK CONTINUE RETURN THROW RAISERROR PRINT WAITFOR FETCH OPEN CLOSE DEALLOCATE GOTO COMMIT ROLLBACK SAVE GRANT REVOKE DENY GO END`.split(/\s+/))
}

type LanguageApi = Pick<VariaApi, 'languageStatus' | 'languageComplete' | 'languageHover' | 'languageClose' | 'languageRefresh'> & Partial<Pick<VariaApi, 'languageDiagnostics' | 'languageDefinition' | 'languageLookup' | 'languageCancel' | 'languageQueryHints'>>
export interface HintBinding {
  readonly documentId: string
  readonly context: QueryHintsRequest['context']
  readonly generation?: number
  readonly key: string
  readonly epoch: number
}
interface SqlResolveMeta {
  readonly connectionId: string
  readonly connectionKey: string
  readonly backendEpoch: number
  readonly database: string
  readonly schema: string
  readonly name: string
  readonly kind?: number
}
const sqlLookupInFlightLimit = 4
const sqlWaitingLookupInFlightLimit = 2
// LSP CompletionItemKind values (1-based) that map to catalog objects in IndexLookup:
// 2 Method, 3 Function, 7 Class (table/view), 8 Interface (view), 12 Value (sequence), 18 Reference (synonym), 22 Struct (table type).
const sqlResolvableKinds = new Set<number>([2, 3, 7, 8, 12, 18, 22])
type CloseResult = Awaited<ReturnType<LanguageApi['languageClose']>>
type ActivityPhase = 'loading' | 'refreshing'
interface Snapshot { readonly status?: LanguageStatus; readonly checking: boolean; readonly error?: string; readonly cleanupError?: string; readonly documentErrors: ReadonlyMap<string, string>; readonly activities: ReadonlyMap<string, ActivityPhase> }
/** `peek`: the model is a Peek definition's (read-only), which gets hover and Go to Definition but neither completion nor diagnostics. */
interface Capture { readonly request: LanguageRequest; readonly key: string; readonly epoch: number; readonly model: Monaco.editor.ITextModel; readonly peek: boolean }
interface PendingRequest { readonly token: Monaco.CancellationToken; readonly settled: Promise<void>; readonly group: keyof typeof pendingLimits }
interface RefreshWork { capture: Capture; readonly token: Monaco.CancellationToken; readonly cancel: () => void; work: Promise<boolean>; settled: Promise<void> }
/** What Go to Definition found: the object `language.definition` resolved, on the model's connection. */
export interface FoundDefinition { readonly connectionId: string; readonly definition: NonNullable<LanguageDefinition> }
/** The URI a definition location names: the object, not a file. `parseDefinitionUri` reads it back. */
export const definitionScheme = 'varia-object'
export function definitionUri(found: FoundDefinition): { scheme: string; authority: string; path: string; query: string } {
  const { database, schema, name, kind, subtype } = found.definition
  return { scheme: definitionScheme, authority: found.connectionId, path: '/' + [database, schema, name].map(encodeURIComponent).join('/'), query: subtype ? `${kind}.${subtype}` : kind }
}
const noCancellation: Monaco.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
/** A token cancelled by `token` or by `cancel()`, whichever comes first. */
function cancellable(token: Monaco.CancellationToken): { token: Monaco.CancellationToken; cancel: () => void; dispose: () => void } {
  let cancelled = false
  const listeners = new Set<() => void>()
  const cancel = () => { if (cancelled) return; cancelled = true; for (const listener of [...listeners]) listener() }
  const outer = token.onCancellationRequested(cancel)
  return {
    token: {
      get isCancellationRequested() { return cancelled || token.isCancellationRequested },
      onCancellationRequested: (listener: (event: unknown) => unknown) => {
        const run = () => { listener(undefined) }
        listeners.add(run)
        return { dispose: () => { listeners.delete(run) } }
      }
    } as Monaco.CancellationToken,
    cancel,
    dispose: () => { outer.dispose(); listeners.clear() }
  }
}
// Count cancelled work until settlement. Neither passive hints nor a burst of Peek navigations can consume query tabs' slots.
export const pendingLimits = { documents: 8, peek: 2, hints: hintAnalysisLimits.concurrent } as const
const cleanupLimits = { requests: 4, attempts: 16, deadlineMs: 30_000, retryMs: 250, maxRetryMs: 2000 }
// LSP's CompletionItemKind numbering differs from Monaco's numbering.
const kindNames = ['Text', 'Method', 'Function', 'Constructor', 'Field', 'Variable', 'Class', 'Interface', 'Module', 'Property', 'Unit', 'Value', 'Enum', 'Keyword', 'Snippet', 'Color', 'File', 'Reference', 'Folder', 'EnumMember', 'Constant', 'Struct', 'Event', 'Operator', 'TypeParameter'] as const

/**
 * One registration per workbench. Requests belong to models, never to the active editor or window: a query document's model,
 * or a Peek definition's (`peekModelContext`), served under its own UUID from its first request until Monaco disposes it.
 */
export class SqlLanguageService extends SnapshotStore<Snapshot> implements Disposable {
  private readonly bindings: Disposable[] = []
  private readonly used = new Set<string>()
  private readonly epochs = new Map<string, number>()
  private readonly contexts = new Map<string, string>()
  private readonly hintCancels = new Map<string, () => void>()
  private readonly hintModels = new Map<string, { model: Monaco.editor.ITextModel; disposal: Disposable }>()
  private readonly diagnosticContextEpochs = new Map<string, number>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly inFlight = new Map<string, Set<Promise<unknown>>>()
  private readonly waiters = new Set<() => void>()
  /** Each document's Go to Definition still waiting, cancelled by the next press on that document. */
  private readonly definitionCancels = new Map<string, () => void>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly closeQueue: (() => void)[] = []
  private readonly urgentCloses: (() => void)[] = []
  private closeRequests = 0
  private readonly refreshing = new Map<string, RefreshWork>()
  private readonly foreground = new Map<string, number>()
  private readonly foregroundListeners = new Set<(documentId: string, busy: boolean) => void>()
  private readonly peekModels = new Map<string, { readonly model: Monaco.editor.ITextModel; readonly disposal: Disposable }>()
  private readonly activities = new Map<symbol, { capture: Capture; token: Monaco.CancellationToken; phase: ActivityPhase; visible: boolean }>()
  private disposed = false
  private statusSequence = 0
  private statusRequest?: Promise<void>
  private statusRetryAt = 0
  private statusWake?: () => void
  private backendEpoch = 0
  private backendState = ''
  private backendGeneration?: number
  /** The last complete completion answer: one document's at a time, the one being typed in. */
  private completionCache?: CompletionCache
  /** Per-connection RAM index lookup cache used by `resolveCompletionItem` (~1 ms, zero SQL round-trips). */
  private readonly lookupCaches = new Map<string, LookupCache>()
  private readonly indexSignatures = new Map<string, string>()
  private indexStateStore?: IndexStateStore
  private indexStateBinding?: Disposable
  private readonly resolveMeta = new WeakMap<Monaco.languages.CompletionItem, SqlResolveMeta>()
  private lookupInFlight = 0
  private waitingLookupInFlight = 0
  private peekHoversInFlight = 0
  constructor(monaco: typeof Monaco, private readonly api: LanguageApi,
    private readonly documents: DocumentService, private readonly connections: ConnectionService, backend?: BackendStateService, indexState?: IndexStateStore,
    wordBasedSuggestions?: WordContext['wordBasedSuggestions']) {
    super({ checking: false, documentErrors: new Map(), activities: new Map() })
    if (indexState) this.bindIndexState(indexState)
    this.bindings.push(monaco.languages.registerCompletionItemProvider('sql', {
      triggerCharacters: ['.', '@'],
      provideCompletionItems: async (model, position, context, token) => {
        const capture = this.capture(model, position)
        // Peek's definition is read-only: nothing to complete.
        if (!capture || capture.peek || token.isCancellationRequested) return { suggestions: [] }
        if (!this.getSnapshot().status && !await this.waitFor(this.readStatus(), token)) return { suggestions: [] }
        if (!this.current(capture, token) || !this.supports(capture, 'completion')) return { suggestions: [] }
        const resolveContext = this.sqlResolveContext(capture)
        const words = { documents, model, position, text: capture.request.text, wordBasedSuggestions }
        // Every list is returned as incomplete so Monaco asks again as the word grows; a complete backend answer is then
        // re-ranked against the longer word here instead of going back to the backend (see `reuseCompletion`).
        const reused = context.triggerKind === 2 ? reuseCompletion(this.completionCache, capture) : undefined
        if (reused) return { incomplete: true, suggestions: listSuggestions(monaco, words, reused.items, reused, resolveContext, this.resolveMeta) }
        this.completionCache = undefined
        const pending = this.begin(`${capture.request.documentId}:completion`, token)
        if (!pending) return { suggestions: [], incomplete: true }
        const foreground = this.beginForeground(capture.request.documentId)
        const activity = this.activity(capture, token, 'loading')
        let released = false
        let completionRequestId: string | undefined
        const releaseAtCancel = () => {
          if (released) return
          released = true
          const activeId = completionRequestId
          completionRequestId = undefined
          if (activeId) void this.api.languageCancel?.([activeId]).catch(() => {})
          activity.dispose()
          pending.finish()
          foreground.dispose()
        }
        const cancelSub = token.onCancellationRequested(releaseAtCancel)
        const sendComplete = () => {
          const id = crypto.randomUUID()
          completionRequestId = id
          const call = this.track(capture.request.documentId, api.languageComplete({ ...capture.request, requestId: id }))
          const clearId = () => { if (completionRequestId === id) completionRequestId = undefined }
          void call.then(clearId, clearId)
          return this.waitForValue(call, token)
        }
        try {
          if (pending.previous && !await this.waitFor(pending.previous, token)) return { suggestions: [] }
          const closing = this.closing.get(capture.request.documentId)
          if (closing && !await this.waitFor(closing, token)) return { suggestions: [] }
          const refreshing = this.refreshing.get(capture.request.documentId)
          if (refreshing && !await this.waitFor(refreshing.settled, token)) return { suggestions: [] }
          if (!this.current(capture, token)) return { suggestions: [] }
          this.used.add(capture.request.documentId)
          let result = await sendComplete()
          if (!result || !this.current(capture, token)) return { suggestions: [] }
          const connId = capture.request.context.connectionId
          if (result.ok && result.value.items.length === 0 && connId && this.isInitialIndexBuilding(connId)) {
            if (!await this.waitForIndexStateStep(connId, token) || !this.current(capture, token)) return { suggestions: [] }
            result = await sendComplete()
            if (!result || !this.current(capture, token)) return { suggestions: [] }
          }
          if (!result.ok) { this.failure(capture.request.documentId, result.error); return { suggestions: [] } }
          this.failure(capture.request.documentId)
          if (!result.value.isIncomplete && !(connId && this.isInitialIndexBuilding(connId))) {
            this.completionCache = { model, documentId: capture.request.documentId, key: capture.key, epoch: capture.epoch,
              text: capture.request.text, position: capture.request.position, items: result.value.items, flags: completionFlags(result.value) }
          }
          return { incomplete: true, suggestions: listSuggestions(monaco, words, result.value.items, result.value, resolveContext, this.resolveMeta) }
        } catch (error) {
          if (this.current(capture, token)) this.failure(capture.request.documentId, message(error))
          return { suggestions: [] }
        } finally {
          cancelSub.dispose()
          if (!released) {
            released = true
            activity.dispose()
            pending.finish()
            foreground.dispose()
          }
        }
      },
      resolveCompletionItem: async (item, token) => this.resolveSuggestion(item, token)
    }), monaco.languages.registerHoverProvider('sql', {
      provideHover: async (model, position, token) => {
        const capture = this.capture(model, position)
        if (!capture || token.isCancellationRequested) return null
        if (!this.getSnapshot().status && !await this.waitFor(this.readStatus(), token)) return null
        if (!this.current(capture, token) || !this.supports(capture, 'hover')) return null
        if (capture.peek && this.peekHoversInFlight >= pendingLimits.peek) return null
        const pending = this.begin(`${capture.request.documentId}:hover`, token, capture.peek ? 'peek' : 'documents')
        if (!pending) return null
        const foreground = this.beginForeground(capture.request.documentId)
        const activity = this.activity(capture, token, 'loading')
        let released = false
        let hoverRequestId: string | undefined
        const releaseAtCancel = () => {
          if (released) return
          released = true
          const activeId = hoverRequestId
          hoverRequestId = undefined
          if (activeId) void this.api.languageCancel?.([activeId]).catch(() => {})
          activity.dispose()
          pending.finish()
          foreground.dispose()
        }
        const cancelSub = token.onCancellationRequested(releaseAtCancel)
        const sendHover = () => {
          const id = crypto.randomUUID()
          hoverRequestId = id
          const call = this.track(capture.request.documentId, api.languageHover({ ...capture.request, requestId: id }))
          const clearId = () => { if (hoverRequestId === id) hoverRequestId = undefined }
          void call.then(clearId, clearId)
          if (capture.peek) {
            this.peekHoversInFlight++
            const done = () => { this.peekHoversInFlight = Math.max(0, this.peekHoversInFlight - 1) }
            void call.then(done, done)
          }
          return this.waitForValue(call, token)
        }
        try {
          if (pending.previous && !await this.waitFor(pending.previous, token)) return null
          const closing = this.closing.get(capture.request.documentId)
          if (closing && !await this.waitFor(closing, token)) return null
          const refreshing = this.refreshing.get(capture.request.documentId)
          if (refreshing && !await this.waitFor(refreshing.settled, token)) return null
          if (!this.current(capture, token)) return null
          if (capture.peek && this.peekHoversInFlight >= pendingLimits.peek) return null
          this.used.add(capture.request.documentId)
          let result = await sendHover()
          if (!result || !this.current(capture, token)) return null
          const connId = capture.request.context.connectionId
          if (result.ok && !result.value && connId && this.isInitialIndexBuilding(connId)) {
            if (!await this.waitForIndexStateStep(connId, token) || !this.current(capture, token)) return null
            if (capture.peek && this.peekHoversInFlight >= pendingLimits.peek) return null
            result = await sendHover()
            if (!result || !this.current(capture, token)) return null
          }
          if (!result.ok) { this.failure(capture.request.documentId, result.error); return null }
          this.failure(capture.request.documentId)
          const hover = result.value
          if (!hover || (hover.range && !validRange(model, hover.range))) return null
          return { contents: [{ value: hover.contents, isTrusted: false, supportHtml: false }], range: hover.range ? toMonacoRange(hover.range) : undefined }
        } catch (error) {
          if (this.current(capture, token)) this.failure(capture.request.documentId, message(error))
          return null
        } finally {
          cancelSub.dispose()
          if (!released) {
            released = true
            activity.dispose()
            pending.finish()
            foreground.dispose()
          }
        }
      }
    }), monaco.languages.registerDefinitionProvider('sql', {
      // F12, Alt+F12 and Ctrl+click are Varia's commands (contributions/languages.ts), which call definition() directly and take
      // their keys before Monaco's gotoSymbol actions; each editor drops Monaco's Ctrl+hover link (create-editor.ts), so nothing
      // asks the provider as the pointer moves. A location still names the object, for anything that asks Monaco's provider.
      provideDefinition: async (model, position, token) => {
        const found = await this.definition(model, position, token).catch(() => undefined)
        return found ? { uri: monaco.Uri.from(definitionUri(found)), range: toMonacoRange(found.definition.range) } : null
      }
    }))
    const reconcile = () => this.reconcile()
    this.bindings.push({ dispose: documents.subscribe(reconcile) }, { dispose: connections.subscribe(reconcile) })
    if (backend) {
      const changed = () => {
        const state = backend.getSnapshot().state, key = `${state.status}:${'generation' in state ? state.generation : ''}`
        if (key === this.backendState) return
        this.backendState = key
        const generation = 'generation' in state ? state.generation : state.status === 'failed' ? state.lost?.generation : undefined
        if (generation !== undefined) {
          if (this.backendGeneration !== undefined && generation !== this.backendGeneration && this.getSnapshot().cleanupError)
            this.publish({ ...this.getSnapshot(), cleanupError: undefined })
          this.backendGeneration = generation
        }
        this.backendEpoch++
        for (const cancel of this.hintCancels.values()) cancel()
        this.lookupCaches.clear()
        this.statusSequence++
        this.statusRequest = undefined
        this.statusRetryAt = 0
        this.statusWake?.()
        for (const refresh of this.refreshing.values()) refresh.cancel()
        for (const id of this.contexts.keys()) this.syncActivity(id)
        if (state.status === 'ready') void this.refresh()
      }
      this.bindings.push({ dispose: backend.subscribe(changed) })
      changed()
    }
    void this.refresh()
  }
  /** Configuration is read by the backend. Paths and credentials never cross to Monaco. */
  refresh(): Promise<void> { return this.readStatus(true) }
  private readStatus(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.statusRequest) { if (force) this.statusWake?.(); return this.statusRequest }
    const sequence = ++this.statusSequence
    this.publish({ ...this.getSnapshot(), checking: true })
    const delay = force ? 0 : Math.max(0, this.statusRetryAt - Date.now())
    const ready = delay ? new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); if (this.statusWake === wake) this.statusWake = undefined; resolve() }
      const timer = setTimeout(wake, delay)
      this.statusWake = wake
    }) : Promise.resolve()
    const request = ready.then(async () => {
      if (this.disposed || sequence !== this.statusSequence) return
      try {
        const result = await this.api.languageStatus()
        if (this.disposed || sequence !== this.statusSequence) return
        this.statusRetryAt = result.ok ? 0 : Date.now() + 1000
        this.publish({ ...this.getSnapshot(), checking: false, status: result.ok ? result.value : undefined, error: result.ok ? undefined : result.error })
      } catch (error) {
        if (!this.disposed && sequence === this.statusSequence) {
          this.statusRetryAt = Date.now() + 1000
          this.publish({ ...this.getSnapshot(), checking: false, status: undefined, error: message(error) })
        }
      }
    })
    this.statusRequest = request
    void request.then(() => { if (this.statusRequest === request) this.statusRequest = undefined })
    return request
  }
  /** Refresh metadata for one query, without changing its SQL or execution session. Repeated invocations share the work. */
  async refreshCache(documentId = this.documents.getSnapshot().activeId, token: Monaco.CancellationToken = noCancellation): Promise<boolean> {
    if (this.disposed || token.isCancellationRequested) return false
    const document = this.documents.get(documentId), model = this.documents.getModel(documentId)
    if (!document || !isQueryDocument(document) || !model) throw new Error('Open a SQL query to refresh IntelliSense.')
    const langContext = this.documents.languageContext(model, id => this.connections.isLive(id))
    if (langContext?.suspended) throw new Error('Switch to Split view for per-dialect IntelliSense and syntax checking.')
    if (model.getValueLength() > languageLimits.documentCharacters) throw new Error('This query is too large for SQL language support.')
    if (!langContext?.connectionId || !this.connections.isLive(langContext.connectionId)) throw new Error('Connect this query to a live database before refreshing IntelliSense.')
    const capture = this.capture(model, { lineNumber: 1, column: 1 } as Monaco.Position)
    if (!capture) throw new Error('The query is unavailable for SQL language support.')
    const previous = this.refreshing.get(documentId)
    if (previous && this.current(previous.capture, previous.token)) {
      if (!await this.waitFor(previous.settled, token)) return false
      return previous.work
    }
    const controller = new AbortController(), actionToken = cancellationToken(controller.signal)
    const external = token.onCancellationRequested(() => controller.abort())
    const content = model.onDidChangeContent(() => controller.abort())
    const cleanup = () => { external.dispose(); content.dispose(); controller.signal.removeEventListener('abort', cleanup) }
    controller.signal.addEventListener('abort', cleanup, { once: true })
    if (token.isCancellationRequested) controller.abort()
    const pending = this.begin(`${documentId}:refresh`, actionToken)
    if (!pending) { cleanup(); throw new Error('IntelliSense is busy. Try refreshing again when the current requests finish.') }
    const foreground = this.beginForeground(documentId)
    const refresh: RefreshWork = { capture, token: actionToken, cancel: () => controller.abort(), work: Promise.resolve(false), settled: Promise.resolve() }
    this.refreshing.set(documentId, refresh)
    refresh.work = Promise.resolve().then(async () => {
      let activity: Disposable | undefined
      try {
        if (pending.previous && !await this.waitFor(pending.previous, actionToken)) return false
        if (!this.getSnapshot().status && !await this.waitFor(this.refresh(), actionToken)) return false
        if (!this.current(refresh.capture, actionToken)) return false
        if (!this.supports(refresh.capture, 'refresh')) {
          const snapshot = this.getSnapshot(), provider = snapshot.status?.providers.find(provider => provider.id === capture.request.context.providerId)
          throw new Error(snapshot.error ?? provider?.reason ?? 'This language provider does not support refreshing its local cache.')
        }
        this.epochs.set(documentId, (this.epochs.get(documentId) ?? 0) + 1)
        refresh.capture = { ...capture, epoch: this.backendEpoch + (this.epochs.get(documentId) ?? 0) }
        this.failure(documentId)
        activity = this.activity(refresh.capture, actionToken, 'refreshing')
        const closing = this.closing.get(documentId)
        if (closing && !await this.waitFor(closing, actionToken)) return false
        if (!this.current(refresh.capture, actionToken)) return false
        const { version, text, context } = refresh.capture.request
        this.used.add(documentId)
        const backendEpoch = this.backendEpoch
        const result = await this.track(documentId, this.api.languageRefresh({ documentId, version, text, context }))
        if (context.connectionId) {
          const conn = this.connections.get(context.connectionId)
          if (conn) this.lookupCaches.get(`${conn.id}:${conn.generation}`)?.clear()
        }
        // An edit or a closed query cancels the caller's wait, but an already-dispatched refresh still changes the
        // shared metadata context. Notify sibling models even when the initiating query no longer accepts its result.
        if (!this.disposed && backendEpoch === this.backendEpoch && result.ok && result.value.refreshed) {
          this.completionCache = undefined
          if (context.connectionId) this.indexStateStore?.syncStatus?.(context.connectionId)
          const active = new Set(this.contexts.values())
          for (const key of this.diagnosticContextEpochs.keys()) if (!active.has(key)) this.diagnosticContextEpochs.delete(key)
          this.diagnosticContextEpochs.set(refresh.capture.key, (this.diagnosticContextEpochs.get(refresh.capture.key) ?? 0) + 1)
          this.publish({ ...this.getSnapshot() })
        }
        if (!this.current(refresh.capture, actionToken)) return false
        if (!result.ok) throw new Error(result.error)
        this.failure(documentId)
        return result.value.refreshed
      } catch (error) {
        if (!this.current(refresh.capture, actionToken)) return false
        this.failure(documentId, message(error))
        throw error
      } finally {
        activity?.dispose(); pending.finish(); cleanup(); foreground.dispose()
        if (this.refreshing.get(documentId) === refresh) this.refreshing.delete(documentId)
      }
    })
    // Keep the serialization barrier until actual IPC settles, even when the user or document cancels its wait early.
    refresh.settled = refresh.work.then(() => {}, () => {})
    if (!await this.waitFor(refresh.settled, actionToken)) return false
    return refresh.work
  }
  /** A late close also revokes a metadata request on the same document ID, even across database changes. */
  waitForDocumentClose(documentId: string, signal: AbortSignal): Promise<boolean> | undefined {
    const closing = this.closing.get(documentId)
    if (closing) return this.waitFor(closing, cancellationToken(signal))
  }
  /** Hints are the only language broker operation on a single-target GoogleSQL model. */
  hintBinding(model: Monaco.editor.ITextModel): HintBinding | undefined {
    if (this.disposed || model.isDisposed() || model.getValueLength() > languageLimits.documentCharacters) return
    const source = this.documents.languageContext(model, id => this.connections.isLive(id))
    if (!source || source.suspended || model.getLanguageId() !== (source.provider === 'bigquery' ? googleSqlLanguageId : 'sql')) return
    const id = source.documentId, doc = this.documents.get(id)
    if (!doc || !isQueryDocument(doc) || doc.multiMode || this.documents.getModel(id) !== model || this.documents.isFilling(id)) return
    const binding = this.context(id)
    if (!binding || binding.context.providerId !== source.provider) return
    const generation = binding.context.connectionId ? this.connections.get(binding.context.connectionId)?.generation : undefined
    return { documentId: id, key: binding.key, context: binding.context as QueryHintsRequest['context'], generation, epoch: this.diagnosticsEpoch(id) }
  }
  /** No status or diagnostics dependency. Keep the dispatch in the shared close barrier until IPC actually settles. */
  async queryHints(model: Monaco.editor.ITextModel, families: readonly QueryHintId[], signal: AbortSignal,
    focus?: QueryHintsRequest['focus']): Promise<QueryHintsResult | 'preempted' | undefined> {
    const binding = this.hintBinding(model)
    if (!binding || signal.aborted || !families.length || !this.api.languageQueryHints) return
    const { documentId, key, context, epoch } = binding, version = model.getVersionId()
    const own = cancellable(cancellationToken(signal))
    const pending = this.begin(documentId + ':hints', own.token, 'hints')
    if (!pending) { own.dispose(); return }
    this.hintCancels.set(documentId, own.cancel)
    const current = () => {
      if (own.token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version) return false
      const next = this.hintBinding(model)
      return next?.documentId === documentId && next.key === key && next.epoch === epoch
    }
    try {
      if (pending.previous && !await this.waitFor(pending.previous, own.token)) return
      const closing = this.closing.get(documentId)
      if (closing && !await this.waitFor(closing, own.token)) return
      const refreshing = this.refreshing.get(documentId)
      if (refreshing && !await this.waitFor(refreshing.settled, own.token)) return
      if (!current()) return
      if (this.isForegroundBusy(documentId)) return 'preempted'
      const requestId = crypto.randomUUID()
      this.contexts.set(documentId, key)
      if (!this.hintModels.has(documentId)) {
        // Outlive the last visible hint view. The shared owner alone retires a model, even while parked.
        const disposal = model.onWillDispose(() => this.retire(documentId))
        this.hintModels.set(documentId, { model, disposal })
      }
      this.used.add(documentId)
      const cancel = own.token.onCancellationRequested(() => { void this.api.languageCancel?.([requestId]).catch(() => {}) })
      try {
        const result = await this.track(documentId, this.api.languageQueryHints({
          documentId, version, text: model.getValue(), context, requestId, families: [...families], ...focus ? { focus } : {}
        }))
        if (!current()) return
        // Cancelled workers can still hold both reservations. Share the single foreground retry with transient saturation.
        if (!result.ok) return result.code === 'STALE' || result.code === 'BUSY' || result.code === 'TOO_MANY_REQUESTS'
          ? 'preempted' : undefined
        if (result.value.version === version && result.value.provider === context.providerId) return result.value
      } finally { cancel.dispose() }
    } finally {
      if (this.hintCancels.get(documentId) === own.cancel) this.hintCancels.delete(documentId)
      pending.finish()
      own.dispose()
    }
  }
  /** Diagnostics use the same document/close barriers as completion, even when queued behind metadata work. */
  async diagnostics(model: Monaco.editor.ITextModel, token: Monaco.CancellationToken): Promise<LanguageDiagnosticResult | undefined> {
    const capture = this.capture(model, { lineNumber: 1, column: 1 } as Monaco.Position)
    if (!capture || capture.peek || token.isCancellationRequested || !this.api.languageDiagnostics) return
    if (!this.getSnapshot().status && !await this.waitFor(this.readStatus(), token)) return
    if (!this.current(capture, token) || !this.supports(capture, 'diagnostics')) return
    const oldContext = this.closing.get(capture.request.documentId)
    if (oldContext && !await this.waitFor(oldContext, token)) return
    if (!this.current(capture, token)) return
    const pending = this.begin(`${capture.request.documentId}:diagnostics`, token)
    if (!pending) throw new Error('SQL analysis is busy. Edit the query or refresh IntelliSense to try again.')
    try {
      if (pending.previous && !await this.waitFor(pending.previous, token)) return
      const closing = this.closing.get(capture.request.documentId)
      if (closing && !await this.waitFor(closing, token)) return
      const refreshing = this.refreshing.get(capture.request.documentId)
      if (refreshing && !await this.waitFor(refreshing.settled, token)) return
      if (!this.current(capture, token)) return
      const { documentId, version, text, context } = capture.request
      this.used.add(documentId)
      // Decide active at send time (after all waits) so only the tab currently shown (or an active external editable SQL model) starts cold loads on disk.
      const active = this.documents.getSnapshot().activeId === documentId || (!this.documents.get(documentId) && !!peekModelContext(model)?.editable)
      const result = await this.track(documentId, this.api.languageDiagnostics({ documentId, version, text, context, active }))
      if (!this.current(capture, token)) return
      if (!result.ok) throw new Error(result.error)
      if (result.value.version !== version) return
      return result.value
    } finally { pending.finish() }
  }
  /**
   * Go to Definition: the object the name at `position` stands for, from `language.definition` on the model's own connection
   * and database (a query document's or a Peek model's). Null when nothing matches; undefined when it was superseded (a newer
   * request for the same document, or `token`), Peek's in-flight cap is full, or an edit or context change made the answer
   * stale. A query with no live connection, one too large to send, and a failure throw their message. It runs in-process
   * against the connection, serves every authentication mode, and opens no backend document.
   */
  async definition(model: Monaco.editor.ITextModel, position: Monaco.Position, token: Monaco.CancellationToken = noCancellation): Promise<FoundDefinition | null | undefined> {
    if (!this.api.languageDefinition || token.isCancellationRequested) return
    if (model.getValueLength() > languageLimits.documentCharacters) throw new Error(definitionErrors.tooLarge)
    if (this.documents.languageContext(model, id => this.connections.isLive(id))?.suspended) {
      throw new Error('Switch to Split view for per-dialect IntelliSense and syntax checking.')
    }
    const capture = this.capture(model, position)
    const connectionId = capture?.request.context.connectionId
    if (!capture || !connectionId) throw new Error(definitionErrors.connectFirst)
    // The newest press wins: an earlier one still waiting on the backend is cancelled here, and answers nothing.
    const key = `${capture.request.documentId}:definition`
    this.definitionCancels.get(key)?.()
    const own = cancellable(token)
    this.definitionCancels.set(key, own.cancel)
    const pending = this.begin(key, own.token, capture.peek ? 'peek' : 'documents')
    try {
      if (!pending) return
      try {
        if (pending.previous && !await this.waitFor(pending.previous, own.token)) return
        if (!this.current(capture, own.token)) return
        const result = await this.track(capture.request.documentId, this.api.languageDefinition(capture.request))
        if (!this.current(capture, own.token)) return
        if (!result.ok) throw new Error(result.error)
        return result.value && validRange(model, result.value.range) ? { connectionId, definition: result.value } : null
      } finally { pending.finish() }
    } finally {
      if (this.definitionCancels.get(key) === own.cancel) this.definitionCancels.delete(key)
      own.dispose()
    }
  }
  diagnosticsEpoch(documentId: string): number {
    const key = this.context(documentId)?.key
    return this.backendEpoch + (this.epochs.get(documentId) ?? 0) + (key ? this.diagnosticContextEpochs.get(key) ?? 0 : 0)
  }
  isForegroundBusy(documentId: string): boolean { return this.foreground.has(documentId) }
  /** Scoped foreground busyness notifications for diagnostics scheduling without cloning the store snapshot. */
  onForegroundChange(listener: (documentId: string, busy: boolean) => void): () => void {
    this.foregroundListeners.add(listener)
    return () => { this.foregroundListeners.delete(listener) }
  }
  private notifyForeground(documentId: string, busy: boolean): void {
    for (const listener of [...this.foregroundListeners]) {
      try { listener(documentId, busy) } catch (error) { onUnexpectedError(error) }
    }
    // Re-publish the exact same snapshot reference so React useSyncExternalStore consumers do not re-render,
    // while non-React subscribers that poll isForegroundBusy() on subscribe() still observe the transition.
    this.publish(this.getSnapshot())
  }
  /** Background analysis yields immediately, including while a canceled foreground IPC still owns backend work. */
  private beginForeground(documentId: string): Disposable {
    const previous = this.foreground.get(documentId) ?? 0
    this.foreground.set(documentId, previous + 1)
    if (!previous) this.notifyForeground(documentId, true)
    let ended = false
    return { dispose: () => {
      if (ended) return
      ended = true
      const remaining = (this.foreground.get(documentId) ?? 1) - 1
      if (remaining) this.foreground.set(documentId, remaining)
      else if (this.foreground.delete(documentId) && !this.disposed) this.notifyForeground(documentId, false)
    } }
  }
  /** A small status-bar label with an actionable explanation in its tooltip. */
  availability(documentId: string): { label: string; detail: string } {
    const document = this.documents.get(documentId), langContext = this.documentLanguageContext(documentId)
    if (langContext?.suspended) return { label: 'IntelliSense paused', detail: 'Switch to Split view for per-dialect IntelliSense and syntax checking.' }
    const connectionId = langContext?.connectionId ?? (!document?.multiMode ? document?.connectionId : undefined)
    const connection = connectionId ? this.connections.get(connectionId) : undefined
    const id: DatabaseProviderId = connection?.providerId ?? 'sqlserver', snapshot = this.getSnapshot()
    const activity = snapshot.activities.get(documentId)
    if (activity === 'refreshing') return { label: 'IntelliSense refreshing', detail: 'Refreshing schema suggestions for this query’s connection and database.' }
    if (activity === 'loading') return { label: 'IntelliSense loading', detail: 'Loading SQL language information for this query.' }
    if (snapshot.checking && !snapshot.status) return { label: 'IntelliSense starting', detail: 'Checking the SQL language provider.' }
    const error = snapshot.cleanupError ?? snapshot.documentErrors.get(documentId) ?? snapshot.error
    if (error) return { label: 'IntelliSense unavailable', detail: error }
    const provider = snapshot.status?.providers.find(provider => provider.id === id)
    if (!snapshot.status) return { label: 'IntelliSense starting', detail: 'Checking the SQL language provider.' }
    if (!provider?.configured) return { label: 'IntelliSense off', detail: provider?.reason ?? `The ${id} language provider is not configured.` }
    if ((this.documents.getModel(documentId)?.getValueLength() ?? 0) > languageLimits.documentCharacters)
      return { label: 'IntelliSense paused', detail: `Language support is available for queries up to ${languageLimits.documentCharacters.toLocaleString()} characters.` }
    if (connection && !isLiveConnection(connection)) return { label: 'IntelliSense disconnected', detail: 'Reconnect this query to restore schema suggestions.' }
    return { label: 'IntelliSense', detail: connectionId ? 'SQL completion, hover and error checking use ScriptDom + Search Objects index for this query’s connection and database. Ctrl+Space opens suggestions.' : 'SQL completion, hover and syntax checking are available via ScriptDom. Connect this query for schema suggestions and object checks. Ctrl+Space opens suggestions.' }
  }
  private documentLanguageContext(documentId: string) {
    const model = this.documents.getModel(documentId)
    return model ? this.documents.languageContext(model, id => this.connections.isLive(id)) : undefined
  }
  /** The connection and database a served model's requests use: its query document's (via languageContext), or its Peek model's. */
  private source(documentId: string): { connectionId?: string; database?: string; provider?: DatabaseProviderId } | undefined {
    const peek = this.peekModels.get(documentId)
    if (peek) return peekModelContext(peek.model)
    const document = this.documents.get(documentId)
    if (!isQueryDocument(document) || !document) return undefined
    const langContext = this.documentLanguageContext(documentId)
    if (langContext) {
      if (langContext.suspended || (langContext.provider === 'bigquery' && document.multiMode)) return undefined
      return { connectionId: langContext.connectionId, database: langContext.database, provider: langContext.provider }
    }
    return document
  }
  private modelOf(documentId: string): Monaco.editor.ITextModel | undefined {
    return this.peekModels.get(documentId)?.model ?? this.documents.getModel(documentId)
  }
  private served(documentId: string): boolean {
    const peek = this.peekModels.get(documentId)
    return (peek ? !!peekModelContext(peek.model) : false) || !!this.documents.get(documentId)
  }
  private context(documentId: string): { context: LanguageContext; key: string } | undefined {
    const source = this.source(documentId)
    if (!source) return
    const connection = source.connectionId ? this.connections.get(source.connectionId) : undefined
    if (source.connectionId && !isLiveConnection(connection)) return
    if (connection && source.provider && (connection.providerId ?? 'sqlserver') !== source.provider) return
    const context: LanguageContext = source.provider === 'bigquery'
      ? { providerId: 'bigquery', ...connection ? { connectionId: connection.id, project: connection.server } : {},
          ...source.database ? { dataset: source.database } : {} }
      : { providerId: connection?.providerId ?? 'sqlserver',
          ...connection ? { connectionId: connection.id } : {}, ...source.database ? { database: source.database } : {} }
    return { context, key: JSON.stringify([context, connection?.generation ?? 0, connection?.bindingRevision,
      connection?.targetId ? this.connections.bindingRevision(connection) : undefined,
      connection?.defaultSchema, connection?.options?.provider === 'bigquery' ? connection.options.location : undefined]) }
  }
  /**
   * A Peek model is served from its first request. Its disposal (the view moved on, closed or was disposed) ends it as closing
   * a query does, so its epoch, context and backend document go with it.
   */
  private peekId(model: Monaco.editor.ITextModel): string | undefined {
    const peek = peekModelContext(model)
    if (!peek) return
    const known = this.peekModels.get(peek.documentId)
    if (known) return known.model === model ? peek.documentId : undefined
    if (model.isDisposed()) return
    const disposal = model.onWillDispose(() => {
      if (this.peekModels.get(peek.documentId)?.model !== model) return
      this.peekModels.delete(peek.documentId)
      disposal.dispose()
      this.reconcile()
    })
    this.peekModels.set(peek.documentId, { model, disposal })
    return peek.documentId
  }
  private capture(model: Monaco.editor.ITextModel, position: Monaco.Position): Capture | undefined {
    if (this.disposed || model.getLanguageId() !== 'sql' || model.getValueLength() > languageLimits.documentCharacters) return
    const langContext = this.documents.languageContext(model, id => this.connections.isLive(id))
    if (langContext?.suspended) return
    const id = langContext?.documentId ?? this.peekId(model)
    if (!id) return
    const context = this.context(id)
    if (!context || context.context.providerId !== 'sqlserver') return
    this.contexts.set(id, context.key)
    return { model, key: context.key, epoch: this.backendEpoch + (this.epochs.get(id) ?? 0), peek: !langContext && !peekModelContext(model)?.editable, request: {
      documentId: id, version: model.getVersionId(), text: model.getValue(), context: context.context,
      position: { line: position.lineNumber - 1, character: position.column - 1 }
    } }
  }
  private supports(capture: Capture, feature: 'completion' | 'hover' | 'refresh' | 'diagnostics'): boolean {
    const provider = this.getSnapshot().status?.providers.find(provider => provider.id === capture.request.context.providerId)
    return !!provider?.configured && !!provider[feature]
  }
  private activity(capture: Capture, token: Monaco.CancellationToken, phase: ActivityPhase): Disposable {
    const id = Symbol(), documentId = capture.request.documentId
    const activity = { capture, token, phase, visible: phase === 'refreshing' }
    this.activities.set(id, activity)
    const show = () => { activity.visible = true; this.syncActivity(documentId) }
    const timer = phase === 'loading' ? setTimeout(show, 150) : undefined
    const cancellation = token.onCancellationRequested(() => this.syncActivity(documentId))
    if (activity.visible) this.syncActivity(documentId)
    return { dispose: () => { clearTimeout(timer); cancellation.dispose(); this.activities.delete(id); this.syncActivity(documentId) } }
  }
  private syncActivity(documentId: string): void {
    if (this.disposed) return
    const active = [...this.activities.values()].filter(activity => activity.capture.request.documentId === documentId && activity.visible && this.current(activity.capture, activity.token))
    const phase = active.some(activity => activity.phase === 'refreshing') ? 'refreshing' : active.length ? 'loading' : undefined
    if (this.getSnapshot().activities.get(documentId) === phase) return
    const activities = new Map(this.getSnapshot().activities)
    if (phase) activities.set(documentId, phase); else activities.delete(documentId)
    this.publish({ ...this.getSnapshot(), activities })
  }
  private current(capture: Capture, token: Monaco.CancellationToken): boolean {
    const id = capture.request.documentId
    return !this.disposed && !token.isCancellationRequested && this.modelOf(id) === capture.model &&
      capture.model.getVersionId() === capture.request.version && this.context(id)?.key === capture.key &&
      this.backendEpoch + (this.epochs.get(id) ?? 0) === capture.epoch
  }
  /** Keep canceled IPC work in the barrier until it really settles, so only its latest successor reaches the backend. */
  private begin(key: string, token: Monaco.CancellationToken, group: keyof typeof pendingLimits = 'documents'): { previous?: Promise<void>; finish: () => void } | undefined {
    const previous = this.pending.get(key)
    if (previous ? !previous.token.isCancellationRequested : this.pendingCount(group) >= pendingLimits[group]) return
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    const settled = previous ? Promise.all([previous.settled, done]).then(() => {}) : done
    const request: PendingRequest = { token, settled, group }
    this.pending.set(key, request)
    void settled.then(() => { if (this.pending.get(key) === request) this.pending.delete(key) })
    return { previous: previous?.settled, finish }
  }
  private pendingCount(group: keyof typeof pendingLimits): number {
    let count = 0
    for (const request of this.pending.values()) if (request.group === group) count++
    return count
  }
  private waitForValue<T>(work: Promise<T>, token: Monaco.CancellationToken): Promise<T | undefined> {
    if (this.disposed || token.isCancellationRequested) { void work.catch(() => {}); return Promise.resolve(undefined) }
    return new Promise((resolve, reject) => {
      let finished = false, subscription: Disposable | undefined
      const finish = (value?: T) => {
        if (finished) return
        finished = true
        subscription?.dispose()
        this.waiters.delete(cancel)
        resolve(this.disposed || token.isCancellationRequested ? undefined : value)
      }
      const fail = (error: unknown) => {
        if (finished) return
        finished = true
        subscription?.dispose()
        this.waiters.delete(cancel)
        if (this.disposed || token.isCancellationRequested) resolve(undefined)
        else reject(error)
      }
      const cancel = () => finish(undefined)
      this.waiters.add(cancel)
      subscription = token.onCancellationRequested(cancel)
      if (finished) subscription.dispose()
      if (this.disposed || token.isCancellationRequested) cancel()
      void work.then(value => finish(value), error => fail(error))
    })
  }
  /** Cancellation ends the editor's wait without removing the predecessor's actual in-flight work from its barrier. */
  private waitFor(work: Promise<void>, token: Monaco.CancellationToken): Promise<boolean> {
    if (this.disposed || token.isCancellationRequested) return Promise.resolve(false)
    return new Promise(resolve => {
      let finished = false, subscription: Disposable | undefined
      const finish = (ready: boolean) => {
        if (finished) return
        finished = true
        subscription?.dispose()
        this.waiters.delete(cancel)
        resolve(ready && !this.disposed && !token.isCancellationRequested)
      }
      const cancel = () => finish(false)
      this.waiters.add(cancel)
      subscription = token.onCancellationRequested(cancel)
      if (finished) subscription.dispose()
      if (this.disposed || token.isCancellationRequested) cancel()
      void work.then(() => finish(true), () => finish(false))
    })
  }
  /** Reconciles served SQL models and closes stale backend language contexts after model context changes. */
  reconcile(): void {
    if (this.disposed) return
    const liveKeys = new Set(this.connections.getSnapshot().filter(isLiveConnection).map(conn => `${conn.id}:${conn.generation}`))
    for (const key of [...this.lookupCaches.keys()]) if (!liveKeys.has(key)) this.lookupCaches.delete(key)
    for (const [id, peek] of [...this.peekModels]) {
      if (!peekModelContext(peek.model)) {
        this.peekModels.delete(id)
        peek.disposal.dispose()
      }
    }
    for (const [id, key] of this.contexts) {
      const next = this.context(id)?.key ?? ''
      const served = this.served(id)
      const tracked = this.hintModels.get(id)
      if (next === key && served && (!tracked || tracked.model === this.modelOf(id))) continue
      this.retire(id, served ? next : undefined)
    }
  }
  private retire(id: string, next?: string): void {
    this.hintModels.get(id)?.disposal.dispose()
    this.hintModels.delete(id)
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1)
    // Never keep a closed query's model alive through the completion cache.
    if (this.completionCache?.documentId === id) this.completionCache = undefined
    this.refreshing.get(id)?.cancel()
    this.hintCancels.get(id)?.()
    this.syncActivity(id)
    if (next !== undefined) this.contexts.set(id, next)
    else this.contexts.delete(id)
    this.failure(id)
    if (this.used.delete(id)) this.close(id)
    if (next === undefined) this.epochs.delete(id)
  }
  private close(id: string): void {
    const previous = this.closing.get(id)
    const inFlight = [...this.inFlight.get(id) ?? []]
    const generation = this.backendGeneration
    const cleanup = async () => {
      await this.closeRemote(id, generation, inFlight.length > 0)
      if (inFlight.length) {
        // Control-lane close may pass a language request still waiting for metadata dispatch. Close again after it
        // settles, keeping new-context requests behind this barrier so cleanup cannot close their replacement binding.
        await Promise.allSettled(inFlight)
        await this.closeRemote(id, generation)
      }
    }
    const pending = previous ? previous.then(cleanup) : cleanup()
    this.closing.set(id, pending)
    void pending.finally(() => { if (this.closing.get(id) === pending) this.closing.delete(id) })
  }
  private async closeRemote(id: string, generation: number | undefined, urgent = false): Promise<void> {
    const deadline = Date.now() + cleanupLimits.deadlineMs
    const exhausted = () => this.publish({ ...this.getSnapshot(), cleanupError: 'Some IntelliSense connections could not close because the SQL backend stayed busy. Restart SQL Backend when it is safe to stop queries and end their sessions.' })
    for (let attempt = 0; ; attempt++) {
      if (generation !== this.backendGeneration) return
      const result = await this.closeAttempt(id, generation, urgent && attempt === 0, attempt ? deadline : undefined)
      if (generation !== this.backendGeneration) return
      if (result === 'expired') { exhausted(); return }
      // Only this main-process refusal proves the request was never dispatched. A timeout may already be cleaning up.
      if (!result || result.ok || result.code !== 'TOO_MANY_REQUESTS') return
      const delay = Math.min(cleanupLimits.retryMs * 2 ** attempt, cleanupLimits.maxRetryMs, deadline - Date.now())
      if (attempt + 1 >= cleanupLimits.attempts || delay <= 0) {
        exhausted()
        return
      }
      await new Promise<void>(resolve => { setTimeout(resolve, delay) })
    }
  }
  private closeAttempt(id: string, generation: number | undefined, urgent: boolean, deadline?: number): Promise<CloseResult | 'expired' | undefined> {
    return new Promise(resolve => {
      const finish = (result?: CloseResult | 'expired') => { this.closeRequests--; resolve(result); this.drainCloseQueue() }
      const run = () => {
        this.closeRequests++
        if (generation !== this.backendGeneration) { finish(); return }
        if (deadline !== undefined && Date.now() >= deadline) { finish('expired'); return }
        try { void this.api.languageClose(id).then(finish, () => finish()) }
        catch { finish() }
      }
      const queue = urgent ? this.urgentCloses : this.closeQueue
      queue.push(run)
      this.drainCloseQueue()
    })
  }
  private drainCloseQueue(): void {
    while (this.closeRequests < cleanupLimits.requests) {
      const next = this.urgentCloses.shift() ?? this.closeQueue.shift()
      if (!next) break
      next()
    }
  }
  private track<T>(id: string, work: Promise<T>): Promise<T> {
    let inFlight = this.inFlight.get(id)
    if (!inFlight) this.inFlight.set(id, inFlight = new Set())
    inFlight.add(work)
    const settled = () => { inFlight.delete(work); if (!inFlight.size) this.inFlight.delete(id) }
    void work.then(settled, settled)
    return work
  }
  private failure(id: string, error?: string): void {
    if (this.disposed || this.getSnapshot().documentErrors.get(id) === error) return
    const errors = new Map(this.getSnapshot().documentErrors)
    if (error) errors.set(id, error); else errors.delete(id)
    this.publish({ ...this.getSnapshot(), documentErrors: errors })
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.completionCache = undefined
    this.statusSequence++
    this.statusWake?.()
    this.statusRequest = undefined
    for (const refresh of this.refreshing.values()) refresh.cancel()
    for (const cancel of this.hintCancels.values()) cancel()
    this.hintCancels.clear()
    for (const tracked of this.hintModels.values()) tracked.disposal.dispose()
    this.hintModels.clear()
    for (const cancel of this.waiters) cancel()
    this.refreshing.clear(); this.activities.clear(); this.foreground.clear(); this.foregroundListeners.clear()
    this.pending.clear()
    this.indexStateBinding?.dispose()
    this.indexStateBinding = undefined
    this.indexSignatures.clear()
    this.bindings.forEach(binding => binding.dispose())
    for (const peek of this.peekModels.values()) peek.disposal.dispose()
    this.peekModels.clear()
    for (const id of this.used) this.close(id)
    this.used.clear(); this.contexts.clear(); this.epochs.clear(); this.lookupCaches.clear(); this.clearListeners()
    this.publish({ ...this.getSnapshot(), checking: false, activities: new Map() })
  }

  /** Subscribes to Search Objects' index state store so SQL Server `lookupCaches` clears immediately when builds/refreshes finish. */
  bindIndexState(store: IndexStateStore): Disposable {
    this.indexStateBinding?.dispose()
    this.indexSignatures.clear()
    if (this.disposed) return { dispose() {} }
    this.indexStateStore = store
    this.syncIndexes(store)
    const unsubscribe = store.subscribe(() => this.syncIndexes(store))
    const binding: Disposable = {
      dispose: () => {
        unsubscribe()
        if (this.indexStateBinding === binding) {
          this.indexStateBinding = undefined
          this.indexStateStore = undefined
        }
      }
    }
    this.indexStateBinding = binding
    return binding
  }

  private isInitialIndexBuilding(connectionId: string): boolean {
    const entry = this.indexStateStore?.getSnapshot().indexes[connectionId]
    return Boolean(entry?.requestId && !entry.status)
  }

  /** Waits briefly for the initial Search Objects index build to step forward (guarding the tiny IPC ordering window
   *  where `language.complete`/`language.hover` arrives at the backend before `explorer.index` registers `Building`). */
  private waitForIndexStateStep(connectionId: string, token: Monaco.CancellationToken, maxMs = 150): Promise<boolean> {
    if (this.disposed || token.isCancellationRequested || !this.indexStateStore) return Promise.resolve(false)
    const store = this.indexStateStore
    const before = store.getSnapshot().indexes[connectionId]
    return new Promise<boolean>(resolve => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let unsubscribe: (() => void) | undefined
      let cancel: Monaco.IDisposable | undefined
      const wakeDispose = () => finish(false)
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        unsubscribe?.()
        cancel?.dispose()
        this.waiters.delete(wakeDispose)
        resolve(ok)
      }
      this.waiters.add(wakeDispose)
      cancel = token.onCancellationRequested(() => finish(false))
      if (settled) { cancel.dispose(); return }
      unsubscribe = store.subscribe(() => {
        if (store.getSnapshot().indexes[connectionId] !== before) finish(!this.disposed && !token.isCancellationRequested)
      })
      if (settled) { unsubscribe(); return }
      if (this.disposed || token.isCancellationRequested) { finish(false); return }
      if (store.getSnapshot().indexes[connectionId] !== before) { finish(true); return }
      timer = setTimeout(() => finish(!this.disposed && !token.isCancellationRequested), maxMs)
    })
  }

  private syncIndexes(store: IndexStateStore): void {
    if (this.disposed) return
    const entries = store.getSnapshot().indexes
    const seen = new Set<string>()
    for (const [connectionId, entry] of Object.entries(entries)) {
      if (!entry) continue
      seen.add(connectionId)
      const signature = `${entry.requestId ?? ''}|${entry.status?.state ?? ''}|${entry.status?.builtAt ?? ''}|${entry.status?.objects ?? ''}|${entry.status?.indexed ?? ''}|${entry.error ?? ''}`
      if (this.indexSignatures.get(connectionId) !== signature) {
        this.indexSignatures.set(connectionId, signature)
        this.clearLookupCacheForConnection(connectionId)
      }
    }
    for (const connectionId of [...this.indexSignatures.keys()]) {
      if (!seen.has(connectionId)) {
        this.indexSignatures.delete(connectionId)
        this.clearLookupCacheForConnection(connectionId)
      }
    }
  }

  private clearLookupCacheForConnection(connectionId: string): void {
    const prefix = `${connectionId}:`
    for (const [key, cache] of this.lookupCaches) {
      if (key.startsWith(prefix)) cache.clear()
    }
  }

  /** explorer.index.changed (`invalidated`): the connection's index starts over, so its lookup cache goes. */
  indexInvalidated(connectionId: string): void {
    if (!this.disposed) this.clearLookupCacheForConnection(connectionId)
  }

  /** explorer.index.changed (`attached`): a cold tier attached, so cached lookup answers for this connection go. */
  indexAttached(connectionId: string): void {
    if (!this.disposed) this.clearLookupCacheForConnection(connectionId)
  }

  private sqlResolveContext(capture: Capture): { readonly connectionId: string; readonly connectionKey: string; readonly backendEpoch: number; readonly database: string } | undefined {
    const { connectionId, database, providerId } = capture.request.context
    if (!this.api.languageLookup || providerId !== 'sqlserver' || !connectionId || !database) return undefined
    const connection = this.connections.get(connectionId)
    if (!connection || !isLiveConnection(connection)) return undefined
    return { connectionId, connectionKey: `${connection.id}:${connection.generation}`, backendEpoch: this.backendEpoch, database }
  }

  /** Lazy schema preview drawer (`resolveCompletionItem`) for SQL Server: reads local `IndexLookup.cs` RAM index (~1 ms, 0 SQL round-trips),
   *  waiting up to the backend hover budget when Children or Names are cold and rendering a loading note if it times out. */
  private async resolveSuggestion(item: Monaco.languages.CompletionItem, token: Monaco.CancellationToken): Promise<Monaco.languages.CompletionItem> {
    const meta = this.resolveMeta.get(item)
    if (!meta || !this.api.languageLookup || this.disposed || token.isCancellationRequested) return item
    if (meta.backendEpoch !== this.backendEpoch) return item
    const connection = this.connections.get(meta.connectionId)
    if (!connection || !isLiveConnection(connection) || `${connection.id}:${connection.generation}` !== meta.connectionKey) return item
    let cache = this.lookupCaches.get(meta.connectionKey)
    if (!cache) {
      cache = new LookupCache(async (requests, _caller, options) => this.askLookup(meta.connectionId, requests, options))
      this.lookupCaches.set(meta.connectionKey, cache)
    }
    try {
      const answers = await cache.lookup(
        [{ path: [meta.database, meta.schema, meta.name], limit: languageLookupLimits.items, details: true }],
        undefined,
        { wait: true, token }
      )
      if (this.disposed || token.isCancellationRequested || meta.backendEpoch !== this.backendEpoch) return item
      const answer = answers?.[0]
      let markdown: string | undefined
      if (answer?.state === 'loading') {
        if (answer.object && sqlKindMatches(meta.kind, answer.object.kind)) {
          markdown = sqlObjectMarkdown(answer.path, answer.object, answer.items, answer.truncated, undefined, true)
        } else if (!answer.object) {
          markdown = sqlLoadingMarkdown([meta.database, meta.schema, meta.name], sqlKindFromLsp(meta.kind))
        }
      } else {
        if (!answer?.object || !sqlKindMatches(meta.kind, answer.object.kind)) return item
        markdown = sqlObjectMarkdown(answer.path, answer.object, answer.items, answer.truncated)
      }
      if (!markdown) return item
      const existing = typeof item.documentation === 'string'
        ? item.documentation.trim()
        : item.documentation?.value?.trim() ?? ''
      const value = existing
        ? `${markdown}\n\n---\n\n${typeof item.documentation === 'string' ? existing.split(/\r\n|[\r\n]/).map(line => escapeMarkdown(line)).join('\n') : existing}`
        : markdown
      return { ...item, documentation: { value, isTrusted: false, supportHtml: false } }
    } catch {
      return item
    }
  }

  private async askLookup(connectionId: string, requests: LanguageLookupPath[], options?: LookupAskOptions) {
    const wait = options?.wait === true
    if (this.disposed || !this.api.languageLookup) return undefined
    if (wait) {
      if (options?.token?.isCancellationRequested || this.waitingLookupInFlight >= sqlWaitingLookupInFlightLimit) return undefined
    } else if (this.lookupInFlight >= sqlLookupInFlightLimit) {
      return undefined
    }
    const requestId = wait ? crypto.randomUUID() : undefined
    let cancelled = false
    let slotReleased = false
    let cancelSub: { dispose(): void } | undefined
    if (wait) this.waitingLookupInFlight++
    else this.lookupInFlight++
    const releaseSlot = () => {
      if (slotReleased) return
      slotReleased = true
      if (wait) this.waitingLookupInFlight--
      else this.lookupInFlight--
    }
    try {
      const call = this.api.languageLookup({
        connectionId,
        requests,
        ...wait ? { wait: true, requestId } : {}
      })
      const result = wait && requestId && options?.token
        ? await new Promise<Awaited<typeof call> | undefined>((resolve, reject) => {
          let settled = false
          const onCancel = () => {
            if (cancelled || settled) return
            cancelled = true
            settled = true
            cancelSub?.dispose()
            releaseSlot()
            void this.api.languageCancel?.([requestId]).catch(() => {})
            resolve(undefined)
          }
          cancelSub = options.token!.onCancellationRequested(onCancel)
          if (options.token!.isCancellationRequested) {
            onCancel()
            void call.catch(() => {})
            return
          }
          void call.then(
            value => {
              if (settled) return
              settled = true
              cancelSub?.dispose()
              resolve(value)
            },
            error => {
              if (settled) return
              settled = true
              cancelSub?.dispose()
              reject(error)
            }
          )
        })
        : await call
      if (this.disposed || cancelled || options?.token?.isCancellationRequested || !result) return undefined
      return result.ok ? result.value : undefined
    } catch {
      return undefined
    } finally {
      cancelSub?.dispose()
      releaseSlot()
    }
  }
}

function sqlKindFromLsp(kind: number | undefined): string | undefined {
  switch (kind) {
    case 2: return 'procedure'
    case 3: return 'function'
    case 7: return 'table'
    case 8: return 'view'
    case 12: return 'sequence'
    case 18: return 'synonym'
    case 22: return 'tableType'
    default: return undefined
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : 'The SQL language provider could not answer.' }
function cancellationToken(signal: AbortSignal): Monaco.CancellationToken {
  return { get isCancellationRequested() { return signal.aborted }, onCancellationRequested: listener => {
    const cancel = () => listener(undefined)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    return { dispose: () => { signal.removeEventListener('abort', cancel) } }
  } }
}
function validRange(model: Monaco.editor.ITextModel, range: LanguageRange): boolean {
  const { start, end } = range
  return start.line <= end.line && (start.line !== end.line || start.character <= end.character) &&
    start.line >= 0 && end.line < model.getLineCount() && start.character >= 0 && end.character >= 0 &&
    start.character < model.getLineMaxColumn(start.line + 1) && end.character < model.getLineMaxColumn(end.line + 1)
}
function toMonacoRange(range: LanguageRange): Monaco.IRange {
  return { startLineNumber: range.start.line + 1, startColumn: range.start.character + 1, endLineNumber: range.end.line + 1, endColumn: range.end.character + 1 }
}

interface CompletionCache {
  readonly model: Monaco.editor.ITextModel; readonly documentId: string; readonly key: string; readonly epoch: number
  readonly text: string; readonly position: LanguageRequest['position']; readonly items: readonly LanguageCompletionItem[]
  /** What the backend read at the cached word (its new-name site, what is open there): it stays the same while the word grows. */
  readonly flags: CompletionFlags
}
/** What the backend read at a list's word, besides its items. */
type CompletionFlags = Omit<LanguageCompletions, 'items' | 'isIncomplete'>
function completionFlags({ items: _items, isIncomplete: _incomplete, ...flags }: LanguageCompletions): CompletionFlags { return flags }
// Whatever Monaco's default word pattern counts as part of a word, plus SQL's @, # and $: typing one keeps the cache.
const identifierCharacters = /^[^\s`~!%^&*()\-=+[{\]}\\|;:'",.<>/?]*$/u
function offsetOf(text: string, position: LanguageRequest['position']): number {
  let offset = 0
  for (let line = 0; line < position.line; line++) {
    const next = text.indexOf('\n', offset)
    if (next < 0) return -1
    offset = next + 1
  }
  return offset + position.character
}
/**
 * The cached answer, still right for this request when the only edit since is identifier characters typed at its cursor
 * on the same line, in the same document, context and epoch. Its edit ranges then end that much further along.
 */
function reuseCompletion(cache: CompletionCache | undefined, capture: Capture): (CompletionFlags & Pick<CompletionCache, 'items'>) | undefined {
  const { documentId, text, position } = capture.request
  if (!cache || cache.model !== capture.model || cache.documentId !== documentId || cache.key !== capture.key || cache.epoch !== capture.epoch
    || position.line !== cache.position.line || position.character < cache.position.character) return
  const before = offsetOf(cache.text, cache.position), delta = position.character - cache.position.character
  if (before < 0 || text.length !== cache.text.length + delta || !text.startsWith(cache.text.slice(0, before))
    || !text.endsWith(cache.text.slice(before)) || !identifierCharacters.test(text.slice(before, before + delta))) return
  const items = cache.items.map(item => {
    const range = item.textEdit?.range
    if (!range || range.end.line !== position.line || range.end.character < cache.position.character) return item
    return { ...item, textEdit: { ...item.textEdit!, range: { start: range.start, end: { line: range.end.line, character: range.end.character + delta } } } }
  })
  return { ...cache.flags, items }
}
/** A completion's name without SQL Server's brackets or double quotes, as the backend's `UnquoteCompletion` reads it. */
function unquoteSqlName(value: string): string {
  if (value.startsWith('[')) return (value.length > 1 && value.endsWith(']') ? value.slice(1, -1) : value.slice(1)).replaceAll(']]', ']')
  if (value.startsWith('"')) return (value.length > 1 && value.endsWith('"') ? value.slice(1, -1) : value.slice(1)).replaceAll('""', '"')
  return value
}
/** Verifies an IndexLookup object kind is compatible with a SQL Server CompletionItemKind before enriching docs. */
function sqlKindMatches(lspKind: number | undefined, objectKind: string): boolean {
  if (lspKind === undefined) return true
  if (lspKind === 2 || lspKind === 3) return objectKind === 'procedure' || objectKind === 'function'
  if (lspKind === 7) return objectKind === 'table' || objectKind === 'view' || objectKind === 'tableType' || objectKind === 'synonym'
  if (lspKind === 8) return objectKind === 'view' || objectKind === 'table' || objectKind === 'tableType'
  if (lspKind === 12) return objectKind === 'sequence' || objectKind === 'tableType' || objectKind === 'synonym'
  if (lspKind === 18) return objectKind === 'synonym' || objectKind === 'table' || objectKind === 'view' || objectKind === 'procedure' || objectKind === 'function'
  if (lspKind === 22) return objectKind === 'tableType' || objectKind === 'table' || objectKind === 'view'
  return false
}

/** Splits a quoted/unquoted SQL multi-part name (`[dbo].[Orders]`, `[Sales.Orders]`, `db..Orders`) before unquoting each part. */
function splitSqlSegments(text: string): string[] | undefined {
  const source = text.trim()
  if (!source) return undefined
  const parts: string[] = []
  let i = 0
  while (i <= source.length) {
    while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++
    if (i >= source.length) {
      if (parts.length > 0) return undefined
      break
    }
    if (source[i] === '.') {
      // Omitted schema in `db..table`
      if (parts.length === 0) return undefined
      parts.push('')
      i++
      continue
    }
    let seg: string
    if (source[i] === '[') {
      i++
      let out = ''
      let closed = false
      while (i < source.length) {
        if (source[i] === ']') {
          if (source[i + 1] === ']') { out += ']'; i += 2; continue }
          closed = true; i++; break
        }
        out += source[i++]
      }
      if (!closed || !out) return undefined
      seg = out
    } else if (source[i] === '"') {
      i++
      let out = ''
      let closed = false
      while (i < source.length) {
        if (source[i] === '"') {
          if (source[i + 1] === '"') { out += '"'; i += 2; continue }
          closed = true; i++; break
        }
        out += source[i++]
      }
      if (!closed || !out) return undefined
      seg = out
    } else {
      const start = i
      while (i < source.length && source[i] !== '.' && source[i] !== ' ' && source[i] !== '\t' && source[i] !== '[' && source[i] !== ']' && source[i] !== '"') i++
      seg = source.slice(start, i)
      if (!seg) return undefined
    }
    parts.push(seg)
    while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++
    if (i >= source.length) break
    if (source[i] !== '.') return undefined
    i++
    if (i >= source.length) return undefined
  }
  return parts.length ? parts : undefined
}

/** Walks backward before `columnIndex` (0-based) on `line` to extract up to 2 SQL qualifier segments (`db.schema.`, `db..`, or `schema.`). */
function sqlQualifierBefore(line: string, columnIndex: number): string[] {
  let at = columnIndex - 1
  while (at >= 0 && (line[at] === ' ' || line[at] === '\t')) at--
  const parts: string[] = []
  while (at >= 0 && line[at] === '.' && parts.length < 2) {
    at--
    while (at >= 0 && (line[at] === ' ' || line[at] === '\t')) at--
    if (at < 0) break
    if (line[at] === '.') {
      // `db..table`: empty schema segment before the second dot; keep `at` on the first dot so the next pass reads `db`.
      if (parts.length === 0) {
        parts.unshift('*')
        continue
      }
      break
    }
    if (line[at] === ']') {
      const end = at
      at--
      while (at >= 0) {
        if (line[at] === ']') {
          if (at > 0 && line[at - 1] === ']') { at -= 2; continue }
          break
        }
        if (line[at] === '[') break
        at--
      }
      if (at < 0 || line[at] !== '[') break
      const seg = line.slice(at + 1, end).replaceAll(']]', ']')
      if (!seg) break
      parts.unshift(seg)
      at--
    } else if (line[at] === '"') {
      const end = at
      at--
      while (at >= 0) {
        if (line[at] === '"') {
          if (at > 0 && line[at - 1] === '"') { at -= 2; continue }
          break
        }
        at--
      }
      if (at < 0 || line[at] !== '"') break
      const seg = line.slice(at + 1, end).replaceAll('""', '"')
      if (!seg) break
      parts.unshift(seg)
      at--
    } else {
      const end = at + 1
      while (at >= 0 && /[\w$@#]/.test(line[at])) at--
      const seg = line.slice(at + 1, end)
      if (!seg) break
      parts.unshift(seg)
    }
    while (at >= 0 && (line[at] === ' ' || line[at] === '\t')) at--
  }
  return parts.length === 1 && parts[0] === '*' ? [] : parts
}

function sqlMetaForItem(
  item: LanguageCompletionItem,
  qualifier: readonly string[],
  context: { readonly connectionId: string; readonly connectionKey: string; readonly backendEpoch: number; readonly database: string }
): SqlResolveMeta | undefined {
  if (item.kind !== undefined && !sqlResolvableKinds.has(item.kind)) return undefined
  // CTEs are script-local; never mis-resolve them against physical tables of the same name.
  if (item.detail === 'CTE') return undefined
  const segments = splitSqlSegments(item.label) ?? (item.filterText ? splitSqlSegments(item.filterText) : undefined)
  if (!segments || segments.length > 3) return undefined
  // Built-in T-SQL functions are unqualified single-segment Function items; keep qualified database UDFs/TVFs resolvable.
  if (item.kind === 3 && qualifier.length === 0 && segments.length === 1 && item.detail?.startsWith('Function · ')) return undefined
  const leaf = segments[segments.length - 1]
  if (!leaf || leaf.startsWith('@') || leaf.startsWith('#')) return undefined
  let database = context.database
  let schema = '*'
  let name = leaf
  if (qualifier.length >= 2) {
    if (segments.length !== 1) return undefined
    database = qualifier[0]
    schema = qualifier[1]
  } else if (qualifier.length === 1) {
    if (segments.length !== 1) return undefined
    schema = qualifier[0]
  } else if (segments.length === 2) {
    if (!segments[0]) return undefined
    schema = segments[0]
  } else if (segments.length === 3) {
    if (!segments[0]) return undefined
    database = segments[0]
    schema = segments[1] || '*'
  }
  if (!database || !schema || !name) return undefined
  if (database.length > languageLookupLimits.segmentChars || schema.length > languageLookupLimits.segmentChars || name.length > languageLookupLimits.segmentChars) return undefined
  return { ...context, database, schema, name, kind: item.kind }
}

/** A list's suggestions, marked for Enter (`suggest-enter.ts`) with the new-name site the backend read at the word, if any. */
function listSuggestions(
  monaco: typeof Monaco,
  words: WordContext,
  items: readonly LanguageCompletionItem[],
  { nameFollowers, namesOnly, typesOnly, statementMayStart, continuesQuery, caseOpen, mergeOpen, sortsFollow, keywordsOnly, lineKeywords }: CompletionFlags,
  resolveContext?: { readonly connectionId: string; readonly connectionKey: string; readonly backendEpoch: number; readonly database: string },
  resolveMeta?: WeakMap<Monaco.languages.CompletionItem, SqlResolveMeta>
): Monaco.languages.CompletionItem[] {
  const { model, position } = words
  const suggestions = completionSuggestions(monaco, model, position, items, resolveContext, resolveMeta)
  const kinds = { keyword: monaco.languages.CompletionItemKind.Keyword, function: monaco.languages.CompletionItemKind.Function }
  // The text before the word reaches back over line breaks (clause keywords often start a line), within a bounded tail.
  const word = model.getWordUntilPosition(position)
  const wordOffset = model.getOffsetAt({ lineNumber: position.lineNumber, column: word.startColumn })
  const from = model.getPositionAt(Math.max(0, wordOffset - rankTailCharacters))
  const before = model.getValueInRange({ startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: position.lineNumber, endColumn: word.startColumn })
  const after = rankKeywordsFirst(suggestions, kinds, word.word, { followers: nameFollowers, before, names: tsqlNames, statementMayStart, continuesQuery, lineKeywords, blocks: { caseOpen, mergeOpen, sortsFollow } })
  appendDocumentWords(monaco, suggestions, words)
  markListed(suggestions, tsqlNames, {
    // Where a statement may start, its keywords are whole words there too (`FROM dbo.T⏎se` accepts SELECT).
    site: nameFollowers && { followers: statementMayStart ? [...nameFollowers, ...tsqlNames.statementStarters] : nameFollowers, reserved: reservedKeywords }, namesOnly: namesOnly === true, typesOnly: typesOnly === true, keywordKind: kinds.keyword,
    afterValue: after !== undefined || statementMayStart === true, afterIs: after === 'is', keywordsOnly: keywordsOnly === true
  })
  watchSuggestFocus(monaco, model)
  return suggestions
}

/**
 * Monaco orders suggestions by its fuzzy score before sortText, and that score prefers a case-matching prefix: typing
 * `orders` scores `orders_archive` or a lower-case system view above the table `Orders`. An exact name match, ignoring
 * case and quoting, filters on exactly the typed text, so nothing outscores it, and sorts first among equal scores.
 */
function completionSuggestions(
  monaco: typeof Monaco,
  model: Monaco.editor.ITextModel,
  position: Monaco.Position,
  items: readonly LanguageCompletionItem[],
  resolveContext?: { readonly connectionId: string; readonly connectionKey: string; readonly backendEpoch: number; readonly database: string },
  resolveMeta?: WeakMap<Monaco.languages.CompletionItem, SqlResolveMeta>
): Monaco.languages.CompletionItem[] {
  const word = model.getWordUntilPosition(position)
  const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn }
  const line = model.getLineContent(position.lineNumber)
  return items.flatMap(item => {
    const edit = item.textEdit
    if (edit && (!validRange(model, edit.range) || edit.range.start.line !== position.lineNumber - 1 ||
      edit.range.end.line !== position.lineNumber - 1 || edit.range.start.character > position.column - 1 || edit.range.end.character < position.column - 1)) return []
    const replace = edit ? toMonacoRange(edit.range) : range
    const typed = line.slice(replace.startColumn - 1, position.column - 1).trimStart()
    const name = item.filterText ?? item.label
    const exact = typed.length > 0 && unquoteSqlName(name).toLowerCase() === unquoteSqlName(typed).toLowerCase()
    // A bare filter cannot match a typed opening bracket or quote; filter on the name with it.
    const quote = typed[0] === '[' || typed[0] === '"' ? typed[0] : undefined
    // A typed bracket or quote starts a name, never a keyword or built-in function: listing `[ORDER BY` would let Enter replace the bracket.
    if (quote && (item.kind === 14 || (item.kind === 3 && !/^[["]/.test(edit?.newText ?? item.insertText ?? item.label)))) return []
    const bare = item.filterText ?? unquoteSqlName(item.label)
    const filterText = exact ? typed : quote && !bare.startsWith(quote) ? quote + bare : item.filterText
    const description = item.detail?.trim() || undefined
    const monacoItem: Monaco.languages.CompletionItem = {
      label: description ? { label: item.label, description } : { label: item.label },
      kind: monaco.languages.CompletionItemKind[kindNames[(item.kind ?? 1) - 1] ?? 'Text'],
      detail: item.detail, documentation: item.documentation,
      // Exact matches first, then columns & FK join suggestions ahead of general SQL names of equal match quality, then the provider's order.
      sortText: `${exact ? '0' : '1'}${item.kind === 5 || item.kind === 10 ? '0' : '1'}:${item.sortText ?? item.label}`,
      filterText,
      insertText: edit?.newText ?? item.insertText ?? item.label,
      insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
      range: replace
    }
    if (resolveContext && resolveMeta) {
      const qualifier = sqlQualifierBefore(line, replace.startColumn - 1)
      const meta = sqlMetaForItem(item, qualifier, resolveContext)
      if (meta) resolveMeta.set(monacoItem, meta)
    }
    return [monacoItem]
  })
}
