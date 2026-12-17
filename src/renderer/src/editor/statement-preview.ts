import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { Platform } from '../../../shared/commands/keybindings'
import type { ProviderId } from '../../../shared/providers'
import type { ResolveStatementResult, StatementRange } from '../../../shared/statement-scope'
import type { SettingKey, SettingValue } from '../../../shared/settings/catalog'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { KeyDownEvent } from '../core/keybindings'
import { documentProvider, isQueryDocument } from '../documents'
import type { DocumentService } from '../services/documents'
import type { ConnectionService } from '../services/connections'

export const statementPreviewPrimaryClass = 'varia-statement-preview-primary'
export const statementPreviewPreambleClass = 'varia-statement-preview-preamble'
export const statementExecFlashClass = 'varia-statement-exec-flash'
export const statementExecFlashPreambleClass = 'varia-statement-exec-flash-preamble'
export const statementPreviewHoldDelayMs = 300

export interface StatementPreviewState {
  readonly tabId: string
  readonly resolved: ResolveStatementResult
  readonly summary: string
  readonly pill: string
  readonly tooltip: string
}

export type StatementPreviewSnapshot = ReadonlyMap<string, StatementPreviewState>

type ExecutionStatus = 'current' | 'stale' | 'superseded'

export type StatementExecutionChoice =
  | { readonly kind: 'selection'; readonly status: () => ExecutionStatus }
  | { readonly kind: 'statement'; readonly resolved: ResolveStatementResult; readonly status: () => ExecutionStatus }
  | { readonly kind: 'stale' }
  | { readonly kind: 'refused'; readonly message: string; readonly resolved: ResolveStatementResult }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'empty'; readonly hasText: boolean }

type ResolveAtOutcome =
  | { readonly ok: true; readonly result: ResolveStatementResult }
  | { readonly ok: false; readonly message: string; readonly cancelled?: boolean; readonly stale?: boolean }

type PreviewEditor = Pick<
  Monaco.editor.IStandaloneCodeEditor,
  | 'getModel'
  | 'getPosition'
  | 'getSelection'
  | 'hasTextFocus'
  | 'onDidBlurEditorWidget'
  | 'onMouseDown'
  | 'onMouseMove'
  | 'onDidScrollChange'
  | 'onDidChangeCursorPosition'
  | 'onDidChangeModelContent'
  | 'onDidChangeModel'
> & {
  createDecorationsCollection?: Monaco.editor.IStandaloneCodeEditor['createDecorationsCollection']
  deltaDecorations?: Monaco.editor.IStandaloneCodeEditor['deltaDecorations']
}

export interface StatementPreviewDeps {
  readonly platform: Platform
  readonly api: Partial<Pick<VariaApi, 'resolveStatement' | 'languageCancel'>>
  readonly documents: Pick<DocumentService, 'get' | 'getModel' | 'getSnapshot' | 'editorOf' | 'subscribe'> & Partial<Pick<DocumentService, 'boundEditor'>>
  readonly connections?: Pick<ConnectionService, 'isLive'> & Partial<Pick<ConnectionService, 'get' | 'bindingRevision'>>
  readonly settings: { get<K extends SettingKey>(key: K): SettingValue<K> }
  readonly modalOpen?: () => boolean
  readonly menuOpen?: () => boolean
  readonly quickInputOpen?: () => boolean
  readonly isSqlWorkspace?: () => boolean
  readonly queryBarHasFocus?: () => boolean
  readonly onPreviewChange?: (tabId: string, resolved: ResolveStatementResult | undefined) => void
  readonly flashDurationMs?: number
  readonly holdDelayMs?: number
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly cancelSchedule?: (handle: ReturnType<typeof setTimeout>) => void
}

interface StatementLookup {
  readonly key: string
  readonly line: number
  readonly column: number
  readonly current: () => boolean
}

interface CacheEntry {
  readonly key: string
  readonly result: ResolveStatementResult
}

interface DecorationHandle {
  clear(): void
}

/** True when the event carries the statement-at-caret preview modifier chord: Ctrl+Shift (Win/Linux) or ⌘⇧ (macOS). */
export function isStatementPreviewModifier(
  event: { readonly ctrlKey: boolean; readonly shiftKey: boolean; readonly altKey: boolean; readonly metaKey: boolean },
  platform: Platform
): boolean {
  return platform === 'darwin'
    ? event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey
    : event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
}

function isPreviewModifierKey(key: string, platform: Platform): boolean {
  return key === 'Shift' || (platform === 'darwin' ? key === 'Meta' : key === 'Control')
}

function toMonacoRange(range: StatementRange, model: Monaco.editor.ITextModel): {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
  readonly isWholeLine: boolean
} {
  const lineCount = Math.max(1, model.getLineCount())
  const startLineNumber = Math.max(1, Math.min(range.startLine, lineCount))
  const endLineNumber = Math.max(startLineNumber, Math.min(range.endLine, lineCount))
  const startMax = model.getLineMaxColumn(startLineNumber)
  const endMax = model.getLineMaxColumn(endLineNumber)
  const startColumn = Math.max(1, Math.min(range.startColumn, startMax))
  const endColumn = Math.max(startLineNumber === endLineNumber ? startColumn : 1, Math.min(range.endColumn, endMax))
  // A multiline declaration or query can share either boundary line with a different statement.
  return { startLineNumber, startColumn, endLineNumber, endColumn, isWholeLine: startColumn === 1 && endColumn === endMax }
}

function applyDecorations(editor: PreviewEditor, items: Monaco.editor.IModelDeltaDecoration[]): DecorationHandle {
  if (typeof editor.createDecorationsCollection === 'function') {
    const collection = editor.createDecorationsCollection(items)
    return { clear: () => collection.clear() }
  }
  const delta = editor.deltaDecorations
  if (typeof delta === 'function') {
    let ids = delta.call(editor, [], items)
    return {
      clear: () => {
        if (ids.length) ids = delta.call(editor, ids, [])
      }
    }
  }
  return { clear: () => {} }
}

function buildDecorations(
  resolved: ResolveStatementResult,
  model: Monaco.editor.ITextModel,
  primaryClass: string,
  preambleClass: string
): Monaco.editor.IModelDeltaDecoration[] {
  const items: Monaco.editor.IModelDeltaDecoration[] = []
  for (const pre of resolved.preambleRanges) {
    const r = toMonacoRange(pre, model)
    items.push({
      range: { startLineNumber: r.startLineNumber, startColumn: r.startColumn, endLineNumber: r.endLineNumber, endColumn: r.endColumn },
      options: { className: preambleClass, isWholeLine: r.isWholeLine }
    })
  }
  if (resolved.primaryRange) {
    const r = toMonacoRange(resolved.primaryRange, model)
    items.push({
      range: { startLineNumber: r.startLineNumber, startColumn: r.startColumn, endLineNumber: r.endLineNumber, endColumn: r.endColumn },
      options: { className: primaryClass, isWholeLine: r.isWholeLine }
    })
  }
  return items
}

function buildPreviewState(tabId: string, resolved: ResolveStatementResult): StatementPreviewState {
  const pill = `Statement · ${resolved.summary}`
  const tooltip = resolved.notes.length
    ? `Execute Current Statement: ${resolved.summary} — ${resolved.notes.join(' ')}`
    : `Execute Current Statement: ${resolved.summary}`
  return { tabId, resolved, summary: resolved.summary, pill, tooltip }
}

/**
 * Manages the Ctrl+Shift (⌘⇧ on macOS) statement-at-caret preview decorations, zero-shift QueryBar pill snapshot,
 * BigQuery dry-run preview notifications, and brief execution flash.
 * Receives key/blur signals strictly from KeybindingService hooks (never standalone DOM or Monaco key listeners).
 */
export class StatementPreviewService extends SnapshotStore<StatementPreviewSnapshot> implements Disposable {
  private disposed = false
  private armed = false
  private activeTabId?: string
  private activeKey?: string
  private requestSeq = 0
  private executionSeq = 0
  private inflight?: { readonly requestId?: string; readonly current: () => boolean; readonly execution: boolean }
  private holdTimer?: ReturnType<typeof setTimeout>
  private previewHandle?: DecorationHandle
  private flashHandle?: DecorationHandle
  private flashTimer?: ReturnType<typeof setTimeout>
  private readonly cache = new Map<string, CacheEntry>()
  private readonly boundEditors = new Set<PreviewEditor>()
  private readonly disposables: Disposable[] = []

  constructor(private readonly deps: StatementPreviewDeps) {
    super(new Map())
    const unsubDocs = deps.documents.subscribe(() => {
      if (this.disposed) return
      const activeId = deps.documents.getSnapshot().activeId
      // Cancel even a temporary switch away and back. A successful late IPC reply cannot restore ownership.
      if (this.inflight && !this.inflight.current()) this.cancelInflight()
      if (this.activeTabId && this.activeTabId !== activeId) {
        this.clear()
      }
      // Prune stale cache entries for closed documents.
      const open = new Set(deps.documents.getSnapshot().documents.map(d => d.id))
      for (const id of [...this.cache.keys()]) {
        if (!open.has(id)) this.cache.delete(id)
      }
    })
    this.disposables.push({ dispose: unsubDocs })

    if (typeof document !== 'undefined') {
      const onVisibility = () => { if (document.hidden) this.clear() }
      document.addEventListener('visibilitychange', onVisibility)
      this.disposables.push({ dispose: () => document.removeEventListener('visibilitychange', onVisibility) })
    }
  }

  /** Whether Ctrl+Shift / ⌘⇧ preview is currently armed. */
  get isArmed(): boolean { return this.armed }

  /** Called from KeybindingService's keyDown hook (never a standalone DOM or Monaco keydown listener). */
  handleKeyDown(event: Pick<KeyDownEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'> & { readonly repeat?: boolean }): void {
    if (this.disposed) return
    if (this.deps.modalOpen?.() || this.deps.menuOpen?.() || this.deps.quickInputOpen?.()) {
      this.clear()
      return
    }
    if (isStatementPreviewModifier(event, this.deps.platform)) {
      if (isPreviewModifierKey(event.key, this.deps.platform)) {
        if (this.armed || this.holdTimer !== undefined) return
        const delay = this.deps.holdDelayMs ?? statementPreviewHoldDelayMs
        if (delay <= 0) {
          this.armActive()
        } else {
          const schedule = this.deps.schedule ?? ((cb, ms) => setTimeout(cb, ms))
          this.holdTimer = schedule(() => {
            this.holdTimer = undefined
            if (!this.disposed) this.armActive()
          }, delay)
        }
        return
      }
      // Any non-modifier key pressed while holding Ctrl+Shift (e.g. Z, K, F, P, Arrow, Enter) cancels the hold preview.
      if (this.armed || this.holdTimer !== undefined) this.clear()
      return
    }
    if (this.armed || this.holdTimer !== undefined) this.clear()
  }

  /** Called from KeybindingService's keyUp hook (never a standalone DOM or Monaco keyup listener). */
  handleKeyUp(event: Pick<KeyDownEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>): void {
    if (this.disposed || (!this.armed && this.holdTimer === undefined)) return
    if (!isStatementPreviewModifier(event, this.deps.platform) || isPreviewModifierKey(event.key, this.deps.platform)) {
      this.clear()
    }
  }

  /** A blur, hidden window or modifier release ends the preview, leaving an explicit run alone. */
  clear(): void {
    this.clearHoldTimer()
    if (!this.inflight?.execution) this.cancelInflight()
    this.armed = false
    this.activeKey = undefined
    this.requestSeq++
    this.clearPreviewDecorations()
    const prevTab = this.activeTabId
    this.activeTabId = undefined
    if (this.getSnapshot().size > 0) {
      this.publish(new Map())
    }
    if (prevTab) {
      this.deps.onPreviewChange?.(prevTab, undefined)
    }
  }

  /** Binds non-keyboard Monaco editor lifecycle/pointer events so mouse actions, scrolling, blur, and content edits clear cleanly. */
  bindEditor(editor: PreviewEditor): Disposable {
    if (this.disposed) return { dispose: () => {} }
    this.boundEditors.add(editor)
    const subs: Disposable[] = [
      editor.onDidBlurEditorWidget(() => { if (this.armed || this.holdTimer !== undefined) this.clear() }),
      editor.onMouseDown(() => { if (this.armed || this.holdTimer !== undefined) this.clear() }),
      editor.onDidScrollChange(() => { if (this.armed || this.holdTimer !== undefined) this.clear() }),
      editor.onMouseMove(event => {
        if (!this.armed && this.holdTimer === undefined) return
        const be = event.event?.browserEvent
        if (!be || !isStatementPreviewModifier(be, this.deps.platform)) {
          this.clear()
        }
      }),
      editor.onDidChangeCursorPosition(() => {
        if (this.armed) this.armActive()
      }),
      editor.onDidChangeModelContent(() => {
        this.clearFlash()
        if (this.armed || this.holdTimer !== undefined) this.clear()
      }),
      editor.onDidChangeModel(() => {
        this.clearFlash()
        if (this.armed || this.holdTimer !== undefined) this.clear()
      })
    ]
    return {
      dispose: () => {
        this.boundEditors.delete(editor)
        for (const sub of subs) sub.dispose()
      }
    }
  }

  /** Briefly flashes the executed statement and preamble ranges in Monaco using var(--varia-motion-move). */
  flashExecuted(tabId: string, resolved: ResolveStatementResult): void {
    if (this.disposed || !resolved.found) return
    this.clearFlash()
    const editor = this.editorFor(tabId)
    const model = editor?.getModel() ?? this.deps.documents.getModel(tabId)
    if (!editor || !model || model.isDisposed()) return
    const items = buildDecorations(resolved, model, statementExecFlashClass, statementExecFlashPreambleClass)
    if (!items.length) return
    this.flashHandle = applyDecorations(editor, items)
    const schedule = this.deps.schedule ?? ((cb, ms) => setTimeout(cb, ms))
    const duration = this.deps.flashDurationMs ?? 220
    this.flashTimer = schedule(() => {
      this.flashTimer = undefined
      this.clearFlash()
    }, duration)
  }

  /** Keep cache entries and delayed responses bound to the exact query, server and database that produced them. */
  private lookup(tabId: string, model: Monaco.editor.ITextModel, editor?: PreviewEditor): StatementLookup {
    const { documents, connections, settings } = this.deps
    const activeId = documents.getSnapshot().activeId
    const position = editor?.getPosition()
    const keyOf = (caret: Monaco.IPosition | null | undefined) => {
      const doc = documents.get(tabId)
      const live = doc?.connectionId && connections?.isLive(doc.connectionId) ? connections.get?.(doc.connectionId) : undefined
      const selection = editor?.getSelection()
      return JSON.stringify([model.id, model.getVersionId(), caret?.lineNumber, caret?.column,
        selection?.startLineNumber, selection?.startColumn, selection?.endLineNumber, selection?.endColumn, documentProvider(doc),
        settings.get('queryExecution.statementAtCaret.withSelection'), settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble'),
        doc?.database, doc?.targetId, doc?.connectionId,
        live?.id, live?.generation, live && connections?.bindingRevision?.(live)])
    }
    const key = keyOf(position)
    const current = () => !this.disposed && !model.isDisposed() && documents.getModel(tabId) === model &&
      documents.getSnapshot().activeId === activeId && this.editorFor(tabId) === editor && keyOf(editor?.getPosition()) === key
    return { key, line: position?.lineNumber ?? 1, column: position?.column ?? 1, current }
  }

  /** An action beside SQL must resolve again, at its own anchor. It never consults the caret cache. */
  async resolvePositioned(sql: string, line: number, column: number, dialect: ProviderId, connectionId: string) {
    const { api, settings } = this.deps
    if (this.disposed || !api.resolveStatement) return
    const response = await api.resolveStatement({
      sql, line, column, dialect, connectionId, mode: 'execute', requestId: crypto.randomUUID(),
      includeBatchSetPreamble: settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble')
    })
    if (response.ok && !this.disposed) return response.value
  }

  /** Resolves what `query.executeStatementAtCaret` should execute for `tabId`, honoring `withSelection` and `includeBatchSetPreamble`. */
  async resolveForExecution(tabId: string): Promise<StatementExecutionChoice> {
    if (this.disposed) return { kind: 'empty', hasText: false }
    const doc = this.deps.documents.get(tabId)
    if (!doc || !isQueryDocument(doc) || doc.multiMode) return { kind: 'empty', hasText: false }
    const editor = this.editorFor(tabId)
    const model = editor?.getModel() ?? this.deps.documents.getModel(tabId)
    if (!model || model.isDisposed()) return { kind: 'empty', hasText: false }
    if (typeof model.getValueLength === 'function' && model.getValueLength() === 0) {
      return { kind: 'empty', hasText: false }
    }

    // An explicit run owns the lookup lane until it settles or another execution supersedes it.
    const seq = ++this.executionSeq
    this.cancelInflight()
    const lookup = this.lookup(tabId, model, editor)
    // Even a selection or cached lookup yields to the caller before dispatch.
    const status = (): ExecutionStatus => this.disposed || seq !== this.executionSeq ? 'superseded' : lookup.current() ? 'current' : 'stale'
    const withSelection = this.deps.settings.get('queryExecution.statementAtCaret.withSelection')
    const selection = editor?.getSelection()
    if (selection && !selection.isEmpty() && withSelection === 'runSelection') {
      return { kind: 'selection', status }
    }

    const cached = this.cache.get(tabId)
    let sql: string | undefined
    if (!cached || cached.key !== lookup.key) {
      sql = model.getValue()
      if (!sql.trim()) return { kind: 'empty', hasText: false }
    }

    const outcome = await this.resolveAt(tabId, model, lookup, sql, true)
    const state = status()
    if (state === 'superseded') return { kind: 'cancelled' }
    if (state === 'stale' || (!outcome.ok && outcome.stale)) return { kind: 'stale' }
    if (!outcome.ok) return outcome.cancelled ? { kind: 'cancelled' } : { kind: 'error', message: outcome.message }
    const resolved = outcome.result
    if (!resolved.found) {
      if (resolved.notes.length > 0 && resolved.summary !== 'No statement in this batch') {
        return { kind: 'refused', message: resolved.notes.join(' '), resolved }
      }
      return { kind: 'empty', hasText: true }
    }
    if (resolved.fallbackToBatch) {
      return {
        kind: 'refused',
        message: resolved.notes.join(' ') || 'Could not isolate the current statement. Select text or press F5 to run the full batch.',
        resolved
      }
    }
    if (!resolved.effectiveSql.trim()) return { kind: 'empty', hasText: true }
    return { kind: 'statement', resolved, status }
  }

  private editorFor(tabId: string): PreviewEditor | undefined {
    return (this.deps.documents.editorOf(tabId) as PreviewEditor | undefined)
      ?? (this.deps.documents.getSnapshot().activeId === tabId ? (this.deps.documents.boundEditor as PreviewEditor | undefined) : undefined)
  }

  private armActive(): void {
    if (this.inflight?.execution) return
    if (this.deps.modalOpen?.() || this.deps.menuOpen?.() || this.deps.quickInputOpen?.()) { this.clear(); return }
    if (this.deps.isSqlWorkspace && !this.deps.isSqlWorkspace()) { this.clear(); return }
    const activeId = this.deps.documents.getSnapshot().activeId
    if (!activeId) { this.clear(); return }
    const doc = this.deps.documents.get(activeId)
    if (!doc || !isQueryDocument(doc) || doc.multiMode) { this.clear(); return }
    const editor = this.editorFor(activeId)
    const model = editor?.getModel() ?? this.deps.documents.getModel(activeId)
    if (!editor || !model || model.isDisposed()) { this.clear(); return }

    // Arm strictly when focus is in the SQL editor or its QueryBar (never Explorer, Results Grid, Quick Input, or SSIS Studio).
    if (!editor.hasTextFocus() && !this.deps.queryBarHasFocus?.()) {
      if (this.armed) this.clear()
      return
    }

    const withSelection = this.deps.settings.get('queryExecution.statementAtCaret.withSelection')
    const selection = editor.getSelection()
    if (selection && !selection.isEmpty() && withSelection === 'runSelection') {
      // Selection mode runs the selected text; leave QueryBar's selection pill untouched.
      this.clear()
      return
    }

    if (typeof model.getValueLength === 'function' && model.getValueLength() === 0) {
      this.clear()
      return
    }

    const lookup = this.lookup(activeId, model, editor)
    const requestKey = `${activeId}:${lookup.key}`

    // Deduplicate identical in-flight or active preview requests.
    if (this.armed && this.activeTabId === activeId && this.activeKey === requestKey) {
      return
    }

    const cached = this.cache.get(activeId)
    let sql: string | undefined
    if (!cached || cached.key !== lookup.key) {
      sql = model.getValue()
      if (!sql.trim()) { this.clear(); return }
    }

    this.armed = true
    this.activeTabId = activeId
    this.activeKey = requestKey
    const seq = ++this.requestSeq

    void this.resolveAt(activeId, model, lookup, sql).then(outcome => {
      if (this.disposed || !this.armed || this.requestSeq !== seq || this.activeTabId !== activeId) return
      if (!outcome.ok || !outcome.result.found || outcome.result.fallbackToBatch || model.isDisposed()) {
        this.clearPreviewDecorations()
        if (this.getSnapshot().size > 0) this.publish(new Map())
        this.deps.onPreviewChange?.(activeId, undefined)
        return
      }
      const resolved = outcome.result
      this.clearPreviewDecorations()
      const decorations = buildDecorations(resolved, model, statementPreviewPrimaryClass, statementPreviewPreambleClass)
      if (decorations.length) this.previewHandle = applyDecorations(editor, decorations)
      const next = new Map<string, StatementPreviewState>()
      next.set(activeId, buildPreviewState(activeId, resolved))
      this.publish(next)
      this.deps.onPreviewChange?.(activeId, resolved)
    })
  }

  private async resolveAt(
    tabId: string,
    model: Monaco.editor.ITextModel,
    { key, line, column, current }: StatementLookup,
    preReadSql?: string,
    execution = false
  ): Promise<ResolveAtOutcome> {
    const resolveStatement = this.deps.api.resolveStatement
    if (!resolveStatement) return { ok: false, message: 'Statement resolution is unavailable.' }
    const doc = this.deps.documents.get(tabId)
    if (!doc || !isQueryDocument(doc)) return { ok: false, message: 'No active SQL query document.' }
    const dialect: ProviderId = documentProvider(doc) === 'bigquery' ? 'bigquery' : 'sqlserver'
    const includeBatchSetPreamble = this.deps.settings.get('queryExecution.statementAtCaret.includeBatchSetPreamble')
    const cached = this.cache.get(tabId)
    if (cached && cached.key === key) return { ok: true, result: cached.result }

    this.cancelInflight()
    const sql = preReadSql ?? model.getValue()
    const liveConnectionId = doc.connectionId && this.deps.connections?.isLive(doc.connectionId) ? doc.connectionId : undefined
    const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : undefined
    const lookup = { requestId, current, execution }
    this.inflight = lookup

    let response: ApiResult<ResolveStatementResult>
    try {
      response = await resolveStatement({
        sql,
        line,
        column,
        dialect,
        ...liveConnectionId ? { connectionId: liveConnectionId } : {},
        includeBatchSetPreamble,
        ...requestId ? { requestId } : {}
      })
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : 'Failed to resolve the current statement.'
      response = { ok: false, error: message }
    }
    if (this.inflight !== lookup) return { ok: false, stale: true, message: '' }
    this.inflight = undefined
    if (!lookup.current()) return { ok: false, stale: true, message: '' }
    if (!response.ok) {
      return {
        ok: false,
        message: response.error || 'Failed to resolve the current statement.',
        cancelled: response.code === 'CANCELLED'
      }
    }
    this.cache.set(tabId, { key, result: response.value })
    return { ok: true, result: response.value }
  }

  private cancelInflight(): void {
    const id = this.inflight?.requestId
    this.inflight = undefined
    if (!id) return
    void this.deps.api.languageCancel?.([id])?.catch?.(() => {})
  }

  private clearHoldTimer(): void {
    if (this.holdTimer !== undefined) {
      const cancel = this.deps.cancelSchedule ?? (h => clearTimeout(h))
      cancel(this.holdTimer)
      this.holdTimer = undefined
    }
  }

  private clearPreviewDecorations(): void {
    this.previewHandle?.clear()
    this.previewHandle = undefined
  }

  private clearFlash(): void {
    if (this.flashTimer !== undefined) {
      const cancel = this.deps.cancelSchedule ?? (h => clearTimeout(h))
      cancel(this.flashTimer)
      this.flashTimer = undefined
    }
    this.flashHandle?.clear()
    this.flashHandle = undefined
  }

  dispose(): void {
    this.disposed = true
    this.cancelInflight()
    this.clear()
    this.clearFlash()
    this.cache.clear()
    this.boundEditors.clear()
    for (const d of this.disposables) d.dispose()
    this.disposables.length = 0
    this.clearListeners()
  }
}
